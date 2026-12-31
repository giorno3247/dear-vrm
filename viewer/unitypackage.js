// .unitypackage (VRChat avatar) conversion for Dear VRM.
//
// A .unitypackage is a gzip tar of GUID folders, each holding
// `pathname` (the original Assets/... path), `asset` (the file
// itself) and `asset.meta`. This module restores those paths in
// memory, finds the humanoid model, and lays the textures out the
// way Dear VRM's FBX texture loader expects:
//
//   <cache>/<hash>/
//     model.fbx
//     model.fbm/<texture>.png   (Blender FBX relative references)
//     tex/<texture>.png         (Dear VRM sibling-folder fallback)
//     dear-vrm-toon.json        (lilToon-ish values, when present)
//     dear-vrm-materials.json
//     conversion-report.json
//
// Ported from the Python prototype in
// ~/workspace/projects/unitypackage-converter/. No external
// dependencies: zlib gunzip + a small tar reader.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const TEXTURE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.tga', '.bmp', '.psd', '.exr']);
const MODEL_EXTS = new Set(['.fbx', '.glb', '.gltf', '.vrm', '.pmx']);
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024 * 1024;

class UnityPackageError extends Error {}

function extOf(p) {
  const base = String(p).split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}
function baseOf(p) { return String(p).split('/').pop() || ''; }
function stemOf(p) {
  const base = baseOf(p);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}
// File names written into the cache come from the package; keep
// them plain basenames so a hostile pathname cannot escape.
function safeName(name) {
  const base = baseOf(String(name).replace(/\\/g, '/'));
  return base.replace(/[<>:"|?*\x00-\x1f]/g, '_') || 'unnamed';
}

// ---- tar reading -------------------------------------------------
function tarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}
function tarOctal(buf, start, length) {
  const text = tarString(buf, start, length).trim();
  if (!text) return 0;
  // GNU base-256 size encoding for very large files.
  if (buf[start] & 0x80) {
    let value = buf[start] & 0x7f;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + buf[i];
    return value;
  }
  const value = parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

// Parse a tar buffer into [{name, data}] for regular files.
// Handles ustar prefix, GNU longname ('L') and pax path ('x').
function parseTar(buf) {
  const files = [];
  let offset = 0;
  let longName = null;
  let paxPath = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = tarString(header, 0, 100);
    const size = tarOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = tarString(header, 345, 155);
    const dataStart = offset + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/, ''); continue; }
    if (type === 'x' || type === 'g') {
      const text = data.toString('utf8');
      const m = text.match(/\d+ path=([^\n]+)\n/);
      if (m) paxPath = m[1];
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '') continue;
    const full = paxPath || longName || (prefix ? prefix + '/' + name : name);
    longName = null;
    paxPath = null;
    files.push({ name: full, data: Buffer.from(data) });
  }
  return files;
}

// Return Map guid -> {pathname, asset:Buffer|null}
function readPackage(packagePath) {
  const stat = fs.statSync(packagePath);
  if (stat.size > MAX_PACKAGE_BYTES) {
    throw new UnityPackageError('ファイルが大きすぎます');
  }
  let tar;
  try {
    tar = zlib.gunzipSync(fs.readFileSync(packagePath));
  } catch (e) {
    throw new UnityPackageError('unitypackageとして展開できませんでした: ' + e.message);
  }
  const entries = new Map();
  for (const file of parseTar(tar)) {
    const parts = file.name.split('/').filter(Boolean);
    if (parts.length !== 2) continue;
    const [guid, kind] = parts;
    let entry = entries.get(guid);
    if (!entry) { entry = { pathname: null, asset: null }; entries.set(guid, entry); }
    if (kind === 'pathname') {
      entry.pathname = file.data.toString('utf8').trim().split(/\r?\n/)[0];
    } else if (kind === 'asset') {
      entry.asset = file.data;
    }
  }
  for (const [guid, entry] of entries) {
    if (!entry.pathname) entries.delete(guid);
  }
  if (!entries.size) {
    throw new UnityPackageError('中身が見つかりませんでした。unitypackage形式か確認してください');
  }
  return entries;
}

// ---- Unity YAML scans (ported from the Python prototype) ---------
function gameObjectNames(text) {
  const names = new Map();
  const re = /^--- !u!1 &(\d+)\nGameObject:[\s\S]*?^\s*m_Name:\s*([^\n]+)$/gm;
  let m;
  while ((m = re.exec(text))) names.set(m[1], m[2].trim());
  return names;
}

function scanMaterials(entries, guidToPath) {
  const materials = [];
  for (const [guid, e] of entries) {
    if (extOf(e.pathname) !== '.mat') continue;
    const text = (e.asset || Buffer.alloc(0)).toString('utf8');
    const m = text.match(/_MainTex:\s*\n\s*m_Texture:\s*\{fileID:\s*\d+,\s*guid:\s*([0-9a-f]+)/);
    materials.push({
      guid,
      material: e.pathname,
      mainTexture: m ? (guidToPath.get(m[1]) || null) : null,
    });
  }
  return materials;
}

const TOON_FLOATS = {
  _UseShadow: 'useShadow', _ShadowBorder: 'shadowBorder',
  _ShadowBlur: 'shadowBlur', _ShadowStrength: 'shadowStrength',
  _Shadow2ndBorder: 'shadow2ndBorder', _Shadow2ndBlur: 'shadow2ndBlur',
  _UseRim: 'useRim', _RimBorder: 'rimBorder', _RimBlur: 'rimBlur',
  _UseOutline: 'useOutline', _OutlineWidth: 'outlineWidth',
  _UseMatCap: 'useMatCap', _Cutoff: 'cutoff',
  _LightMinLimit: 'lightMinLimit', _LightMaxLimit: 'lightMaxLimit',
};
const TOON_COLORS = {
  _Color: 'mainColor', _ShadowColor: 'shadowColor',
  _Shadow2ndColor: 'shadow2ndColor', _RimColor: 'rimColor',
  _OutlineColor: 'outlineColor', _MatCapColor: 'matCapColor',
  _1st_ShadeColor: 'shadowColor',
};
function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// lilToon-ish values from .mat files, keyed by material stem.
// Android/Quest variants duplicate the PC materials without the
// toon values, so they are skipped. Only property names are
// referenced; the look itself is re-implemented in generic-toon.js.
function scanToonMaterials(entries) {
  const found = {};
  for (const e of entries.values()) {
    if (extOf(e.pathname) !== '.mat') continue;
    const stem = stemOf(e.pathname);
    if (/(_android|_quest)$/i.test(stem)) continue;
    const text = (e.asset || Buffer.alloc(0)).toString('utf8');
    const values = {};
    for (const [name, key] of Object.entries(TOON_FLOATS)) {
      const m = text.match(new RegExp('^\\s+- ' + escapeRegExp(name) + ':\\s*([-\\d.]+)\\s*$', 'm'));
      if (m) values[key] = parseFloat(m[1]);
    }
    for (const [name, key] of Object.entries(TOON_COLORS)) {
      if (key in values) continue;
      const m = text.match(new RegExp(
        '^\\s+- ' + escapeRegExp(name) + ':\\s*\\{r:\\s*([-\\d.]+),\\s*g:\\s*([-\\d.]+),\\s*b:\\s*([-\\d.]+)', 'm'));
      if (m) values[key] = [1, 2, 3].map((i) => Math.round(parseFloat(m[i]) * 10000) / 10000);
    }
    if (['useShadow', 'shadowColor', 'useRim', 'rimColor'].some((k) => k in values)) {
      if (!('useShadow' in values)) values.useShadow = 1;
      if (!('useRim' in values)) values.useRim = 0;
      found[stem] = values;
    }
  }
  return found;
}

// Prefab renderer GameObject name -> .mat GUIDs. The FBX material
// names often carry no hint (YUI: mesh 'Stocking' with material
// 'Material.005'), but the prefab knows Stocking uses
// Customization.mat.
function scanPrefabMeshMaterials(entries) {
  const found = new Map();
  for (const e of entries.values()) {
    const ext = extOf(e.pathname);
    if (ext !== '.prefab' && ext !== '.unity') continue;
    const text = (e.asset || Buffer.alloc(0)).toString('utf8');
    const goNames = gameObjectNames(text);
    for (const block of text.split(/^--- !u!/m)) {
      if (!block.includes('MeshRenderer:')) continue;
      const go = block.match(/m_GameObject:\s*\{fileID:\s*(\d+)/);
      if (!go || !goNames.has(go[1])) continue;
      let mats = [];
      if (block.includes('m_Materials:')) {
        const section = block.split('m_Materials:')[1].split(/^\s*m_\w+:/m)[0];
        mats = [...section.matchAll(/guid:\s*([0-9a-f]+)/g)].map((m) => m[1]);
      }
      const name = goNames.get(go[1]);
      if (mats.length && !found.has(name)) found.set(name, mats);
    }
  }
  return found;
}

function scanPhysBones(entries) {
  const found = [];
  for (const e of entries.values()) {
    const ext = extOf(e.pathname);
    if (ext !== '.prefab' && ext !== '.unity') continue;
    const text = (e.asset || Buffer.alloc(0)).toString('utf8');
    const goNames = gameObjectNames(text);
    const transformGo = new Map();
    const tre = /^--- !u!(?:4|224) &(\d+)\n(?:Rect)?Transform:[\s\S]*?^\s*m_GameObject:\s*\{fileID:\s*(\d+)/gm;
    let tm;
    while ((tm = tre.exec(text))) transformGo.set(tm[1], tm[2]);
    for (const block of text.split(/^--- !u!/m)) {
      if (!block.includes('rootTransform:') || !/^\s*pull:/m.test(block)) continue;
      const fields = {};
      for (const key of ['pull', 'spring', 'stiffness', 'gravity', 'gravityFalloff', 'immobile', 'radius']) {
        const m = block.match(new RegExp('^\\s*' + key + ':\\s*([-\\d.]+)', 'm'));
        if (m) fields[key] = parseFloat(m[1]);
      }
      const root = block.match(/rootTransform:\s*\{fileID:\s*(\d+)/);
      const rootId = root ? root[1] : null;
      let rootName = null;
      if (!rootId || rootId === '0') {
        const own = block.match(/m_GameObject:\s*\{fileID:\s*(\d+)/);
        if (own) rootName = goNames.get(own[1]) || null;
      } else {
        rootName = goNames.get(transformGo.get(rootId)) || null;
      }
      found.push({ file: e.pathname, rootFileID: rootId, rootName, fields });
    }
  }
  return found;
}

// Texture file names an FBX references, from its string table.
function scanFbxTextureRefs(modelBytes) {
  const refs = [];
  const text = (modelBytes || Buffer.alloc(0)).toString('latin1');
  for (const m of text.matchAll(/[\x20-\x7e]{4,}/g)) {
    for (const name of m[0].matchAll(/[^\\/:*?"<>|]+\.(?:png|jpe?g|tga|bmp)/gi)) {
      if (!refs.includes(name[0])) refs.push(name[0]);
    }
  }
  return refs;
}

// SequenceMatcher.ratio() stand-in: longest-common-subsequence
// based similarity is enough for the token scoring below.
function similarity(a, b) {
  if (!a.length || !b.length) return 0;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return (2 * dp[b.length]) / (a.length + b.length);
}

// Best package texture for a referenced name, or null. Scored on
// shared name tokens (the trailing _LIGHT/_Mask suffix counts
// most, it distinguishes variants) plus overall similarity.
function matchTextureRef(refName, textureNames) {
  const tokens = (name) => stemOf(name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const refTokens = tokens(refName);
  let best = null;
  let bestScore = 0;
  for (const name of textureNames) {
    if (extOf(name) !== extOf(refName)) continue;
    const candTokens = tokens(name);
    const shared = refTokens.filter((t) => candTokens.includes(t)).length;
    let score = shared;
    if (refTokens.length && candTokens.length
        && refTokens[refTokens.length - 1] === candTokens[candTokens.length - 1]) score += 2;
    score += similarity(stemOf(refName).toLowerCase(), stemOf(name).toLowerCase());
    if (score > bestScore) { best = name; bestScore = score; }
  }
  return bestScore >= 2.0 ? best : null;
}

// ---- conversion --------------------------------------------------
function pickModel(entries) {
  const models = [...entries.values()]
    .filter((e) => MODEL_EXTS.has(extOf(e.pathname)) && e.asset && e.asset.length)
    // Android/Quest variants duplicate the PC avatar at lower
    // quality; only fall back to them when nothing else exists.
    .sort((a, b) => b.asset.length - a.asset.length);
  if (!models.length) {
    throw new UnityPackageError('人型モデル（FBX等）が入っていませんでした');
  }
  const pc = models.filter((e) => !/(_android|_quest|android|quest)/i.test(baseOf(e.pathname)));
  const candidates = pc.length ? pc : models;
  const model = candidates[0];
  // A second, similarly large model with a different name is
  // probably another avatar bundled in the same package; picking
  // silently would show the wrong character.
  const rival = candidates.find((e) => e !== model
    && stemOf(e.pathname).toLowerCase() !== stemOf(model.pathname).toLowerCase()
    && e.asset.length >= model.asset.length * 0.8);
  if (rival) {
    throw new UnityPackageError(
      'モデルが複数入っていて特定できませんでした（'
      + baseOf(model.pathname) + ' / ' + baseOf(rival.pathname) + '）');
  }
  return model;
}

// Convert packagePath into outDir. Returns
// {modelPath, modelName, report}. Throws UnityPackageError with a
// user-facing Japanese message on failure.
function convertUnityPackage(packagePath, outDir) {
  const entries = readPackage(packagePath);
  const guidToPath = new Map([...entries].map(([g, e]) => [g, e.pathname]));
  const model = pickModel(entries);
  const modelName = safeName(baseOf(model.pathname));
  const modelStem = stemOf(modelName);
  const textures = [...entries.values()]
    .filter((e) => TEXTURE_EXTS.has(extOf(e.pathname)) && e.asset);

  fs.mkdirSync(outDir, { recursive: true });
  const fbmDir = path.join(outDir, modelStem + '.fbm');
  const texDir = path.join(outDir, 'tex');
  fs.mkdirSync(fbmDir, { recursive: true });
  fs.mkdirSync(texDir, { recursive: true });
  const place = (name, data) => {
    const safe = safeName(name);
    fs.writeFileSync(path.join(fbmDir, safe), data);
    fs.writeFileSync(path.join(texDir, safe), data);
    return safe;
  };

  fs.writeFileSync(path.join(outDir, modelName), model.asset);
  const placed = [];
  for (const tex of textures) placed.push(place(baseOf(tex.pathname), tex.asset));

  // Unity .mat colour does not survive into the FBX, but Dear VRM
  // guesses textures by material/mesh name under tex/. Place each
  // .mat main texture also under the material's own name.
  const materials = scanMaterials(entries, guidToPath);
  const texByPath = new Map(textures.map((t) => [t.pathname, t]));
  const materialMap = {};
  for (const mat of materials) {
    if (!mat.mainTexture) continue;
    const stem = stemOf(mat.material);
    if (/(_android|_quest)$/i.test(stem)) continue;
    const src = texByPath.get(mat.mainTexture);
    if (!src) continue;
    const name = place(stem + extOf(mat.mainTexture), src.asset);
    materialMap[stem] = 'tex/' + name;
  }
  // Prefab renderer assignments: place each mesh's .mat main
  // texture under the mesh name too (Stocking -> tex/Stocking.png).
  // Skip names colliding with an existing texture/material stem
  // (Windows file names are case-insensitive).
  const takenStems = new Set(placed.map((n) => stemOf(n).toLowerCase()));
  for (const stem of Object.keys(materialMap)) takenStems.add(stem.toLowerCase());
  const matTexByGuid = new Map(materials.map((m) => [m.guid, m.mainTexture]));
  const prefabMeshes = scanPrefabMeshMaterials(entries);
  const meshMap = {};
  for (const [meshName, guids] of prefabMeshes) {
    if (!/^[\w .()-]+$/.test(meshName)) continue;
    if (takenStems.has(meshName.toLowerCase())) continue;
    const texPath = guids.map((g) => matTexByGuid.get(g)).find(Boolean);
    const src = texPath ? texByPath.get(texPath) : null;
    if (!src) continue;
    const name = place(meshName + extOf(texPath), src.asset);
    meshMap[meshName] = 'tex/' + name;
    takenStems.add(meshName.toLowerCase());
  }
  // FBX texture references whose file is not in the package under
  // that name (YUI: Customization_LIGHT.png vs shipped
  // Costume_LIGHT.png).
  const refMap = {};
  if (extOf(modelName) === '.fbx') {
    const placedLower = new Set(placed.map((n) => n.toLowerCase()));
    const originalNames = textures.map((t) => baseOf(t.pathname));
    const texByName = new Map(textures.map((t) => [baseOf(t.pathname), t]));
    for (const ref of scanFbxTextureRefs(model.asset)) {
      if (placedLower.has(ref.toLowerCase())) continue;
      const match = matchTextureRef(ref, originalNames);
      if (!match) continue;
      place(ref, texByName.get(match).asset);
      refMap[ref] = match;
      placedLower.add(ref.toLowerCase());
    }
  }
  // lilToon values for the toon display.
  const toonMaterials = scanToonMaterials(entries);
  const guidToStem = new Map();
  for (const [guid, e] of entries) {
    if (extOf(e.pathname) === '.mat') guidToStem.set(guid, stemOf(e.pathname));
  }
  const toonMeshes = {};
  for (const [meshName, guids] of prefabMeshes) {
    const stem = guids.map((g) => guidToStem.get(g)).find((s) => s && toonMaterials[s]);
    if (stem) toonMeshes[meshName] = stem;
  }
  if (Object.keys(toonMaterials).length) {
    fs.writeFileSync(path.join(outDir, 'dear-vrm-toon.json'),
      JSON.stringify({ version: 1, materials: toonMaterials, meshes: toonMeshes }, null, 2),
      'utf8');
  }
  fs.writeFileSync(path.join(outDir, 'dear-vrm-materials.json'),
    JSON.stringify({ materials: materialMap, meshes: meshMap, fbxTextureRefs: refMap }, null, 2),
    'utf8');
  const inventory = {};
  for (const e of entries.values()) {
    const ext = extOf(e.pathname) || '(none)';
    (inventory[ext] = inventory[ext] || []).push(e.pathname);
  }
  for (const ext of Object.keys(inventory)) inventory[ext].sort();
  const report = {
    package: packagePath,
    model: modelName,
    modelBytes: model.asset.length,
    texturesPlaced: [...placed].sort(),
    materialTextureMap: materialMap,
    meshTextureMap: meshMap,
    fbxTextureRefMap: refMap,
    inventory,
    materials,
    physBones: scanPhysBones(entries),
    toonMaterials: Object.keys(toonMaterials).sort(),
  };
  fs.writeFileSync(path.join(outDir, 'conversion-report.json'),
    JSON.stringify(report, null, 2), 'utf8');
  return { modelPath: path.join(outDir, modelName), modelName, report };
}

// Cache-aware entry point: convert into
// <cacheRoot>/<sha256 of package>/ and reuse on later starts.
// Returns {modelPath, converted:boolean, report?}.
function resolveUnityPackage(packagePath, cacheRoot, log) {
  const data = fs.readFileSync(packagePath);
  const hash = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);
  const outDir = path.join(cacheRoot, hash);
  const marker = path.join(outDir, 'conversion-report.json');
  if (fs.existsSync(marker)) {
    try {
      const report = JSON.parse(fs.readFileSync(marker, 'utf8'));
      const modelPath = path.join(outDir, report.model);
      if (report.model && fs.existsSync(modelPath)) {
        return { modelPath, converted: false, report };
      }
    } catch { /* fall through and reconvert */ }
  }
  // Convert beside the final folder, then rename, so an
  // interrupted conversion never leaves a half-written cache.
  const tmpDir = outDir + '.tmp-' + process.pid;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  try {
    const result = convertUnityPackage(packagePath, tmpDir);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, outDir);
    const modelPath = path.join(outDir, result.modelName);
    if (log) {
      log('unitypackage converted model=' + result.modelName
        + ' textures=' + result.report.texturesPlaced.length
        + ' physBones=' + result.report.physBones.length
        + ' toon=' + result.report.toonMaterials.length
        + ' cache=' + outDir);
    }
    return { modelPath, converted: true, report: result.report };
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
}

module.exports = {
  UnityPackageError,
  parseTar,
  readPackage,
  pickModel,
  convertUnityPackage,
  resolveUnityPackage,
  scanToonMaterials,
  scanPrefabMeshMaterials,
  matchTextureRef,
};
