// Sway (spring-bone) retrofit for generic glTF/FBX models.
//
// glTF/FBX have no standard sway definition (that is what VRM's
// SpringBone and PMX rigid bodies add), so hair/skirt/tail bones in
// a generic model just follow their parent rigidly. This module
// guesses which unmapped bones are sway chains from structure and
// drives them with three-vrm's spring-bone solver, the same one
// VRM models use. No colliders: hair may pass through the body.
//
// A sway chain root is an unmapped bone hanging directly off a
// torso/head humanoid bone whose subtree contains no mapped
// humanoid bone (so structural twist/grant bones between mapped
// bones, fingers, toes and limb decorations are never picked).
// Name hints only exclude known non-sway parts (eyes, IK targets,
// weapons, bust, ...); the guess can still be wrong on unusual
// rigs, so the settings screen has an ON/OFF switch.
import * as THREE from 'three';
import {
  VRMSpringBoneJoint, VRMSpringBoneManager,
} from '@pixiv/three-vrm';

const ANCHORS = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'rightShoulder',
];

// Parts that hang off the torso/head but must not sway.
const EXCLUDE_NAME = new RegExp([
  'eye', 'bust', 'breast', 'weapon', 'sword', 'blade', 'gun',
  'shield', 'armor', 'armour', 'finger', 'thumb', 'toe',
  'twist', 'target', 'pole', 'control', 'helper', 'correct',
  'ik($|[^a-z])', '(^|[^a-z])ik($|[^a-z])',
  '目', '胸', '武器', '剣', '銃', '盾', '指', '捩', '補助', '制御',
].join('|'), 'i');

const MAX_JOINTS = 400;
const MAX_DEPTH = 32;

// FBXLoader duplicates the whole skeleton once per skinned mesh,
// nesting each copy inside the original bone: head/head/head/...,
// every copy at the same position as its parent, with copies of
// the whole subtree below. Walking those copies filled the joint
// cap with duplicates and gave every spring joint a zero-length
// tail (the same-position copy), so FBX models never swayed.
// A bone whose ancestor chain already contains its name is such a
// copy; the canonical bone above it drives all copies through
// the hierarchy, so copies are skipped everywhere below.
const isNestedCopy = (bone) => {
  for (let p = bone.parent; p; p = p.parent) {
    if (p.isBone && p.name === bone.name) return true;
  }
  return false;
};

// Returns [{ root, bones: [{bone, depth}] }] sway chains.
export function detectSwayChains(scene, mappedSet, realBones) {
  const anchors = new Set(
    ANCHORS.map((n) => realBones[n]).filter(Boolean),
  );
  const subtreeHasMapped = new Map();
  const hasMapped = (bone) => {
    if (subtreeHasMapped.has(bone)) return subtreeHasMapped.get(bone);
    subtreeHasMapped.set(bone, false); // cycle guard
    let found = mappedSet.has(bone);
    if (!found) {
      for (const child of bone.children) {
        if (child.isBone && !isNestedCopy(child) && hasMapped(child)) {
          found = true; break;
        }
      }
    }
    subtreeHasMapped.set(bone, found);
    return found;
  };
  const chains = [];
  let total = 0;
  scene.traverse((bone) => {
    if (!bone.isBone || mappedSet.has(bone)) return;
    if (isNestedCopy(bone)) return;
    if (!anchors.has(bone.parent)) return;
    if (hasMapped(bone)) return;
    if (EXCLUDE_NAME.test(bone.name)) return;
    const bones = [];
    const walk = (b, depth) => {
      if (depth > MAX_DEPTH || total + bones.length >= MAX_JOINTS) return;
      if (EXCLUDE_NAME.test(b.name)) return;
      bones.push({ bone: b, depth });
      for (const child of b.children) {
        if (child.isBone && !mappedSet.has(child) && !isNestedCopy(child)) {
          walk(child, depth + 1);
        }
      }
    };
    walk(bone, 0);
    if (bones.length) {
      chains.push({ root: bone, bones });
      total += bones.length;
    }
  });
  return chains;
}

// Build a spring-bone manager over the detected chains, or null
// when the model has no sway candidates. The returned object also
// restores rest rotations when disabled, so the settings switch
// takes effect live without a restart.
export function createGenericSway(scene, mappedSet, realBones) {
  const chains = detectSwayChains(scene, mappedSet, realBones);
  if (!chains.length) return null;
  scene.updateMatrixWorld(true);
  const swaySet = new Set();
  for (const chain of chains) {
    for (const { bone } of chain.bones) swaySet.add(bone);
  }
  const manager = new VRMSpringBoneManager();
  const restRotations = new Map();
  const names = [];
  for (const chain of chains) {
    for (const { bone, depth } of chain.bones) {
      restRotations.set(bone, bone.quaternion.clone());
      names.push(bone.name);
      let child = bone.children.find((c) => swaySet.has(c)) || null;
      if (!child) {
        // Leaf bone: spring joints need a tail. Add a dummy child
        // one segment further along the parent->bone direction.
        child = new THREE.Object3D();
        child.name = bone.name + '_swayTail';
        const dir = bone.getWorldPosition(new THREE.Vector3());
        if (bone.parent) {
          dir.sub(bone.parent.getWorldPosition(new THREE.Vector3()));
        }
        if (dir.lengthSq() < 1e-10) dir.set(0, -0.05, 0);
        const worldQ = bone.getWorldQuaternion(new THREE.Quaternion());
        const worldScale = bone.getWorldScale(new THREE.Vector3()).x || 1;
        child.position.copy(dir)
          .applyQuaternion(worldQ.invert())
          .divideScalar(worldScale);
        bone.add(child);
      }
      manager.addJoint(new VRMSpringBoneJoint(bone, child, {
        hitRadius: 0.02,
        // Roots hold their shape, tips swing freer.
        stiffness: Math.max(1.4, 2.6 - depth * 0.08),
        gravityPower: 0.15,
        gravityDir: new THREE.Vector3(0, -1, 0),
        dragForce: 0.4,
      }));
    }
  }
  manager.setInitState();
  let enabled = true;
  return {
    manager,
    names,
    chainCount: chains.length,
    get enabled() { return enabled; },
    setEnabled(on) {
      if (on === enabled) return;
      enabled = on;
      if (on) {
        manager.reset();
      } else {
        for (const [bone, q] of restRotations) bone.quaternion.copy(q);
      }
    },
    update(delta) {
      if (!enabled || !(delta > 0)) return;
      // Cap the step like PMX physics: a long frame (window drag,
      // game-mode 20fps) must not fling the chains.
      manager.update(Math.min(delta, 1 / 20));
    },
  };
}
