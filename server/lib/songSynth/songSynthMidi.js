/**
 * Converts between MIDI and PortOS Synth: `midiToSynthScore` writes a song module from parsed MIDI; `synthScoreToMidi` encodes a validated score as a MIDI file.
 *
 * Pure and browser-safe: the Synth studio imports and exports `.mid` files in
 * the page, and the same code runs in server tests. The written module is
 * plain notation (one `<…>` round per bar), so it compiles through
 * `compileSongSynth` and `validateSongSynthScore` like any authored song, and
 * it is bounded by `SONG_SYNTH_LIMITS` and `MUSIC_CODE_MAX`: parts that would
 * cross a limit are left out and counted in `dropped`.
 */
import { SONG_SYNTH_DRUMS, SONG_SYNTH_LIMITS } from './songSynthLanguage.js';
import { MUSIC_CODE_MAX } from '../musicCodeLimits.js';
import { gmFamily, midiTrackRole } from '../harmony/midiDigest.js';
import { encodeMidiFile } from '../midiFile.js';
import { PITCH_CLASS_NAMES } from '../pitchNames.js';

// General MIDI percussion key → Synth drum.
const GM_DRUMS = Object.freeze({
  35: 'kick', 36: 'kick', 37: 'rim', 38: 'snare', 39: 'clap', 40: 'snare', 41: 'tom', 42: 'hat', 43: 'tom',
  44: 'hat', 45: 'tom', 46: 'openhat', 47: 'tom', 48: 'tom', 49: 'crash', 50: 'tom', 51: 'ride', 52: 'crash',
  53: 'ride', 55: 'crash', 56: 'cowbell', 57: 'crash', 59: 'ride', 69: 'shaker', 70: 'shaker', 82: 'shaker',
});

/** Synth drum → the General MIDI key it exports as (channel 10). */
export const SYNTH_DRUM_MIDI = Object.freeze({
  kick: 36, snare: 38, clap: 39, hat: 42, openhat: 46, rim: 37, tom: 45, crash: 49, ride: 51, cowbell: 56, shaker: 70,
});

/** The Synth drum for a General MIDI percussion key. Unlisted keys fall to the nearest family. */
export function synthDrumFor(midi) {
  if (Object.hasOwn(GM_DRUMS, midi)) return GM_DRUMS[midi];
  if (midi < 35) return 'rim';
  if (midi >= 60 && midi <= 68) return 'tom';
  if (midi >= 69) return 'shaker';
  return 'hat';
}

// General MIDI family (program / 8) → Synth preset; per-program exceptions below.
const FAMILY_PRESETS = ['piano', 'bell', 'keys', 'pluck', 'bass', 'pad', 'pad', 'lead', 'wind', 'wind', 'lead', 'pad', 'pad', 'pluck', 'marimba', 'lead'];
const PROGRAM_PRESETS = Object.freeze({
  4: 'keys', 5: 'keys', 9: 'glass', 11: 'vibraphone', 12: 'marimba', 13: 'marimba', 14: 'tubularBells',
  45: 'pluck', 46: 'harp', 108: 'kalimba', 112: 'bell',
});

/** The Synth preset for a pitched MIDI track's program and role. */
export function synthPresetFor(program, role) {
  if (Object.hasOwn(PROGRAM_PRESETS, program)) return PROGRAM_PRESETS[program];
  const family = gmFamily(program);
  if (family !== null) return FAMILY_PRESETS[family];
  return role === 'bass' ? 'bass' : 'piano';
}

// Export: a General MIDI program from a Synth lane's name, else its sound.
const NAME_PROGRAMS = [
  [/bass|sub/i, 33], [/grand|piano/i, 0], [/keys|rhodes|ep\b/i, 4], [/organ/i, 16], [/guitar|pluck/i, 25],
  [/harp/i, 46], [/string|violin|cello/i, 48], [/choir|voice|vox/i, 52], [/brass|horn|trumpet/i, 61],
  [/flute|wind|reed|sax/i, 73], [/pad/i, 89], [/lead/i, 81], [/marimba/i, 12], [/vibra/i, 11],
  [/bell|glass|chime/i, 14], [/kalimba/i, 108],
];
const SOUND_PROGRAMS = Object.freeze({
  sine: 80, triangle: 80, sawtooth: 81, square: 80, pulse: 80, supersaw: 90, noise: 122,
  crackle: 122, wavetable: 88, string: 25, modal: 12, reed: 71,
});

export const MIDI_IMPORT_SUBDIVISIONS = Object.freeze([4, 8, 12, 16, 24, 32]);
const DEFAULT_MAX_BARS = 128;
const MAX_BARS = 512;
const MAX_VOICES = 6;
// A notation string's room, kept under SONG_SYNTH_LIMITS.notation for the padding.
const NOTATION_BUDGET = SONG_SYNTH_LIMITS.notation - 100;
const BAR_BUDGET = NOTATION_BUDGET - 200;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round2 = (value) => Math.round(value * 100) / 100;

/** A MIDI number as a Synth note name: 60 → c4, 61 → c#4. */
const noteName = (midi) => `${PITCH_CLASS_NAMES[midi % 12].toLowerCase()}${Math.floor(midi / 12) - 1}`;

/** Seconds → beats through the parsed tempo map, or at a fixed `bpm`. */
function beatClock(tempos, bpm) {
  if (bpm) return (sec) => (sec * bpm) / 60;
  const map = (Array.isArray(tempos) ? tempos : [])
    .filter((t) => Number.isFinite(t?.timeSec) && Number.isFinite(t?.bpm) && t.bpm > 0)
    .sort((a, b) => a.timeSec - b.timeSec);
  const segments = [{ sec: 0, beat: 0, bpm: map[0]?.timeSec === 0 ? map[0].bpm : 120 }];
  for (const tempo of map) {
    const prev = segments[segments.length - 1];
    const beat = prev.beat + ((tempo.timeSec - prev.sec) * prev.bpm) / 60;
    if (tempo.timeSec <= prev.sec) prev.bpm = tempo.bpm;
    else segments.push({ sec: tempo.timeSec, beat, bpm: tempo.bpm });
  }
  return (sec) => {
    let base = segments[0];
    for (const segment of segments) if (segment.sec <= sec) base = segment;
    return base.beat + ((sec - base.sec) * base.bpm) / 60;
  };
}

/** One voice of a bar as notation: tokens at steps, rests between, `@` for length. */
function voiceText(events, stepsPerBar) {
  const parts = [];
  let at = 0;
  const push = (token, length) => parts.push(length > 1 ? `${token}@${length}` : token);
  for (const { step, length, token } of events) {
    if (step > at) push('~', step - at);
    push(token, length);
    at = step + length;
  }
  if (at < stepsPerBar) push('~', stepsPerBar - at);
  return parts.join(' ');
}

/** Spread a bar's `{ step, length, token, count }` events over monophonic voices. */
function barText(events, stepsPerBar) {
  const voices = [];
  let dropped = 0;
  for (const event of [...events].sort((a, b) => a.step - b.step || b.length - a.length)) {
    const voice = voices.find((v) => v.end <= event.step);
    if (voice) { voice.events.push(event); voice.end = event.step + event.length; } else if (voices.length < MAX_VOICES) voices.push({ end: event.step + event.length, events: [event] });
    else dropped += event.count;
  }
  let texts = voices.map((v) => voiceText(v.events, stepsPerBar));
  let notes = voices.reduce((sum, v) => sum + v.events.reduce((n, e) => n + e.count, 0), 0);
  // A bar too dense for one notation string sheds its last voices.
  while (texts.length && texts.join(', ').length + 2 > BAR_BUDGET) {
    const lost = voices[texts.length - 1].events.reduce((n, e) => n + e.count, 0);
    dropped += lost;
    notes -= lost;
    texts = texts.slice(0, -1);
  }
  return { text: texts.length ? `[${texts.join(', ')}]` : '~', notes, dropped };
}

/** `count` empty rounds inside an alternation, in steps of at most 64 copies. */
function restRounds(count) {
  const out = [];
  for (let left = count; left > 0; left -= 64) out.push(left >= 64 ? '~!64' : left === 1 ? '~' : `~!${left}`);
  return out;
}

/** Group a part's bars into notation strings that each fit the notation limit. */
function chunkBars(bars, totalBars) {
  const chunks = [];
  let start = 0;
  while (start < totalBars) {
    let end = start;
    let length = 0;
    const padding = (from, to) => restRounds(from).join(' ').length + restRounds(totalBars - to).join(' ').length + 4;
    while (end < totalBars && (end === start || length + bars[end].text.length + 1 + padding(start, end + 1) <= NOTATION_BUDGET)) {
      length += bars[end].text.length + 1;
      end += 1;
    }
    const slice = bars.slice(start, end);
    if (slice.some((bar) => bar.text !== '~')) {
      chunks.push(`<${[...restRounds(start), ...slice.map((bar) => bar.text), ...restRounds(totalBars - end)].join(' ')}>`);
    }
    start = end;
  }
  return chunks;
}

const cleanName = (value) => String(value ?? '').replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

/**
 * Write a PortOS Synth song module from a `parseMidiFile` view-model.
 *
 * Options: `title`; `quantizeSubdivision` (steps per whole note: 4, 8, 12,
 * 16, 24 or 32; default 16); `maxBars` (default 128, at most 512); `bpm` to
 * read the notes in real time at that tempo (a transcription with no tempo
 * map of its own) instead of through the file's tempo map.
 *
 * Returns `{ source, bpm, beats, bars, parts: [{ name, preset, notes }],
 * dropped: { notes, parts } }`. Throws when the file has nothing to import.
 */
export function midiToSynthScore(parsed, { title = '', quantizeSubdivision = 16, maxBars = DEFAULT_MAX_BARS, bpm } = {}) {
  const notes = (Array.isArray(parsed?.notes) ? parsed.notes : [])
    .filter((n) => Number.isFinite(n?.midi) && Number.isFinite(n?.startSec) && n.startSec >= 0);
  if (!notes.length) throw new Error('The MIDI file has no notes to import.');
  if (!MIDI_IMPORT_SUBDIVISIONS.includes(quantizeSubdivision)) throw new Error(`Quantize to one of ${MIDI_IMPORT_SUBDIVISIONS.join(', ')} steps per whole note.`);
  const barLimit = clamp(Math.floor(Number(maxBars) || DEFAULT_MAX_BARS), 1, MAX_BARS);
  const fixedBpm = Number.isFinite(bpm) && bpm > 0 ? clamp(bpm, 30, 300) : null;
  const meter = parsed.timeSignatures?.[0];
  const beats = meter?.numerator > 0 && meter?.denominator > 0 ? clamp(Math.round((meter.numerator * 4) / meter.denominator), 1, 16) : 4;
  const songBpm = round2(fixedBpm ?? clamp(parsed.tempos?.[0]?.bpm || 120, 30, 300));
  const toBeat = beatClock(parsed.tempos, fixedBpm);
  const stepsPerBeat = quantizeSubdivision / 4;
  const stepsPerBar = stepsPerBeat * beats;

  // Quantize onto the step grid, inside one bar each.
  const trackInfo = new Map((parsed.tracks || []).map((t) => [t.index, t]));
  const byTrack = new Map();
  let droppedNotes = 0;
  for (const note of notes) {
    const startStep = Math.round(toBeat(note.startSec) * stepsPerBeat);
    const bar = Math.floor(startStep / stepsPerBar);
    if (bar >= barLimit) { droppedNotes += 1; continue; }
    const step = startStep - bar * stepsPerBar;
    const endStep = Math.round(toBeat(note.startSec + Math.max(0, note.durationSec || 0)) * stepsPerBeat);
    const length = clamp(endStep - startStep, 1, stepsPerBar - step);
    if (!byTrack.has(note.track)) byTrack.set(note.track, []);
    byTrack.get(note.track).push({ ...note, bar, step, length });
  }

  // Drum tracks share one kit part; each pitched track is its own part.
  const drumNotes = [];
  const pitchedParts = [];
  for (const [index, list] of byTrack) {
    const track = trackInfo.get(index) || { index };
    const role = midiTrackRole(track, list);
    if (role === 'drums') drumNotes.push(...list);
    else pitchedParts.push({ track, role, notes: list });
  }
  let totalBars = 1;
  for (const list of byTrack.values()) for (const n of list) totalBars = Math.max(totalBars, n.bar + 1);
  const candidates = [];
  if (drumNotes.length) candidates.push({ name: 'Drums', preset: null, notes: drumNotes });
  for (const { track, role, notes: list } of pitchedParts.sort((a, b) => b.notes.length - a.notes.length)) {
    const preset = synthPresetFor(track.program, role);
    candidates.push({ name: cleanName(track.name) || `${preset[0].toUpperCase()}${preset.slice(1)}`, preset, notes: list });
  }

  const built = candidates.map((part) => {
    const perBar = Array.from({ length: totalBars }, () => new Map());
    for (const n of part.notes) {
      if (part.preset === null) {
        const token = synthDrumFor(Math.round(n.midi));
        perBar[n.bar].set(`${token}:${n.step}`, { step: n.step, length: 1, token, pitches: [token] });
      } else {
        const key = `${n.step}:${n.length}`;
        const event = perBar[n.bar].get(key) ?? { step: n.step, length: n.length, pitches: [] };
        event.pitches.push(clamp(Math.round(n.midi), 0, 127));
        perBar[n.bar].set(key, event);
      }
    }
    let kept = 0;
    let lost = part.notes.length;
    const bars = perBar.map((events) => {
      const tokens = [...events.values()].map((event) => {
        if (part.preset === null) return { ...event, count: 1 };
        const pitches = [...new Set(event.pitches)].sort((a, b) => a - b).map(noteName);
        return { ...event, token: pitches.length > 1 ? `[${pitches.join(',')}]` : pitches[0], count: pitches.length };
      });
      const bar = barText(tokens, stepsPerBar);
      kept += bar.notes;
      return bar;
    });
    lost -= kept;
    const meanVelocity = part.notes.reduce((sum, n) => sum + (Number.isFinite(n.velocity) ? n.velocity : 0.8), 0) / part.notes.length;
    return { ...part, chunks: chunkBars(bars, totalBars), kept, lost, gain: round2(clamp(0.25 + 0.6 * meanVelocity, 0.2, 1)) };
  });

  // Keep parts, biggest first after the kit, while every limit still holds.
  const header = (count) => `// Imported from a MIDI file: ${count} part${count === 1 ? '' : 's'}, quantized to 1/${quantizeSubdivision} notes.\nimport { note, song, sound, stack } from "portos-synth";\n\n`;
  const usedNames = new Set();
  const usedIds = new Set();
  const kept = [];
  let layers = 0;
  let noteTotal = 0;
  let length = 200 + JSON.stringify(String(title)).length;
  let droppedParts = 0;
  for (const part of built) {
    if (!part.chunks.length) { droppedNotes += part.notes.length; continue; }
    let name = part.name;
    for (let n = 2; usedNames.has(name); n += 1) name = `${part.name} ${n}`;
    const base = part.preset ? part.preset : 'drums';
    let id = base;
    for (let n = 2; usedIds.has(id); n += 1) id = `${base}${n}`;
    const make = part.preset === null ? 'sound' : 'note';
    const layered = part.chunks.map((text) => `${make}("${text}")`);
    const body = layered.length === 1 ? layered[0] : `stack(\n  ${layered.join(',\n  ')},\n)`;
    const code = `const ${id} = ${body}${part.preset ? `.sound("${part.preset}")` : ''}.gain(${part.gain});\n`;
    const entry = `  ${JSON.stringify(name)}: ${id},\n`;
    if (kept.length >= SONG_SYNTH_LIMITS.tracks || layers + part.chunks.length > SONG_SYNTH_LIMITS.layers
      || noteTotal + part.kept > SONG_SYNTH_LIMITS.notes || length + code.length + entry.length > MUSIC_CODE_MAX) {
      droppedParts += 1;
      droppedNotes += part.notes.length;
      continue;
    }
    usedNames.add(name);
    usedIds.add(id);
    layers += part.chunks.length;
    noteTotal += part.kept;
    length += code.length + entry.length;
    droppedNotes += part.lost;
    kept.push({ name, preset: part.preset ?? 'drums', notes: part.kept, code, entry });
  }
  if (!kept.length) throw new Error('The MIDI file has no notes inside the import limits.');

  const options = `{ title: ${JSON.stringify(String(title).slice(0, 200))}, bpm: ${songBpm}, bars: ${totalBars}, beats: ${beats} }`;
  const source = `${header(kept.length)}${kept.map((p) => p.code).join('\n')}\nexport default song(\n  ${options},\n  {\n${kept.map((p) => `  ${p.entry}`).join('')}  },\n);\n`;
  return {
    source, bpm: songBpm, beats, bars: totalBars,
    parts: kept.map(({ name, preset, notes: count }) => ({ name, preset, notes: count })),
    dropped: { notes: droppedNotes, parts: droppedParts },
  };
}

/** A General MIDI program for a Synth lane, from its name or its first pitched sound. */
function programFor(name, sound) {
  for (const [pattern, program] of NAME_PROGRAMS) if (pattern.test(name)) return program;
  return SOUND_PROGRAMS[sound] ?? 0;
}

/**
 * The `encodeMidiFile` model of a validated Synth score: its tempo map (each
 * arranged bar's tempo and meter when the score has sections), one MIDI track
 * per lane with pitched notes and one per lane with drums on channel 10.
 */
export function synthScoreToMidiModel(score, { title } = {}) {
  const tempos = [];
  const timeSignatures = [];
  if (Array.isArray(score?.barTimes) && Array.isArray(score.tempos) && score.tempos.length) {
    score.tempos.forEach((bpm, bar) => {
      if (bar === 0 || bpm !== score.tempos[bar - 1]) tempos.push({ timeSec: score.barTimes[bar], bpm });
      const beats = score.meters?.[bar] ?? score.beats;
      if (bar === 0 || beats !== (score.meters?.[bar - 1] ?? score.beats)) timeSignatures.push({ timeSec: score.barTimes[bar], numerator: beats, denominator: 4 });
    });
  } else {
    tempos.push({ timeSec: 0, bpm: score?.bpm || 120 });
    timeSignatures.push({ timeSec: 0, numerator: score?.beats || 4, denominator: 4 });
  }
  const tracks = [];
  const notes = [];
  for (const lane of score?.tracks ?? []) {
    const laneNotes = (lane.layers ?? []).flatMap((layer) => layer.notes ?? []);
    const drums = laneNotes.filter((n) => SONG_SYNTH_DRUMS.includes(n.s));
    const pitched = laneNotes.filter((n) => !SONG_SYNTH_DRUMS.includes(n.s) && Number.isFinite(n.n));
    const velocity = (n) => clamp((n.p?.velocity ?? 1) * 0.8, 0, 1);
    if (pitched.length) {
      const index = tracks.length;
      tracks.push({ index, name: lane.name, program: programFor(lane.name, pitched[0].s), drums: false });
      for (const n of pitched) notes.push({ track: index, midi: clamp(Math.round(n.n), 0, 127), startSec: n.t, durationSec: n.d, velocity: velocity(n) });
    }
    if (drums.length) {
      const index = tracks.length;
      tracks.push({ index, name: pitched.length ? `${lane.name} drums` : lane.name, program: null, drums: true });
      for (const n of drums) notes.push({ track: index, midi: SYNTH_DRUM_MIDI[n.s], startSec: n.t, durationSec: Math.min(n.d, 0.25), velocity: velocity(n) });
    }
  }
  return { title: title ?? score?.title ?? '', tempos, timeSignatures, tracks, notes };
}

/** Encode a validated Synth score as Standard MIDI File bytes. */
export const synthScoreToMidi = (score, options) => encodeMidiFile(synthScoreToMidiModel(score, options));
