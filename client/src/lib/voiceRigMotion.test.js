import { expect, it } from 'vitest';
import { interpolateVoiceRigPose, resetVoiceRigPose, weightsForViseme } from './voiceRigMotion.js';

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

it('shares a pucker across two aliases and preserves the imported face during speech and interruptions', () => {
  const dictionary = { lip_pucker_l: 0, lip_pucker_r: 1, jaw_drop: 2, mouthPucker: 3, browInnerUp: 4 };
  const weights = [0, 0, 0, .04, .68];
  interpolateVoiceRigPose(weights, dictionary, weightsForViseme(4), 1, { lip_pucker_l: .5, lip_pucker_r: .5 });
  expect(weights).toEqual([.425, .425, .13, .04, .68]);
  resetVoiceRigPose(weights, dictionary);
  expect(weights).toEqual([0, 0, 0, .04, .68]);
});

it('reaches lip contact during a brief consonant without removing the authored expression', () => {
  const weights = [.5, 0, .65];
  const dictionary = { jaw_drop: 0, lip_pressor_l: 1, browInnerUp: 2 };
  const closed = { lip_pressor_l: .2 };
  for (let n = 0; n < 3; n++) interpolateVoiceRigPose(weights, dictionary, closed, 1 / 60);
  expect(weights[0]).toBeLessThan(.01);
  expect(weights[1]).toBeGreaterThan(.19);
  expect(weights[2]).toBe(.65);
});

it('uses the same eyelid motion through lip contact and the same jaw release through blinks', () => {
  const dictionary = { jaw_drop: 0, eyes_closed_l: 1 };
  const at = target => {
    const weights = [.5, 0];
    interpolateVoiceRigPose(weights, dictionary, target, 1 / 60);
    return weights;
  };
  const blink = at({ eyes_closed_l: 1 });
  expect(blink[0]).toBe(at({})[0]);
  expect(blink[1]).toBe(at({ eyes_closed_l: 1, jaw_drop: .4 })[1]);
});
