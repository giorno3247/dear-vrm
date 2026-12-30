// Morph -> VRM expression mapping for generic models (PMX morphs,
// glTF/FBX shape keys). Standard MMD morph names and the English
// names Blender/VRM exports use (aa/ih/ou/ee/oh, blink, smile...)
// -> VRM expression names the renderer drives (blink / aa for
// lip-sync / emotion presets).
export const PMX_MORPH_MAP = {
  blink: ['まばたき', '瞬き', 'blink', 'blink.L', 'blink.R',
    'brink.L', 'brink.R', 'blinkLeft', 'blinkRight'],
  blinkLeft: ['blink.L', 'brink.L', 'blinkLeft'],
  blinkRight: ['blink.R', 'brink.R', 'blinkRight'],
  aa: ['あ', 'aa'],
  ih: ['い', 'ih'],
  ou: ['う', 'ou'],
  ee: ['え', 'ee'],
  oh: ['お', 'oh'],
  happy: ['笑い', 'にこり', 'happy', 'smile'],
  angry: ['怒り', 'angry'],
  sad: ['困る', '悲しい', 'sad'],
  surprised: ['驚き', 'surprised'],
  relaxed: ['なごみ', 'relaxed'],
};

export function isPmxUrl(url) {
  return /\.pmx($|[?#])/i.test(url || '');
}

let ammoPromise = null;
export function initAmmo() {
  if (globalThis.Ammo) return Promise.resolve(globalThis.Ammo);
  if (!ammoPromise) {
    ammoPromise = (async () => {
      const base = new URL(
        '../node_modules/@takahirox/three-mmd/dist/vendor/bullet/',
        import.meta.url,
      );
      // ammo.js is a classic script defining global Ammo factory.
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = new URL('ammo.js', base).href;
        s.onload = resolve;
        s.onerror = () => reject(new Error('ammo.js load failed'));
        document.head.appendChild(s);
      });
      const factory = globalThis.Ammo;
      if (typeof factory !== 'function') throw new Error('Ammo factory missing');
      globalThis.Ammo = await factory({
        locateFile: (path) => new URL(path, base).href,
      });
      return globalThis.Ammo;
    })();
    // Allow a retry on a later model load if init failed.
    ammoPromise.catch(() => { ammoPromise = null; });
  }
  return ammoPromise;
}

// Thin expressionManager-compatible wrapper over morph targets.
// Accepts one mesh (PMX: every morph lives on the single skinned
// mesh) or several (glTF: face parts split across meshes, each
// carrying its own aa/blink/... shape keys). Every matching target
// on every mesh is driven, except blink on a mesh that has both a
// combined 'blink' and per-eye 'blink.L/R': driving both would
// double-close the eyes, so the combined one wins per mesh.
export function createMorphExpressionManager(meshOrMeshes) {
  const meshes = (Array.isArray(meshOrMeshes)
    ? meshOrMeshes : [meshOrMeshes])
    .filter((m) => m?.morphTargetDictionary && m?.morphTargetInfluences);
  const targetsByExpression = {};
  for (const mesh of meshes) {
    const dict = mesh.morphTargetDictionary;
    for (const [expr, names] of Object.entries(PMX_MORPH_MAP)) {
      let present = names.filter((name) => name in dict);
      if (expr === 'blink' && present.some((n) => n === 'blink' || n === 'まばたき' || n === '瞬き')) {
        present = present.filter((n) => n === 'blink' || n === 'まばたき' || n === '瞬き');
      }
      for (const name of present) {
        (targetsByExpression[expr] ||= []).push({
          influences: mesh.morphTargetInfluences, index: dict[name],
        });
      }
    }
  }
  const values = {};
  return {
    getExpression(name) {
      return targetsByExpression[name]?.length
        ? { expressionName: name } : null;
    },
    setValue(name, value) {
      values[name] = value;
      for (const t of targetsByExpression[name] || []) {
        t.influences[t.index] = value;
      }
    },
    getValue(name) { return values[name] ?? 0; },
    update() {},
    _mapped: Object.keys(targetsByExpression),
  };
}
