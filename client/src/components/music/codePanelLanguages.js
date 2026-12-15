import {
  STRUDEL_VERSION, TONE_VERSION, buildStrudelFrameDoc, buildToneFrameDoc,
} from './strudelFrame';
import { SYNTH_VERSION } from './synthFrame';
import { SONG_SYNTH_DEMOS } from '../../../../server/lib/songSynth/songSynthDemo.js';
import { currentCodeLanguage as currentLanguage } from './studio/savedCodeSong.js';

// Real-time recording and SuperCollider keep their own two-minute budget.
export const TAKE_SEC = { MIN: 4, MAX: 120, SUPERCOLLIDER_MAX: 300, DEFAULT: 30 };

// Extract a 1-based line number from parser/runtime errors such as
// "Unexpected token (3:12)", "SyntaxError at line 3", or "<anonymous>:3:12".
// Each browser language's frame document are static per version, so build each once.
export const LANGUAGES = {
  strudel: {
    label: 'Strudel',
    docsUrl: 'https://strudel.cc',
    version: STRUDEL_VERSION,
    frameDoc: buildStrudelFrameDoc(),
    placeholder: 'setcps(0.5)\nstack(\n  note("<c3 ab2 f2 g2>").s("sawtooth").lpf(600),\n  s("sbd*4"),\n)',
  },
  tonejs: {
    label: 'Tone.js',
    docsUrl: 'https://tonejs.github.io/',
    version: TONE_VERSION,
    frameDoc: buildToneFrameDoc(),
    placeholder: 'const synth = new Tone.PolySynth(Tone.Synth).toDestination();\nconst pattern = new Tone.Pattern((time, note) => {\n  synth.triggerAttackRelease(note, "8n", time);\n}, ["C3", "Eb3", "G3", "Bb3"]);\npattern.start(0);\nTone.getTransport().bpm.value = 120;\nTone.getTransport().start();',
  },
  // Rendered server-side in a contained runtime (SuperColliderStage), not in the
  // browser frame: no frameDoc, and the take is saved from the server's preview.
  supercollider: {
    label: 'SuperCollider',
    docsUrl: 'https://supercollider.github.io/',
    version: '3.14',
    frameDoc: null,
    serverRendered: true,
    placeholder: 'SynthDef(\\pad, { |out=0, freq=220, amp=0.15, gate=1|\n  var sig = Splay.ar(Saw.ar(freq * [1, 1.005]) * 0.3);\n  sig = sig * EnvGen.kr(Env.asr(0.5, 1, 1), gate, doneAction: 2);\n  Out.ar(out, sig * amp);\n}).add;\n\nPbind(\\instrument, \\pad, \\degree, Pseq([0, 2, 4, 7], inf), \\dur, 2)',
  },
  // Our own language and engine: compiled in a zero-network opaque-origin
  // iframe (ScoreStage) and played by songSynthEngine.js in an AudioWorklet. Built-in sounds need no setup.
  synth: {
    label: 'PortOS Synth',
    docsUrl: null,
    version: SYNTH_VERSION,
    frameDoc: null,
    demo: SONG_SYNTH_DEMOS[0],
    // Further demos, each with its own button beside the first.
    moreDemos: SONG_SYNTH_DEMOS.slice(1),
    placeholder: 'const kick = sound("kick*4");\nconst bass = note("c2 ~ g1 ~").sound("sawtooth").lpf(500).gain(0.8).duck(0.6);\nconst keys = chord("<Cm7 Abmaj7>").voicing().sound("supersaw").gain(0.3).room(0.3);\n\nexport default song(\n  { title: "Eight bars", bpm: 104, bars: 8 },\n  { kick, bass, keys },\n);',
  },
};
export const supportsCodeLanguage = (language) => Object.hasOwn(LANGUAGES, currentLanguage(language));
export const DEFAULT_LANGUAGE = 'strudel';
// The library opens any language listed here; a retired one opens in its successor.
export const LANGUAGE_LABELS = {
  ...Object.fromEntries(Object.entries(LANGUAGES).map(([id, { label }]) => [id, label])),
  walzer: 'Walzer (opens in PortOS Synth)',
};
// Every shipped demo, for the song library.
export const LIBRARY_DEMOS = Object.entries(LANGUAGES).flatMap(([language, { demo, moreDemos = [] }]) => (
  demo ? [demo, ...moreDemos].map((entry) => ({ id: `${language}-${entry.title}`, title: entry.title, language, song: entry.song })) : []
));
