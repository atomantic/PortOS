/** Map Callable Tiny's ARKit-51 mouth-only outputs to the existing OpenXR rig contract. */

export const CALLABLE_ARKIT_NAMES = Object.freeze([
  'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
  'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight',
  'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight',
  'eyeLookUpLeft', 'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight',
  'jawForward', 'jawLeft', 'jawOpen', 'jawRight', 'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight',
  'mouthFrownLeft', 'mouthFrownRight', 'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight',
  'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight', 'mouthRollLower', 'mouthRollUpper',
  'mouthShrugLower', 'mouthShrugUpper', 'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight',
  'mouthUpperUpLeft', 'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight',
]);

export function callableMouthPose(weights) {
  if (!(Array.isArray(weights) || weights instanceof Float32Array)
    || weights.length !== CALLABLE_ARKIT_NAMES.length || !weights.every(Number.isFinite)) return null;
  const unit = value => Math.max(0, Math.min(1, value));
  const close = unit(weights[26]);
  const funnel = unit(weights[31]);
  const pucker = unit(weights[37]);
  const roll = unit(weights[39]);
  // The existing rig has lip press and jaw drop rather than ARKit mouthClose.
  // A bilabial closure needs contact, not a large jaw gap with pressed lips.
  return {
    jaw_drop: unit(weights[24]) * (1 - close),
    lip_pressor_l: Math.max(close, unit(weights[35])), lip_pressor_r: Math.max(close, unit(weights[36])),
    lip_pucker_l: pucker, lip_pucker_r: pucker,
    lip_funneler_lb: funnel, lip_funneler_rb: funnel, lip_funneler_lt: funnel, lip_funneler_rt: funnel,
    lip_stretcher_l: unit(weights[45]), lip_stretcher_r: unit(weights[46]),
    lip_corner_puller_l: unit(weights[43]), lip_corner_puller_r: unit(weights[44]),
    lip_suck_lb: roll, lip_suck_rb: roll,
  };
}

// The low-lookahead model's ARKit converter describes subtle press around its
// own rest face. PortOS rigs have stronger contact targets. Preserve the
// existing spectral/classifier contact so a learned opening cannot defeat a
// bilabial seal, and keep the baseline tongue targets the model does not emit.
export function blendCallableMouthPose(speech, learned) {
  if (!learned) return speech;
  const left = Math.max(speech.lip_pressor_l ?? 0, learned.lip_pressor_l ?? 0);
  const right = Math.max(speech.lip_pressor_r ?? 0, learned.lip_pressor_r ?? 0);
  const sealed = Math.min(speech.lip_pressor_l ?? 0, speech.lip_pressor_r ?? 0) > .1;
  return {
    ...speech, ...learned,
    lip_pressor_l: left, lip_pressor_r: right,
    jaw_drop: sealed ? Math.min(speech.jaw_drop ?? 0, learned.jaw_drop) : learned.jaw_drop,
  };
}
