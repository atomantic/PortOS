import { expect, it } from 'vitest';
import { CALLABLE_ARKIT_NAMES, callableMouthPose, blendCallableMouthPose } from './voiceRigCallablePose.js';

it('preserves bilabial contact (p/b/m), jaw and the mouth-only contract', () => {
  const weights = new Float32Array(51);
  const set = (key, value) => { weights[CALLABLE_ARKIT_NAMES.indexOf(key)] = value; };
  set('jawOpen', .7);
  set('mouthClose', 1);
  set('mouthPressLeft', .8);
  set('mouthFunnel', .3);
  set('eyeBlinkLeft', 1);
  set('browInnerUp', 1);
  const closed = callableMouthPose(weights);
  expect(closed.jaw_drop).toBe(0);
  expect(closed.lip_pressor_l).toBe(1);
  expect(closed.lip_pressor_r).toBe(1);
  expect(closed.lip_funneler_lt).toBeCloseTo(.3);
  expect(closed).not.toHaveProperty('eyes_closed_l');
  set('mouthClose', 0);
  set('mouthPressLeft', 0);
  expect(callableMouthPose(weights).jaw_drop).toBeCloseTo(.7);
  set('jawOpen', NaN);
  expect(callableMouthPose(weights)).toBeNull();
  expect(callableMouthPose(new Float32Array(50))).toBeNull();
});

it('preserves strong existing bilabial closures and tongue articulation on a learned opening', () => {
  const spectral = { jaw_drop: 0.025, lip_pressor_l: .22, lip_pressor_r: .22, tongue_up: .3 };
  const learned = { jaw_drop: .31, lip_pressor_l: .03, lip_pressor_r: .02, lip_pucker_l: .2 };
  expect(blendCallableMouthPose(spectral, learned)).toEqual({
    jaw_drop: .025, lip_pressor_l: .22, lip_pressor_r: .22, tongue_up: .3, lip_pucker_l: .2,
  });
  expect(blendCallableMouthPose(spectral, null)).toBe(spectral);
  expect(blendCallableMouthPose({ jaw_drop: .1 }, learned).jaw_drop).toBe(.31);
});
