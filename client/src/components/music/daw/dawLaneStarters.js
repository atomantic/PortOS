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

/** A Tone.js poly-synth pattern starter at the given tempo. */
export function tonejsStarter(bpm = 120) {
  const tempo = Math.round(Math.min(300, Math.max(30, bpm)));
  return `const synth = new Tone.PolySynth(Tone.Synth).toDestination();
const pattern = new Tone.Pattern((time, note) => {
  synth.triggerAttackRelease(note, "8n", time);
}, ["C3", "Eb3", "G3", "Bb3"]);
pattern.start(0);
Tone.getTransport().bpm.value = ${tempo};
Tone.getTransport().start();
`;
}

/** A Strudel live-code pattern starter at the given tempo. */
export function strudelStarter(bpm = 120) {
  const cps = Math.round((Math.min(300, Math.max(30, bpm)) / 240) * 1000) / 1000;
  return `setcps(${cps})
stack(
  note("<c3 ab2 f2 g2>").s("sawtooth").lpf(600),
  s("sbd*4"),
)
`;
}

const strip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0, duckAmount: 0 };

export const newLane = (kind, name, fields = {}) => ({ id: newDawId('lane'), name, kind, ...strip, clips: [], ...fields });

/** Create a starter lane for any supported DAW code language. */
export function newCodeLane(language, bpm = 120, name) {
  if (language === 'supercollider') return newLane('supercollider', name || 'SuperCollider', { scSource: SUPERCOLLIDER_STARTER });
  if (language === 'tonejs') return newLane('tonejs', name || 'Tone.js', { codeSource: tonejsStarter(bpm) });
  if (language === 'strudel') return newLane('strudel', name || 'Strudel', { codeSource: strudelStarter(bpm) });
  return newLane('synth', name || 'Synth', { synthSource: synthStarter(bpm) });
}

/** A tempo hint from a Synth module's `song({ bpm: … })` header, when it has a literal one. */
export function synthSourceBpm(source) {
  const match = /\bbpm\s*:\s*(\d+(?:\.\d+)?)/.exec(source ?? '');
  const bpm = match ? Number(match[1]) : NaN;
  return bpm >= 30 && bpm <= 300 ? bpm : null;
}
