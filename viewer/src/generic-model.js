// Generic humanoid model adapter for v2.0 (glTF / FBX / PMX).
//
// The renderer is written against the three-vrm VRM object:
//   vrm.scene, vrm.humanoid.getNormalizedBoneNode(name),
//   vrm.expressionManager, vrm.lookAt, vrm.springBoneManager,
//   vrm.meta.metaVersion, vrm.update(delta)
// Normalized bones rest at identity, and every motion loader
// (FBX retarget, VRMA, VMD) produces tracks for those normalized
// bones. A generic model has none of that, so this adapter builds
// the same shape:
//
// - A proxy normalized-bone hierarchy (identity rest pose) that
//   motion tracks and gaze code drive exactly like a VRM's.
// - update() transfers each proxy bone's world rotation onto the
//   model's real bone, preserving the real bone's rest orientation:
//     realWorld = proxyWorld * restOffset
//   where restOffset = proxyRestWorld^-1 * realRestWorld, captured
//   at load. With the proxy at rest this reproduces the model pose;
//   rotating a proxy bone rotates the real bone by the same world
//   delta. Hips translation transfers as a scaled offset.
// - expressionManager drives the model's morph targets / shape
//   keys by name (PMX morphs, glTF aa/blink/...; see pmx-morphs.js)
//   when present, else null. lookAt is null; springBoneManager is
//   a guessed sway retrofit for glTF/FBX (generic-sway.js) when
//   options.sway is set, else null (PMX has Bullet physics).
//
// Construction throws a user-facing Error when the model is not a
// recognizable humanoid (see humanoid-bones.js), so the caller can
// show it instead of a broken model.
import * as THREE from 'three';
import {
  HUMANOID_PARENT, detectHumanoid, humanoidErrorMessage,
} from './humanoid-bones.js';
import { createMorphExpressionManager } from './pmx-morphs.js';
import { createGenericSway } from './generic-sway.js';

// Wrap a generic model so it stands in Dear VRM's canonical frame:
// Y up, facing +Z, feet at y=0, hips over the origin, and roughly
// metre scale. Blender exports without "+Y up" arrive Z-up facing
// +X, and raw units can be anything (this rig spans ~11 units);
// the camera, fureai radii and hips tracks all assume metres.
// Up is measured hips->head, left is rightArm->leftArm, and
// front = left x up, so no axis convention is assumed. Scale is
// only corrected when the estimated height is clearly not metres,
// so a correctly authored 1.4m or 1.9m character keeps its size.
function normalizeGenericScene(scene, realBones) {
  scene.updateMatrixWorld(true);
  const pos = (name) => realBones[name].getWorldPosition(new THREE.Vector3());
  const hips = pos('hips');
  const up = pos('head').sub(hips);
  if (up.lengthSq() < 1e-8) return scene;
  up.normalize();
  const left = pos('leftUpperArm').sub(pos('rightUpperArm'));
  left.addScaledVector(up, -left.dot(up));
  if (left.lengthSq() < 1e-8) return scene;
  left.normalize();
  const front = new THREE.Vector3().crossVectors(left, up);
  // Basis columns are the model's left/up/front in world coords;
  // its transpose maps them onto +X/+Y/+Z.
  const basis = new THREE.Matrix4().makeBasis(left, up, front);
  const rotation = new THREE.Quaternion()
    .setFromRotationMatrix(basis).invert();
  const footY = Math.min(
    pos('leftFoot').sub(hips).dot(up),
    pos('rightFoot').sub(hips).dot(up),
    ...(realBones.leftToes
      ? [pos('leftToes').sub(hips).dot(up)] : []),
    ...(realBones.rightToes
      ? [pos('rightToes').sub(hips).dot(up)] : []),
  );
  const headY = pos('head').sub(hips).dot(up);
  const estimatedHeight = (headY - footY) * 1.12;
  const scale = (estimatedHeight > 2.5 || estimatedHeight < 0.5)
    ? 1.55 / estimatedHeight
    : 1;
  const wrapper = new THREE.Group();
  wrapper.name = 'genericModelNormalized';
  wrapper.quaternion.copy(rotation);
  wrapper.scale.setScalar(scale);
  wrapper.add(scene);
  // Place hips over the origin and the lower foot on y=0. A final
  // ground adjustment after the adapter poses the model straight
  // (below) handles bent/digitigrade rest poses.
  wrapper.updateMatrixWorld(true);
  const hipsWorld = pos('hips');
  const feetWorld = Math.min(
    pos('leftFoot').y, pos('rightFoot').y,
    ...(realBones.leftToes ? [pos('leftToes').y] : []),
    ...(realBones.rightToes ? [pos('rightToes').y] : []),
  );
  wrapper.position.set(-hipsWorld.x, -feetWorld, -hipsWorld.z);
  wrapper.updateMatrixWorld(true);
  return wrapper;
}

export function createGenericHumanoid(
  scene, fileLabel, { unitScale = 1, normalize = false, sway = false } = {},
) {
  const bonesByName = new Map();
  scene.traverse((o) => {
    if (o.isBone && !bonesByName.has(o.name)) bonesByName.set(o.name, o);
  });
  const detection = detectHumanoid([...bonesByName.keys()]);
  if (!detection.ok) {
    const err = new Error(humanoidErrorMessage(detection, fileLabel));
    err.detection = detection;
    // For debug.log: which bone names the file actually had, so an
    // unrecognized naming scheme can be added from the log alone.
    err.boneNames = [...bonesByName.keys()];
    throw err;
  }
  if (normalize) {
    const detected = {};
    for (const [humanoidName, sourceName] of Object.entries(detection.bones)) {
      detected[humanoidName] = bonesByName.get(sourceName);
    }
    scene = normalizeGenericScene(scene, detected);
    // World units are metres after normalization.
    unitScale = 1;
  }

  // Real bones keyed by humanoid name.
  const realBones = {};
  for (const [humanoidName, sourceName] of Object.entries(detection.bones)) {
    realBones[humanoidName] = bonesByName.get(sourceName);
  }

  // Proxy normalized hierarchy. Parent falls back to the nearest
  // present ancestor (e.g. neck hangs off chest when upperChest is
  // absent, arms off upperChest when shoulders are absent).
  const proxyRoot = new THREE.Object3D();
  proxyRoot.name = 'normalizedHumanoidProxy';
  const proxies = {};
  const present = new Set(Object.keys(realBones));
  const proxyParentName = (name) => {
    let p = HUMANOID_PARENT[name];
    while (p && !present.has(p)) p = HUMANOID_PARENT[p];
    return p;
  };
  // Create in parent-first order (HUMANOID_PARENT is declared so).
  // Proxy names are prefixed: AnimationMixer binds tracks by node
  // name search from the scene root, and a model whose real bones
  // are already named hips/spine/neck/head (Blender VRM-addon
  // normalized rigs exported to glTF) would otherwise capture the
  // hips/spine/neck/head tracks itself. update() then overwrote
  // those real bones from the untouched proxies every frame, so
  // the waist stayed fixed and the head never moved while limbs
  // (whose real names differ) animated normally. Every motion
  // loader names its tracks from node.name, so the prefix is safe.
  for (const name of Object.keys(HUMANOID_PARENT)) {
    if (!present.has(name)) continue;
    const node = new THREE.Object3D();
    node.name = 'normalized_' + name;
    const parentName = proxyParentName(name);
    (parentName ? proxies[parentName] : proxyRoot).add(node);
    proxies[name] = node;
  }
  // Any other mapped bones not in HUMANOID_PARENT hang off their
  // hand so their tracks still resolve to a node. (Fingers are in
  // HUMANOID_PARENT and chain properly; see humanoid-bones.js.)
  for (const name of present) {
    if (proxies[name]) continue;
    const node = new THREE.Object3D();
    node.name = 'normalized_' + name;
    const side = name.startsWith('left') ? 'leftHand' : 'rightHand';
    (proxies[side] || proxyRoot).add(node);
    proxies[name] = node;
  }

  // The proxy must live in the scene graph: AnimationMixer is rooted
  // at the scene and resolves tracks by node name, so a detached
  // proxy means no motion track ever finds its target.
  scene.add(proxyRoot);
  // Give the proxy an identity world transform: motion tracks carry
  // absolute metres from the ground origin and rotations in the
  // canonical frame, while the scene itself may be rotated/scaled
  // (normalized generic models, PMX 0.08 scale applied later reads
  // scene.scale in update()).
  scene.updateMatrixWorld(true);
  const inverse = new THREE.Matrix4().copy(scene.matrixWorld).invert();
  inverse.decompose(proxyRoot.position, proxyRoot.quaternion, proxyRoot.scale);
  proxyRoot.updateMatrixWorld(true);

  // Capture rest offsets with the model in its loaded pose.
  //
  // Motion tracks are authored against a T-pose normalized rig, but
  // many models rest in an A-pose (PMX arms angle ~45 degrees down).
  // Applying the normalized rotation on top of the A-pose rest
  // double-rotates the arms across the body. So per bone we measure
  // the rest direction toward its primary child and the T-pose
  // direction for that bone; restOffset rotates T-pose -> rest.
  // Update then applies D = proxyWorld * restOffset^-1 as the world
  // delta over the real rest orientation: a proxy pose equal to the
  // model's rest pose yields D = identity, and an arms-down idle
  // rotation lands the arm pointing down regardless of rest pose.
  scene.updateMatrixWorld(true);
  proxyRoot.updateMatrixWorld(true);
  // Limbs only: torso bones rest near-vertical in both rigs, and
  // compensating their slight rest lean just shifts the head.
  const TPOSE_DIR = {
    leftShoulder: [1, 0, 0], leftUpperArm: [1, 0, 0],
    leftLowerArm: [1, 0, 0], leftHand: [1, 0, 0],
    rightShoulder: [-1, 0, 0], rightUpperArm: [-1, 0, 0],
    rightLowerArm: [-1, 0, 0], rightHand: [-1, 0, 0],
    leftUpperLeg: [0, -1, 0], leftLowerLeg: [0, -1, 0],
    leftFoot: [0, 0, 1], leftToes: [0, 0, 1],
    rightUpperLeg: [0, -1, 0], rightLowerLeg: [0, -1, 0],
    rightFoot: [0, 0, 1], rightToes: [0, 0, 1],
  };
  const PRIMARY_CHILD = {
    hips: 'spine', spine: 'chest', chest: 'upperChest',
    upperChest: 'neck', neck: 'head',
    leftShoulder: 'leftUpperArm', leftUpperArm: 'leftLowerArm',
    leftLowerArm: 'leftHand', leftHand: 'leftMiddleProximal',
    rightShoulder: 'rightUpperArm', rightUpperArm: 'rightLowerArm',
    rightLowerArm: 'rightHand', rightHand: 'rightMiddleProximal',
    leftUpperLeg: 'leftLowerLeg', leftLowerLeg: 'leftFoot',
    leftFoot: 'leftToes',
    rightUpperLeg: 'rightLowerLeg', rightLowerLeg: 'rightFoot',
    rightFoot: 'rightToes',
  };
  // Fingers rest along the hand axis in T-pose; without this their
  // A-pose rest direction double-rotates like the arms did.
  for (const [side, dir] of [['left', [1, 0, 0]], ['right', [-1, 0, 0]]]) {
    const chains = [
      ['ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal'],
      ...['Index', 'Middle', 'Ring', 'Little'].map((f) => (
        [f + 'Proximal', f + 'Intermediate', f + 'Distal'])),
    ];
    for (const chain of chains) {
      chain.forEach((joint, i) => {
        TPOSE_DIR[side + joint] = dir;
        if (chain[i + 1]) PRIMARY_CHILD[side + joint] = side + chain[i + 1];
      });
    }
  }
  const restWorldQuats = {};
  const restOffsetInvs = {};
  for (const name of present) {
    restWorldQuats[name] = realBones[name].getWorldQuaternion(new THREE.Quaternion());
    restOffsetInvs[name] = new THREE.Quaternion();
    let childName = PRIMARY_CHILD[name];
    if (childName && !realBones[childName]) {
      // Fall back along the spine chain when optional bones are absent.
      childName = ['chest', 'upperChest', 'neck', 'head']
        .find((n) => realBones[n] && n !== name) || null;
      if (!['spine', 'chest', 'upperChest'].includes(name)) childName = null;
    }
    const tpose = TPOSE_DIR[name];
    if (!childName || !tpose || !realBones[childName]) continue;
    const from = realBones[name].getWorldPosition(new THREE.Vector3());
    const to = realBones[childName].getWorldPosition(new THREE.Vector3());
    const dir = to.sub(from);
    if (dir.lengthSq() < 1e-8) continue;
    dir.normalize();
    // Only compensate when the rest direction is meaningfully off
    // T-pose; near-T-pose rigs keep the plain transfer.
    const tposeVec = new THREE.Vector3().fromArray(tpose);
    if (dir.angleTo(tposeVec) < 0.05) continue;
    restOffsetInvs[name] = new THREE.Quaternion()
      .setFromUnitVectors(tposeVec, dir).invert();
  }
  // Unmapped bones between mapped ones (MMD twist/grant bones such
  // as 腕捩・肩P) must stay at rest: nothing drives them, and PMX
  // physics warmup can leave them rotated, which twists the arms.
  const mappedSet = new Set(Object.values(realBones));
  const intermediateRest = [];
  for (const real of mappedSet) {
    let p = real.parent;
    while (p && p.isBone && !mappedSet.has(p)) {
      if (!intermediateRest.some((e) => e.bone === p)) {
        intermediateRest.push({
          bone: p, quaternion: p.quaternion.clone(), position: p.position.clone(),
        });
      }
      p = p.parent;
    }
  }
  const hipsRestPosition = realBones.hips.position.clone();
  // MMD rigs hang 上半身 (spine) and 下半身 (hips) as siblings
  // under センター, unlike VRM where spine is a child of hips.
  // Hips translation (センター/グルーブ whole-body movement)
  // applied only to 下半身 leaves the upper body behind, so the
  // waist stretches diagonally whenever a dance motion shifts
  // the centre. When spine is not a descendant of hips, the same
  // translation must move the spine branch root too. (Rotation
  // stays separate: 上半身 carries its own VMD rotation.)
  const isDescendantOf = (bone, ancestor) => {
    for (let p = bone?.parent; p; p = p.parent) {
      if (p === ancestor) return true;
    }
    return false;
  };
  const spineBranch = (realBones.spine
    && !isDescendantOf(realBones.spine, realBones.hips))
    ? realBones.spine : null;
  const spineRestPosition = spineBranch?.position.clone();
  // Hips position tracks carry absolute metres (normalized-rig
  // convention: rest height ~0.9m), and VMD/VRMA loaders add the
  // normalized hips node's rest position to their offsets. So the
  // proxy hips must rest at the model's own hips height in metres,
  // not at the origin: reading track values from zero added
  // ~0.9m / sceneScale to the real hips bone, and on PMX (scale
  // 0.08) the lower body jumped ~11 units up through the torso,
  // hiding the upper body inside the skirt.
  const hipsRestWorld = realBones.hips.getWorldPosition(new THREE.Vector3());
  proxies.hips.position.copy(hipsRestWorld).multiplyScalar(unitScale);
  const proxyHipsRestPosition = proxies.hips.position.clone();

  let genericSway = null;
  const worldQ = new THREE.Quaternion();
  const parentWorldQ = new THREE.Quaternion();
  function update(delta) {
    for (const e of intermediateRest) {
      e.bone.quaternion.copy(e.quaternion);
      e.bone.position.copy(e.position);
    }
    proxyRoot.updateMatrixWorld(true);
    // Parent-first so each real bone's parent world rotation is
    // already final when converting world -> local.
    for (const name of Object.keys(HUMANOID_PARENT)) {
      const real = realBones[name];
      if (!real) continue;
      proxies[name].getWorldQuaternion(worldQ);
      worldQ.multiply(restOffsetInvs[name]).multiply(restWorldQuats[name]);
      if (real.parent) {
        real.parent.updateWorldMatrix(true, false);
        real.parent.getWorldQuaternion(parentWorldQ).invert();
        worldQ.premultiply(parentWorldQ);
      }
      real.quaternion.copy(worldQ);
      real.updateMatrixWorld(false);
    }
    // Hips translation: track value (absolute metres) minus the
    // model's rest hips height (metres) is the offset; convert back
    // to scene units and into the hips parent's local frame. When
    // no position track has run, the proxy sits at the origin and
    // there is no offset to apply.
    const proxyHips = proxies.hips.position;
    if (proxyHips.distanceToSquared(proxyHipsRestPosition) > 1e-12) {
      const offsetWorld = proxyHips.clone().sub(proxyHipsRestPosition);
      const applyOffset = (bone, restPosition) => {
        const offset = offsetWorld.clone();
        if (bone.parent) {
          bone.parent.updateWorldMatrix(true, false);
          const parentQ = bone.parent
            .getWorldQuaternion(new THREE.Quaternion()).invert();
          offset.applyQuaternion(parentQ);
          // Convert metres into the bone's local units via the
          // parent's world scale, not just the scene scale:
          // Blender FBX exports put a x100 armature node above
          // bones whose local positions are already in metres, so
          // dividing only by the normalized wrapper scale (~0.012)
          // amplified every hips sway 100x and the model flew
          // metres away on the first idle frame. Parent world
          // scale covers wrapper, PMX 0.08 and armature x100 alike.
          const parentScale = bone.parent
            .getWorldScale(new THREE.Vector3()).x;
          if (parentScale) offset.divideScalar(parentScale);
        }
        bone.position.copy(restPosition).add(offset);
      };
      applyOffset(realBones.hips, hipsRestPosition);
      if (spineBranch) applyOffset(spineBranch, spineRestPosition);
    } else {
      realBones.hips.position.copy(hipsRestPosition);
      if (spineBranch) spineBranch.position.copy(spineRestPosition);
    }
    // Sway runs after the humanoid transfer so chains react to the
    // final torso/head pose of this frame.
    if (genericSway) {
      try { genericSway.update(delta); } catch { genericSway = null; }
    }
  }

  if (normalize) {
    // Pose once with the proxy at rest (straight legs, as motions
    // assume) and shift the wrapper so the feet land on y=0. A
    // bent/digitigrade rest pose grounds by its tucked feet and
    // then sinks once posed; measuring the posed feet is exact.
    // The shift is a pure translation: hips tracks are rebased to
    // the proxy rest position, so only deviations move the model.
    update();
    scene.updateMatrixWorld(true);
    const footNames = ['leftFoot', 'rightFoot', 'leftToes', 'rightToes']
      .filter((n) => realBones[n]);
    const minY = Math.min(...footNames.map((n) => (
      realBones[n].getWorldPosition(new THREE.Vector3()).y
    )));
    if (Math.abs(minY) > 0.005 && Math.abs(minY) < 0.3) {
      scene.position.y -= minY;
      scene.updateMatrixWorld(true);
    }
  }
  // The renderer eases scene.position.y for lounge perch lift; it
  // must ease around this resting height, not around 0, or the
  // grounding shift above decays away within a second.
  scene.userData.baseY = scene.position.y;

  const morphMeshes = [];
  scene.traverse((o) => {
    if (o.isMesh && o.morphTargetDictionary
      && Object.keys(o.morphTargetDictionary).length) morphMeshes.push(o);
  });
  const expressionManager = morphMeshes.length
    ? createMorphExpressionManager(morphMeshes) : null;

  // Sway retrofit (glTF/FBX only; PMX passes sway:false and keeps
  // its Bullet physics). Built after the grounding pose above so
  // joint rest state matches the posed model. A guess failure must
  // never break model loading.
  if (sway) {
    try {
      genericSway = createGenericSway(scene, mappedSet, realBones);
    } catch { genericSway = null; }
  }

  return {
    scene,
    humanoid: {
      getNormalizedBoneNode: (name) => proxies[name] || null,
      getRawBoneNode: (name) => realBones[name] || null,
      // three-vrm-animation reads normalizedRestPose.hips.position
      // to scale VRMA hips translation; without it VRMA motions
      // throw on generic models.
      normalizedRestPose: {
        hips: { position: proxyHipsRestPosition.toArray() },
      },
    },
    expressionManager: expressionManager?._mapped.length
      ? expressionManager : null,
    lookAt: null,
    springBoneManager: genericSway?.manager || null,
    swayBoneNames: genericSway?.names || [],
    swayChainCount: genericSway?.chainCount || 0,
    setSwayEnabled: (on) => genericSway?.setEnabled(on),
    meta: { metaVersion: '1', generic: true, scheme: detection.scheme },
    detection,
    update,
  };
}
