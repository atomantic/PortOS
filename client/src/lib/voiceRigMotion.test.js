import { expect, it } from 'vitest';
import { interpolateVoiceRigPose, weightsForViseme } from './voiceRigMotion.js';

it('distinguishes rounded vowels, closed lips and open jaw, and fades to neutral', () => {
  const dict = { jaw_drop: 0, lip_pucker_l: 1, lip_pressor_l: 2 };
  const weights = [0, 0, 0];
  for (let n = 0; n < 30; n++) interpolateVoiceRigPose(weights, dict, weightsForViseme(0), .016);
  expect(weights[0]).toBeCloseTo(.57, 2);
  for (let n = 0; n < 30; n++) interpolateVoiceRigPose(weights, dict, weightsForViseme(4), .016);
  expect(weights[1]).toBeCloseTo(.85, 2);
  for (let n = 0; n < 30; n++) interpolateVoiceRigPose(weights, dict, weightsForViseme(5), .016);
  expect(weights[2]).toBeCloseTo(.96, 2);
  for (let n = 0; n < 30; n++) interpolateVoiceRigPose(weights, dict, weightsForViseme(14), .016);
  expect(weights).toEqual([0, 0, 0]);
});
