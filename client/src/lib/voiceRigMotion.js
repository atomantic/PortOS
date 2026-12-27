/** Map the speech driver's 15 visemes into independent OpenXR face controls. */
import { RIG_MOUTH_TARGETS } from '../../../server/lib/voice/riggedAvatar.js';

// HeadAudio Oculus order (upstream Appendix A). The rig runtime consumes only
// normalized morph weights, so other articulation sources can emit this contract.
const SI = [
  { jaw_drop: .57, lip_stretcher_l: .14, lip_stretcher_r: .14 },
  { jaw_drop: .35, lip_stretcher_l: .47, lip_stretcher_r: .47 },
  { jaw_drop: .2, lip_corner_puller_l: .38, lip_corner_puller_r: .38 },
  { jaw_drop: .37, lip_funneler_lb: .65, lip_funneler_rb: .65, lip_funneler_lt: .65, lip_funneler_rt: .65 },
  { jaw_drop: .13, lip_pucker_l: .85, lip_pucker_r: .85 },
  { lip_pressor_l: .96, lip_pressor_r: .96 },
  { jaw_drop: .1, lip_stretcher_l: .29, lip_stretcher_r: .29 },
  { jaw_drop: .19, tongue_out: .25 },
  { jaw_drop: .2, tongue_up: .25 },
  { jaw_drop: .1, lip_suck_lb: .5, lip_suck_rb: .5 },
  { jaw_drop: .14, lip_stretcher_l: .12, lip_stretcher_r: .12 },
  { jaw_drop: .12, tongue_up: .21 },
  { jaw_drop: .21, lip_funneler_lt: .37, lip_funneler_rt: .37 },
  { jaw_drop: .23, lip_pucker_l: .12, lip_pucker_r: .12 },
  {},
];
export const NEUTRAL_RIG_POSE = Object.freeze({});
export const weightsForViseme = (id) => Number.isInteger(id) && id >= 0 && id < SI.length ? SI[id] : NEUTRAL_RIG_POSE;

// Imported faces can carry hundreds of authored shape and expression weights.
// The speech driver owns only the OpenXR controls, even on an abrupt reset.
export function resetVoiceRigPose(weights, dictionary) {
  for (const name of RIG_MOUTH_TARGETS) {
    const index = dictionary[name];
    if (index !== undefined) weights[index] = 0;
  }
}

export function interpolateVoiceRigPose(weights, dictionary, target, deltaSeconds, scales) {
  // Brief closures must reach contact before the next vowel starts.
  const dt = Math.max(0, deltaSeconds);
  const alpha = 1 - Math.exp(-dt / .04);
  const contact = target.lip_pressor_l > .07 || !target.jaw_drop;
  const mouthAlpha = contact ? 1 - Math.exp(-dt / .012) : alpha;
  for (const name of RIG_MOUTH_TARGETS) {
    const index = dictionary[name];
    if (index === undefined) continue;
    const value = Number.isFinite(target[name]) ? target[name] : 0;
    const desired = Math.max(0, Math.min(1, value * (scales?.[name] ?? 1)));
    weights[index] += (desired - weights[index]) * (name.startsWith('eyes_closed_') ? alpha : mouthAlpha);
    if (Math.abs(weights[index] - desired) < .001) weights[index] = desired;
  }
}
