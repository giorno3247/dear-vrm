// Texture loading for FBX models.
//
// Blender FBX exports reference textures as external files unless
// "embed textures" was on: re_ikamusume_shape.fbx pointed at
// 09_png_003.png etc. beside the model, but the PNGs were neither
// embedded nor copied there, so every image load failed. A failed
// map stays on the material with no image, and WebGL samples it
// as black, so the whole model rendered pitch black even though
// its diffuse colours were fine. Two defences:
//
// - Try the usual sibling folders (tex/, textures/) when the
//   referenced path does not load, like the Maya 'sourceimages'
//   rewrite in renderer.js already does for Renderpeople models.
// - After all loads settle, prune maps that never got an image
//   so the material falls back to its diffuse colour (scaled for
//   the MToon-tuned scene lights, as in pmx-material.js) instead
//   of black. The caller logs/notifies which files were missing.
import * as THREE from 'three';

// Candidate URLs for one referenced texture, in order. Embedded
// (blob:/data:) and remote textures are tried as-is only.
export function textureCandidateUrls(url) {
  if (/^(blob:|data:|https?:)/i.test(url)) return [url];
  const clean = url.replace(/\\/g, '/');
  const base = clean.split('/').pop();
  const dir = clean.slice(0, clean.length - base.length);
  const candidates = [clean];
  for (const sub of ['tex/', 'textures/']) {
    if (!dir.endsWith(sub)) candidates.push(dir + sub + base);
  }
  return [...new Set(candidates)];
}

// A TextureLoader stand-in registered as a LoadingManager handler
// for image extensions, so FBXLoader uses it for every texture.
// Each attempt goes through ImageLoader with the same manager, so
// manager.onLoad still means "every texture settled": the retry
// starts inside the error callback, before ImageLoader ends the
// failed item, so the manager never completes early.
export function createFbxTextureLoader(manager) {
  const loader = new THREE.Loader(manager);
  loader.failedUrls = [];
  loader.load = (url, onLoad, onProgress, onError) => {
    const texture = new THREE.Texture();
    const full = loader.path ? loader.path + url : url;
    // Apply the manager's URL modifier (sourceimages -> tex/)
    // once up front; candidates derived from the resolved URL
    // pass through ImageLoader's own resolve unchanged.
    const candidates = textureCandidateUrls(manager.resolveURL(full));
    const attempt = (index) => {
      const imageLoader = new THREE.ImageLoader(manager);
      imageLoader.setCrossOrigin(loader.crossOrigin);
      imageLoader.load(candidates[index], (image) => {
        texture.image = image;
        texture.needsUpdate = true;
        onLoad?.(texture);
      }, onProgress, (event) => {
        if (index + 1 < candidates.length) {
          attempt(index + 1);
        } else {
          loader.failedUrls.push(candidates[0]);
          onError?.(event);
        }
      });
    };
    attempt(0);
    return texture;
  };
  return loader;
}

// Normalise FBX Phong materials for the MToon-tuned scene lights.
//
// Blender FBX exports of matte materials (Principled roughness 1,
// specular 0 -- nanachi export2.fbx) arrive as MeshPhongMaterial
// with specular 0xcccccc and shininess 0. A zero shininess makes
// the Blinn specular term angle-independent, so a strong white
// wash is added over every front-facing texel and the model looks
// blown out / colourless even though its textures loaded fine.
// Kill the specular only in that matte case; genuinely glossy
// materials (shininess >= 1) keep theirs. Phong also sums the
// directional + ambient lights that MToon clamps, so matte
// diffuse is scaled down too (same reasoning as pmx-material.js;
// 0.7 measured against the glb export of the same model).
//
// More Blender-export quirks from the same model:
// - Hair/eye materials whose image feeds only the Principled
//   Alpha socket (colour goes through nodes the FBX exporter
//   cannot follow) arrive with an alphaMap but no map, rendering
//   flat diffuse grey. The alpha image is the colour image, so
//   reuse it as the map.
// - The exporter also writes that same image as the transparent
//   texture, so FBXLoader sets alphaMap === map. three samples
//   alphaMap's GREEN channel as opacity, so the whole model
//   turns ghostly translucent (skin green ~0.72, helmet ~0.34)
//   and washes out against the desktop. Drop the alphaMap and
//   use the map's own alpha as a cutout instead.
// - Transparent materials (hair cards etc.) arrive FrontSide;
//   Blender had backface culling off (the glb export is
//   doubleSided), so single-sided cards show holes. Match it.
export function normalizeFbxMaterials(root) {
  const seen = new Set();
  let changed = 0;
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      let touched = false;
      if (mat.isMeshPhongMaterial && (mat.shininess ?? 0) < 1) {
        if (mat.specular) mat.specular.setRGB(0, 0, 0);
        mat.color?.multiplyScalar(0.7);
        touched = true;
      }
      // Some exports (YUI Material.001) carry a map but diffuse
      // black, which multiplies the texture to pitch black.
      if (mat.map && mat.color
          && Math.max(mat.color.r, mat.color.g, mat.color.b) < 0.02) {
        mat.color.setRGB(1, 1, 1);
        touched = true;
      }
      if (!mat.map && mat.alphaMap) {
        mat.map = mat.alphaMap;
        mat.map.colorSpace = THREE.SRGBColorSpace;
        touched = true;
      }
      if (mat.alphaMap && mat.alphaMap === mat.map) {
        mat.alphaMap = null;
        mat.alphaTest = Math.max(mat.alphaTest ?? 0, 0.5);
        if ((mat.opacity ?? 1) >= 1) mat.transparent = false;
        touched = true;
      }
      if ((mat.transparent || (mat.alphaTest ?? 0) > 0)
          && mat.side === THREE.FrontSide) {
        mat.side = THREE.DoubleSide;
        touched = true;
      }
      if (touched) {
        mat.needsUpdate = true;
        changed++;
      }
    }
  });
  return changed;
}

const MAP_SLOTS = [
  'map', 'alphaMap', 'emissiveMap', 'specularMap', 'normalMap',
  'bumpMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'lightMap',
  'displacementMap',
];

// Remove texture slots whose image never loaded (call only after
// the loading manager settled, when image-less means failed).
// Returns how many slots were pruned and which materials lost
// their colour map.
export function pruneUnloadedTextures(root) {
  let pruned = 0;
  const materials = [];
  const seen = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) continue;
      seen.add(mat);
      let lostMap = false;
      let lostAny = false;
      for (const slot of MAP_SLOTS) {
        const tex = mat[slot];
        if (tex && !tex.image) {
          mat[slot] = null;
          pruned++;
          lostAny = true;
          if (slot === 'map') lostMap = true;
        }
      }
      if (lostMap) {
        materials.push(mat.name || '(unnamed)');
        // Diffuse-only fallback under the MToon-tuned lights
        // (directional 2.2 + ambient 0.55, brightness-scaled):
        // an unscaled 0.8 grey clips to white, losing shading.
        mat.color?.multiplyScalar(0.55);
        mat.needsUpdate = true;
      } else if (lostAny) {
        mat.needsUpdate = true;
      }
    }
  });
  return { pruned, materials };
}

// A re-export can lose textures entirely instead of referencing
// missing files: Blender's FBX exporter only follows Principled
// BSDF node trees, so materials wired image -> Material Output
// (nanachi export2.blend) export with no texture references at
// all, diffuse 0.8 grey and default shininess. Nothing fails to
// load, so the missing-texture path above never fires and the
// model renders plain white with no notice. Detect that shape
// (several materials, none textured, most of them neutral light
// grey) and fall back to shaded grey instead of white; the
// caller logs/notifies. A single grey material stays untouched:
// that can be an intentional untextured model.
export function tameTexturelessFbxMaterials(root) {
  const mats = [];
  const seen = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    for (const mat of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (mat && !seen.has(mat)) { seen.add(mat); mats.push(mat); }
    }
  });
  const isGrey = (mat) => {
    const c = mat.color;
    if (!c) return false;
    const max = Math.max(c.r, c.g, c.b);
    const min = Math.min(c.r, c.g, c.b);
    return min > 0.6 && max - min < 0.03;
  };
  const textured = mats.some((m) => m.map || m.alphaMap || m.emissiveMap);
  const grey = mats.filter(isGrey);
  if (textured || mats.length < 3 || grey.length < mats.length * 0.75) {
    return { materials: [] };
  }
  for (const mat of grey) {
    // Same diffuse scaling as the missing-texture fallback, and
    // no specular: default shininess under these lights clips
    // 0.8 grey to featureless white.
    mat.color.multiplyScalar(0.55);
    if (mat.specular) mat.specular.setRGB(0, 0, 0);
    mat.needsUpdate = true;
  }
  return { materials: grey.map((m) => m.name || '(unnamed)') };
}

// VRChat avatar FBX files often carry no texture references at
// all: the colour lives in Unity .mat materials, which do not
// survive into the FBX (Felis.fbx materials Body/Hair/Cloth with
// no maps, textures Body_Base.png etc. beside the model). When a
// material has no map, guess texture file names from the material
// name under tex/ and textures/; the caller tries each candidate
// and keeps the first that loads. A wrong guess simply 404s.
export function guessedTextureUrls(materialName, modelUrl) {
  const raw = String(materialName || '').trim();
  if (!raw || /^material(\.\d+)?$/i.test(raw)) return [];
  const stems = new Set([raw]);
  // 'hair_1' -> 'hair', 'Body_Android' -> 'Body'
  stems.add(raw.replace(/_\d+$/, ''));
  stems.add(raw.replace(/_(android|quest|pc)$/i, ''));
  const dir = String(modelUrl || '').replace(/[^/]+$/, '');
  const urls = [];
  for (const stem of stems) {
    for (const suffix of ['', '_Base', '_base', '_Main', '_Color', '_Diffuse']) {
      for (const ext of ['.png', '.jpg']) {
        for (const sub of ['tex/', 'textures/', '']) {
          urls.push(dir + sub + stem + suffix + ext);
        }
      }
    }
  }
  return [...new Set(urls)];
}

// Try guessed textures for every untextured material. loadTexture
// is (url) => Promise<Texture|null>; injected so this stays
// testable without a DOM. Returns names of materials filled in.
export async function fillGuessedTextures(root, modelUrl, loadTexture) {
  const mats = [];
  const meshNames = new Map();
  const seen = new Set();
  root.traverse((o) => {
    if (!o.isMesh) return;
    for (const mat of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (!mat) continue;
      if (!seen.has(mat)) { seen.add(mat); mats.push(mat); }
      // Blender-default material names ('Material.005') carry no
      // hint, but the mesh name often does (YUI: mesh 'head' with
      // head.png, mesh 'body' with body.png).
      if (!meshNames.has(mat)) meshNames.set(mat, []);
      meshNames.get(mat).push(o.name);
    }
  });
  const filled = [];
  for (const mat of mats) {
    // A map whose image never loaded (called after the manager
    // settled) is as untextured as no map: YUI's Material.001
    // references Customization_LIGHT.png, which is not beside
    // the model, so it pruned to grey cuffs/collar. Guess for it
    // too instead of giving up.
    if (mat.map?.image) continue;
    const urls = [...new Set([
      ...guessedTextureUrls(mat.name, modelUrl),
      ...(meshNames.get(mat) || []).flatMap(
        (n) => guessedTextureUrls(String(n).replace(/\d+$/, ''), modelUrl)),
    ])];
    for (const url of urls) {
      const tex = await loadTexture(url);
      if (tex) {
        tex.colorSpace = THREE.SRGBColorSpace;
        mat.map = tex;
        // Diffuse grey would tint the texture; Unity .mat colour
        // is usually white over the main texture. Scale it for
        // the MToon-tuned lights like the matte path above, or
        // light textures clip to white.
        mat.color?.setRGB(0.7, 0.7, 0.7);
        // These materials come from Unity .mat files (lilToon),
        // but the FBX carries Blender's default Phong specular
        // (0xcccccc, shininess 36), which is not authored gloss:
        // under the scene lights the body/costume turned metallic
        // silver (YUI). Tame it to a hint of sheen.
        if (mat.isMeshPhongMaterial && mat.specular) {
          mat.specular.multiplyScalar(0.08);
        }
        mat.needsUpdate = true;
        filled.push(mat.name);
        break;
      }
    }
  }
  return filled;
}
