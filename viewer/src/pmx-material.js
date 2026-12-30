// PMX material conversion for the WebGL renderer.
// Kept separate from pmx-model.js so it can be unit-tested in
// Node (pmx-model.js imports @takahirox/three-mmd subpaths that
// only resolve through the renderer's importmap).
import * as THREE from 'three';

// MMDLoader builds MMDToonMaterial, a NodeMaterial for the
// WebGPU/TSL renderer. This app renders with the classic
// WebGLRenderer, which cannot compile node materials (it dies in
// WebGLPrograms with "reading 'replace'" every frame and nothing
// draws). Convert each material to MeshPhongMaterial, keeping the
// map/color/specular the loader resolved. Sphere/toon ramps are
// dropped for now; the model still shades and textures.
//
// Colour handling matters here or PMX models look washed out:
// - MMDLoader leaves map.colorSpace unset (NoColorSpace), so the
//   renderer treats sRGB texture bytes as linear and the sRGB
//   output encode brightens every midtone. Tag the map as sRGB,
//   like GLTFLoader does. (alphaMap stays linear: it is data.)
// - PMX ambient (typically ~0.5 grey) is an ambient-light term
//   multiplied by diffuse*texture in MMD, not an emissive glow.
//   Copying it into emissive adds flat grey over dark texels.
//   Drop it; the scene AmbientLight provides the fill.
// - The scene lights (directional 2.2 + ambient 0.55, both scaled
//   by the brightness setting) are tuned for VRM MToon, which
//   clamps its lit colour. Phong sums both lights, so an unscaled
//   white diffuse clips to white on front-facing texels. Scale
//   the diffuse down to compensate.
export function toWebGLMaterial(mat) {
  if (!mat || !mat.isMMDToonMaterial) return mat;
  if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
  const color = mat.color ? mat.color.clone() : new THREE.Color(0xffffff);
  color.multiplyScalar(0.55);
  const phong = new THREE.MeshPhongMaterial({
    color,
    map: mat.map || null,
    alphaMap: mat.alphaMap || null,
    specular: mat.specular ? mat.specular.clone() : 0x111111,
    shininess: mat.shininess ?? 30,
    emissive: 0x000000,
    transparent: !!mat.transparent,
    opacity: mat.opacity ?? 1,
    alphaTest: mat.alphaTest ?? 0,
    side: mat.side ?? THREE.FrontSide,
    depthWrite: mat.depthWrite !== false,
  });
  phong.name = mat.name || '';
  // Texture alpha detection finishes async and flips transparent
  // on the original material; mirror it onto the converted one.
  if (phong.map && !phong.transparent && Array.isArray(phong.map.readyCallbacks)) {
    phong.map.readyCallbacks.push((texture) => {
      if (texture.transparent) { phong.transparent = true; phong.needsUpdate = true; }
    });
  }
  return phong;
}

