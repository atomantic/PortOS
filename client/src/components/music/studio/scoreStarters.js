import { SONG_SYNTH_LIMITS } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { hashString } from '../../../lib/hashString';

/** Pass only a seed or numeric timing data between workspaces, never generated source or a production brief. */
export function themeSeed(kind, entry) {
  return { kind, seed: hashString(`${kind}/${entry.id || entry.name}`) };
}

export function shotCues(project) {
  const scenes = (project?.scenes ?? []).filter((s) => Number.isFinite(s.startSec) && s.startSec >= 0);
  return {
    kind: 'shots', hits: scenes.map((s) => s.startSec),
    seconds: project?.audioAnalysis?.durationSec ?? scenes.reduce((end, s) => Math.max(end, Number(s.endSec) || 0), 0),
  };
}

export function animationCues(manifest) {
  const { fps, durationSeconds } = manifest?.format ?? {};
  if (!(fps > 0)) return null;
  const events = [...(manifest.events ?? []), ...(manifest.audio?.kind === 'procedural' ? manifest.audio.events ?? [] : [])];
  return {
    kind: 'animation', seconds: Math.round(durationSeconds * fps) / fps,
    hits: events.filter((event) => Number.isFinite(event.atSeconds)).map((event) => Math.round(event.atSeconds * fps) / fps),
  };
}

function theme(kind, seed) {
  const title = { characters: 'Character motif', places: 'Location theme', ambient: 'Ambient drift' }[kind];
  const pitches = ['a3', 'c4', 'd4', 'e4', 'g4', 'a4', 'c5'];
  const phrase = Array.from({ length: 8 }, (_, i) => pitches[hashString(`${seed * 31 + i * 13}`) % pitches.length]);
  const space = kind !== 'characters';
  const progression = ['Am7 Fmaj7 Cmaj7 G6', 'Dm9 G6 Am7 Fmaj7', 'Cmaj7 Em7 Fmaj7 Dm9'][seed % 3];
  const code = `import { chord, note, song, sine } from "portos-synth";

const changes = "<${progression}>";
const haze = chord(changes).voicelead("d4").slow(2).sound("wavetable")
  .morph(0.32).mod("lfo","morph",0.3).modrate(0.13).adsr(0.7,0.6,0.75,1.4)
  .buslpf(sine.exp(420,3600).slow(13)).room(0.65).gain(0.36).evolve(0.7);
const call = note("${phrase.join(' ')}").slow(${space ? 4 : 2}).sound("${space ? 'glass' : 'string'}")
  .delay(0.3).room(0.4).gain(0.55).evolve(0.35).during("0-4 8-12");
const answer = note("${phrase.reverse().join(' ')}").slow(${space ? 4 : 2}).sound("keys")
  .add(-12).room(0.45).gain(0.45).evolve(0.55).during("4-8 12-16");
export default song({ title: "${title}", bpm: ${(space ? 64 : 92) + seed % 20}, bars: 16, seed: ${seed} }, { haze, call, answer });`;
  return { code, title, language: 'synth' };
}

export function scoreStarter(input) {
  if (!input) return null;
  const { kind, seed, seconds, hits } = input;
  if (['characters', 'places', 'ambient'].includes(kind) && Number.isInteger(seed) && seed >= 0 && seed <= 2 ** 31) return theme(kind, seed);
  if (!['shots', 'animation'].includes(kind) || !Array.isArray(hits) || !Number.isFinite(seconds) || seconds < 0.8) return null;
  const cues = [...new Set(hits.filter((time) => Number.isFinite(time) && time >= 0 && time < seconds).map((time) => Number(time.toFixed(6))))].sort((a, b) => a - b);
  if (!cues.length || cues.length > 1024) return null;
  const bars = Math.max(1, Math.round(seconds / 2));
  if (bars > SONG_SYNTH_LIMITS.bars || bars * 3 + cues.length * 2 > SONG_SYNTH_LIMITS.notes) return null;
  const title = kind === 'shots' ? 'Shot transitions' : 'Animation accents';
  const code = `import { chord, song, sound } from "portos-synth";

// Cue starts in seconds from the first frame.
const cues = ${JSON.stringify(cues)};
const hits = sound("tom").atSeconds(cues).tune(-5).gain(0.7);
const shimmer = sound("crash").atSeconds(cues).gain(0.18).room(0.45);
const bed = chord("<Am7 Fmaj7 Cmaj7 Em7>").voicelead().sound("pad").gain(0.35).duck(0.7, 0.3, "hits");
export default song({ title: "${title}", bpm: ${240 * bars / seconds}, bars: ${bars} }, { hits, shimmer, bed });`;
  return { code, title, language: 'synth' };
}
