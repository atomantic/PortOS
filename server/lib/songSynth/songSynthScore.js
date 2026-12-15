/**
 * Validates a PortOS Synth score that crossed the sandbox boundary and rebuilds it as a clean, bounded object for the engine.
 *
 * The score is compiled inside a sandbox frame that runs authored code, so
 * the page treats what comes back as untrusted: every field is type-checked,
 * every number is bounded, unknown keys are dropped, and the result is a new
 * object. `songSynthEngine.js` plays only scores that passed here.
 */

import {
  masterTone, SONG_SYNTH_BUS_CONTROLS, SONG_SYNTH_DRUMS, SONG_SYNTH_LIMITS, SONG_SYNTH_VOICE_CONTROLS, SONG_SYNTH_WAVES,
} from './songSynthLanguage.js';

import { normalizeSynthSample } from './songSynthSample.js';

const SOUNDS = new Set([...SONG_SYNTH_WAVES, ...SONG_SYNTH_DRUMS]);
const SIGNAL_SHAPES = new Set(['sine', 'saw', 'tri', 'square', 'rand']);
const ROUTE_SOURCES = new Set(['envelope', 'velocity', 'lfo', 'key', 'pressure']);
const ROUTE_TARGETS = new Set(['pitch', 'filter', 'morph', 'amp', 'blend', 'pan', 'fm', 'pw', 'resonance', 'drive']);

function cleanReverb(raw, defaults) {
  return {
    ...(within(raw?.predelay, 0, 0.5) ? { predelay: raw.predelay } : {}),
    ...(within(raw?.fade, 0.1, 12) ? { fade: raw.fade } : {}),
    ...(within(raw?.mod, 0, 1) ? { mod: raw.mod } : {}),
    ...(within(raw?.lowcut, 0, 2000) ? { lowcut: raw.lowcut } : {}),
    ...(within(raw?.shimmer, 0, 0.7) ? { shimmer: raw.shimmer } : {}),
    size: within(raw?.size, 0, 1) ? raw.size : defaults.size,
    damp: within(raw?.damp, 0, 1) ? raw.damp : defaults.damp,
  };
}

function cleanRoutes(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) return null;
  const routes = [];
  for (const route of raw) {
    if (!route || typeof route !== 'object' || !ROUTE_SOURCES.has(route.source) || !ROUTE_TARGETS.has(route.target) || !within(route.amount, -1, 1)) return null;
    routes.push({ source: route.source, target: route.target, amount: route.amount });
  }
  return routes;
}

function cleanEcho(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || !['beat', 'bar'].includes(raw.unit) || !within(raw.amount, 1 / 64, 4)) return null;
  return { unit: raw.unit, amount: raw.amount };
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const within = (value, min, max) => finite(value) && value >= min && value <= max;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const reject = (error) => ({ ok: false, error });

function cleanSignal(raw) {
  if (!raw || typeof raw !== 'object' || !SIGNAL_SHAPES.has(raw.shape)) return null;
  if (!within(raw.period, 1 / 1024, 4096) || !finite(raw.low) || !finite(raw.high)) return null;
  const exp = raw.exp === true;
  if (exp && !(raw.low > 0 && raw.high > 0)) return null;
  return {
    shape: raw.shape,
    period: raw.period,
    low: raw.low,
    high: raw.high,
    exp,
    phase: finite(raw.phase) ? raw.phase : 0,
    seed: Number.isInteger(raw.seed) ? raw.seed : 0,
  };
}

function cleanControl(spec, value) {
  if (spec.values) return spec.values.includes(value) ? value : undefined;
  return finite(value) ? clamp(value, spec.min, spec.max) : undefined;
}

function cleanBus(raw) {
  const bus = {};
  if (!raw || typeof raw !== 'object') return bus;
  for (const [name, spec] of Object.entries(SONG_SYNTH_BUS_CONTROLS)) {
    if (name === 'delaysync' || raw[name] === undefined) continue;
    if (finite(raw[name])) bus[name] = clamp(raw[name], spec.min, spec.max);
    else if (Array.isArray(raw[name]?.curve)) {
      const { curve, bars } = raw[name];
      if (curve.length < 2 || curve.length > 65 || !Number.isInteger(bars) || bars < 1 || bars > SONG_SYNTH_LIMITS.bars) return null;
      const bounded = [];
      for (const value of curve) {
        if (!within(value, spec.min, spec.max)) return null;
        bounded.push(value);
      }
      bus[name] = { curve: bounded, bars };
    } else {
      const signal = cleanSignal(raw[name]);
      if (!signal) return null;
      // A swept value stays inside the control's range whatever the sweep says.
      signal.low = clamp(signal.low, spec.min, spec.max);
      signal.high = clamp(signal.high, spec.min, spec.max);
      bus[name] = signal;
    }
  }
  if (raw.vocodeBy !== undefined) {
    if (typeof raw.vocodeBy !== 'string' || !raw.vocodeBy || raw.vocodeBy.length > SONG_SYNTH_LIMITS.name) return null;
    bus.vocodeBy = raw.vocodeBy;
  }
  if (typeof raw.duckBy === 'string' && raw.duckBy && raw.duckBy.length <= SONG_SYNTH_LIMITS.name) bus.duckBy = raw.duckBy;
  return bus;
}

/** A track's bar windows, `[[from, to], ...]`, or null when absent or unusable. */
function cleanWindows(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 64) return null;
  const windows = [];
  for (const pair of raw) {
    if (!Array.isArray(pair) || !within(pair[0], -4096, 4096) || !within(pair[1], -4096, 4096) || pair[1] <= pair[0]) return null;
    windows.push([pair[0], pair[1]]);
  }
  return windows;
}

const COMPRESSOR_RANGES = {
  threshold: [-60, 0, -18], ratio: [1, 20, 2], attack: [0.0005, 0.5, 0.01], release: [0.005, 2, 0.15], knee: [0, 24, 6], makeup: [-12, 24, 0],
};

function cleanMaster(raw) {
  const master = { ...masterTone(raw), gain: within(raw?.gain, 0, 4) ? raw.gain : 1 };
  if (raw?.truePeak === true) master.truePeak = true;
  if (within(raw?.ceiling, -24, 0)) master.ceiling = raw.ceiling;
  if (raw?.compressor && typeof raw.compressor === 'object') {
    master.compressor = {};
    for (const [name, [min, max, fallback]] of Object.entries(COMPRESSOR_RANGES)) {
      master.compressor[name] = finite(raw.compressor[name]) ? clamp(raw.compressor[name], min, max) : fallback;
    }
  }
  return master;
}

/**
 * Returns `{ ok: true, score }` with a rebuilt score, or `{ ok: false, error }`.
 */
export function validateSongSynthScore(raw, includeStudioIndex = false) {
  if (!raw || typeof raw !== 'object' || raw.format !== 'portos-song-synth' || raw.version !== 1) {
    return reject('The song did not compile to a PortOS Synth score.');
  }
  if (!within(raw.bpm, 30, 300)) return reject('The score has no usable tempo.');
  if (!Number.isInteger(raw.bars) || raw.bars < 1 || raw.bars > SONG_SYNTH_LIMITS.bars) return reject('The score has no usable bar count.');
  if (!Number.isInteger(raw.beats) || raw.beats < 1 || raw.beats > 16) return reject('The score has no usable beat count.');
  const barSeconds = (60 / raw.bpm) * raw.beats;
  const seconds = raw.bars * barSeconds;
  // A legato factor of 16 may extend a held step beyond one loop.
  const maxNoteSeconds = Math.max(120, seconds * 16);
  if (!Array.isArray(raw.tracks) || !raw.tracks.length || raw.tracks.length > SONG_SYNTH_LIMITS.tracks) return reject('The score has no usable tracks.');

  let layerCount = 0;
  let noteCount = 0;
  const names = new Set();
  const tracks = [];
  for (const rawTrack of raw.tracks) {
    const name = typeof rawTrack?.name === 'string' ? rawTrack.name.trim().slice(0, SONG_SYNTH_LIMITS.name) : '';
    if (!name || names.has(name)) return reject('Every track needs its own name.');
    names.add(name);
    if (!Array.isArray(rawTrack.layers) || !rawTrack.layers.length) return reject(`Track "${name}" has no parts.`);
    const layers = [];
    for (const rawLayer of rawTrack.layers) {
      layerCount += 1;
      if (layerCount > SONG_SYNTH_LIMITS.layers) return reject(`The song has more than ${SONG_SYNTH_LIMITS.layers} parts.`);
      const bus = cleanBus(rawLayer?.bus);
      if (!bus) return reject(`Track "${name}" has an unusable effect setting.`);
      if (!Array.isArray(rawLayer?.notes)) return reject(`Track "${name}" has no note list.`);
      noteCount += rawLayer.notes.length;
      if (noteCount > SONG_SYNTH_LIMITS.notes) return reject(`The song has more than ${SONG_SYNTH_LIMITS.notes} notes.`);
      const notes = [];
      for (const rawNote of rawLayer.notes) {
        if (!rawNote || typeof rawNote !== 'object' || !SOUNDS.has(rawNote.s)) return reject(`Track "${name}" uses a sound that is not built in.`);
        if (!within(rawNote.t, 0, seconds) || !within(rawNote.d, 0, maxNoteSeconds)) return reject(`Track "${name}" has a note outside the song.`);
        if (rawNote.t >= seconds) continue;
        const note = { t: rawNote.t, d: Math.max(0.005, rawNote.d), s: rawNote.s };
        if (rawNote.n !== undefined) {
          if (!within(rawNote.n, 0, 135)) return reject(`Track "${name}" has a note outside the playable range.`);
          note.n = rawNote.n;
        }
        if (rawNote.p && typeof rawNote.p === 'object') {
          const values = {};
          for (const [control, spec] of Object.entries(SONG_SYNTH_VOICE_CONTROLS)) {
            if (rawNote.p[control] === undefined) continue;
            const cleaned = cleanControl(spec, rawNote.p[control]);
            if (cleaned === undefined) return reject(`Track "${name}" has an unusable "${control}" setting.`);
            values[control] = cleaned;
          }
          if (Object.keys(values).length) note.p = values;
        }
        if (includeStudioIndex && Number.isInteger(rawNote.studioIndex) && rawNote.studioIndex >= 0 && rawNote.studioIndex < rawLayer.notes.length) note.studioIndex = rawNote.studioIndex;
        notes.push(note);
      }
      notes.sort((a, b) => a.t - b.t);
      const routes = cleanRoutes(rawLayer?.routes);
      if (routes === null) return reject(`Track "${name}" has an unusable modulation route.`);
      const echo = cleanEcho(rawLayer?.echo);
      if (echo === null) return reject(`Track "${name}" has an unusable echo setting.`);
      let sample;
      if (rawLayer.sample !== undefined) {
        try { sample = normalizeSynthSample(rawLayer.sample); }
        catch (error) { return reject(`Track "${name}": ${error.message}`); }
      }
      layers.push({ bus, notes, ...(sample && { sample }), ...(routes ? { routes } : {}), ...(echo ? { echo } : {}) });
    }
    const windows = cleanWindows(rawTrack.windows);
    tracks.push({ name, ...(within(rawTrack.intensity, 0, 1) ? { intensity: rawTrack.intensity } : {}), ...(windows ? { windows } : {}), layers });
  }

  for (const track of tracks) {
    for (const { bus } of track.layers) {
      if (bus.vocodeBy && (!names.has(bus.vocodeBy) || bus.vocodeBy === track.name)) {
        return reject('Choose another existing lane as the vocoder source for "' + track.name + '".');
      }
    }
  }

  return {
    ok: true,
    score: {
      format: 'portos-song-synth',
      version: 1,
      title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
      bpm: raw.bpm,
      bars: raw.bars,
      beats: raw.beats,
      seconds,
      barSeconds,
      loop: raw.loop !== false,
      seed: Number.isInteger(raw.seed) ? raw.seed : 1,
      master: cleanMaster(raw.master),
      room: cleanReverb(raw.room, { size: 0.5, damp: 0.5 }),
      ...(raw.hall && typeof raw.hall === 'object' ? { hall: cleanReverb(raw.hall, { size: 0.94, damp: 0.3 }) } : {}),
      tracks,
    },
  };
}

/**
 * The transport-and-lanes picture of a validated score: tempo, length, and
 * each track's note onsets, in the shape the code player's lane view reads.
 */
export function songSynthPreview(score) {
  const events = [];
  score.tracks.forEach((track, index) => {
    for (const layer of track.layers) for (const note of layer.notes) events.push({ t: note.t, d: note.d, track: index });
  });
  events.sort((a, b) => a.t - b.t);
  return {
    title: score.title,
    ...(score.barTimes ? { barTimes: score.barTimes, tempos: score.tempos, meters: score.meters, sections: score.sections } : {}),
    bpm: score.bpm,
    bars: score.bars,
    seconds: score.seconds,
    seed: score.seed,
    ...(score.groups ? { groupNames: score.groups.map((g, i) => g.name || 'Group ' + (i + 1)) } : {}),
    tracks: score.tracks.map((track) => ({
      ...(track.group === undefined ? {} : { group: track.group }),
      name: track.name,
      ...(track.intensity === undefined ? {} : { intensity: track.intensity }),
      ...(track.windows ? { windows: track.windows } : {}),
    })),
    events,
  };
}
