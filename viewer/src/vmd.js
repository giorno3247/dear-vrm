// VMD (Vocaloid Motion Data) motion loading for v2.0.
//
// A .vmd file is a simple binary format: a 30-byte signature, a
// 20-byte model name (Shift_JIS), then counted sections of bone
// keyframes, morph keyframes, camera, light and self-shadow frames.
// Dear VRM only needs the bone keyframes; morph (expression) frames
// are counted and logged but not played, matching the VRMA policy
// (the app drives blink/lip-sync/expressions itself).
//
// Bone names are the MMD standard names and are mapped through
// humanoid-bones.js. Keyframe times are in 30fps frames.
//
// Coordinate conversion: MMD is left-handed with +Z toward the
// viewer; three.js/VRM is right-handed with the model facing +Z.
// Mirroring Z converts a rotation quaternion (x, y, z, w) to
// (-x, -y, z, w) and a position (x, y, z) to (x, y, -z). Verified
// on the user's PC 2026-12-31: correct for PMX/glTF generic models
// and VRM 1.x. VRM 0.x normalized rigs face -Z, so they need the
// same extra flip the FBX retarget applies (mixamo.js): negate
// quaternion x/z and position x/z on top, giving (x, -y, -z, w)
// and (-x, y, z). Without it VRM 0.x models mirror front/back.
//
// Interpolation: every keyframe carries cubic-Bezier easing curves
// (X/Y/Z position + rotation) in its 64 interpolation bytes.
// Ignoring them (plain slerp/lerp) makes joints move at constant
// speed and look stiff, so tracks get a Bezier interpolant below.
// The curve stored on a keyframe governs the segment ENDING at
// that keyframe (MMD spec, same as three.js MMDLoader).
//
// センター and グルーブ both carry whole-body translation (dance
// motions put the vertical bounce in グルーブ); both fold into
// hips position, and グルーブ rotation composes into hips rotation.
// Legs in dance VMDs are IK-driven: there are no ひざ keyframes,
// only 足ＩＫ targets, so knees would stay locked straight. When
// no knee track exists we estimate knee flexion from the IK
// target distance (two-bone law of cosines) and bake a lowerLeg
// track; see bakeKneeFlexion.
import * as THREE from 'three';
import { mapBoneName } from './humanoid-bones.js';

const VMD_FPS = 30;
// MMD units to metres. MMD models are roughly 20 units tall for a
// ~1.6m character, so 0.08 is the conventional factor (three.js
// MMDLoader used the same).
export const MMD_UNIT_TO_METRE = 0.08;

export function isVmdUrl(url) {
  let pathname = String(url || '');
  try { pathname = decodeURIComponent(new URL(pathname).pathname); } catch {}
  return /\.vmd$/i.test(pathname);
}

function readShiftJis(bytes) {
  const end = bytes.indexOf(0);
  const slice = end >= 0 ? bytes.subarray(0, end) : bytes;
  return new TextDecoder('shift_jis').decode(slice).trim();
}

// Parse a VMD ArrayBuffer. Pure function, unit-testable in Node.
// Returns { modelName, boneFrames, morphFrameCount, duration } where
// boneFrames is a Map of bone name -> [{ frame, position, quaternion,
// interpolation }] sorted by frame. Throws on a bad signature.
export function parseVmd(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (buffer.byteLength < 54) throw new Error('VMDファイルが短すぎる');
  const signature = readShiftJis(bytes.subarray(0, 30));
  if (!signature.startsWith('Vocaloid Motion Data')) {
    throw new Error('VMDファイルではない（署名が一致しない）');
  }
  const modelName = readShiftJis(bytes.subarray(30, 50));
  let offset = 50;
  const u32 = () => { const v = view.getUint32(offset, true); offset += 4; return v; };
  const f32 = () => { const v = view.getFloat32(offset, true); offset += 4; return v; };

  const boneCount = u32();
  const boneFrames = new Map();
  let maxFrame = 0;
  for (let i = 0; i < boneCount; i++) {
    const name = readShiftJis(bytes.subarray(offset, offset + 15));
    offset += 15;
    const frame = u32();
    const position = [f32(), f32(), f32()];
    // VMD stores quaternions as (x, y, z, w).
    const quaternion = [f32(), f32(), f32(), f32()];
    const interpolation = Array.from(bytes.subarray(offset, offset + 64));
    offset += 64;
    if (!boneFrames.has(name)) boneFrames.set(name, []);
    boneFrames.get(name).push({ frame, position, quaternion, interpolation });
    if (frame > maxFrame) maxFrame = frame;
  }
  for (const frames of boneFrames.values()) {
    frames.sort((a, b) => a.frame - b.frame);
  }

  // Morph section follows; count only (expressions are app-driven).
  let morphFrameCount = 0;
  if (offset + 4 <= buffer.byteLength) {
    morphFrameCount = u32();
    offset += morphFrameCount * (15 + 4 + 4);
  }
  // Camera/light/self-shadow/IK sections are not needed.

  return {
    modelName,
    boneFrames,
    morphFrameCount,
    duration: maxFrame / VMD_FPS,
  };
}

// --- Cubic Bezier easing (MMD interpolation curves) ---

// Curve for channel j (0=X, 1=Y, 2=Z, 3=rotation) from a keyframe's
// 64 interpolation bytes, as [x1, x2, y1, y2] in 0..1. Layout per
// three.js MMDLoader: x1=byte[j], y1=byte[j+4], x2=byte[j+8],
// y2=byte[j+12], each 0..127.
function bezierCurve(interpolation, channel) {
  return [
    interpolation[channel] / 127,
    interpolation[channel + 8] / 127,
    interpolation[channel + 4] / 127,
    interpolation[channel + 12] / 127,
  ];
}

// Eased ratio for segment progress x under curve [x1, x2, y1, y2]:
// solve the Bezier x(t) = x by bisection, return y(t).
export function bezierRatio(curve, x) {
  const [x1, x2, y1, y2] = curve;
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 24; i++) {
    const s = 1 - t;
    const bx = 3 * s * s * t * x1 + 3 * s * t * t * x2 + t * t * t;
    if (Math.abs(bx - x) < 1e-6) break;
    if (bx < x) lo = t; else hi = t;
    t = (lo + hi) / 2;
  }
  const s = 1 - t;
  return 3 * s * s * t * y1 + 3 * s * t * t * y2 + t * t * t;
}

// Interpolant honouring per-keyframe Bezier curves. params holds 4
// numbers per keyframe for quaternion tracks (rotation curve) and
// 12 for vector tracks (one curve per component, in component
// order). The destination keyframe's curve eases its segment.
// Segments of one 30fps frame or less are not interpolated (MMD
// spec: the value steps at the keyframe).
class VmdBezierInterpolant extends THREE.Interpolant {
  constructor(times, values, stride, result, params) {
    super(times, values, stride, result);
    this.params = params;
  }

  interpolate_(i1, t0, t, t1) {
    const result = this.resultBuffer;
    const values = this.sampleValues;
    const stride = this.valueSize;
    const offset1 = i1 * stride;
    const offset0 = offset1 - stride;
    const weight = (t1 - t0) < 1.5 / VMD_FPS ? 0 : (t - t0) / (t1 - t0);
    if (stride === 4) {
      const ratio = bezierRatio(
        Array.from(this.params.subarray(i1 * 4, i1 * 4 + 4)), weight);
      THREE.Quaternion.slerpFlat(result, 0, values, offset0, values, offset1, ratio);
    } else {
      for (let i = 0; i < stride; i++) {
        const ratio = bezierRatio(
          Array.from(this.params.subarray(i1 * 12 + i * 4, i1 * 12 + i * 4 + 4)),
          weight);
        result[i] = values[offset0 + i] * (1 - ratio) + values[offset1 + i] * ratio;
      }
    }
    return result;
  }
}

function withBezier(track, params) {
  const flat = new Float32Array(params);
  track.createInterpolant = function createInterpolant(result) {
    return new VmdBezierInterpolant(
      this.times, this.values, this.getValueSize(), result, flat);
  };
  return track;
}

// Sample one bone's frames at a (fractional) frame number with
// Bezier easing, in MMD space. Returns { position, quaternion }.
function sampleFrames(frames, frameNum) {
  if (!frames || !frames.length) {
    return { position: [0, 0, 0], quaternion: [0, 0, 0, 1] };
  }
  if (frameNum <= frames[0].frame) return frames[0];
  const last = frames[frames.length - 1];
  if (frameNum >= last.frame) return last;
  let lo = 0, hi = frames.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].frame <= frameNum) lo = mid; else hi = mid;
  }
  const a = frames[lo], b = frames[hi];
  const span = b.frame - a.frame;
  const weight = span <= 1 ? 0 : (frameNum - a.frame) / span;
  const position = [0, 1, 2].map((axis) => {
    const ratio = bezierRatio(bezierCurve(b.interpolation, axis), weight);
    return a.position[axis] * (1 - ratio) + b.position[axis] * ratio;
  });
  const ratio = bezierRatio(bezierCurve(b.interpolation, 3), weight);
  const qa = new THREE.Quaternion().fromArray(a.quaternion);
  const qb = new THREE.Quaternion().fromArray(b.quaternion);
  qa.slerp(qb, ratio);
  return { position, quaternion: qa.toArray() };
}

// Convert an MMD-space quaternion to the target rig. VRM 0.x gets
// the extra x/z flip (see header).
function convertQuaternion([x, y, z, w], isVrm0) {
  return isVrm0 ? [x, -y, -z, w] : [-x, -y, z, w];
}

// Convert an MMD-space position offset (MMD units) to metres in the
// target frame, without the rest-position offset.
function convertPosition([x, y, z], isVrm0) {
  const s = MMD_UNIT_TO_METRE;
  return isVrm0 ? [-x * s, y * s, z * s] : [x * s, y * s, -z * s];
}

// Estimate knee flexion from 足ＩＫ targets when the VMD has no
// knee keyframes. The IK target's rest position is unknown (it
// lives in the source model), so assume the standard stance: feet
// under the hip joints at ankle height. Flexion comes from the
// hip-joint-to-target distance via the law of cosines, with thigh
// and shin lengths split from the hips rest height. This bends
// knees when crouching/stepping instead of locking them straight;
// it does not plant feet exactly (the FK thigh rotation is kept).
function bakeKneeFlexion(parsed, vrm, isVrm0, hipsRest, sampleHips) {
  const tracks = [];
  // Hip joints sit slightly below the hips bone, so the straight
  // leg is a touch shorter than hips height minus ankle height;
  // the 0.97 keeps standing poses near-zero flexion instead of
  // permanently bent.
  const legLength = Math.max(0.3, (hipsRest.y - 0.08) * 0.97);
  const l1 = legLength * 0.52, l2 = legLength * 0.48;
  for (const side of ['left', 'right']) {
    const ikFrames = parsed.boneFrames.get(side === 'left' ? '左足ＩＫ' : '右足ＩＫ');
    const kneeName = side + 'LowerLeg';
    if (!ikFrames?.length) continue;
    if (parsed.boneFrames.has(side === 'left' ? '左ひざ' : '右ひざ')) continue;
    const node = vrm.humanoid?.getNormalizedBoneNode(kneeName);
    if (!node) continue;
    const upperLeg = vrm.humanoid?.getNormalizedBoneNode(side + 'UpperLeg');
    const hipX = Math.abs(upperLeg?.position?.x) > 0.01
      ? upperLeg.position.x : (side === 'left' ? 0.09 : -0.09);
    const times = [];
    const values = [];
    const sign = isVrm0 ? -1 : 1;
    for (const f of ikFrames) {
      const hips = sampleHips(f.frame);
      const hipJoint = new THREE.Vector3(hipX, 0, 0)
        .applyQuaternion(hips.quaternion).add(hips.position);
      const offset = convertPosition(f.position, isVrm0);
      // Rest target: under the hip joint at ankle height. The x
      // offset is relative to that stance, mirrored for VRM 0.x by
      // convertPosition already; rest x follows the rig's own side.
      const target = new THREE.Vector3(
        hipX + offset[0], 0.08 + offset[1], offset[2]);
      const d = Math.min(hipJoint.distanceTo(target), (l1 + l2) * 0.999);
      const cosInterior = THREE.MathUtils.clamp(
        (l1 * l1 + l2 * l2 - d * d) / (2 * l1 * l2), -1, 1);
      const flexion = Math.PI - Math.acos(cosInterior);
      const q = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(1, 0, 0), sign * flexion);
      times.push(f.frame / VMD_FPS);
      values.push(q.x, q.y, q.z, q.w);
    }
    if (times.length) {
      tracks.push(new THREE.QuaternionKeyframeTrack(
        `${node.name}.quaternion`, times, values));
    }
  }
  return tracks;
}

// Convert parsed VMD bone frames into a three.js AnimationClip on the
// target humanoid's normalized bones. `vrm` is anything with
// humanoid.getNormalizedBoneNode(name) (a real VRM or the generic
// model adapter). Bones with no humanoid counterpart (IK bones,
// skirt/hair chains) are skipped and reported in the returned
// clip's userData for logging; センター/グルーブ fold into hips.
export function vmdToClip(parsed, vrm, clipName) {
  const tracks = [];
  const skipped = [];
  const isVrm0 = vrm.meta?.metaVersion === '0';
  const centerFrames = parsed.boneFrames.get('センター') || null;
  const grooveFrames = parsed.boneFrames.get('グルーブ') || null;
  let hipsDone = false;

  // Hips pose (position in metres incl. rest, quaternion) sampled
  // at any frame, composing センター + グルーブ + 下半身/腰.
  const hipsNode = vrm.humanoid?.getNormalizedBoneNode('hips');
  const hipsRest = hipsNode ? hipsNode.position.clone() : new THREE.Vector3(0, 0.9, 0);
  const hipsFrames = parsed.boneFrames.get('下半身')
    || parsed.boneFrames.get('腰') || null;
  const sampleHips = (frameNum) => {
    const center = sampleFrames(centerFrames, frameNum);
    const groove = sampleFrames(grooveFrames, frameNum);
    const hips = sampleFrames(hipsFrames, frameNum);
    const offset = convertPosition([
      center.position[0] + groove.position[0],
      center.position[1] + groove.position[1],
      center.position[2] + groove.position[2],
    ], isVrm0);
    const position = new THREE.Vector3(
      hipsRest.x + offset[0], hipsRest.y + offset[1], hipsRest.z + offset[2]);
    const qGroove = new THREE.Quaternion().fromArray(groove.quaternion);
    const qHips = new THREE.Quaternion().fromArray(hips.quaternion);
    const composed = qGroove.multiply(qHips).toArray();
    const quaternion = new THREE.Quaternion()
      .fromArray(convertQuaternion(composed, isVrm0));
    return { position, quaternion };
  };

  for (const [boneName, frames] of parsed.boneFrames) {
    if (boneName === 'センター' || boneName === 'グルーブ') continue;
    const humanoidName = mapBoneName(boneName);
    const node = humanoidName
      ? vrm.humanoid?.getNormalizedBoneNode(humanoidName) : null;
    if (!node) { skipped.push(boneName); continue; }
    if (humanoidName === 'hips') {
      if (hipsDone) continue;
      hipsDone = true;
      // Bake on the union of hips/center/groove key times so the
      // composed motion keeps each channel's own Bezier easing
      // (applied inside sampleHips); plain slerp between the dense
      // baked keys then matches.
      const frameSet = new Set();
      for (const src of [frames, centerFrames, grooveFrames]) {
        if (src) for (const f of src) frameSet.add(f.frame);
      }
      const sorted = [...frameSet].sort((a, b) => a - b);
      const times = sorted.map((f) => f / VMD_FPS);
      const quatValues = [];
      const posValues = [];
      for (const f of sorted) {
        const pose = sampleHips(f);
        quatValues.push(pose.quaternion.x, pose.quaternion.y,
          pose.quaternion.z, pose.quaternion.w);
        posValues.push(pose.position.x, pose.position.y, pose.position.z);
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(
        `${node.name}.quaternion`, times, quatValues));
      tracks.push(new THREE.VectorKeyframeTrack(
        `${node.name}.position`, times, posValues));
      continue;
    }
    const times = frames.map((f) => f.frame / VMD_FPS);
    const values = [];
    const params = [];
    for (const f of frames) {
      values.push(...convertQuaternion(f.quaternion, isVrm0));
      params.push(...bezierCurve(f.interpolation, 3));
    }
    tracks.push(withBezier(new THREE.QuaternionKeyframeTrack(
      `${node.name}.quaternion`, times, values), params));
  }
  tracks.push(...bakeKneeFlexion(parsed, vrm, isVrm0, hipsRest, sampleHips));
  if (!tracks.length) {
    throw new Error('VMDに人型ボーンのモーションが見つからない');
  }
  const clip = new THREE.AnimationClip(
    clipName || 'vmd', parsed.duration, tracks);
  clip.userData = { skippedBones: skipped, morphFrameCount: parsed.morphFrameCount };
  return clip;
}

export async function loadVmdAnimation(url, vrm) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('VMDファイルを読み込めなかった');
  const parsed = parseVmd(await res.arrayBuffer());
  let base = '';
  try {
    base = decodeURIComponent(new URL(url).pathname).split('/').pop() || '';
  } catch {
    base = String(url).split(/[\\/]/).pop() || '';
  }
  const clip = vmdToClip(parsed, vrm, base.replace(/\.[^.]*$/, '') || 'vmd');
  window.viewerConfig?.logError?.('vmd loaded url=' + url
    + ' bones=' + parsed.boneFrames.size
    + ' skipped=' + clip.userData.skippedBones.join(',')
    + ' morphFrames=' + parsed.morphFrameCount
    + ' duration=' + parsed.duration.toFixed(2));
  return clip;
}
