// Humanoid bone-name mapping for v2.0 model/motion formats.
//
// Dear VRM's renderer and motion retargeting speak three-vrm humanoid
// bone names (hips, spine, leftUpperArm, ...). Models and motions in
// other formats name the same bones differently:
//   - Mixamo:        mixamorigHips, mixamorigLeftArm, ...
//   - Unity Humanoid / VRM normalized: Hips, LeftUpperArm, ... (also
//     the lowercase snake_case form Blender's VRM addon exports)
//   - Unreal Engine: pelvis, spine_01, upperarm_l, thigh_r, ...
//   - VRM standard:  J_Bip_C_Hips, J_Bip_L_UpperArm, ...
//   - MMD (PMX/VMD): センター, 上半身, 左腕, 右ひざ, ...
//
// This module is pure data + lookup (no three.js import) so it can be
// unit-tested in plain Node. detectHumanoid() is the gate for generic
// glTF/FBX models: if the required bones are not found under any known
// naming scheme, the caller must show an honest error instead of
// loading a broken model.

// Bones a model must have for Dear VRM's motions/gaze to make sense.
// Fingers, toes, shoulders and upperChest are optional (many rigs
// lack them; motions simply skip those tracks).
export const REQUIRED_BONES = [
  'hips', 'spine', 'neck', 'head',
  'leftUpperArm', 'leftLowerArm', 'leftHand',
  'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot',
  'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
];

// Parent chain of the normalized humanoid rig, used to build proxy
// hierarchies for generic models. Optional bones slot in when present.
export const HUMANOID_PARENT = {
  hips: null,
  spine: 'hips',
  chest: 'spine',
  upperChest: 'chest',
  neck: 'upperChest',
  head: 'neck',
  leftShoulder: 'upperChest',
  leftUpperArm: 'leftShoulder',
  leftLowerArm: 'leftUpperArm',
  leftHand: 'leftLowerArm',
  rightShoulder: 'upperChest',
  rightUpperArm: 'rightShoulder',
  rightLowerArm: 'rightUpperArm',
  rightHand: 'rightLowerArm',
  leftUpperLeg: 'hips',
  leftLowerLeg: 'leftUpperLeg',
  leftFoot: 'leftLowerLeg',
  leftToes: 'leftFoot',
  rightUpperLeg: 'hips',
  rightLowerLeg: 'rightUpperLeg',
  rightFoot: 'rightLowerLeg',
  rightToes: 'rightFoot',
};

// Fingers chain off the hand (thumb has an extra metacarpal joint).
// They must be in HUMANOID_PARENT: the generic adapter builds its
// proxy hierarchy and its per-frame transfer loop from this table,
// so bones missing here get a proxy that motion tracks can drive
// but that never transfers onto the real model (fingers stayed
// frozen on PMX/glTF while VRM, whose normalized rig includes
// fingers, moved). Insertion order keeps parents before children.
for (const side of ['left', 'right']) {
  HUMANOID_PARENT[side + 'ThumbMetacarpal'] = side + 'Hand';
  HUMANOID_PARENT[side + 'ThumbProximal'] = side + 'ThumbMetacarpal';
  HUMANOID_PARENT[side + 'ThumbDistal'] = side + 'ThumbProximal';
  for (const finger of ['Index', 'Middle', 'Ring', 'Little']) {
    HUMANOID_PARENT[side + finger + 'Proximal'] = side + 'Hand';
    HUMANOID_PARENT[side + finger + 'Intermediate'] = side + finger + 'Proximal';
    HUMANOID_PARENT[side + finger + 'Distal'] = side + finger + 'Intermediate';
  }
}

const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'];
const FINGER_JOINTS = ['Proximal', 'Intermediate', 'Distal'];

// Build one naming scheme from a per-side template.
// template(side) returns { sourceSuffix: humanoidSuffix } where side is
// the scheme's side marker ('Left'/'L'/'l'/...). Center bones are
// given explicitly.
function scheme(center, sideMarkers, sideTemplate) {
  const map = { ...center };
  for (const [marker, side] of Object.entries(sideMarkers)) {
    for (const [src, dst] of Object.entries(sideTemplate(marker))) {
      map[src] = side + dst;
    }
  }
  return map;
}

const mixamoMap = scheme(
  {
    mixamorigHips: 'hips',
    mixamorigSpine: 'spine',
    mixamorigSpine1: 'chest',
    mixamorigSpine2: 'upperChest',
    mixamorigNeck: 'neck',
    mixamorigHead: 'head',
  },
  { Left: 'left', Right: 'right' },
  (s) => {
    const m = {
      [`mixamorig${s}Shoulder`]: 'Shoulder',
      [`mixamorig${s}Arm`]: 'UpperArm',
      [`mixamorig${s}ForeArm`]: 'LowerArm',
      [`mixamorig${s}Hand`]: 'Hand',
      [`mixamorig${s}UpLeg`]: 'UpperLeg',
      [`mixamorig${s}Leg`]: 'LowerLeg',
      [`mixamorig${s}Foot`]: 'Foot',
      [`mixamorig${s}ToeBase`]: 'Toes',
    };
    // Mixamo thumb joints are offset by one vs VRM naming:
    // Thumb1 is the metacarpal.
    m[`mixamorig${s}HandThumb1`] = 'ThumbMetacarpal';
    m[`mixamorig${s}HandThumb2`] = 'ThumbProximal';
    m[`mixamorig${s}HandThumb3`] = 'ThumbDistal';
    for (const f of FINGERS.slice(1)) {
      FINGER_JOINTS.forEach((j, i) => {
        m[`mixamorig${s}Hand${f}${i + 1}`] = f + j;
      });
    }
    return m;
  },
);

// Unity Humanoid names equal the VRM humanoid names capitalized.
// Also covers models exported from Unity with these bone names.
const unityMap = scheme(
  {
    Hips: 'hips', Spine: 'spine', Chest: 'chest',
    UpperChest: 'upperChest', Neck: 'neck', Head: 'head',
  },
  { Left: 'left', Right: 'right' },
  (s) => {
    const m = {};
    for (const part of ['Shoulder', 'UpperArm', 'LowerArm', 'Hand',
      'UpperLeg', 'LowerLeg', 'Foot', 'Toes']) {
      m[s + part] = part;
    }
    for (const f of FINGERS) {
      for (const j of FINGER_JOINTS) m[`${s}${f}${j}`] = f + j;
    }
    m[`${s}ThumbMetacarpal`] = 'ThumbMetacarpal';
    return m;
  },
);

// Unreal Engine mannequin bone names. Renderpeople-style FBX exports
// use the same lowercase scheme with hip/shoulder/upperleg/lowerleg
// instead of pelvis/clavicle/thigh/calf, so both spellings map here.
const unrealMap = scheme(
  {
    pelvis: 'hips', hip: 'hips', spine_01: 'spine', spine_02: 'chest',
    spine_03: 'upperChest', neck_01: 'neck', neck: 'neck', head: 'head',
  },
  { l: 'left', r: 'right' },
  (s) => {
    const m = {
      [`clavicle_${s}`]: 'Shoulder',
      [`shoulder_${s}`]: 'Shoulder',
      [`upperarm_${s}`]: 'UpperArm',
      [`lowerarm_${s}`]: 'LowerArm',
      [`hand_${s}`]: 'Hand',
      [`thigh_${s}`]: 'UpperLeg',
      [`upperleg_${s}`]: 'UpperLeg',
      [`calf_${s}`]: 'LowerLeg',
      [`lowerleg_${s}`]: 'LowerLeg',
      [`foot_${s}`]: 'Foot',
      [`ball_${s}`]: 'Toes',
    };
    // thumb_01 is the metacarpal, matching UE mannequin layout.
    m[`thumb_01_${s}`] = 'ThumbMetacarpal';
    m[`thumb_02_${s}`] = 'ThumbProximal';
    m[`thumb_03_${s}`] = 'ThumbDistal';
    for (const [src, dst] of [['index', 'Index'], ['middle', 'Middle'],
      ['ring', 'Ring'], ['pinky', 'Little']]) {
      FINGER_JOINTS.forEach((j, i) => {
        m[`${src}_0${i + 1}_${s}`] = dst + j;
      });
    }
    return m;
  },
);

// VRM standard bone names (VRoid / Blender VRM addon raw armature).
const vrmStandardMap = scheme(
  {
    J_Bip_C_Hips: 'hips', J_Bip_C_Spine: 'spine', J_Bip_C_Chest: 'chest',
    J_Bip_C_UpperChest: 'upperChest', J_Bip_C_Neck: 'neck',
    J_Bip_C_Head: 'head',
  },
  { L: 'left', R: 'right' },
  (s) => {
    const m = {};
    for (const part of ['Shoulder', 'UpperArm', 'LowerArm', 'Hand',
      'UpperLeg', 'LowerLeg', 'Foot']) {
      m[`J_Bip_${s}_${part}`] = part;
    }
    m[`J_Bip_${s}_ToeBase`] = 'Toes';
    m[`J_Bip_${s}_Thumb1`] = 'ThumbMetacarpal';
    m[`J_Bip_${s}_Thumb2`] = 'ThumbProximal';
    m[`J_Bip_${s}_Thumb3`] = 'ThumbDistal';
    for (const f of FINGERS.slice(1)) {
      FINGER_JOINTS.forEach((j, i) => {
        m[`J_Bip_${s}_${f}${i + 1}`] = f + j;
      });
    }
    return m;
  },
);

// Normalized names as exported by Blender's VRM addon humanoid
// armature. FBXLoader strips '.' from node names, so 'upper_arm.L'
// arrives as 'upper_armL'; both forms are listed.
const normalizedMap = (() => {
  const map = {
    hips: 'hips', spine: 'spine', chest: 'chest',
    upper_chest: 'upperChest', neck: 'neck', head: 'head',
  };
  const parts = {
    shoulder: 'Shoulder', upper_arm: 'UpperArm', lower_arm: 'LowerArm',
    hand: 'Hand', upper_leg: 'UpperLeg', lower_leg: 'LowerLeg',
    foot: 'Foot', toes: 'Toes',
    thumb_proximal: 'ThumbMetacarpal',
    thumb_intermediate: 'ThumbProximal',
    thumb_distal: 'ThumbDistal',
  };
  for (const f of ['index', 'middle', 'ring', 'little']) {
    const cap = f[0].toUpperCase() + f.slice(1);
    parts[`${f}_proximal`] = cap + 'Proximal';
    parts[`${f}_intermediate`] = cap + 'Intermediate';
    parts[`${f}_distal`] = cap + 'Distal';
  }
  for (const [suffix, side] of [['L', 'left'], ['R', 'right']]) {
    for (const [src, dst] of Object.entries(parts)) {
      map[src + suffix] = side + dst;
      map[`${src}.${suffix}`] = side + dst;
    }
  }
  return map;
})();

// MMD standard bone names (PMX models and VMD motions).
// Notes:
// - センター (center) is the root translation bone; hips rotation
//   lives on 下半身 in classic rigs, but many modern models put the
//   pelvis rotation on センター/腰. We map 腰 (when present) to hips
//   and treat センター as the hips translation source in vmd.js.
// - 上半身2 is the upper chest when present.
// - IK bones (左足ＩＫ etc.) are intentionally not mapped: Dear VRM
//   plays FK motions, and VMD leg IK would need an IK solver pass.
const mmdMap = scheme(
  {
    '腰': 'hips',
    '下半身': 'hips',
    '上半身': 'spine',
    '上半身2': 'upperChest',
    '首': 'neck',
    '頭': 'head',
  },
  { '左': 'left', '右': 'right' },
  (s) => ({
    [`${s}肩`]: 'Shoulder',
    [`${s}腕`]: 'UpperArm',
    [`${s}ひじ`]: 'LowerArm',
    [`${s}手首`]: 'Hand',
    [`${s}足`]: 'UpperLeg',
    [`${s}ひざ`]: 'LowerLeg',
    [`${s}足首`]: 'Foot',
    [`${s}つま先`]: 'Toes',
    [`${s}親指０`]: 'ThumbMetacarpal',
    [`${s}親指１`]: 'ThumbProximal',
    [`${s}親指２`]: 'ThumbDistal',
    [`${s}人指１`]: 'IndexProximal',
    [`${s}人指２`]: 'IndexIntermediate',
    [`${s}人指３`]: 'IndexDistal',
    [`${s}中指１`]: 'MiddleProximal',
    [`${s}中指２`]: 'MiddleIntermediate',
    [`${s}中指３`]: 'MiddleDistal',
    [`${s}薬指１`]: 'RingProximal',
    [`${s}薬指２`]: 'RingIntermediate',
    [`${s}薬指３`]: 'RingDistal',
    [`${s}小指１`]: 'LittleProximal',
    [`${s}小指２`]: 'LittleIntermediate',
    [`${s}小指３`]: 'LittleDistal',
  }),
);

// Custom Blender rigs exported to glTF (bone names as authored,
// '.' stripped by GLTFLoader: 'shoulder.L' -> 'shoulderL'). The
// chain is named by segment: spine is the pelvis root and
// spine001-003 climb the torso; shoulder/elbow/arm/hand and
// thigh/foot/top/top2 are the four-bone limb chains. Several names
// collide with other schemes ('spine', 'footL'), so this scheme is
// only used when it wins detection as a whole (see detectHumanoid)
// and is deliberately kept out of BONE_NAME_MAP, which motion
// retargeting uses name-by-name.
const blenderCustomMap = (() => {
  const map = {
    spine: 'hips',
    spine001: 'spine', 'spine.001': 'spine',
    spine002: 'chest', 'spine.002': 'chest',
    spine003: 'upperChest', 'spine.003': 'upperChest',
    neck: 'neck', head: 'head',
  };
  const parts = {
    shoulder: 'Shoulder', elbow: 'UpperArm', arm: 'LowerArm',
    hand: 'Hand', thigh: 'UpperLeg', foot: 'LowerLeg',
    top: 'Foot', top2: 'Toes',
    thumb1: 'ThumbProximal', thumb2: 'ThumbDistal',
    finger11: 'IndexProximal', finger12: 'IndexIntermediate',
    finger21: 'MiddleProximal', finger22: 'MiddleIntermediate',
    finger31: 'RingProximal', finger32: 'RingIntermediate',
    finger41: 'LittleProximal', finger42: 'LittleIntermediate',
  };
  for (const [suffix, side] of [['L', 'left'], ['R', 'right']]) {
    for (const [src, dst] of Object.entries(parts)) {
      map[src + suffix] = side + dst;
      map[`${src}.${suffix}`] = side + dst;
    }
  }
  return map;
})();

// Japanese game rigs with romaji bone names (e.g. Sketchfab rips of
// Japanese titles): center/kosi/mune/kubi/face climb the torso,
// kata/ude1-3 are shoulder/upper/lower/hand, asi1-4 are
// upper leg/shin/foot/toes, and fingers are oya/hito/naka/kusu/koyu
// (thumb/index/middle/ring/little). '_c_n' / '_l_n' / '_r_n' mark
// center/left/right normal bones; '_sup' helper bones are unmapped.
const jpRomajiMap = scheme(
  {
    center_c_n: 'hips', kosi_c_n: 'spine', mune_c_n: 'chest',
    kubi_c_n: 'neck', face_c_n: 'head',
  },
  { l: 'left', r: 'right' },
  (s) => {
    const m = {
      [`kata_${s}_n`]: 'Shoulder',
      [`ude1_${s}_n`]: 'UpperArm',
      [`ude2_${s}_n`]: 'LowerArm',
      [`ude3_${s}_n`]: 'Hand',
      [`asi1_${s}_n`]: 'UpperLeg',
      [`asi2_${s}_n`]: 'LowerLeg',
      [`asi3_${s}_n`]: 'Foot',
      [`asi4_${s}_n`]: 'Toes',
    };
    const fingers = {
      oya: 'Thumb', hito: 'Index', naka: 'Middle',
      kusu: 'Ring', koyu: 'Little',
    };
    for (const [src, dst] of Object.entries(fingers)) {
      FINGER_JOINTS.forEach((j, i) => {
        m[`${src}${i + 1}_${s}_n`] = dst + j;
      });
    }
    return m;
  },
);

// VRChat avatar rigs: Unity Humanoid part names with the side as a
// bare suffix ('UpperArmL', 'HandR'), sometimes snake_case
// ('Upper_armR', 'index_proximalL'). Found in Felis / YUI
// .unitypackage exports; centre bones keep Unity names.
const vrcSuffixMap = scheme(
  {
    Hips: 'hips', Spine: 'spine', Chest: 'chest',
    UpperChest: 'upperChest', Neck: 'neck', Head: 'head',
  },
  { L: 'left', R: 'right' },
  (s) => {
    const m = {};
    for (const part of ['Shoulder', 'UpperArm', 'LowerArm', 'Hand',
      'UpperLeg', 'LowerLeg', 'Foot', 'Toes']) {
      m[part + s] = part;
    }
    for (const [src, dst] of [['Upper_arm', 'UpperArm'],
      ['Lower_arm', 'LowerArm'], ['Upper_leg', 'UpperLeg'],
      ['Lower_leg', 'LowerLeg']]) {
      m[src + s] = dst;
    }
    for (const f of FINGERS) {
      for (const j of FINGER_JOINTS) m[`${f}${j}${s}`] = f + j;
      const lower = f.toLowerCase();
      for (const j of FINGER_JOINTS) {
        m[`${lower}_${j.toLowerCase()}${s}`] = f + j;
      }
    }
    return m;
  },
);

export const BONE_NAME_SCHEMES = {
  mixamo: mixamoMap,
  unity: unityMap,
  vrcSuffix: vrcSuffixMap,
  unreal: unrealMap,
  vrmStandard: vrmStandardMap,
  normalized: normalizedMap,
  mmd: mmdMap,
  blenderCustom: blenderCustomMap,
  jpRomaji: jpRomajiMap,
};

// Every known source name -> humanoid name. Later schemes win on
// collision; collisions are same-meaning names (e.g. 'head'), so the
// winner does not matter.
export const BONE_NAME_MAP = Object.assign(
  {}, mixamoMap, unityMap, vrcSuffixMap, unrealMap, vrmStandardMap,
  normalizedMap, mmdMap,
);

// Sketchfab's glTF exporter appends a global node index to every
// name ('spine_66', 'shoulder.L_31', 'center_c_n_123'), which hides
// otherwise-known bone names. Stripping a trailing '_<digits>' is
// only ever a fallback after an exact miss, so schemes whose names
// legitimately end in digits (Unreal 'spine_01') still match exact
// first and are never stripped.
export function stripNodeIndexSuffix(name) {
  return String(name).replace(/_\d+$/, '');
}

// Look up one bone name. Returns the humanoid name or null.
// Tolerates common decorations: namespace prefixes ('Armature|Hips',
// 'mixamorig:Hips' already covered by exact names) and a leading
// 'mixamorig:' style prefix separated by ':'.
export function mapBoneName(name) {
  if (!name) return null;
  if (BONE_NAME_MAP[name]) return BONE_NAME_MAP[name];
  const tail = String(name).split(/[|:]/).pop();
  return BONE_NAME_MAP[tail]
    || BONE_NAME_MAP[stripNodeIndexSuffix(tail)] || null;
}

// Decide whether a set of bone names forms a humanoid rig Dear VRM
// can drive. Returns:
//   { ok, bones: { humanoidName: sourceName }, missing: [humanoidName],
//     scheme: best-matching scheme name or null }
// When several source bones map to the same humanoid bone (e.g. MMD
// 腰 and 下半身 both -> hips), the first in the input order wins, so
// callers should pass bones in hierarchy order.
export function detectHumanoid(boneNames) {
  const names = boneNames || [];
  // Score each scheme on its own: names collide across schemes
  // ('spine' is the spine in one rig and the pelvis root in a
  // custom Blender rig), so the winning scheme's mapping is taken
  // whole instead of merging name-by-name.
  let scheme = null;
  let bones = {};
  let bestRequired = -1;
  let bestHits = -1;
  for (const [schemeName, map] of Object.entries(BONE_NAME_SCHEMES)) {
    const candidate = {};
    let hits = 0;
    for (const name of names) {
      const humanoid = map[name] || map[stripNodeIndexSuffix(name)];
      if (!humanoid) continue;
      hits++;
      if (!(humanoid in candidate)) candidate[humanoid] = name;
    }
    const required = REQUIRED_BONES.filter((b) => b in candidate).length;
    if (required > bestRequired
      || (required === bestRequired && hits > bestHits)) {
      scheme = schemeName;
      bones = candidate;
      bestRequired = required;
      bestHits = hits;
    }
  }
  if (bestHits === 0) scheme = null;
  // Fill optional bones the winning scheme lacks from other schemes,
  // without overwriting its choices or reusing a source bone.
  const used = new Set(Object.values(bones));
  for (const name of names) {
    if (used.has(name)) continue;
    const humanoid = mapBoneName(name);
    if (humanoid && !(humanoid in bones)) {
      bones[humanoid] = name;
      used.add(name);
    }
  }
  const missing = REQUIRED_BONES.filter((b) => !(b in bones));
  return {
    ok: missing.length === 0, bones, missing, scheme,
    boneCount: names.length,
  };
}

// User-facing explanation when a model is not a recognizable humanoid.
// Plain wording, no implementation detail beyond what helps the user
// pick a different file.
export function humanoidErrorMessage(detection, fileLabel) {
  const found = Object.keys(detection.bones).length;
  const label = fileLabel ? `「${fileLabel}」は` : 'このモデルは';
  if (detection.boneCount === 0) {
    return `${label}ボーン（骨格）のない静的なメッシュのため読み込めませんでした。`
      + 'モーションを再生するには、リギング済みの人型モデルが必要です。';
  }
  if (found === 0) {
    return `${label}人型のボーンが見つからないため読み込めませんでした。`
      + '人型モデルのファイルを選んでください。';
  }
  return `${label}人型モデルとして認識できませんでした`
    + `（不足しているボーン: ${detection.missing.join(', ')}）。`
    + 'Mixamo / Unity / Unreal などの標準的な骨名の人型モデルを選んでください。';
}
