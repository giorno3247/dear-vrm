// Load a VRM Animation (.vrma) motion onto a VRM humanoid rig.
//
// Only the humanoid (bone) tracks are used. VRMA files can also carry
// expression and look-at tracks, but this app drives expressions
// (blink, lip sync, emotion) and gaze (mouse tracking) itself every
// frame, so those tracks would fight the built-in control and are
// intentionally left out.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  VRMAnimationLoaderPlugin,
  createVRMAnimationHumanoidTracks,
} from '@pixiv/three-vrm-animation';

export function isVrmaUrl(url) {
  let pathname = String(url || '');
  try { pathname = decodeURIComponent(new URL(pathname).pathname); } catch {}
  return /\.vrma$/i.test(pathname);
}

export async function loadVrmaAnimation(url, vrm) {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
  const gltf = await loader.loadAsync(url);
  const vrmAnimation = gltf.userData.vrmAnimations?.[0];
  if (!vrmAnimation) throw new Error('VRMAにアニメーションが見つからない');
  const humanoidTracks = createVRMAnimationHumanoidTracks(
    vrmAnimation, vrm.humanoid, vrm.meta.metaVersion,
  );
  const tracks = [
    ...humanoidTracks.translation.values(),
    ...humanoidTracks.rotation.values(),
  ];
  if (!tracks.length) throw new Error('VRMAに人型ボーンのトラックが見つからない');
  // Name the clip after the file (Idle01.vrma -> Idle01) so the
  // renderer's Yawn/GameMode tagging works the same as for FBX.
  let base = '';
  try {
    base = decodeURIComponent(new URL(url).pathname).split('/').pop() || '';
  } catch {
    base = String(url).split(/[\\/]/).pop() || '';
  }
  const clip = new THREE.AnimationClip(
    base.replace(/\.[^.]*$/, '') || 'vrma', vrmAnimation.duration, tracks,
  );
  const ignored = [];
  if (vrmAnimation.expressionTracks.preset.size
    || vrmAnimation.expressionTracks.custom.size) ignored.push('expression');
  if (vrmAnimation.lookAtTrack) ignored.push('lookAt');
  if (ignored.length) {
    window.viewerConfig?.logError?.('vrma tracks ignored url=' + url
      + ' kinds=' + ignored.join(','));
  }
  return clip;
}
