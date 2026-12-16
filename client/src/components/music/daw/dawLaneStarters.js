/** Starting content for lanes created in the DAW. */

import { newDawId } from './dawArrangement.js';

const SYNTH_STARTER_BARS = 4;

/** A short PortOS Synth part in the restricted subset the bounce renders, at the session tempo. */
export function synthStarter(bpm) {
  const tempo = Math.round(Math.min(300, Math.max(30, bpm)));
  return `import { note, song } from "portos-synth";

export default song({ title: "Synth part", bpm: ${tempo}, bars: ${SYNTH_STARTER_BARS} }, {
  bass: note("c2 ~ c2 g1"),
  lead: note("c4 e4 g4 e4"),
});
`;
}

/** A slow pad in SuperCollider; the runtime supplies the session tempo as the default clock. */
export const SUPERCOLLIDER_STARTER = `SynthDef(\\pad, { |out=0, freq=220, amp=0.15, gate=1|
  var sig = Splay.ar(Saw.ar(freq * [1, 1.005]) * 0.3);
  sig = sig * EnvGen.kr(Env.asr(0.5, 1, 1), gate, doneAction: 2);
  Out.ar(out, sig * amp);
}).add;

Pbind(\\instrument, \\pad, \\degree, Pseq([0, 2, 4, 7], inf), \\dur, 1)
`;

const strip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0, duckAmount: 0 };

export const newLane = (kind, name, fields = {}) => ({ id: newDawId('lane'), name, kind, ...strip, clips: [], ...fields });

/** A tempo hint from a Synth module's `song({ bpm: … })` header, when it has a literal one. */
export function synthSourceBpm(source) {
  const match = /\bbpm\s*:\s*(\d+(?:\.\d+)?)/.exec(source ?? '');
  const bpm = match ? Number(match[1]) : NaN;
  return bpm >= 30 && bpm <= 300 ? bpm : null;
}
