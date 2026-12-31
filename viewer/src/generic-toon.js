// Experimental lilToon-style display for converted VRChat avatars.
//
// The unitypackage converter writes dear-vrm-toon.json beside the
// model with the .mat values it found (shadow colour/border,
// rim colour/border, outline). This module re-implements the
// look approximately with three.js MeshToonMaterial: a colour
// gradient map gives the two-step shadow tinted by the authored
// shadow colour, and a fresnel term injected into the fragment
// shader adds the rim light. No lilToon code is used; only the
// parameter values travel.
//
// Off by default (settings genericToon): the toggle swaps
// materials in place and restores the originals when turned off,
// so VRM/PMX/glb display is untouched unless the user opts in
// and a sidecar exists beside the model.
import * as THREE from 'three';

function gradientTexture(values) {
  // 4-step ramp: deep shadow (2nd shade when authored), shadow,
  // mid, lit. Shadow colours multiply the texture in lilToon, so
  // they are used as-is (clamped) instead of a grey ramp.
  const shadow = values.shadowColor || [0.82, 0.8, 0.88];
  const shadow2 = values.shadow2ndColor;
  const strength = values.useShadow === 0
    ? 0 : Math.min(1, Math.max(0, values.shadowStrength ?? 1));
  const mix = (c, t) => c.map((v) => Math.min(1, Math.max(0,
    1 - (1 - v) * t)));
  const deep = shadow2 && shadow2.some((v) => v > 0)
    ? mix(shadow2, strength) : mix(shadow, strength);
  const mid = mix(shadow, strength * 0.45);
  const steps = [deep, mix(shadow, strength), mid, [1, 1, 1]];
  const data = new Uint8Array(steps.flatMap(
    (c) => [...c.map((v) => Math.round(v * 255)), 255]));
  const tex = new THREE.DataTexture(data, 4, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function toonMaterial(original, values) {
  const main = values.mainColor || [1, 1, 1];
  const mat = new THREE.MeshToonMaterial({
    map: original.map || null,
    // Scene lights are tuned for MToon (directional 2.2 +
    // ambient 0.55); a plain white diffuse clips, so scale down
    // like the FBX matte path does.
    color: new THREE.Color(main[0] * 0.72, main[1] * 0.72, main[2] * 0.72),
    gradientMap: gradientTexture(values),
    alphaMap: original.alphaMap || null,
    alphaTest: original.alphaTest || 0,
    transparent: !!original.transparent,
    opacity: original.opacity ?? 1,
    side: original.side,
    emissive: original.emissive?.clone() || new THREE.Color(0, 0, 0),
    emissiveMap: original.emissiveMap || null,
  });
  mat.name = original.name;
  if (values.useRim && values.rimColor) {
    const rim = values.rimColor;
    // lilToon rimBorder 0.4-0.75: higher = narrower rim.
    const power = 1.5 + (values.rimBorder ?? 0.5) * 3;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRimColor = {
        value: new THREE.Color(rim[0], rim[1], rim[2]),
      };
      shader.uniforms.uRimPower = { value: power };
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>',
          '#include <common>\nuniform vec3 uRimColor;\nuniform float uRimPower;')
        .replace('#include <opaque_fragment>', `
          {
            vec3 viewDir = normalize( vViewPosition );
            float fresnel = pow( 1.0 - saturate( dot( normal, viewDir ) ), uRimPower );
            outgoingLight += uRimColor * fresnel * 0.35;
          }
          #include <opaque_fragment>`);
    };
  }
  return mat;
}

// Build a toggle for one loaded model. sidecar is the parsed
// dear-vrm-toon.json ({materials: {stem: values}, meshes:
// {meshName: stem}}) or null. setEnabled(true) swaps in toon
// materials for meshes whose material or mesh name matches the
// sidecar; setEnabled(false) restores the originals.
export function createToonToggle(root, sidecar) {
  const materials = sidecar?.materials || {};
  const meshes = sidecar?.meshes || {};
  const swaps = [];
  if (root && Object.keys(materials).length) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      const original = o.material;
      const list = Array.isArray(original) ? original : [original];
      const replaced = list.map((mat) => {
        if (!mat) return mat;
        const stem = meshes[o.name]
          || (materials[mat.name] ? mat.name : null)
          || Object.keys(materials).find(
            (s) => s.toLowerCase() === String(mat.name).toLowerCase());
        return stem ? toonMaterial(mat, materials[stem]) : mat;
      });
      if (replaced.some((m, i) => m !== list[i])) {
        swaps.push({
          mesh: o,
          original,
          toon: Array.isArray(original) ? replaced : replaced[0],
        });
      }
    });
  }
  let enabled = false;
  return {
    count: swaps.length,
    setEnabled(on) {
      if (!!on === enabled) return swaps.length;
      enabled = !!on;
      for (const s of swaps) s.mesh.material = enabled ? s.toon : s.original;
      return swaps.length;
    },
  };
}
