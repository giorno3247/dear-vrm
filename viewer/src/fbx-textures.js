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
