// PMX (MMD) model loading with Bullet physics for v2.0.
//
// Uses @takahirox/three-mmd (r171 MMD addons restored, targets
// three ~0.186) for PMX parsing/toon materials and MMDPhysics
// (Ammo/Bullet WASM bundled with the package) for hair/skirt
// rigid bodies. The mesh is wrapped in the generic humanoid
// adapter so existing motions drive it; physics runs after the
// adapter transfers the pose onto the real bones, so dynamic
// bones (hair, skirt) are overwritten by the simulation while
// kinematic bones follow the motion.
//
// Physics is best-effort: if Ammo fails to initialize (e.g. the
// WASM cannot be fetched under file://), the model still loads
// and animates without sway, and the failure is logged. That
// keeps a physics problem from breaking model loading.
//
// PMX units are ~0.08m; the scene is scaled to metres to match
// VRM models and the motion hips translation.
import * as THREE from 'three';
import { MMDLoader } from '@takahirox/three-mmd/loaders/MMDLoader.js';
import { MMDPhysics } from '@takahirox/three-mmd/animation/MMDPhysics.js';
import { GrantSolver } from '@takahirox/three-mmd/animation/GrantSolver.js';
import { createGenericHumanoid } from './generic-model.js';
import { mapBoneName } from './humanoid-bones.js';
import { createMorphExpressionManager, initAmmo } from './pmx-morphs.js';
export { isPmxUrl, PMX_MORPH_MAP, createMorphExpressionManager } from './pmx-morphs.js';

export const PMX_SCALE = 0.08;

// MMDLoader builds MMDToonMaterial, a NodeMaterial for the
// WebGPU/TSL renderer. This app renders with the classic
// WebGLRenderer, which cannot compile node materials (it dies in
// WebGLPrograms with "reading 'replace'" every frame and nothing
// draws). Convert each material to MeshPhongMaterial, keeping the
// map/color/specular/ambient the loader resolved. Sphere/toon
// ramps are dropped for now; the model still shades and textures.
function toWebGLMaterial(mat) {
  if (!mat || !mat.isMMDToonMaterial) return mat;
  const phong = new THREE.MeshPhongMaterial({
    color: mat.color ? mat.color.clone() : 0xffffff,
    map: mat.map || null,
    alphaMap: mat.alphaMap || null,
    specular: mat.specular ? mat.specular.clone() : 0x111111,
    shininess: mat.shininess ?? 30,
    emissive: mat.ambient ? mat.ambient.clone() : 0x000000,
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

export async function loadPmxModel(url, { log = () => {} } = {}) {
  const mesh = await new MMDLoader().loadAsync(url);
  mesh.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    o.material = Array.isArray(o.material)
      ? o.material.map(toWebGLMaterial)
      : toWebGLMaterial(o.material);
  });
  const scene = new THREE.Group();
  scene.add(mesh);
  // Do not scale yet: MMDPhysics' constructor seeds each rigid
  // body from bone.getWorldPosition(), while the rigid-body
  // parameters (offsets, shapes) are in raw PMX units. Seeding
  // under the 0.08 scene scale puts every dynamic body near the
  // origin, and the first physics step then writes those
  // positions back onto the bones, collapsing hair/skirt (and
  // any other dynamic part) into a lump at one point. Its
  // update() does handle a scaled parent by detaching the mesh,
  // so scale only after construction + warmup below.
  const model = createGenericHumanoid(scene, url.split('/').pop(), { unitScale: PMX_SCALE });
  model.expressionManager = createMorphExpressionManager(mesh);
  model.meta = { ...model.meta, pmx: true };

  let physics = null;
  try {
    await initAmmo();
    const mmd = mesh.geometry.userData.MMD || {};
    if (mmd.rigidBodies?.length) {
      // Dynamic bodies (type > 0) write their simulated transform
      // back onto their bone. On humanoid-chain bones (arms, legs,
      // twist/grant bones) that fights the motion transfer: arms
      // end up twisted/horizontal and some models collapse into a
      // lump. Keep physics for sway parts (hair, skirt, accessories)
      // and kinematic colliders (type 0, bone-driven) everywhere.
      const bones = mesh.skeleton?.bones || [];
      // Exact names only: a prefix match also catches decorations
      // such as 腰飾り (waist ornament), whose rigid body anchors
      // the front sash chain; excluding it dropped the sash.
      const isHumanoidChain = (name) => !!name && (
        !!mapBoneName(name) || /[捩]|P$|親$/.test(name)
        || /^(センター|グルーブ|腰|下半身|上半身2?|上半身２|首|頭|肩|肩甲骨|腕|ひじ|手首|足|ひざ|足首)$/
          .test(name.replace(/^[左右]/, ''))
      );
      const kept = [];
      const indexMap = new Map();
      mmd.rigidBodies.forEach((body, i) => {
        const boneName = body.boneIndex >= 0 ? bones[body.boneIndex]?.name : null;
        if (body.type > 0 && isHumanoidChain(boneName)) return;
        indexMap.set(i, kept.length);
        kept.push(body);
      });
      const constraints = (mmd.constraints || [])
        .filter((c) => indexMap.has(c.rigidBodyIndex1) && indexMap.has(c.rigidBodyIndex2))
        .map((c) => ({
          ...c,
          rigidBodyIndex1: indexMap.get(c.rigidBodyIndex1),
          rigidBodyIndex2: indexMap.get(c.rigidBodyIndex2),
        }));
      log(`pmx physics bodies kept=${kept.length}/${mmd.rigidBodies.length} constraints=${constraints.length}`);
      physics = new MMDPhysics(mesh, kept, constraints);
      // Settle hair/skirt at rest so they do not swing on startup.
      for (let i = 0; i < 60; i++) physics.update(1 / 60);
      log(`pmx physics on rigidBodies=${mmd.rigidBodies.length} constraints=${(mmd.constraints || []).length}`);
    } else {
      log('pmx physics skipped: no rigid bodies');
    }
  } catch (e) {
    physics = null;
    log('pmx physics unavailable, continuing without sway: ' + (e && e.message));
  }
  model.physics = physics;

  // Now that physics is seeded in PMX units, scale to metres.
  // The generic adapter reads scene.scale at update time for the
  // hips translation, and rest-offset quaternions are unaffected
  // by a uniform scale.
  scene.scale.setScalar(PMX_SCALE);
  scene.updateMatrixWorld(true);

  // Grant (append) bones: decorations such as shoulder armour and
  // the front sash follow another bone's rotation at a ratio.
  // Without applying grants they stay at rest while their source
  // moves, which stretches the decoration across the body.
  // GrantSolver expects the target's authored pose each frame, so
  // restore grant targets to rest before applying. Grants flagged
  // 0x1000 read a physics-driven source and apply after the step.
  const mmdData = mesh.geometry.userData.MMD || {};
  const grants = mmdData.grants || [];
  let grantSolver = null;
  const grantRest = new Map();
  if (grants.length) {
    try {
      grantSolver = new GrantSolver(mesh, grants);
      for (const g of grants) {
        const bone = mesh.skeleton.bones[g.index];
        if (bone && !grantRest.has(g.index)) {
          grantRest.set(g.index, {
            position: bone.position.clone(),
            quaternion: bone.quaternion.clone(),
          });
        }
      }
      log(`pmx grants=${grants.length}`);
    } catch (e) {
      grantSolver = null;
      log('pmx grants unavailable: ' + (e && e.message));
    }
  }
  const isAfterPhysicsGrant = (g) =>
    ((mmdData.bones?.[g.index]?.flag ?? 0) & 0x1000) !== 0;

  const baseUpdate = model.update;
  model.update = (delta) => {
    baseUpdate(delta);
    if (grantSolver) {
      for (const [index, rest] of grantRest) {
        const bone = mesh.skeleton.bones[index];
        bone.position.copy(rest.position);
        bone.quaternion.copy(rest.quaternion);
      }
      try {
        for (const g of grants) {
          if (!isAfterPhysicsGrant(g)) grantSolver.updateOne(g, false);
        }
        mesh.updateMatrixWorld(true);
      } catch (e) {
        log('pmx grant failed, disabling: ' + (e && e.message));
        grantSolver = null;
      }
    }
    if (physics && delta > 0) {
      try {
        grantSolver?.captureBeforePhysics();
        physics.update(Math.min(delta, 1 / 20));
      } catch (e) {
        log('pmx physics step failed, disabling: ' + (e && e.message));
        physics = null;
        model.physics = null;
      }
    }
    if (grantSolver) {
      try {
        for (const g of grants) {
          if (isAfterPhysicsGrant(g)) grantSolver.updateOne(g, true);
        }
        mesh.updateMatrixWorld(true);
      } catch (e) {
        log('pmx grant failed, disabling: ' + (e && e.message));
        grantSolver = null;
      }
    }
  };
  return model;
}
