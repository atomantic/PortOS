/**
 * The demo song that ships with the Music Designer's Walzer language.
 *
 * "Load demo song" (and the `?lang=walzer&demo=1` link) puts this module in the
 * code editor so anyone can hear the engine without an AI provider. It uses
 * only bundled permissive sounds; `walzerDemoSong.test.js` compiles it with the
 * pinned walzerjs and runs it through the same score validator as user code.
 */

export const WALZER_DEMO_TITLE = 'Music box waltz';

export const WALZER_DEMO_SONG = `// Music box waltz: a sixteen-bar demo of the Walzer engine.
// One cycle is one bar. Every part writes three steps per bar, so the song
// moves in 3/4; bpm 216 counts four of Walzer's beats a bar, which is
// 54 bars (162 waltz beats) a minute.
const changes = "<C Am F G7 C Am Dm7 G7 F G7 Em Am Dm7 G7 C C>";

// Oom-pah-pah: the bass on one, soft chord stabs on two and three.
const bass = chord(changes).rootNotes(2).struct("x ~ ~").sound("bass").gain(0.18);
const pah = chord(changes).voicing().struct("~ x x").sound("keys").gain(0.05);

// The tune on a music box bell. The second half climbs, then settles home.
const melody = note(\`<
  [e5 g5 c6] [c6@2 a5] [a5 g5 f5] [d5@2 b4]
  [e5 g5 c6] [e6@2 c6] [d6 c6 a5] [b5@2 g5]
  [a5 c6 f6] [f6@2 d6] [b5 d6 e6] [c6@2 a5]
  [a5 c6 d6] [b5 a5 g5] [c6@2 ~] [~ ~ ~]
>\`).sound("bell").gain(0.07).room(0.4);

// A harp rolls up each chord in the second half.
const harp = chord(changes).anchor("c5").voicing().arp("0 1 2").sound("harp")
  .gain(0.06).room(0.4).during("8-16");

// A rim and two soft hats keep the three-beat lilt; a warm pad holds the room.
const tick = sound("rim hh hh").gain("0.08 0.04 0.04");
const pad = chord(changes).voicing().sound("warmPad").gain(0.03).room(0.5);

export default song(
  { title: "Music box waltz", bpm: 216, bars: 16 },
  { bass, pah, melody, tick, 0.5: { harp, pad } },
);
`;
