/** What a model declares so scenes can move it: the rigger's instructions, and a changed model's when the change touches movement. */
import { HAND_PARTS } from '../../lib/worldBuilder/worldBuilderRuns.js';

export const MOTION_CONTRACT = [
  'Contract additions for a model that moves (the rest of the model.py contract stays as the script already follows it):',
  '- describe(ctx) also returns "controls": [{"id", "label", "type": "hinge"|"slide"|"wheel", "partId", "origin": [x, y, z], "axis": [x, y, z], "min", "max", "default", "dependsOn"?: [{"control", "atLeast"?, "atMost"?}]}].',
  '  A hinge turns its part and the part\'s children about the axis through origin, in degrees; a slide moves them along the axis, in meters; a wheel spins, in degrees. Origin and axis are in model space as built. The model is built with every control at its default.',
  '- describe(ctx) also returns "actions": [{"id", "label", "seconds"}], and the script defines def pose(ctx, action, t) -> {control id: value}: t runs 0 to 1 over the action, each value is 0 to 1 over the control\'s min to max, and a control left out stays at its default.',
  '- "allowContact": [[part id, part id]] lists parts that may touch while moving, such as the two sides of a joint.',
  '- A part that moves is its own part, parented down the chain it moves with (upper arm, forearm, hand), so split a part where a joint bends. PortOS checks each control over its whole range and every moment of every action for parts passing through each other.',
  '- Keep the look and the size: sizeMeters and the shape stay as they are. An action moves parts, never the whole model; the scene moves the model.',
].join('\n');

/** The actions scenes play, for a cast member or an object. */
export function motionLines(type) {
  if (type === 'character') {
    return [
      'This is a cast member. It needs the action walk (that exact id): how it gets from place to place, in place, as one full cycle, so the pose at t 1 equals the pose at t 0. A person strides, a fish swims, a bird flaps or hops.',
      `If it has hands, give it joints at the hips, knees, shoulders and elbows (more if they help), a part per hand named exactly ${HAND_PARTS.join(' and ')} (scenes attach what it holds to them), and these actions with exactly these ids:`,
      '- sit: from standing at t 0 to seated at t 1, thighs level and knees bent about a right angle.',
      '- reach: from standing at t 0 to hand_right reaching forward and down to about knee height at t 1.',
      '- carry: hand_right held in front at waist height with the forearm level, the same pose for every t.',
      'If it has no hands, leave those out, answer "hands": false, and bend it where its own body bends.',
      'If it can lie down, add lie: as it stands at t 0, and at t 1 its limbs, head and tail limp and folded in close, as when it lies on its side or back. Pose only its parts: the scene turns the whole model over and lays it on the ground.',
      'Add what else it can do in a scene under ids of your own. If its mouth can open, add talk: closed at t 0, open halfway, closed at t 1. An action scenes repeat, like talk, ends as it begins.',
    ];
  }
  return ['This is an object. Put controls on the parts that move when it is used (a lid, a door, a drawer, a cover) and an action for each use, such as open (closed at t 0, open at t 1).'];
}
