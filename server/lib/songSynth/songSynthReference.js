/**
 * The PortOS Synth language reference, as plain text: what a song module can call and what each call means.
 *
 * One source for both the AI writing contract (`server/services/musicCode.js`)
 * and any in-app help. Keep it in step with `songSynthLanguage.js`;
 * `songSynthScore.test.js` compiles the example and checks every control is named.
 */

import {
  SONG_SYNTH_BUS_CONTROLS, SONG_SYNTH_DRUMS, SONG_SYNTH_PRESETS, SONG_SYNTH_VOICE_CONTROLS, SONG_SYNTH_WAVES,
} from './songSynthLanguage.js';

export const SONG_SYNTH_EXAMPLE = `import { chord, note, saw, sine, song, sound, stack } from "portos-synth";

const changes = "<Am7 Fmaj7 Dm9 E7sus4>";
const kick = sound("kick*4").gain(0.9);
const hats = stack(
  sound("hat*8").gain("0.3 0.15"),
  sound("~ clap ~ clap").gain(0.5).room(0.2),
);
const bass = chord(changes).rootNotes(1).struct("x*8").sound("sawtooth").sub(0.6)
  .lpf(500).lpenv(2).lpdecay(0.12).gain(1.6).duck(0.7);
const keys = chord(changes).voicing("c4").struct("x ~ ~ x ~ ~ x ~").sound("supersaw")
  .gain(0.4).buslpf(saw.exp(500, 9000).slow(8)).chorus(0.4).room(0.3).duck(0.5);
const lead = note("<[e5@3 d5 c5@2 a4@2] [g4@2 a4@2 ~@2 c5 d5]>").sound("sawtooth")
  .unison(3).glide(0.06).lpf(4500).gain(0.5).delay(0.3).delaysync(3 / 16).during("4-8");

export default song(
  { title: "Eight bars", bpm: 118, bars: 8 },
  { kick, hats, bass, keys, 0.5: { lead } },
);`;

const names = (controls) => Object.entries(controls).map(([key, spec]) =>
  key + '(' + (spec.values?.join('|') ?? (spec.min + '..' + spec.max)) + ')').join(', ');

export const SONG_SYNTH_REFERENCE = `A song is one JavaScript module. Each constant is a part; song() names the parts as tracks and is the default export.

SONG
- export default song({ title, bpm, bars }, { trackName: part, ... }). bpm 30-300, bars a positive integer, four beats a bar (beats: 3 for a waltz). The song is one loop of that many bars. Optional section arrangement: append a final line after the module like // @synth-studio {"sections":[{"name":"Build","from":0,"to":8,"bpm":100,"endBpm":120,"beats":4}]}. Each section plays source bars [from,to), in listed order, changing BPM once per bar. Optional transpose shifts pitches by -36..36 semitones and dynamics scales velocity by 0..2. Use source bars inside the song length. Optional: master: { gain, ceiling (dBFS, the limiter's top), truePeak (true enables 4x intersample detection), compressor: { threshold (dB), ratio, attack, release (seconds), knee, makeup } }, room and hall: { size, damp (0-1), predelay (0-0.5s), fade (0.1-12s), mod (0-1), lowcut (0-2000 Hz), shimmer (0-0.7) } for the two stereo shared reverbs, seed (a whole number: every random choice follows it), each: (part) => part.room(0.2) to pass every track through one treatment.
- A numeric key groups tracks that join once the listener raises the intensity to it: { kick, bass, 0.5: { lead } }. Tracks written directly always play. .intensity(0.5) on a part does the same for one track.

PARTS
- note("c3 e3 [g3 c4]"): pitches (c4 is middle C; f#2, bb3) or MIDI numbers.
- chord("<Am7 Fmaj7 Dm9 E7>"): chord symbols (m, 7, maj7, m7, m9, 9, sus4, sus2, dim, aug, add9, 6, m7b5, slash bass C/E). .voicing("c4") keeps chords near that note; .rootNotes(1) plays only the bass note in that octave; .octave(3) sets the root octave; .arp("0 1 2 3 2 1") plays the chord's notes one at a time (numbers past the top wrap an octave up).
- sound("kick ~ snare ~"): drums by name, one per step.
- stack(a, b, ...): several parts as one track; each keeps its own sound and effects.

NOTATION (one string is one bar)
- Steps are separated by spaces and share the bar equally. ~ is a rest. [a b] fits a group into one step. <a b c> plays one item per bar in turn. a*4 repeats inside the step. a!3 repeats as separate steps. a@3 makes a step three times as long. _ extends the step before it. a,b plays both together. x(3,8) spreads 3 hits over 8 steps. a? drops the step half of the time.

SOUNDS
- .scale("a", "minor") snaps pitches to major, minor, dorian or pentatonic after transposition. chord(...).voicelead("c4") selects inversions with small moves between chords. .groove("shuffle", 0.8) sets eighth swing. "mpc" sets sixteenth swing and "late" delays notes. Amount is 0–1.
- Chain .mod("lfo", "filter", 2).mod("env", "morph", 0.5).modrate(1) to route a shared sine LFO (rate in Hz, optional .lfodelay(seconds)) or the note ADSR envelope to filter (octaves), pitch (semitones, oscillators only), morph (wavetable position), or amp (LFO only). Each route sets a signed depth. For full matrix routing in code, chain .route(source, target, amount) (up to 16) with source envelope/velocity/lfo/key/pressure and target pitch/filter/amp/morph/blend/pan/fm/pw/resonance/drive (-1..1). Use .echo("beat", 0.75) or .echo("bar", 0.1875) to follow performed tempo/meter directly in code.
- .sound("wavetable").morph(0.5).morphdepth(0.4).morphrate(0.25) sweeps from sine to bright harmonics during held notes (rate in Hz). .sound("string").damping(0.2) plucks a modeled string. Higher damping shortens the ring.
- Synths (for note and chord parts, .sound("...")): ${SONG_SYNTH_WAVES.join(', ')}.
- Drums (in sound("...")): ${SONG_SYNTH_DRUMS.join(', ')} (bd, sd, cp, hh, oh also work).
- Instruments (shaped presets of the above, for either): ${Object.keys(SONG_SYNTH_PRESETS).join(', ')}. Only those names work as sound methods. Local samples use studio settings.

TIME METHODS
- .atSeconds([0, 1.25, 3]) triggers the first step at those exact seconds (up to 1024, inside the song). .evolve(0.7) adds slow seeded filter and level movement that continues across repeats.
- .fast(2) / .slow(4): rounds per bar / bars per round. .during("0-4 8-12"): the bars the part plays in (from 0, end excluded). .struct("x ~ x x"): take the rhythm from the string. .swing(0.15, 8), .late(bars), .early(bars), .legato(0.5) (note length), .add("<0 3 5>") (semitones), .prob(0.8), .humanize(0.2). .nudge(seconds) moves each note (a signal such as rand.seed(3).range(0, 0.012) loosens the timing); .accent(amount) and .postgain(amount) multiply each note's level; .speed(2) plays an octave up; .gate(0.5) is .legato(0.5).

PER-NOTE SOUND METHODS (a number, or a notation string read at each note such as .gain("1 0.5"), or a signal)
- ${names(SONG_SYNTH_VOICE_CONTROLS)}, and .adsr(attack, decay, sustain, release).
- gain is the level (a synth at 0.3-0.6 and a kick at 0.9 sit well). lpf/hpf are filter cutoffs in Hz, lpq the resonance, lpenv how many octaves the filter opens at each note and lpdecay how fast it closes. ftype("ladder") is a steeper filter. unison stacks detuned copies (detune in semitones, spread is stereo width). sub adds a sine an octave down. fm/fmh/fmdecay make bells and electric pianos on .sound("sine"). vowel("a").vowelto("e").voweltime(0.3) sweeps the formants on every note (a e i o u). throat shifts formants ±12 semitones without changing pitch. scoop(-2).scooptime(0.12) starts two semitones below the note and rises to pitch in 0.12 seconds. Positive scoop falls from above (±24 semitones). Both times accept 0.005 to 4 seconds. glide slides from the previous note (seconds). vibrato is depth in semitones. tune shifts drums in semitones. pan is 0 (left) to 1 (right).

WHOLE-PART EFFECTS (a number, or a signal that keeps moving while notes hold)
- ${names(SONG_SYNTH_BUS_CONTROLS)}, and .duck(amount, release, "kick").
- For phonemes use note("c3 e3").sound("sawtooth").onset("sh k").vowel("i a").vowelto("e o").coda("n s").consonant(0.07).consonantgain(1). Consonant length in seconds. For a 16-band vocoder use that lane named speech with .volume(0) and a bright chord carrier .vocode("speech",0.9). Reads dry audio before effects and volume. vocattack and vocrelease use seconds, vocair adds unvoiced highs. Studio patch.vocodeBy names a different track or null for off, effects.vocoder sets wet amount.
- .sound("modal").material("glass").strike(0.3).hardness(0.7).ringtime(2).inharmonic(1) excites glass, metal, skin or wood. Strike position, hardness, decay seconds and inharmonicity sampled at note start. .sound("reed").breath(0.3).bore(0.6) sustains a pressure wave.
- lowcross/highcross in Hz divide three bands. lowtrim/midtrim/hightrim set band gain in dB (-18 to +12). lowwidth/midwidth/highwidth (0 mono, 1 unchanged) and lowdrive/middrive/highdrive work per part or group. With drive, bias sets asymmetry, sag softens peaks and wander varies color slowly.
- buslpf/bushpf filter the whole part: sweep them for builds. eqfreq/eqq/eqgain and eq2freq/eq2q/eq2gain provide two bell EQ bands on parts and mix groups. chorus, phaser, delay and room are amounts from 0 to 1. delaysync is the echo time in bars (3 / 16 is a dotted eighth), delaytone (0-1) sets echo feedback brightness and delayping (0-1) blends true stereo echo (0) into ping-pong (1). duck dips the part on every hit of the named track (the track named kick by default): the pumping sidechain sound. The source should be a track holding only the kick: snare or hats on the same track duck the part too, and a named track that does not exist fails to compile.
- transient (-1 to 1) sharpens or softens each hit's attack. gatedverb (0 to 1) gives a part its own dense bright reverb that holds for gatetime seconds (0.04 to 1, default 0.25) after each of its hits and then shuts: the 1980s gated snare, without touching the shared room. Use it on parts, not mix groups. cut(1) puts the part in a cut group: a new note in the group silences the ones still ringing (closed hat over open hat). .vib(rate, depth), .vibdelay(seconds), .keytrack(-1..2), .detune2(-1..1), .phaser(rate, depth), .delay(amount, seconds, feedback) shape voices and buses. .shape(), .distort() and .triode() are saturate. .roomsize(seconds), .roomlp(Hz), .roommod(0-1), .roomlowcut(Hz) and .roomshimmer(0-0.7) shape the shared reverb.
- volume is a whole-part gain multiplier after effects. Keep existing visual edits on revision. Change only requested fields, retaining one final // @synth-studio JSON line. Layer overrides win over method calls.
- Grit for the whole part: saturate (0 to 1) drives it into a soft clipper, crush (0 to 1) lowers the bit depth, coarse (1 to 64) lowers the sample rate, and wow (0 to 1) makes the pitch drift and flutter like worn tape. The "crackle" sound is record surface noise: hold one long note of it under a slow beat.

STUDIO EDITS
- A single final line can combine sections, lanes, groups, master, room, hall and patches. Example:
// @synth-studio {"lanes":["Echo"],"groups":[{"width":1.2}],"patches":[{"track":"Echo","layer":0,"sound":"triangle","add":[{"t":0,"d":1,"n":60,"velocity":0.8}],"group":0,"voice":{"osc2":"square","blend":0.2,"interval":7},"effects":{"eqfreq":500,"eqgain":-2,"hall":0.2},"automation":{"volume":{"points":[[0,0.2],[1,1]],"shape":"linear"}}}]}
- lanes appends a layer for each name (creates lane if new). Patch once per track name and zero-based layer. voice accepts per-note methods as scalar keys, effects accepts whole-part methods as scalar keys. duckBy names a sidechain lane. intensity sets the lane entry threshold 0..1. group routes an entire track to a zero-based group with numeric bus settings. room and hall use size and damp 0..1. Optional predelay (0..0.5 seconds) delays the wet signal. fade (0.1..12 seconds) overrides the decay time derived from size. For room, .roompredelay(seconds) and .roomfade(seconds) request the longest time across parts unless song options set it. master matches song options.
- Give groups a short name (40 characters max), optional duck/duckrelease/duckBy sidechain ducking and optional automation using group bus keys, e.g. {"name":"Choir","duck":0.4,"duckBy":"kick","automation":{"volume":{"points":[[0,0.6],[4,1]]}}}. Use separate lanes for attacks, sustained color and answers. Leave rests for the answer, separate competing registers and vary the returning hook.
- To follow performed tempo, add echo: {"unit":"beat","amount":0.75} to a patch for a dotted eighth, or {"unit":"bar","amount":0.1875} for 3/16 of each current bar. Amount 1/64–4, capped at 2 seconds. This overrides delaytime. Set delay above zero.
- A patch can punch over timed effects without replacing surrounding motion. punches is an array of up to 64 step overlays in performed bars, e.g. [{"key":"width","from":2,"to":4,"points":[[0,1],[1,1.5]]}]. Start offsets at zero. Later inserts win where they overlap.
- For live remix, top-level macros holds up to 16 named controls. Each links 1–16 distinct layer or mix-group effects with independent left and right endpoints. Example: [{"name":"Open","targets":[{"track":"Echo","layer":0,"key":"buslpf","low":300,"high":8000},{"group":0,"key":"room","low":0.6,"high":0.1}]}]. Use numeric whole-part controls except cut and delaysync (group controls for group targets). Preserve mappings on revision. Assignments alone are silent until performed, so write automation for composed gestures.
- add appends notes in seconds with MIDI pitch n. notes maps original zero-based note index to {at,pitch,t,n,d,velocity,remove,voice,expression}. at and pitch must match original seconds and MIDI pitch (omit pitch for drums). All changes optional. expression lanes are bend (±24 semitones), pressure (0..2), brightness (±6 octaves), each a point lane {points:[[t,value],...]} with times as fractions of note duration.
- master also accepts the three bands (crossovers, trims, widths, drives, bias, sag and wander) plus volume (0..2 multiplier). Use master.automation on the studio line for those keys, e.g. {"master":{"lowwidth":0,"hightrim":1,"automation":{"volume":{"points":[[0,1],[7,1],[8,0]]}}}}. The master includes reverb returns before compression and limiting.
- automation accepts numeric voice or bus keys except cut and delaysync. Each lane has points [[time,value,optionalBezierHandle0to1],...] in increasing order, shape linear/step/bezier/exp (positive), optional from/to in performed bars, repeat in bars. Times relative to from. Bus lanes move continuously. Synth lanes follow held notes. Unison count and drum parameters are sampled on attack.
- groove {grid:4,quantize:0.5,swing:0.2,human:0.01,accent:0.1,crescendo:0.2} uses subdivisions per beat, timing jitter in seconds and a signed level ramp. routes is up to 16 {source,target,amount} with source envelope/velocity/lfo/key/pressure, target pitch/filter/amp/morph/blend/pan/fm/pw/resonance/drive, amount -1..1. modattack/decay/sustain/release control an independent envelope. velcut shifts cutoff in octaves with velocity; keytrack tracks note pitch on the filter. legato articulation glides only across connected notes. osc2 uses blend, semitone interval, detune2, sync and ring. cutoff2 enables the second filter. parallel crossfades routing. ratio above one enables compression, eqgain/eq2gain in dB enable two bell EQ bands.
- Only on request or to edit an existing Chimera voice, use a studio patch with "sample":{"origin":"chimera","phrase":{"lyrics":"Moon light","melody":"52@.5 50","bpm":100,"body":"male","vibrato":8}}. Use one MIDI pitch (24..96) per syllable, 0 for rests, @beats optional (default 1, 0.125..16), up to 128 events and 60s. Body male/female/child, BPM 40..240, vibrato 0..100 cents. Trigger each phrase with a held C4 spanning all its words. For a robot voice use .volume(0) on that lane and .vocode("laneName",1) on a sustained saw. Requires local Chimera.
- table is one custom oscillator cycle (2..256 values -1..1; band-limited mipmaps for 8+ samples). sample uses an existing id, origin import/recording, root MIDI pitch, start/end slice fractions, reverse boolean, stretch 0.1..8 and grain seconds 0..1. Never embed audio, paths or URLs.

SIGNALS
- sine, saw, tri, square, rand move from 0 to 1 once per bar. .range(low, high), .exp(low, high) (for Hz), .slow(bars), .fast(times), .phase(0-1), .seed(n) (another random stream). Example: .buslpf(saw.exp(300, 8000).slow(8)) opens a filter over eight bars.

EXAMPLE
${SONG_SYNTH_EXAMPLE}`;
