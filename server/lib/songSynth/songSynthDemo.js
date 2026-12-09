/**
 * The demo song that ships with the PortOS Synth music language, as the source of a song module.
 *
 * "Demo song" in the code player puts this module in the editor so the engine
 * can be heard without an AI provider. Original composition written for
 * PortOS; every sound in it is synthesized by `songSynthEngine.js`.
 * `songSynthDemo.test.js` compiles, validates and renders it.
 */

export const SONG_SYNTH_DEMO_TITLE = 'Neon Arcade';

export const SONG_SYNTH_DEMO_SONG = `// Neon Arcade: a 40-bar synth electro demo in F# minor, written for the
// PortOS Synth engine. Every sound is synthesized; nothing is sampled.
// Bars 0-8 filtered intro, 8-16 the groove, 16-24 the lead, 24-28 breakdown,
// 28-40 everything, with the last four bars thinning out for the loop.
import { chord, note, saw, sine, song, sound, stack } from "portos-synth";

const changes = "<F#m9 F#m9 Dmaj7 Dmaj7 Bm9 Bm9 C#7sus4 C#7>";
const sweep = saw.slow(8); // rises once per eight-bar phrase

// Drums: four on the floor, clap on two and four, hats in sixteenths.
const kick = sound("kick*4").gain(0.85).during("4-24 28-40");
const clap = stack(
  sound("~ clap ~ clap").gain(0.5).room(0.15),
  sound("~ snare ~ snare").gain(0.3),
  sound("snare*16").gain(saw.range(0.05, 0.4)).during("27-28"),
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

export default song(
  { title: "Neon Arcade", bpm: 116, bars: 40, master: { gain: 1.3 }, room: { size: 0.55, damp: 0.45 } },
  { stabs, pad, 0.25: { bass, arp }, 0.4: { kick, clap, hats, fills }, 0.55: { lead, riser }, 0.7: { robot } },
);
`;
