/**
 * The demo songs that ship with the PortOS Synth music language, each as the source of a song module.
 *
 * "Demo song" in the code player puts this module in the editor so the engine
 * can be heard without an AI provider. The originals are written for PortOS.
 * The credited adaptation lives in songSynthParityDemo.js. Every sound is synthesized by `songSynthEngine.js`.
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

const RELAY_CHOIR = `// Relay Choir
// Raise tongue volume to hear the syllables that shape the sustained chord.
import { note, song, chord, sound } from "portos-synth";

const changes = "<Dm9 Bbmaj7 Fmaj7 Em7 Dm9 Gm9 Bbmaj7 A7sus4>";
const tongue = note("<[d3@2 ~ f3 a3 ~ g3@2] [f3 ~ c3@3 ~ d3 ~] [a2 c3 ~ d3@2 ~ a2 ~] [~ e3@2 d3 c3@3 ~]>")
  .sound("sawtooth").vowel("o i e a").legato(.82).adsr(.005,.12,.85,.06).gain(1.18).volume(0);
const mouth = tongue.onset("w s t sh").coda("n s k m").vowelto("a e i u").consonant(.062);
const choir = chord(changes).voicing("c4").sound("sawtooth").unison(2).detune(.07).spread(.8)
  .adsr(.025,.3,.84,.13).hpf(165).chorus(.21).delay(.23).delaysync(3/16).room(.32).duck(.26)
  .during("4-15 18-24 28-40 44-47");
const voices = choir.vocode("tongue",.96).vocrelease(.085).vocair(.12).gain(.56);
const bass = chord(changes).rootNotes(1).struct("x ~ ~ x ~ x x ~").sound("triangle").sub(.18).drive(.2)
  .legato(1.45).lpf(800).gain(.92).duck(.48).during("2-16 20-24 26-40 42-46");
const wire = note("<[a4@3 g4 ~ f4@2 e4] [d4@4 ~@2 c4 d4] [f4 ~ c5@3 a4 g4 f4] [e4@4 ~@4]>")
  .sound("sine").fm(1.3).fmh(2).fmdecay(.23).vibrato(.08).adsr(.018,.31,.45,.37)
  .gain(.43).delay(.36).delaysync(3/16).room(.38).during("0-4 12-19 24-28 32-36 40-44");
const spire = note("a5 ~ ~ d5 e5 ~ f5 ~").sound("string").damping(.28).pan("0.3 0.8").gain(.16)
  .delay(.27).room(.47).during("8-16 22-24 28-40");
const kick = sound("kick ~ ~ kick ~ ~ kick ~").gain(.76).during("4-15 16-23 28-40 42-46");
const clap = sound("~ clap ~ clap").room(.22).gain(.36).during("8-15 20-23 28-40");
const tick = sound("hat*8").gain(".12 .22 .08 .15").swing(.13,8).pan(.63).during("6-16 18-23 26-40 44-46");
export default song({title:"Relay Choir",bpm:102,bars:48,seed:7102,room:{size:.78,damp:.4},
  master:{gain:1.36,ceiling:-2.2,truePeak:true,compressor:{threshold:-12,ratio:1.9,attack:.023,release:.21,makeup:1}}},
  {voices,wire,bass,kick,clap,tick,spire,tongue:mouth});
// @synth-studio {"patches":[{"track":"voices","layer":0,"curves":{"volume":[0.64,1,0.82,1.1,0.58]}}]}
`;

const GLASS_ORCHARD = `// Glass Orchard
// Change strike position or material and compare the same phrase in five beats.
import { note, song, chord } from "portos-synth";

const hit = (pitch,material,time,hard,where) => {
  const p=note(pitch).adsr(.001,.14,.85,time*.45);
  return p.sound("modal").material(material).ringtime(time).hardness(hard).strike(where);
};
const fruit=hit("<[d5 ~ a4 ~ e5 ~ ~ b4 ~ a4] [c5 ~ g4 ~ d5 ~ ~ a4 g4 ~] [b4 ~ f4 ~ a4 ~ ~ d5 ~ f5] [a4 ~ e5 ~ g4 ~ ~ c5 b4 ~]>","glass",2.4,.57,.38)
  .gain(.43).pan("0.28 0.65 0.4 0.58").delay(.21).delaysync(.3).room(.42).during("0-8 10-17 20-29 32-35");
const seed=hit("~ a3 ~ d4 ~ ~ a3 ~ d4 ~","wood",.39,.45,.24).gain(.42).pan(.67).during("2-15 18-28 30-34");
const bowl=hit("~ ~ ~ ~ <a4 c5 e5 g4>","metal",3.4,.69,.21).gain(.23).pan(.32).room(.62).during("3-8 12-16 19-28 32-34");
const skin=hit("d2 ~ ~ a2 ~","skin",.95,.21,.43).gain(.76).room(.19).during("4-16 20-28 30-33");
const theme=note("<[~ d4@3 e4 f4@4 ~] [g4@4 a4 b4@2 ~@3] [a4@2 e4@3 ~ f4 e4 d4@2] [c4@4 ~@6] [f4@4 e4 b4@3 a4 g4] [e4@6 ~@4] [~ a3 c4 d4@3 e4 f4@3] [d4@7 ~@3]>")
  .legato(.94).glide(.09).vibrato(.13).vibrate(4.6).adsr(.085,.27,.74,.32)
  .lpf(3000).gain(.58).room(.52).delay(.13).during("4-12 16-24 26-32");
const wind=theme.sound("reed").breath(.26).bore(.41).scoop(-.32);
const trunk=note("<d2 c2 g2 a2>").sound("sine").gain(.58).adsr(.11,.72,.5,.55).legato(.91).during("0-16 18-32");
const haze=chord("<Dm9 Cmaj7 Gm9 Am7>").voicing("d4").sound("supersaw").lpf(790).hpf(175)
  .adsr(.83,.4,.6,.84).gain(.16).chorus(.41).room(.57).during("8-17 20-28 30-34");
const rain=hit("~ ~ e6 ~ ~","glass",1.7,.28,.22).gain(.19).pan(.76).room(.54).during("12-16 24-28");
export default song({title:"Glass Orchard",bpm:94,beats:5,bars:36,seed:5128,room:{size:.86,damp:.48},
  master:{gain:2.1,truePeak:true,ceiling:-2.1,compressor:{threshold:-13,ratio:1.65,attack:.03,release:.34,makeup:1}}},
  {fruit,wind,seed,skin,bowl,trunk,haze,rain});
// @synth-studio {"patches":[{"track":"fruit","layer":0,"curves":{"volume":[1,0.7,0.8,0.96,0.46]}}]}
`;

const FAULT_CURRENT = `// Fault Current
// Move the crossover and listen to the bass in mono. Try recording a mid-drive pass.
import { note, song, chord, sound } from "portos-synth";

const grit=(p,lo,mid,hi)=>p.lowcross(162).highcross(2300).lowwidth(0).midwidth(.92).highwidth(1.54)
  .lowdrive(lo).middrive(mid).highdrive(hi).bias(.23).sag(.47).wander(.32);
const root="<f1 f1 db2 c2 f1 ab1 bb1 c2>";
const fault=grit(note(root).struct("x ~ ~ x x ~ x ~").sound("sawtooth").unison(3).spread(.91).detune(.09)
  .lpf(390).lpenv(2.4).lpdecay(.23).lpq(.9).legato(1.16).gain(.85).duck(.62).during("2-16 20-30 32-48 50-54"),.29,.72,.14);
const kick=sound("kick*4").gain(.82).during("4-15 24-30 32-47 48-52");
const back=sound("~ ~ snare ~").room(.26).gain(.46).during("8-16 20-30 32-48");
const dust=grit(sound("~ hat ~ hat ~ hat hat hat").gain(".12 .23 .08 .18").pan("0.7 0.35")
  .swing(.11,8).during("6-16 22-31 32-48 50-52"),0,.14,.28);
const arch=grit(chord("<Fm9 Fm7 Dbmaj7 Cm7 Fm9 Abmaj7 Bbm7 C7sus4>").voicing("f4")
  .sound("supersaw").adsr(.32,.42,.65,.62).hpf(195).lpf(1860).gain(.21).chorus(.31).duck(.38)
  .room(.42).during("0-8 12-24 28-32 36-48 52-55"),.04,.24,.31);
const flash=note("<[f4 ~ g4 ab4@3 ~ c5] [~ eb5@2 c5@2 ~ ab4 g4] [f4@3 ~ c4 eb4 ~ f4] [g4@3 ~@5]>")
  .sound("square").pw(.28).lpf(1240).lpenv(1.3).lpdecay(.17).glide(.05).vibrato(.12)
  .gain(.35).delay(.3).delaysync(3/16).room(.29).duck(.31).during("8-16 16-20 24-28 32-40 44-48 52-54");
const sparks=note("f5 c5 ab4 c5 f4 c5 ab4 eb5").sound("triangle").adsr(.001,.09,.07,.14)
  .gain(.34).pan("0.21 0.73").delay(.38).room(.22).during("0-4 12-16 18-23 28-32 36-47 48-52");
const pickup=sound("~ ~ ~ [~ rim rim rim]").tune(-4).gain(.25).room(.3).during("7-8 23-24 31-32 47-48");
export default song({title:"Fault Current",bpm:116,bars:56,seed:5470,room:{size:.71,damp:.42},
  master:{gain:1.38,ceiling:-2.2,truePeak:true,compressor:{threshold:-11,ratio:1.94,attack:.019,release:.19,makeup:1}}},
  {fault,kick,back,dust,arch,flash,sparks,pickup});
// @synth-studio {"master":{"lowwidth":0,"lowcross":110,"automation":{"hightrim":{"points":[[0,-2],[8,1],[30,-3],[32,1],[48,0]]},"volume":{"points":[[0,1],[53,1],[56,0]]}}},"patches":[{"track":"fault","layer":0,"curves":{"buslpf":[390,2100,600,3400,820,4500,1700,420]}},{"track":"arch","layer":0,"automation":{"room":{"shape":"step","from":14,"points":[[0,0.6],[1.5,0.81],[5,0.53],[17,0.66],[18,0.29],[33,0.7]]}}}]}
`;

/** The demos in menu order. `loops` marks a seamless loop: it has no ending of its own, so a take of it fades. */
export const SONG_SYNTH_DEMOS = Object.freeze([
  Object.freeze({ id: 'neon-arcade', title: SONG_SYNTH_DEMO_TITLE, song: SONG_SYNTH_DEMO_SONG }),
  Object.freeze({ id: 'black-glass', title: SONG_SYNTH_DARK_DEMO_TITLE, song: SONG_SYNTH_DARK_DEMO_SONG }),
  Object.freeze({ id: 'kanal-fable', title: SONG_SYNTH_PARITY_DEMO_TITLE, song: SONG_SYNTH_PARITY_DEMO_SONG, loops: true }),
  Object.freeze({ id: 'relay-choir', title: 'Relay Choir', song: RELAY_CHOIR }),
  Object.freeze({ id: 'glass-orchard', title: 'Glass Orchard', song: GLASS_ORCHARD }),
  Object.freeze({ id: 'fault-current', title: 'Fault Current', song: FAULT_CURRENT }),
]);
