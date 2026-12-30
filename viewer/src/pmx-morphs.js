// PMX morph -> VRM expression mapping (see pmx-model.js).
// Standard MMD morph names -> VRM expression names the renderer
// drives (blink / aa for lip-sync / emotion presets).
export const PMX_MORPH_MAP = {
  blink: ['まばたき', '瞬き', 'blink'],
  aa: ['あ', 'aa'],
  ih: ['い', 'ih'],
  ou: ['う', 'ou'],
  ee: ['え', 'ee'],
  oh: ['お', 'oh'],
  happy: ['笑い', 'にこり', 'happy'],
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

// Thin expressionManager-compatible wrapper over PMX morphs.
export function createMorphExpressionManager(mesh) {
  const dict = mesh.morphTargetDictionary || {};
  const influences = mesh.morphTargetInfluences || [];
  const indexByExpression = {};
  for (const [expr, names] of Object.entries(PMX_MORPH_MAP)) {
    for (const name of names) {
      if (name in dict) { indexByExpression[expr] = dict[name]; break; }
    }
  }
  const values = {};
  return {
    getExpression(name) {
      return name in indexByExpression ? { expressionName: name } : null;
    },
    setValue(name, value) {
      values[name] = value;
      const i = indexByExpression[name];
      if (i !== undefined) influences[i] = value;
    },
    getValue(name) { return values[name] ?? 0; },
    update() {},
    _mapped: Object.keys(indexByExpression),
  };
}

