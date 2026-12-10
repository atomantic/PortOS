/**
 * The demo songs that ship with the PortOS Synth music language, each as the source of a song module.
 *
 * "Demo song" in the code player puts this module in the editor so the engine
 * can be heard without an AI provider. The first two are original
 * compositions written for PortOS; the third is a credited song from another
 * engine (`songSynthParityDemo.js`). Every sound is synthesized by `songSynthEngine.js`.
 * `songSynthScore.test.js` compiles and validates it.
 */

import { SONG_SYNTH_PARITY_DEMO_SONG, SONG_SYNTH_PARITY_DEMO_TITLE } from './songSynthParityDemo.js';

export const SONG_SYNTH_DEMO_TITLE = 'Neon Arcade';

export const SONG_SYNTH_DEMO_SONG = `// Neon Arcade: a 44-bar synth electro demo in F# minor, written for the
// PortOS Synth engine. Every sound is synthesized; nothing is sampled.
// Bars 0-8 filtered intro, 8-16 the groove, 16-24 the lead, 24-28 breakdown,
// 28-40 everything, 40-44 an outro on the home chord that rings out.
import { chord, note, saw, sine, song, sound, stack } from "portos-synth";

const changes = "<F#m9 F#m9 Dmaj7 Dmaj7 Bm9 Bm9 C#7sus4 C#7>";
const sweep = saw.slow(8); // rises once per eight-bar phrase

// Drums: four on the floor, clap on two and four, hats in sixteenths.
const kick = sound("kick*4").gain(0.85).during("4-24 28-40");
const clap = stack(
  sound("~ clap ~ clap").gain(0.5).room(0.15),
  sound("~ snare ~ snare").gain(0.3),
  sound("snare*16").gain(saw.range(0.05, 0.4)).during("27-28 39-40"),
).during("8-24 27-40");
const hats = stack(
  sound("hat*16").gain("0.4 0.18 0.3 0.18").swing(0.12, 8).pan(0.42),
  sound("~ openhat ~ openhat ~ openhat ~ openhat").gain(0.32).pan(0.6).during("8-24 28-38"),
  sound("ride*8").gain("0.16 0.26").pan(0.3).during("28-36"),
).during("4-24 28-40");
const fills = stack(
  sound("crash").gain(0.4).room(0.4).during("8-9 16-17 28-29"),
  sound("~ ~ ~ [tom tom tom tom]").tune("5 3 0 -4").gain(0.5).during("15-16 23-24"),
  sound("~ ~ ~ [~ cowbell]").gain(0.18).during("9-16 29-36"),
);

// Bass: octave-jumping sixteenths on each chord's root, pumped by the kick.
const bass = chord(changes).rootNotes(1).struct("x*16")
  .add("0 0 12 0 0 12 0 0 12 0 0 12 0 12 0 12").sound("sawtooth")
  .sub(0.7).ftype("ladder").lpf(sweep.exp(320, 1100)).lpq(3).lpenv(2.4).lpdecay(0.11)
  .adsr(0.002, 0.12, 0.5, 0.05).legato(0.8).drive(0.35)
  .velocity("1 0.7 0.85 0.7").gain(2.2).duck(0.75, 0.2)
  .during("8-24 28-40");

// Chords: syncopated supersaw stabs behind a filter that opens over each phrase.
const stabs = chord(changes).voicing("c#4").struct("x ~ ~ x ~ ~ x ~ ~ ~ x ~ ~ x ~ ~")
  .sound("supersaw").unison(5).detune(0.18).adsr(0.004, 0.16, 0.35, 0.12).legato(0.9)
  .lpf(5200).lpenv(1.2).lpdecay(0.14).gain(0.5)
  .buslpf(sweep.exp(650, 11000)).busq(3).phaser(0.35).phaserrate(0.12).chorus(0.4)
  .room(0.25).duck(0.55, 0.22).during("0-24 28-40");

// Pad: one slow chord a bar, wide and quiet, holding the breakdown together.
const pad = chord(changes).voicing("a3").sound("supersaw").unison(7).detune(0.26)
  .adsr(0.5, 0.6, 0.8, 0.9).lpf(sine.exp(900, 3600).slow(16)).gain(0.2)
  .chorus(0.6).room(0.5).duck(0.4, 0.3).during("16-40");

// Arp: a plucked pulse wave climbing each chord, with dotted-eighth echoes.
const arp = chord(changes).voicing("f#4").arp("0 1 2 3 4 3 2 1 0 1 2 3 4 5 4 2")
  .sound("pulse").pw(0.3).adsr(0.002, 0.11, 0.1, 0.1).legato(0.6)
  .lpf(sine.exp(1400, 7000).slow(8)).lpq(2.5).lpenv(1.2).lpdecay(0.08)
  .gain(0.5).pan(sine.range(0.3, 0.7).slow(2))
  .delay(0.35).delaysync(3 / 16).delayfeedback(0.45).room(0.2)
  .during("0-8 12-28 32-40");

// Lead: the tune. It answers itself an octave up in the last phrase.
const tune = \`<
  [c#5@3 b4 a4@2 f#4@2] [e4@2 f#4@2 ~@2 a4 b4]
  [a4@3 f#4 e4@2 d4@2]  [f#4@4 ~@2 e4 f#4]
  [d5@3 c#5 b4@2 a4@2]  [f#4@2 a4@2 b4@2 c#5@2]
  [c#5@3 b4 g#4@2 f#4@2] [f4@4 g#4@2 c#5@2]
>\`;
const lead = stack(
  note(tune).sound("sawtooth").unison(3).detune(0.1).glide(0.07).vibrato(0.18)
    .adsr(0.01, 0.2, 0.7, 0.14).lpf(5200).lpq(2).lpenv(0.8).lpdecay(0.25)
    .gain(0.62).delay(0.3).delaysync(3 / 16).delayfeedback(0.4).room(0.3)
    .during("16-24 28-36"),
  note(tune).add(12).sound("square").glide(0.05).adsr(0.01, 0.15, 0.6, 0.12)
    .lpf(6000).gain(0.2).delay(0.3).delaysync(1 / 4).room(0.35).pan(0.62)
    .during("32-36"),
);

// Robot: the tune again through vowel filters, half spoken, low in the mix.
const robot = note(tune).add(-12).sound("sawtooth").vowel("<a o e a i o a e>")
  .glide(0.09).adsr(0.02, 0.2, 0.8, 0.1).gain(0.42).chorus(0.3).room(0.2)
  .during("20-24 28-36");

// Riser: filtered noise swelling through the last two bars of the breakdown.
const riser = note("c4").slow(2).sound("noise").adsr(3.6, 0.1, 1, 0.05)
  .gain(0.4).bushpf(saw.exp(300, 6000).slow(2)).room(0.4).during("26-28");

// Outro: one last hit, then the home chord alone while its filter closes and the echoes ring.
const outro = stack(
  sound("kick ~ ~ ~").gain(0.85).during("40-41"),
  sound("crash").gain(0.45).room(0.5).during("40-41"),
  note("f#1").slow(4).sound("sawtooth").sub(0.8).ftype("ladder").lpf(420).lpenv(1.5).lpdecay(1.2)
    .adsr(0.004, 2.5, 0.25, 1.5).gain(1.1).drive(0.3),
  chord("F#m9").voicing("a3").sound("supersaw").unison(7).detune(0.26).adsr(0.05, 0.6, 0.8, 1.8)
    .gain("<0.3 0.22 0.13 0.05>").buslpf(saw.exp(4200, 240).slow(4)).chorus(0.6).room(0.6),
  chord("F#m9").voicing("f#4").arp("0 1 2 3 4 3 2 1 0 1 2 3 4 5 4 2")
    .sound("pulse").pw(0.3).adsr(0.002, 0.11, 0.1, 0.1).legato(0.6).lpf(4200).lpq(2.5).lpenv(1.2).lpdecay(0.08)
    .gain("<0.42 0.26 0.12 0.04>").pan(sine.range(0.3, 0.7).slow(2))
    .buslpf(saw.exp(6000, 500).slow(4)).delay(0.45).delaysync(3 / 16).delayfeedback(0.55).room(0.35),
).during("40-44");

export default song(
  { title: "Neon Arcade", bpm: 116, bars: 44, master: { gain: 1.3 }, room: { size: 0.55, damp: 0.45 } },
  { stabs, pad, outro, 0.25: { bass, arp }, 0.4: { kick, clap, hats, fills }, 0.55: { lead, riser }, 0.7: { robot } },
);
`;

export const SONG_SYNTH_DARK_DEMO_TITLE = 'Black Glass';

/** A second demo, slow and heavy, that shows the grit effects: saturation, crush, tape wobble, crackle. */
export const SONG_SYNTH_DARK_DEMO_SONG = `// Black Glass: a 36-bar half-time piece in F minor, slow and heavy, written
// for the PortOS Synth engine to show its grit: saturation, bit and
// sample-rate crush, tape wobble and record crackle. Nothing is sampled.
// Bars 0-4 keys alone, 4-12 the beat, 12-20 the growl, 20-24 breakdown,
// 24-32 everything, 32-36 the keys wind down.
import { chord, note, saw, sine, song, sound, stack } from "portos-synth";

const changes = "<Fm9 Fm9 Dbmaj7 Dbmaj7 Bbm9 Bbm9 C7 C7>";
const roots = "<f1 f1 db1 db1 bb0 bb0 c1 c1>";

// Surface noise under everything, like a worn record.
const dust = note("c4").slow(4).sound("crackle").adsr(0.05, 0.1, 1, 1.5).hpf(700).gain(0.4).pan(0.45);

// Drums: half-time, swung, pushed through a crushed and saturated bus.
const kick = sound("kick ~ ~ ~ ~ ~ kick ~ ~ ~ kick ~ ~ ~ ~ ~").gain("1 ~ ~ ~ ~ ~ 0.7 ~ ~ ~ 0.85 ~ ~ ~ ~ ~")
  .saturate(0.55).crush(0.3).during("4-20 24-32");
const snare = stack(
  sound("~ ~ snare ~").gain(0.6).room(0.45),
  sound("~ ~ clap ~").gain(0.4).room(0.6).late(0.004),
  sound("~ ~ ~ ~ ~ ~ ~ snare ~ ~ ~ ~ ~ snare ~ snare").gain(0.13),
  sound("~ ~ ~ [snare*6]").gain(saw.range(0.05, 0.5)).during("19-20 31-32"),
).saturate(0.5).crush(0.42).coarse(3).during("4-20 24-32");
const hats = stack(
  sound("hat*8").gain("0.3 0.12 0.22 0.12").swing(0.2, 8).pan(0.6),
  sound("~ ~ ~ ~ ~ ~ ~ [hat hat hat]").gain(0.2).pan(0.35).during("8-20 24-32"),
  sound("~ rim ~ ~ ~ ~ rim ~").gain(0.22).room(0.3).pan(0.3).during("12-20 24-32"),
  sound("shaker*16").gain("0.1 0.04").pan(0.7).during("12-20 24-32"),
).crush(0.5).coarse(5).during("4-20 24-32");

// Sub: one long gliding note per chord, the floor of the track.
const sub = note(roots).sound("sine").sub(0.9).glide(0.25).adsr(0.03, 0.6, 0.9, 0.5)
  .gain(0.5).saturate(0.12).duck(0.5, 0.35).during("4-20 24-32");

// Growl: a detuned saw bass that snarls on the off beats, torn up on its bus.
const growl = note(roots).add(12).struct("x ~ ~ x ~ ~ ~ x ~ ~ x ~ ~ ~ x ~")
  .sound("sawtooth").unison(3).detune(0.32).glide(0.05).ftype("ladder")
  .lpf(260).lpq(6).lpenv(3.2).lpdecay(0.3).adsr(0.004, 0.3, 0.5, 0.1).legato(0.9)
  .velocity("1 ~ ~ 0.7 ~ ~ ~ 0.9 ~ ~ 0.75 ~ ~ ~ 0.85 ~").gain(0.75)
  .saturate(0.85).crush(0.3).coarse(2).buslpf(sine.exp(500, 3200).slow(8)).busq(2)
  .duck(0.6, 0.3).during("12-20 24-32");

// Keys: a bell-like line that drifts in pitch like tape left in the sun.
const figure = \`<
  [c5@2 ab4 f4 ~ g4@2 ~] [eb5@3 c5 ~@2 f4@2]
  [f5@2 db5 ab4 ~ c5@2 ~] [ab4@3 f4 ~@2 eb4@2]
  [db5@2 bb4 f4 ~ ab4@2 ~] [f5@3 db5 ~@2 bb4@2]
  [e5@2 c5 g4 ~ bb4@2 ~] [g4@3 e4 ~@2 c5@2]
>\`;
const keys = note(figure).sound("sine").fm(2.6).fmh(3.5).fmdecay(0.5)
  .adsr(0.004, 1.1, 0.12, 0.9).gain(1.3).pan(sine.range(0.35, 0.65).slow(3))
  .wow(0.85).delay(0.4).delaysync(3 / 8).delayfeedback(0.5).room(0.55).crush(0.18)
  .during("0-12 16-36");

// Choir: slow vowel chords far back in the room.
const choir = chord(changes).voicing("c4").sound("supersaw").unison(5).detune(0.3).vowel("<o o a a o o e e>")
  .adsr(0.9, 0.8, 0.8, 1.4).gain(0.36).wow(0.4).chorus(0.5).room(0.7)
  .buslpf(sine.exp(700, 2600).slow(16)).duck(0.35, 0.4).during("8-34");

// Lead: a thin, sliding voice over the heavy sections.
const cry = note("<[c6@6 bb5@2] [ab5@8] [ab5@6 f5@2] [c6@8] [db6@6 c6@2] [bb5@8] [g5@6 bb5@2] [c6@8]>")
  .sound("sawtooth").unison(2).detune(0.14).glide(0.22).vibrato(0.3)
  .adsr(0.12, 0.5, 0.7, 0.6).lpf(3000).lpq(3).gain(0.3).pan(0.58)
  .wow(0.5).saturate(0.35).delay(0.45).delaysync(1 / 2).delayfeedback(0.55).room(0.6)
  .during("16-20 24-32");

// Swell: filtered noise rising into each heavy section.
const swell = note("c4").slow(2).sound("noise").adsr(4.6, 0.1, 1, 0.08)
  .gain(0.32).bushpf(saw.exp(200, 5000).slow(2)).coarse(6).room(0.5).during("10-12 22-24");

export default song(
  { title: "Black Glass", bpm: 84, bars: 36, master: { gain: 1.1 }, room: { size: 0.8, damp: 0.55 } },
  { keys, dust, choir, 0.25: { sub, kick }, 0.4: { snare, hats }, 0.55: { growl, swell }, 0.7: { cry } },
);
`;

/** Every demo that ships with the language, in the order the player offers them. */
/**
 * The starting point for a new track: eight bars with one part of each kind,
 * short enough to read at a glance and meant to be rewritten.
 */
export const SONG_SYNTH_TEMPLATE = `// A new track: eight bars to build on. Change anything, then press Play.
import { chord, note, song, sound } from "portos-synth";

const changes = "<Am7 Fmaj7 Cmaj7 G>"; // one chord per bar

// Drums.
const kick = sound("kick*4").gain(0.9);
const hats = sound("hat*8").gain("0.3 0.15");
const clap = sound("~ clap ~ clap").gain(0.5).room(0.2);

// Bass: eighth notes on each chord's root, dipping under the kick.
const bass = chord(changes).rootNotes(1).struct("x*8").sound("sawtooth")
  .lpf(600).lpenv(2).lpdecay(0.12).gain(1.4).duck(0.6);

// Chords: held, soft and wide.
const keys = chord(changes).voicing("c4").sound("supersaw")
  .lpf(2400).attack(0.05).release(0.4).gain(0.35).chorus(0.4).room(0.3);

// Melody: joins when the intensity slider passes 50%.
const lead = note("<[e5 ~ d5 c5] [a4 ~ c5 ~] [g4 ~ e5 d5] [b4 ~ ~ ~]>").sound("triangle")
  .gain(0.5).delay(0.3).delaysync(3 / 16).room(0.3);

export default song(
  { title: "New track", bpm: 110, bars: 8 },
  { kick, hats, clap, bass, keys, 0.5: { lead } },
);
`;

/** The demos in menu order. `loops` marks a seamless loop: it has no ending of its own, so a take of it fades. */
export const SONG_SYNTH_DEMOS = Object.freeze([
  Object.freeze({ id: 'neon-arcade', title: SONG_SYNTH_DEMO_TITLE, song: SONG_SYNTH_DEMO_SONG }),
  Object.freeze({ id: 'black-glass', title: SONG_SYNTH_DARK_DEMO_TITLE, song: SONG_SYNTH_DARK_DEMO_SONG }),
  Object.freeze({ id: 'kanal-fable', title: SONG_SYNTH_PARITY_DEMO_TITLE, song: SONG_SYNTH_PARITY_DEMO_SONG, loops: true }),
]);
