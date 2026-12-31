// v2.0 foundation tests: bone-name mapping, humanoid detection,
// VMD parsing/retargeting, generic model adapter.
// Run: npm test  (node --test test/)
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  mapBoneName, detectHumanoid, humanoidErrorMessage, REQUIRED_BONES,
} from '../src/humanoid-bones.js';
import { parseVmd, vmdToClip, isVmdUrl, bezierRatio } from '../src/vmd.js';
import { createGenericHumanoid } from '../src/generic-model.js';

test('bone names map across schemes', () => {
  assert.equal(mapBoneName('mixamorigLeftArm'), 'leftUpperArm');
  assert.equal(mapBoneName('LeftUpperArm'), 'leftUpperArm'); // Unity
  assert.equal(mapBoneName('upperarm_l'), 'leftUpperArm'); // Unreal
  assert.equal(mapBoneName('pelvis'), 'hips');
  assert.equal(mapBoneName('J_Bip_R_LowerArm'), 'rightLowerArm');
  assert.equal(mapBoneName('upper_arm.L'), 'leftUpperArm');
  assert.equal(mapBoneName('左腕'), 'leftUpperArm'); // MMD
  assert.equal(mapBoneName('右ひざ'), 'rightLowerLeg');
  assert.equal(mapBoneName('Armature|Hips'), 'hips');
  assert.equal(mapBoneName('左足ＩＫ'), null); // IK not mapped
  assert.equal(mapBoneName('tail_01'), null);
});

const unityRig = [
  'Hips', 'Spine', 'Chest', 'UpperChest', 'Neck', 'Head',
  'LeftShoulder', 'LeftUpperArm', 'LeftLowerArm', 'LeftHand',
  'RightShoulder', 'RightUpperArm', 'RightLowerArm', 'RightHand',
  'LeftUpperLeg', 'LeftLowerLeg', 'LeftFoot',
  'RightUpperLeg', 'RightLowerLeg', 'RightFoot',
];

test('detectHumanoid accepts a Unity rig', () => {
  const d = detectHumanoid(unityRig);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'unity');
  assert.deepEqual(d.missing, []);
});

test('detectHumanoid rejects a non-humanoid with honest error', () => {
  const d = detectHumanoid(['root', 'tail_01', 'tail_02', 'ear_l']);
  assert.equal(d.ok, false);
  assert.ok(d.missing.includes('hips'));
  assert.match(humanoidErrorMessage(d, 'cat.glb'), /人型のボーンが見つからない/);
  const partial = detectHumanoid(unityRig.filter((n) => n !== 'Head'));
  assert.equal(partial.ok, false);
  assert.match(humanoidErrorMessage(partial), /不足しているボーン: head/);
});

// Build a minimal synthetic VMD in memory.
function buildVmd() {
  const enc = new TextEncoder();
  const sjis = {
    'センター': [0x83, 0x5a, 0x83, 0x93, 0x83, 0x5e, 0x81, 0x5b],
    '下半身': [0x89, 0xba, 0x94, 0xbc, 0x90, 0x67],
    '左腕': [0x8d, 0xb6, 0x98, 0x72],
    '左足ＩＫ': [0x8d, 0xb6, 0x91, 0xab, 0x82, 0x68, 0x82, 0x6a],
  };
  const frames = [
    { name: 'センター', frame: 0, pos: [0, 0, 0], quat: [0, 0, 0, 1] },
    { name: 'センター', frame: 30, pos: [0, 2.5, 0], quat: [0, 0, 0, 1] },
    { name: '下半身', frame: 0, pos: [0, 0, 0], quat: [0, 0, 0, 1] },
    { name: '左腕', frame: 0, pos: [0, 0, 0], quat: [0, 0, 0, 1] },
    { name: '左腕', frame: 30, pos: [0, 0, 0], quat: [0.5, 0, 0, Math.sqrt(0.75)] },
    { name: '左足ＩＫ', frame: 0, pos: [0, 0, 0], quat: [0, 0, 0, 1] },
  ];
  const size = 50 + 4 + frames.length * (15 + 4 + 12 + 16 + 64) + 4 + (15 + 4 + 4);
  const buf = new ArrayBuffer(size);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  bytes.set(enc.encode('Vocaloid Motion Data 0002'), 0);
  let off = 50;
  view.setUint32(off, frames.length, true); off += 4;
  for (const f of frames) {
    bytes.set(sjis[f.name], off); off += 15;
    view.setUint32(off, f.frame, true); off += 4;
    for (const v of f.pos) { view.setFloat32(off, v, true); off += 4; }
    for (const v of f.quat) { view.setFloat32(off, v, true); off += 4; }
    off += 64; // interpolation
  }
  view.setUint32(off, 1, true); off += 4; // one morph frame
  return buf;
}

test('parseVmd reads bone frames and duration', () => {
  const parsed = parseVmd(buildVmd());
  assert.equal(parsed.duration, 1);
  assert.equal(parsed.morphFrameCount, 1);
  assert.deepEqual([...parsed.boneFrames.keys()].sort(),
    ['センター', '下半身', '左足ＩＫ', '左腕'].sort());
  assert.equal(parsed.boneFrames.get('左腕').length, 2);
  assert.throws(() => parseVmd(new ArrayBuffer(60)), /VMDファイルではない/);
});

test('vmdToClip retargets onto normalized bones, skips IK', () => {
  const nodes = {};
  for (const name of [...REQUIRED_BONES, 'chest', 'upperChest']) {
    const n = new THREE.Object3D();
    n.name = name;
    if (name === 'hips') n.position.set(0, 0.9, 0);
    nodes[name] = n;
  }
  const fakeVrm = { humanoid: { getNormalizedBoneNode: (n) => nodes[n] || null } };
  const clip = vmdToClip(parseVmd(buildVmd()), fakeVrm, 'Idle01');
  const names = clip.tracks.map((t) => t.name).sort();
  // leftLowerLeg comes from the 足ＩＫ knee-flexion bake (the VMD
  // has no ひざ keyframes).
  assert.deepEqual(names,
    ['hips.position', 'hips.quaternion', 'leftLowerLeg.quaternion',
      'leftUpperArm.quaternion']);
  assert.deepEqual(clip.userData.skippedBones, ['左足ＩＫ']);
  const pos = clip.tracks.find((t) => t.name === 'hips.position');
  // センター y=2.5 MMD units -> 0.2m offset + rest 0.9 = 1.1
  assert.ok(Math.abs(pos.values[4] - 1.1) < 1e-6);
  const quat = clip.tracks.find((t) => t.name === 'leftUpperArm.quaternion');
  assert.ok(Math.abs(quat.values[4] - -0.5) < 1e-6); // x mirrored
});

function manualParsed(framesByBone) {
  const boneFrames = new Map();
  let maxFrame = 0;
  for (const [name, frames] of Object.entries(framesByBone)) {
    boneFrames.set(name, frames.map((f) => ({
      frame: f.frame,
      position: f.pos || [0, 0, 0],
      quaternion: f.quat || [0, 0, 0, 1],
      interpolation: f.interp || new Array(64).fill(0),
    })));
    maxFrame = Math.max(maxFrame, ...frames.map((f) => f.frame));
  }
  return { modelName: '', boneFrames, morphFrameCount: 0, duration: maxFrame / 30 };
}

function fakeVrmWithMeta(metaVersion) {
  const nodes = {};
  for (const name of [...REQUIRED_BONES, 'chest', 'upperChest']) {
    const n = new THREE.Object3D();
    n.name = name;
    if (name === 'hips') n.position.set(0, 0.9, 0);
    nodes[name] = n;
  }
  return {
    meta: { metaVersion },
    humanoid: { getNormalizedBoneNode: (n) => nodes[n] || null },
  };
}

test('bezierRatio: linear curve is identity, ease curves bend', () => {
  const linear = [20 / 127, 107 / 127, 20 / 127, 107 / 127];
  assert.ok(Math.abs(bezierRatio(linear, 0.5) - 0.5) < 1e-4);
  // x1=x2=0, y1=0, y2=1: fast start, ratio well past halfway.
  assert.ok(bezierRatio([0, 0, 0, 1], 0.5) > 0.8);
  assert.equal(bezierRatio(linear, 0), 0);
  assert.equal(bezierRatio(linear, 1), 1);
});

test('vmdToClip: VRM 0.x gets the extra axis flip, 1.x does not', () => {
  const parsed = manualParsed({
    '下半身': [{ frame: 0 }, { frame: 30 }],
    '左腕': [
      { frame: 0 },
      { frame: 30, quat: [0.5, 0.25, 0.125, Math.sqrt(1 - 0.25 - 0.0625 - 0.015625)] },
    ],
  });
  const arm = (clip) => clip.tracks.find((t) => t.name === 'leftUpperArm.quaternion');
  const v1 = arm(vmdToClip(parsed, fakeVrmWithMeta('1'), 'x'));
  assert.ok(Math.abs(v1.values[4] - -0.5) < 1e-6); // (-x,-y,z)
  assert.ok(Math.abs(v1.values[5] - -0.25) < 1e-6);
  assert.ok(Math.abs(v1.values[6] - 0.125) < 1e-6);
  const v0 = arm(vmdToClip(parsed, fakeVrmWithMeta('0'), 'x'));
  assert.ok(Math.abs(v0.values[4] - 0.5) < 1e-6); // (x,-y,-z)
  assert.ok(Math.abs(v0.values[5] - -0.25) < 1e-6);
  assert.ok(Math.abs(v0.values[6] - -0.125) < 1e-6);
});

test('vmdToClip: グルーブ translation folds into hips', () => {
  const parsed = manualParsed({
    'センター': [{ frame: 0 }, { frame: 30, pos: [1, 0, 0] }],
    'グルーブ': [{ frame: 0 }, { frame: 30, pos: [0, -2.5, 0] }],
    '下半身': [{ frame: 0 }, { frame: 30 }],
  });
  const clip = vmdToClip(parsed, fakeVrmWithMeta('1'), 'x');
  const pos = clip.tracks.find((t) => t.name === 'hips.position');
  const last = pos.values.length - 3;
  assert.ok(Math.abs(pos.values[last] - 0.08) < 1e-6); // center x
  assert.ok(Math.abs(pos.values[last + 1] - (0.9 - 0.2)) < 1e-6); // groove y
});

test('vmdToClip: rotation track honours Bezier easing', () => {
  const interp = new Array(64).fill(0);
  interp[15] = 127; // rotation curve x1=x2=y1=0, y2=1 (fast start)
  const parsed = manualParsed({
    '下半身': [{ frame: 0 }, { frame: 30 }],
    '左腕': [
      { frame: 0 },
      { frame: 30, quat: [Math.SQRT1_2, 0, 0, Math.SQRT1_2], interp },
    ],
  });
  const clip = vmdToClip(parsed, fakeVrmWithMeta('1'), 'x');
  const track = clip.tracks.find((t) => t.name === 'leftUpperArm.quaternion');
  const out = new Float32Array(4);
  track.createInterpolant(out).evaluate(0.5);
  // 90-degree rotation eased to ~89% at the midpoint, not 50%.
  const angle = 2 * Math.acos(Math.min(1, Math.abs(out[3]))) * 180 / Math.PI;
  assert.ok(angle > 70, `angle ${angle}`);
});

test('vmdToClip: knee flexion baked from IK target when crouching', () => {
  const parsed = manualParsed({
    'センター': [{ frame: 0 }, { frame: 30, pos: [0, -2.5, 0] }],
    '下半身': [{ frame: 0 }, { frame: 30 }],
    '左足ＩＫ': [{ frame: 0 }, { frame: 30 }],
  });
  const clip = vmdToClip(parsed, fakeVrmWithMeta('1'), 'x');
  const knee = clip.tracks.find((t) => t.name === 'leftLowerLeg.quaternion');
  assert.ok(knee, 'knee track exists');
  // Standing straight: near-zero flexion. Crouched: clear bend (x>0
  // swings the shin backward on a +Z-facing rig).
  assert.ok(Math.abs(knee.values[0]) < 0.05, `stand ${knee.values[0]}`);
  assert.ok(knee.values[4] > 0.2, `crouch ${knee.values[4]}`);
});

test('isVmdUrl', () => {
  assert.equal(isVmdUrl('file:///motions/Idle01.vmd'), true);
  assert.equal(isVmdUrl('file:///motions/Idle01.fbx'), false);
});

function buildGenericScene() {
  const scene = new THREE.Group();
  const bones = {};
  const parentOf = {
    Hips: null, Spine: 'Hips', Chest: 'Spine', UpperChest: 'Chest',
    Neck: 'UpperChest', Head: 'Neck',
    LeftShoulder: 'UpperChest', LeftUpperArm: 'LeftShoulder',
    LeftLowerArm: 'LeftUpperArm', LeftHand: 'LeftLowerArm',
    RightShoulder: 'UpperChest', RightUpperArm: 'RightShoulder',
    RightLowerArm: 'RightUpperArm', RightHand: 'RightLowerArm',
    LeftUpperLeg: 'Hips', LeftLowerLeg: 'LeftUpperLeg', LeftFoot: 'LeftLowerLeg',
    RightUpperLeg: 'Hips', RightLowerLeg: 'RightUpperLeg', RightFoot: 'RightLowerLeg',
  };
  for (const name of unityRig) {
    const b = new THREE.Bone();
    b.name = name;
    bones[name] = b;
  }
  for (const name of unityRig) {
    const p = parentOf[name];
    if (p) bones[p].add(bones[name]); else scene.add(bones[name]);
  }
  bones.Hips.position.set(0, 0.95, 0);
  // Non-identity rest pose on one arm (A-pose-ish).
  bones.LeftUpperArm.rotation.z = 0.4;
  return { scene, bones };
}

test('generic adapter preserves rest pose and transfers rotation', () => {
  const { scene, bones } = buildGenericScene();
  const adapter = createGenericHumanoid(scene, 'model.glb');
  assert.equal(adapter.meta.scheme, 'unity');
  adapter.update();
  assert.ok(Math.abs(bones.LeftUpperArm.rotation.z - 0.4) < 1e-6);
  // Rotate the proxy arm; the real arm follows by the same delta.
  const proxy = adapter.humanoid.getNormalizedBoneNode('leftUpperArm');
  proxy.rotation.x = 0.5;
  adapter.update();
  const world = bones.LeftUpperArm.getWorldQuaternion(new THREE.Quaternion());
  const expected = new THREE.Quaternion()
    .setFromEuler(new THREE.Euler(0.5, 0, 0))
    .multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0.4)));
  assert.ok(world.angleTo(expected) < 1e-5, `angle ${world.angleTo(expected)}`);
});

test('generic adapter: A-pose arms land down, hips track rebased', () => {
  // PMX-like rig: arms rest angled down (A-pose), hips at 15.89
  // units with unitScale 0.08 (rest height 1.27m).
  const scene = new THREE.Group();
  const bones = {};
  const parentOf = {
    Hips: null, Spine: 'Hips', Chest: 'Spine', UpperChest: 'Chest',
    Neck: 'UpperChest', Head: 'Neck',
    LeftShoulder: 'UpperChest', LeftUpperArm: 'LeftShoulder',
    LeftLowerArm: 'LeftUpperArm', LeftHand: 'LeftLowerArm',
    RightShoulder: 'UpperChest', RightUpperArm: 'RightShoulder',
    RightLowerArm: 'RightUpperArm', RightHand: 'RightLowerArm',
    LeftUpperLeg: 'Hips', LeftLowerLeg: 'LeftUpperLeg', LeftFoot: 'LeftLowerLeg',
    RightUpperLeg: 'Hips', RightLowerLeg: 'RightUpperLeg', RightFoot: 'RightLowerLeg',
  };
  const pos = {
    Hips: [0, 15.89, 0], Spine: [0, 1, 0], Chest: [0, 1, 0],
    UpperChest: [0, 1, 0], Neck: [0, 1, 0], Head: [0, 1, 0],
    LeftShoulder: [1, 0, 0], LeftUpperArm: [1.2, -0.2, 0],
    LeftLowerArm: [2.5, -2, 0], LeftHand: [2.5, -2, 0],
    RightShoulder: [-1, 0, 0], RightUpperArm: [-1.2, -0.2, 0],
    RightLowerArm: [-2.5, -2, 0], RightHand: [-2.5, -2, 0],
    LeftUpperLeg: [1, -3, 0], LeftLowerLeg: [0, -5, 0], LeftFoot: [0, -5, 0],
    RightUpperLeg: [-1, -3, 0], RightLowerLeg: [0, -5, 0], RightFoot: [0, -5, 0],
  };
  for (const name of unityRig) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.fromArray(pos[name]);
    bones[name] = b;
  }
  for (const name of unityRig) {
    const p = parentOf[name];
    if (p) bones[p].add(bones[name]); else scene.add(bones[name]);
  }
  const adapter = createGenericHumanoid(scene, 'model.pmx', { unitScale: 0.08 });
  const proxyHips = adapter.humanoid.getNormalizedBoneNode('hips');
  assert.ok(Math.abs(proxyHips.position.y - 15.89 * 0.08) < 1e-6);
  // Idle-like pose: arms down from T-pose, hips at rest height.
  adapter.humanoid.getNormalizedBoneNode('leftUpperArm').rotation.z = -1.15;
  adapter.humanoid.getNormalizedBoneNode('rightUpperArm').rotation.z = 1.15;
  scene.scale.setScalar(0.08);
  adapter.update();
  scene.updateMatrixWorld(true);
  const hand = bones.LeftHand.getWorldPosition(new THREE.Vector3());
  const shoulder = bones.LeftUpperArm.getWorldPosition(new THREE.Vector3());
  // Hand below and outboard of the shoulder, not across the body.
  assert.ok(hand.y < shoulder.y - 0.2, `hand ${hand.toArray()}`);
  assert.ok(hand.x > 0.1, `hand ${hand.toArray()}`);
  // Hips did not jump: rest height preserved.
  const hips = bones.Hips.getWorldPosition(new THREE.Vector3());
  assert.ok(Math.abs(hips.y - 15.89 * 0.08) < 1e-6, `hips ${hips.toArray()}`);
});

test('generic adapter transfers finger motion through the chain', () => {
  // Regression: fingers were missing from HUMANOID_PARENT, so the
  // transfer loop never touched them and PMX/glTF fingers stayed
  // frozen under VMD/FBX finger tracks while VRM fingers moved.
  const { scene, bones } = buildGenericScene();
  const fingerNames = [
    'LeftThumbMetacarpal', 'LeftThumbProximal', 'LeftThumbDistal',
    'LeftIndexProximal', 'LeftIndexIntermediate', 'LeftIndexDistal',
    'LeftMiddleProximal', 'LeftMiddleIntermediate', 'LeftMiddleDistal',
  ];
  for (const name of fingerNames) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(0.03, 0, 0);
    bones[name] = b;
  }
  bones.LeftHand.add(bones.LeftThumbMetacarpal);
  bones.LeftThumbMetacarpal.add(bones.LeftThumbProximal);
  bones.LeftThumbProximal.add(bones.LeftThumbDistal);
  for (const f of ['Index', 'Middle']) {
    bones.LeftHand.add(bones[`Left${f}Proximal`]);
    bones[`Left${f}Proximal`].add(bones[`Left${f}Intermediate`]);
    bones[`Left${f}Intermediate`].add(bones[`Left${f}Distal`]);
  }
  const adapter = createGenericHumanoid(scene, 'model.pmx');
  // Proxy chain mirrors the real chain, not flat under the hand.
  const proxyIntermediate = adapter.humanoid
    .getNormalizedBoneNode('leftIndexIntermediate');
  assert.equal(proxyIntermediate.parent.name, 'normalized_leftIndexProximal');
  // Curl only the proximal joint; intermediate/distal real bones
  // must follow through the chain even with no track of their own.
  adapter.humanoid.getNormalizedBoneNode('leftIndexProximal')
    .rotation.z = -1.0;
  adapter.update();
  scene.updateMatrixWorld(true);
  const proximal = bones.LeftIndexProximal
    .getWorldQuaternion(new THREE.Quaternion());
  const intermediate = bones.LeftIndexIntermediate
    .getWorldQuaternion(new THREE.Quaternion());
  const expected = new THREE.Quaternion()
    .setFromEuler(new THREE.Euler(0, 0, -1.0));
  assert.ok(proximal.angleTo(expected) < 1e-5,
    `proximal angle ${proximal.angleTo(expected)}`);
  assert.ok(intermediate.angleTo(expected) < 1e-5,
    `intermediate angle ${intermediate.angleTo(expected)}`);
});

test('detectHumanoid accepts a custom Blender rig as a whole scheme', () => {
  // Names as GLTFLoader delivers them ('shoulder.L' -> 'shoulderL').
  // 'spine' is the pelvis root here and 'footL' the shin, which
  // collide with other schemes; the scheme must win whole.
  const d = detectHumanoid([
    'spine', 'spine001', 'spine002', 'spine003', 'neck', 'head',
    'shoulderL', 'elbowL', 'armL', 'handL',
    'shoulderR', 'elbowR', 'armR', 'handR',
    'thighL', 'footL', 'topL', 'top2L',
    'thighR', 'footR', 'topR', 'top2R',
  ]);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'blenderCustom');
  assert.equal(d.bones.hips, 'spine');
  assert.equal(d.bones.spine, 'spine001');
  assert.equal(d.bones.leftUpperArm, 'elbowL');
  assert.equal(d.bones.leftLowerArm, 'armL');
  assert.equal(d.bones.leftLowerLeg, 'footL');
  assert.equal(d.bones.leftFoot, 'topL');
});

test('detectHumanoid accepts Sketchfab node-index suffixes', () => {
  // Sketchfab glTF appends '_<node index>' to every name; the same
  // custom Blender rig as above arrives decorated like this.
  const d = detectHumanoid([
    'spine_66', 'spine001_52', 'spine002_51', 'spine003_50',
    'neck_16', 'head_15',
    'shoulderL_31', 'elbowL_30', 'armL_29', 'handL_27',
    'shoulderR_46', 'elbowR_45', 'armR_44', 'handR_42',
    'thighL_56', 'footL_55', 'topL_54', 'top2L_53',
    'thighR_60', 'footR_59', 'topR_58', 'top2R_57',
  ]);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'blenderCustom');
  assert.equal(d.bones.hips, 'spine_66');
  assert.equal(d.bones.leftFoot, 'topL_54');
  // Exact names ending in digits still win over stripping.
  assert.equal(mapBoneName('spine_01'), 'spine'); // Unreal
});

test('detectHumanoid accepts a Renderpeople FBX rig', () => {
  // Renderpeople yup/zup/u3d exports: hip/shoulder/upperleg/lowerleg
  // spelling of the Unreal lowercase scheme, fingers thumb_01_l etc.
  const d = detectHumanoid([
    'root', 'hip', 'spine_01', 'spine_02', 'spine_03', 'neck', 'head',
    'shoulder_l', 'upperarm_l', 'lowerarm_l', 'hand_l',
    'thumb_01_l', 'thumb_02_l', 'thumb_03_l', 'index_01_l', 'pinky_03_l',
    'shoulder_r', 'upperarm_r', 'lowerarm_r', 'hand_r',
    'upperleg_l', 'lowerleg_l', 'foot_l', 'ball_l',
    'upperleg_r', 'lowerleg_r', 'foot_r', 'ball_r',
  ]);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'unreal');
  assert.equal(d.bones.hips, 'hip');
  assert.equal(d.bones.leftUpperLeg, 'upperleg_l');
  assert.equal(d.bones.leftThumbMetacarpal, 'thumb_01_l');
  assert.equal(d.bones.leftLittleDistal, 'pinky_03_l');
});

test('detectHumanoid accepts a Japanese romaji game rig', () => {
  const d = detectHumanoid([
    'center_c_n_123', 'kosi_c_n_122', 'mune_c_n_121',
    'kubi_c_n_62', 'face_c_n_61',
    'kata_l_n_116', 'ude1_l_n_114', 'ude2_l_n_111', 'ude3_l_n_108',
    'kata_r_n_89', 'ude1_r_n_87', 'ude2_r_n_84', 'ude3_r_n_81',
    'asi1_l_n_11', 'asi2_l_n_8', 'asi3_l_n_7', 'asi4_l_n_6',
    'asi1_r_n_5', 'asi2_r_n_2', 'asi3_r_n_1', 'asi4_r_n_0',
    'oya1_l_n_106', 'hito1_l_n_103',
  ]);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'jpRomaji');
  assert.equal(d.bones.hips, 'center_c_n_123');
  assert.equal(d.bones.head, 'face_c_n_61');
  assert.equal(d.bones.leftHand, 'ude3_l_n_108');
  assert.equal(d.bones.rightFoot, 'asi3_r_n_1');
  assert.equal(d.bones.leftThumbProximal, 'oya1_l_n_106');
});

test('generic adapter normalizes a Z-up oversized glTF model', () => {
  // Blender export without "+Y up": up is +Z, front +X, left +Y,
  // and units are ~7x metres.
  const scene = new THREE.Group();
  const bones = {};
  const parentOf = {
    Hips: null, Spine: 'Hips', Chest: 'Spine', UpperChest: 'Chest',
    Neck: 'UpperChest', Head: 'Neck',
    LeftShoulder: 'UpperChest', LeftUpperArm: 'LeftShoulder',
    LeftLowerArm: 'LeftUpperArm', LeftHand: 'LeftLowerArm',
    RightShoulder: 'UpperChest', RightUpperArm: 'RightShoulder',
    RightLowerArm: 'RightUpperArm', RightHand: 'RightLowerArm',
    LeftUpperLeg: 'Hips', LeftLowerLeg: 'LeftUpperLeg', LeftFoot: 'LeftLowerLeg',
    RightUpperLeg: 'Hips', RightLowerLeg: 'RightUpperLeg', RightFoot: 'RightLowerLeg',
  };
  // Local offsets in the model's Z-up frame (x front, y left, z up).
  const pos = {
    Hips: [0, 0, 6.5], Spine: [0, 0, 1], Chest: [0, 0, 1],
    UpperChest: [0, 0, 1], Neck: [0, 0, 0.7], Head: [0, 0, 0.7],
    LeftShoulder: [0, 0.7, 0], LeftUpperArm: [0, 1.4, 0],
    LeftLowerArm: [0, 2.1, 0], LeftHand: [0, 1.4, 0],
    RightShoulder: [0, -0.7, 0], RightUpperArm: [0, -1.4, 0],
    RightLowerArm: [0, -2.1, 0], RightHand: [0, -1.4, 0],
    LeftUpperLeg: [0, 0.7, -0.3], LeftLowerLeg: [0, 0, -3.1],
    LeftFoot: [0, 0, -3.1],
    RightUpperLeg: [0, -0.7, -0.3], RightLowerLeg: [0, 0, -3.1],
    RightFoot: [0, 0, -3.1],
  };
  for (const name of unityRig) {
    const b = new THREE.Bone();
    b.name = name;
    b.position.fromArray(pos[name]);
    bones[name] = b;
  }
  for (const name of unityRig) {
    const p = parentOf[name];
    if (p) bones[p].add(bones[name]); else scene.add(bones[name]);
  }
  const adapter = createGenericHumanoid(scene, 'model.glb', { normalize: true });
  adapter.update();
  adapter.scene.updateMatrixWorld(true);
  const world = (n) => bones[n].getWorldPosition(new THREE.Vector3());
  const hips = world('Hips');
  const head = world('Head');
  const foot = world('LeftFoot');
  assert.ok(Math.abs(hips.x) < 0.05 && Math.abs(hips.z) < 0.05, `hips ${hips.toArray()}`);
  assert.ok(head.y > 1.2 && head.y < 1.8, `head ${head.toArray()}`);
  assert.ok(Math.abs(foot.y) < 0.05, `foot ${foot.toArray()}`);
  // Left hand on +X after normalization.
  assert.ok(world('LeftHand').x > 0.3, `hand ${world('LeftHand').toArray()}`);
});

test('static mesh without bones gets a specific error', () => {
  const d = detectHumanoid([]);
  assert.equal(d.boneCount, 0);
  assert.match(humanoidErrorMessage(d, 'tpose.glb'), /ボーン（骨格）のない静的なメッシュ/);
  const scene = new THREE.Group();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1)));
  assert.throws(() => createGenericHumanoid(scene, 'tpose.glb'),
    /リギング済みの人型モデル/);
});

test('generic adapter throws honest error for non-humanoid', () => {
  const scene = new THREE.Group();
  const tail = new THREE.Bone();
  tail.name = 'tail_01';
  scene.add(tail);
  assert.throws(() => createGenericHumanoid(scene, 'cat.glb'),
    /人型のボーンが見つからない/);
});

import { isPmxUrl, createMorphExpressionManager } from '../src/pmx-morphs.js';

test('pmx url detection and morph expression mapping', () => {
  assert.equal(isPmxUrl('file:///m/model.pmx'), true);
  assert.equal(isPmxUrl('file:///m/model.vrm'), false);
  const mesh = {
    morphTargetDictionary: { 'まばたき': 0, 'あ': 1, '笑い': 2 },
    morphTargetInfluences: [0, 0, 0],
  };
  const em = createMorphExpressionManager(mesh);
  em.setValue('blink', 1);
  em.setValue('aa', 0.5);
  em.setValue('angry', 1); // unmapped: no-op, no throw
  assert.deepEqual(mesh.morphTargetInfluences, [1, 0.5, 0]);
  assert.equal(em.getValue('blink'), 1);
});

test('generic adapter: hips translation carries a sibling spine branch', () => {
  // MMD rig shape: 上半身 (spine) and 下半身 (hips) are siblings
  // under センター, not parent/child. Centre movement applied
  // only to hips left the upper body behind and stretched the
  // waist; the spine branch must receive the same translation.
  const { scene, bones } = buildGenericScene();
  const center = new THREE.Bone();
  center.name = 'センター';
  center.position.set(0, 0.95, 0);
  scene.add(center);
  center.add(bones.Hips);
  center.add(bones.Spine);
  bones.Hips.position.set(0, 0, 0);
  bones.Spine.position.set(0, 0.1, 0);
  const adapter = createGenericHumanoid(scene, 'model.pmx');
  const proxyHips = adapter.humanoid.getNormalizedBoneNode('hips');
  proxyHips.position.x += 0.3;
  proxyHips.position.y -= 0.1;
  adapter.update();
  scene.updateMatrixWorld(true);
  const hips = bones.Hips.getWorldPosition(new THREE.Vector3());
  const spine = bones.Spine.getWorldPosition(new THREE.Vector3());
  assert.ok(Math.abs(hips.x - 0.3) < 1e-6, `hips ${hips.toArray()}`);
  assert.ok(Math.abs(spine.x - 0.3) < 1e-6, `spine ${spine.toArray()}`);
  // Waist length preserved (rest offset 0.1), not stretched.
  assert.ok(Math.abs(hips.distanceTo(spine) - 0.1) < 1e-6);
});

import { toWebGLMaterial } from '../src/pmx-material.js';

test('pmx material conversion keeps colours from washing out', () => {
  const map = new THREE.Texture();
  const mat = {
    isMMDToonMaterial: true,
    name: '服しろ',
    color: new THREE.Color(1, 1, 1),
    map,
    ambient: new THREE.Color(0.5, 0.5, 0.5),
    specular: new THREE.Color(0, 0, 0),
    shininess: 5,
    opacity: 1,
  };
  const phong = toWebGLMaterial(mat);
  // sRGB tag so texture bytes are decoded, not brightened on output.
  assert.equal(phong.map.colorSpace, THREE.SRGBColorSpace);
  // PMX ambient is not emissive; no flat grey added over texels.
  assert.equal(phong.emissive.getHex(), 0x000000);
  // Diffuse scaled down for the MToon-tuned scene lights.
  assert.ok(phong.color.r < 0.6 && phong.color.r > 0.4);
  // Non-MMD materials pass through untouched.
  const other = new THREE.MeshBasicMaterial();
  assert.equal(toWebGLMaterial(other), other);
});

test('generic adapter: proxy names do not collide with real bone names', () => {
  // Blender VRM-addon normalized rigs exported to glTF have real
  // bones literally named hips/spine/neck/head. AnimationMixer
  // binds tracks by name search, so proxies named the same lost
  // the hips/spine/neck/head tracks to the real bones, and
  // update() overwrote them from the untouched proxies: waist
  // fixed, head frozen, limbs fine.
  const { scene, bones } = buildGenericScene();
  for (const [from, to] of [['Hips', 'hips'], ['Spine', 'spine'],
    ['Chest', 'chest'], ['Neck', 'neck'], ['Head', 'head']]) {
    bones[from].name = to;
  }
  // Shape keys split across face meshes, as Blender exports them.
  const face = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
  face.morphTargetDictionary = { 'blink.L': 0, 'blink.R': 1, aa: 2, smile: 3 };
  face.morphTargetInfluences = [0, 0, 0, 0];
  const eyes = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
  eyes.morphTargetDictionary = { blink: 0, 'blink.L': 1, 'blink.R': 2 };
  eyes.morphTargetInfluences = [0, 0, 0];
  scene.add(face, eyes);
  const adapter = createGenericHumanoid(scene, 'model.glb');
  const proxyHead = adapter.humanoid.getNormalizedBoneNode('head');
  const proxyHips = adapter.humanoid.getNormalizedBoneNode('hips');
  assert.notEqual(proxyHead.name, 'head');
  assert.equal(scene.getObjectByName(proxyHead.name), proxyHead);
  assert.equal(scene.getObjectByName(proxyHips.name), proxyHips);
  // A mixer clip named from proxy node names (as every motion
  // loader builds it) must reach the proxies, not the real bones.
  const headQ = new THREE.Quaternion()
    .setFromEuler(new THREE.Euler(0, 0.8, 0));
  const clip = new THREE.AnimationClip('test', 1, [
    new THREE.QuaternionKeyframeTrack(`${proxyHead.name}.quaternion`,
      [0], [headQ.x, headQ.y, headQ.z, headQ.w]),
    new THREE.VectorKeyframeTrack(`${proxyHips.name}.position`,
      [0], [0, proxyHips.position.y - 0.2, 0]),
  ]);
  const mixer = new THREE.AnimationMixer(adapter.scene);
  mixer.clipAction(clip).play();
  mixer.update(0);
  adapter.update();
  scene.updateMatrixWorld(true);
  const hips = bones.Hips.getWorldPosition(new THREE.Vector3());
  assert.ok(Math.abs(hips.y - 0.75) < 1e-6, `hips ${hips.toArray()}`);
  const headWorld = bones.Head.getWorldQuaternion(new THREE.Quaternion());
  assert.ok(headWorld.angleTo(headQ) < 1e-5,
    `head angle ${headWorld.angleTo(headQ)}`);
  // Shape keys: blink drives per-eye keys on the face mesh and
  // only the combined key on the eye mesh (no double-close);
  // aa/smile map to aa/happy.
  const em = adapter.expressionManager;
  assert.ok(em);
  em.setValue('blink', 1);
  em.setValue('aa', 0.5);
  em.setValue('happy', 0.8);
  assert.deepEqual(face.morphTargetInfluences, [1, 1, 0.5, 0.8]);
  assert.deepEqual(eyes.morphTargetInfluences, [1, 0, 0]);
  // VRMA track creation reads this; must exist for generic models.
  assert.ok(adapter.humanoid.normalizedRestPose.hips.position[1] > 0);
});

test('generic adapter: hips sway not amplified by FBX armature scale', () => {
  // Blender FBX export: a x100 armature node above bones whose
  // local positions are in metres. Normalization wraps the scene
  // at ~0.01, and dividing hips sway only by that wrapper scale
  // amplified it 100x: +0.1m of idle sway flew the model 10m up.
  const { scene, bones } = buildGenericScene();
  const armature = new THREE.Group();
  armature.scale.setScalar(100);
  armature.add(bones.Hips);
  scene.add(armature);
  const adapter = createGenericHumanoid(scene, 'model.fbx', { normalize: true });
  adapter.update();
  adapter.scene.updateMatrixWorld(true);
  const before = bones.Hips.getWorldPosition(new THREE.Vector3()).y;
  adapter.humanoid.getNormalizedBoneNode('hips').position.y += 0.1;
  adapter.update();
  adapter.scene.updateMatrixWorld(true);
  const after = bones.Hips.getWorldPosition(new THREE.Vector3()).y;
  assert.ok(Math.abs((after - before) - 0.1) < 1e-6,
    `hips ${before} -> ${after}`);
});

import { textureCandidateUrls, pruneUnloadedTextures, normalizeFbxMaterials, tameTexturelessFbxMaterials, guessedTextureUrls, fillGuessedTextures } from '../src/fbx-textures.js';

test('fbx materials: matte specular wash tamed, alpha-only map reused', () => {
  // Blender matte export (nanachi): specular 0xcccccc, shininess 0
  // adds an angle-independent white wash under the scene lights.
  const matte = new THREE.MeshPhongMaterial({
    name: 'body', color: 0xcccccc, specular: 0xcccccc, shininess: 0,
    map: new THREE.Texture(), transparent: true,
  });
  const hair = new THREE.MeshPhongMaterial({
    name: 'hair', color: 0xcccccc, specular: 0xcccccc, shininess: 0,
    transparent: true,
  });
  hair.alphaMap = new THREE.Texture();
  const glossy = new THREE.MeshPhongMaterial({
    name: 'glossy', specular: 0xcccccc, shininess: 40,
  });
  const root = new THREE.Group();
  root.add(
    new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), matte),
    new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [hair, glossy, matte]),
  );
  assert.equal(normalizeFbxMaterials(root), 2);
  assert.equal(matte.specular.r, 0);
  assert.equal(matte.side, THREE.DoubleSide);
  // Matte diffuse scaled for the MToon-tuned lights.
  assert.ok(matte.color.r < 0.65, `color ${matte.color.r}`);
  // Colour image that only fed Alpha becomes the map; the same
  // image must not stay as alphaMap (its green channel would be
  // sampled as opacity and ghost the model).
  assert.ok(hair.map);
  assert.equal(hair.alphaMap, null);
  assert.equal(hair.alphaTest, 0.5);
  assert.equal(hair.transparent, false);
  assert.equal(hair.side, THREE.DoubleSide);
  assert.equal(hair.map.colorSpace, THREE.SRGBColorSpace);
  // Genuinely glossy materials keep their specular and side.
  assert.ok(glossy.specular.r > 0.5);
  assert.equal(glossy.side, THREE.FrontSide);
});

test('fbx textures: missing external maps prune to diffuse, not black', () => {
  // Blender FBX without embedded/copied textures references
  // external PNGs beside the model; when they are absent every
  // image load fails and the image-less map renders black.
  assert.deepEqual(
    textureCandidateUrls('file:///E:/models/09_png_003.png'),
    [
      'file:///E:/models/09_png_003.png',
      'file:///E:/models/tex/09_png_003.png',
      'file:///E:/models/textures/09_png_003.png',
    ],
  );
  // Embedded/remote textures are tried as-is only.
  assert.deepEqual(textureCandidateUrls('blob:abc'), ['blob:abc']);
  const root = new THREE.Group();
  const missing = new THREE.MeshPhongMaterial({
    name: '10.003', color: 0xcccccc, map: new THREE.Texture(),
  });
  missing.alphaMap = new THREE.Texture();
  const loadedMap = new THREE.Texture();
  loadedMap.image = { width: 4, height: 4 };
  const present = new THREE.MeshPhongMaterial({
    name: 'ok', color: 0xffffff, map: loadedMap,
  });
  root.add(
    new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), missing),
    new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [present, missing]),
  );
  const { pruned, materials } = pruneUnloadedTextures(root);
  assert.equal(pruned, 2); // map + alphaMap, shared material once
  assert.deepEqual(materials, ['10.003']);
  assert.equal(missing.map, null);
  assert.equal(missing.alphaMap, null);
  // Diffuse scaled for the MToon-tuned lights, shading survives.
  assert.ok(missing.color.r < 0.5 && missing.color.r > 0.3);
  // Loaded textures and their colours are untouched.
  assert.equal(present.map, loadedMap);
  assert.equal(present.color.r, 1);
});

test('generic sway: guesses hair/skirt chains, excludes eyes and limbs', () => {
  const { scene, bones } = buildGenericScene();
  const add = (name, parent, pos) => {
    const b = new THREE.Bone();
    b.name = name;
    b.position.fromArray(pos);
    parent.add(b);
    return b;
  };
  // Hair chain off the head, skirt chain off the hips, tail off hips.
  const hair1 = add('hair_01', bones.Head, [0, 0.1, -0.05]);
  const hair2 = add('hair_02', hair1, [0, -0.15, -0.02]);
  add('hair_03', hair2, [0, -0.15, 0]);
  const skirt1 = add('skirt_01', bones.Hips, [0.1, -0.05, 0]);
  add('skirt_02', skirt1, [0.02, -0.2, 0]);
  // Must not sway: eye, bust, weapon in hand area, arm decoration.
  add('eye_L', bones.Head, [0.03, 0.05, 0.08]);
  add('bust_L', bones.Chest, [0.08, 0, 0.1]);
  add('sleeve_01', bones.LeftLowerArm, [0.1, 0, 0]);
  const adapter = createGenericHumanoid(scene, 'model.glb', { sway: true });
  assert.deepEqual(
    [...adapter.swayBoneNames].sort(),
    ['hair_01', 'hair_02', 'hair_03', 'skirt_01', 'skirt_02'],
  );
  assert.ok(adapter.springBoneManager);
  // Turn the head; hair should lag instead of following rigidly.
  adapter.humanoid.getNormalizedBoneNode('head').rotation.y = 0.8;
  let hairAngle = 0;
  for (let i = 0; i < 30; i++) {
    adapter.update(1 / 45);
    hairAngle = Math.max(
      hairAngle, hair2.quaternion.angleTo(new THREE.Quaternion()));
  }
  assert.ok(hairAngle > 0.01, `hair angle ${hairAngle}`);
  // Disabling restores rest rotations live.
  adapter.setSwayEnabled(false);
  assert.ok(hair1.quaternion.angleTo(new THREE.Quaternion()) < 1e-6);
  adapter.update(1 / 45);
  assert.ok(hair1.quaternion.angleTo(new THREE.Quaternion()) < 1e-6);
});

test('generic sway: FBX nested skeleton copies are not sway joints', () => {
  // FBXLoader duplicates the skeleton per skinned mesh, nesting
  // each copy inside the original bone at the same position
  // (head/head/..., hair_01/hair_01/...). Those copies filled
  // the joint cap and gave joints zero-length tails, so FBX
  // models never swayed.
  const { scene, bones } = buildGenericScene();
  const add = (name, parent, pos) => {
    const b = new THREE.Bone();
    b.name = name;
    b.position.fromArray(pos);
    parent.add(b);
    return b;
  };
  const hair1 = add('hair_01', bones.Head, [0, 0.1, -0.05]);
  const hair2 = add('hair_02', hair1, [0, -0.15, -0.02]);
  add('hair_03', hair2, [0, -0.15, 0]);
  // Nested copies like FBXLoader produces, incl. a copy of the
  // mapped head bone itself hanging off the head.
  const headCopy = add(bones.Head.name, bones.Head, [0, 0, 0]);
  const hair1Copy = add('hair_01', hair1, [0, 0, 0]);
  add('hair_02', hair1Copy, [0, -0.15, -0.02]);
  add('hair_01', headCopy, [0, 0.1, -0.05]);
  const adapter = createGenericHumanoid(scene, 'model.fbx', { sway: true });
  assert.deepEqual(
    [...adapter.swayBoneNames].sort(),
    ['hair_01', 'hair_02', 'hair_03'],
  );
  adapter.humanoid.getNormalizedBoneNode('head').rotation.y = 0.8;
  let hairAngle = 0;
  for (let i = 0; i < 30; i++) {
    adapter.update(1 / 45);
    hairAngle = Math.max(
      hairAngle, hair2.quaternion.angleTo(new THREE.Quaternion()));
  }
  assert.ok(hairAngle > 0.01, `hair angle ${hairAngle}`);
});

test('generic sway: off unless requested (PMX keeps Bullet)', () => {
  const { scene, bones } = buildGenericScene();
  const hair = new THREE.Bone();
  hair.name = 'hair_01';
  hair.position.set(0, 0.1, -0.05);
  bones.Head.add(hair);
  const adapter = createGenericHumanoid(scene, 'model.pmx');
  assert.equal(adapter.springBoneManager, null);
  assert.deepEqual(adapter.swayBoneNames, []);
});

test('fbx textures: textureless re-export tames white and reports', () => {
  // Blender materials wired image -> Material Output (no
  // Principled BSDF) export with no texture references, diffuse
  // 0.8 grey, default shininess: plain white, no load failure.
  const root = new THREE.Group();
  const mats = ['body', 'hair', 'helmet', 'eye'].map((name) =>
    new THREE.MeshPhongMaterial({
      name, color: 0xcccccc, specular: 0xcccccc, shininess: 36,
    }));
  for (const m of mats) root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m));
  const { materials } = tameTexturelessFbxMaterials(root);
  assert.deepEqual(materials, ['body', 'hair', 'helmet', 'eye']);
  for (const m of mats) {
    assert.ok(m.color.r < 0.5 && m.color.r > 0.3, `color ${m.color.r}`);
    assert.equal(m.specular.r, 0);
  }
  // Textured or single-material models are left alone.
  const textured = new THREE.Group();
  const withMap = new THREE.MeshPhongMaterial({ color: 0xcccccc });
  withMap.map = new THREE.Texture();
  textured.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), withMap));
  assert.deepEqual(tameTexturelessFbxMaterials(textured).materials, []);
  const single = new THREE.Group();
  single.add(new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshPhongMaterial({ color: 0xcccccc }),
  ));
  assert.deepEqual(tameTexturelessFbxMaterials(single).materials, []);
});

test('detectHumanoid accepts VRChat suffix rigs (Felis/YUI)', () => {
  const felis = [
    'Hips', 'Spine', 'Chest', 'Neck', 'Head',
    'ShoulderL', 'UpperArmL', 'LowerArmL', 'HandL',
    'ShoulderR', 'UpperArmR', 'LowerArmR', 'HandR',
    'UpperLegL', 'LowerLegL', 'FootL', 'ToesL',
    'UpperLegR', 'LowerLegR', 'FootR', 'ToesR',
    'IndexProximalL', 'ThumbDistalR',
  ];
  const d = detectHumanoid(felis);
  assert.equal(d.ok, true);
  assert.equal(d.scheme, 'vrcSuffix');
  assert.equal(mapBoneName('Upper_armR'), 'rightUpperArm'); // YUI
  assert.equal(mapBoneName('Upper_legL'), 'leftUpperLeg');
  assert.equal(mapBoneName('index_proximalR'), 'rightIndexProximal');
});

test('fbx textures: guessed by material name (VRChat .mat colour)', async () => {
  assert.ok(guessedTextureUrls('Body', 'file:///m/Felis.fbx')
    .includes('file:///m/tex/Body_Base.png'));
  assert.deepEqual(guessedTextureUrls('Material.005', 'file:///m/x.fbx'), []);
  const root = new THREE.Group();
  const body = new THREE.MeshPhongMaterial({
    name: 'Body', color: 0xcccccc, specular: 0xcccccc, shininess: 36,
  });
  const other = new THREE.MeshPhongMaterial({ name: 'Material.001', color: 0xcccccc });
  root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), body));
  root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), other));
  const filled = await fillGuessedTextures(root, 'file:///m/Felis.fbx',
    async (url) => (url.endsWith('tex/Body_Base.png') ? new THREE.Texture() : null));
  assert.deepEqual(filled, ['Body']);
  assert.ok(body.map);
  // Diffuse scaled for the scene lights, and Blender's default
  // Phong specular tamed so the costume does not turn silver.
  assert.ok(body.color.r < 0.75, `color ${body.color.r}`);
  assert.ok(body.specular.r < 0.1, `specular ${body.specular.r}`);
  assert.equal(other.map, null);
  // A map whose image never loaded (YUI Material.001 referencing
  // a texture that is not beside the model) is guessed for too,
  // by mesh name, instead of pruning to grey.
  const cuff = new THREE.MeshPhongMaterial({ name: 'Material.002', color: 0xcccccc });
  cuff.map = new THREE.Texture(); // image-less: load failed
  const cuffMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cuff);
  cuffMesh.name = 'Customization001';
  const root2 = new THREE.Group();
  root2.add(cuffMesh);
  const filled2 = await fillGuessedTextures(root2, 'file:///m/YUI_1.fbx',
    async (url) => (url.endsWith('tex/Customization.png') ? new THREE.Texture() : null));
  assert.deepEqual(filled2, ['Material.002']);
  assert.ok(cuff.map);
});

import { createToonToggle } from '../src/generic-toon.js';

test('generic toon: sidecar swaps materials and restores', () => {
  const root = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshPhongMaterial({ name: 'Body' }));
  body.name = 'BodyMesh';
  const other = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshPhongMaterial({ name: 'Unrelated' }));
  root.add(body, other);
  const toggle = createToonToggle(root, {
    materials: {
      Body: {
        useShadow: 1, shadowColor: [0.82, 0.76, 0.85],
        useRim: 1, rimColor: [0.5, 0.46, 0.42], rimBorder: 0.75,
      },
    },
    meshes: {},
  });
  assert.equal(toggle.count, 1);
  const original = body.material;
  toggle.setEnabled(true);
  assert.equal(body.material.isMeshToonMaterial, true);
  assert.equal(other.material.isMeshToonMaterial, undefined);
  toggle.setEnabled(false);
  assert.equal(body.material, original);
  // No sidecar: nothing swaps (existing display untouched).
  assert.equal(createToonToggle(root, null).count, 0);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
const UnityPackage = requireCjs('../unitypackage.js');

// Minimal tar writer for building .unitypackage fixtures.
function tarEntry(name, data) {
  const buf = Buffer.alloc(512 + Math.ceil(data.length / 512) * 512);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8, 'ascii');
  buf.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  buf.write('00000000000\0', 136, 12, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write('0', 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  let sum = 0;
  for (const b of buf.subarray(0, 512)) sum += b;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  data.copy(buf, 512);
  return buf;
}
function buildUnityPackage(assets) {
  // assets: [{guid, pathname, data:Buffer|string}]
  const chunks = [];
  for (const a of assets) {
    chunks.push(tarEntry(a.guid + '/pathname', Buffer.from(a.pathname + '\n')));
    chunks.push(tarEntry(a.guid + '/asset',
      Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data)));
    chunks.push(tarEntry(a.guid + '/asset.meta', Buffer.from('guid: ' + a.guid + '\n')));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('unitypackage: converts avatar with textures, mat and toon sidecar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dear-vrm-up-'));
  const pkg = path.join(dir, 'avatar.unitypackage');
  const fbx = Buffer.concat([
    Buffer.from('Kaydara FBX Binary  \0'),
    Buffer.from('Customization_LIGHT.png\0'),
    Buffer.alloc(4096, 7),
  ]);
  fs.writeFileSync(pkg, buildUnityPackage([
    { guid: 'a'.repeat(32), pathname: 'Assets/Avatar/Avatar.fbx', data: fbx },
    { guid: 'b'.repeat(32), pathname: 'Assets/Avatar/tex/Costume_LIGHT.png', data: Buffer.from('PNGDATA') },
    { guid: 'c'.repeat(32), pathname: 'Assets/Avatar/tex/body.png', data: Buffer.from('PNG2') },
    {
      guid: 'd'.repeat(32), pathname: 'Assets/Avatar/Customization.mat',
      data: '%YAML\nMaterial:\n  m_SavedProperties:\n    m_TexEnvs:\n    - _MainTex:\n        m_Texture: {fileID: 2800000, guid: ' + 'b'.repeat(32) + ', type: 3}\n'
        + '    m_Floats:\n    - _UseShadow: 1\n    - _UseRim: 1\n    - _RimBorder: 0.75\n'
        + '    m_Colors:\n    - _ShadowColor: {r: 0.82, g: 0.76, b: 0.85, a: 1}\n',
    },
    {
      guid: 'e'.repeat(32), pathname: 'Assets/Avatar/Avatar.prefab',
      data: '%YAML\n--- !u!1 &100\nGameObject:\n  m_Name: Stocking\n'
        + '--- !u!23 &200\nMeshRenderer:\n  m_GameObject: {fileID: 100}\n'
        + '  m_Materials:\n  - {fileID: 2100000, guid: ' + 'd'.repeat(32) + ', type: 2}\n',
    },
  ]));
  const cache = path.join(dir, 'cache');
  const first = UnityPackage.resolveUnityPackage(pkg, cache);
  assert.equal(first.converted, true);
  assert.match(first.modelPath, /Avatar\.fbx$/);
  const outDir = path.dirname(first.modelPath);
  // Texture placed under its own name, the material name, the
  // mesh name and the FBX-referenced (mismatched) name.
  for (const name of ['Costume_LIGHT.png', 'Customization.png', 'Stocking.png', 'Customization_LIGHT.png']) {
    assert.ok(fs.existsSync(path.join(outDir, 'tex', name)), name);
    assert.ok(fs.existsSync(path.join(outDir, 'Avatar.fbm', name)), name);
  }
  const sidecar = JSON.parse(fs.readFileSync(path.join(outDir, 'dear-vrm-toon.json'), 'utf8'));
  assert.equal(sidecar.materials.Customization.useShadow, 1);
  assert.deepEqual(sidecar.materials.Customization.shadowColor, [0.82, 0.76, 0.85]);
  assert.equal(sidecar.meshes.Stocking, 'Customization');
  // Second resolve reuses the cache.
  const second = UnityPackage.resolveUnityPackage(pkg, cache);
  assert.equal(second.converted, false);
  assert.equal(second.modelPath, first.modelPath);
});

test('unitypackage: honest errors for missing or ambiguous models', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dear-vrm-up-'));
  const noModel = path.join(dir, 'empty.unitypackage');
  fs.writeFileSync(noModel, buildUnityPackage([
    { guid: 'a'.repeat(32), pathname: 'Assets/readme.txt', data: 'hello' },
  ]));
  assert.throws(
    () => UnityPackage.resolveUnityPackage(noModel, path.join(dir, 'c1')),
    /人型モデル/);
  const twoModels = path.join(dir, 'two.unitypackage');
  fs.writeFileSync(twoModels, buildUnityPackage([
    { guid: 'a'.repeat(32), pathname: 'Assets/Alice.fbx', data: Buffer.alloc(5000, 1) },
    { guid: 'b'.repeat(32), pathname: 'Assets/Bob.fbx', data: Buffer.alloc(4900, 2) },
  ]));
  assert.throws(
    () => UnityPackage.resolveUnityPackage(twoModels, path.join(dir, 'c2')),
    /複数/);
  const broken = path.join(dir, 'broken.unitypackage');
  fs.writeFileSync(broken, Buffer.from('not a gzip'));
  assert.throws(
    () => UnityPackage.resolveUnityPackage(broken, path.join(dir, 'c3')),
    /展開できません/);
  // Android variant does not count as a rival.
  const withAndroid = path.join(dir, 'android.unitypackage');
  fs.writeFileSync(withAndroid, buildUnityPackage([
    { guid: 'a'.repeat(32), pathname: 'Assets/Felis.fbx', data: Buffer.alloc(5000, 1) },
    { guid: 'b'.repeat(32), pathname: 'Assets/Felis_android.fbx', data: Buffer.alloc(4900, 2) },
  ]));
  const resolved = UnityPackage.resolveUnityPackage(withAndroid, path.join(dir, 'c4'));
  assert.match(resolved.modelPath, /Felis\.fbx$/);
});
