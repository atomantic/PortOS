/** Apply a Synth studio edit line to validated notes without executing authored code on the page. */
import { applyPerformance } from './songSynthPerformance.js';
import { DEFAULT_DUCK_SOURCE, SONG_SYNTH_DRUMS, SONG_SYNTH_WAVES, SONG_SYNTH_BUS_CONTROLS, SONG_SYNTH_VOICE_CONTROLS } from './songSynthLanguage.js';
import { arrangeScore } from './songSynthArrangement.js';
import { validateSongSynthScore } from './songSynthScore.js';

const MARKER = '// @synth-studio ';

export const STUDIO_CURVE_NAMES = Object.freeze(['volume', 'buslpf', 'delay', 'room']);
export const STUDIO_EFFECT_NAMES = Object.freeze(Object.keys(SONG_SYNTH_BUS_CONTROLS));
export const STUDIO_VOICE_NAMES = Object.freeze(Object.keys(SONG_SYNTH_VOICE_CONTROLS));

export function readStudio(source) {
  const line = source?.trimEnd().split('\n').at(-1);
  if (!line?.startsWith(MARKER)) return {};
  const data = JSON.parse(line.slice(MARKER.length));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a studio settings object.');
  return data;
}

export function writeStudio(source, settings) {
  const lines = source.trimEnd().split('\n');
  if (lines.at(-1).startsWith(MARKER)) lines.pop();
  if (Object.keys(settings).length) lines.push(MARKER + JSON.stringify(settings));
  return lines.join('\n');
}

/**
 * Finds ducking that listens to a track the song does not have, which the
 * engine plays as no ducking at all. It runs on the finished score because
 * studio lanes and patches can add the track or change the source. A source
 * the code names is refused. A missing default source is only a warning:
 * saved songs may rely on it staying silent.
 */
function checkDuckSources(score, raw) {
  const names = new Set(score.tracks.map((track) => track.name));
  const existing = `Tracks: ${[...names].join(', ')}.`;
  const missing = ({ duckBy = DEFAULT_DUCK_SOURCE }) => !names.has(duckBy);
  const undipped = new Set();
  for (const [trackIndex, track] of score.tracks.entries()) {
    for (const [layerIndex, { bus }] of track.layers.entries()) {
      if (!missing(bus)) continue;
      // Studio lanes only append, so the compiled layers keep their places.
      if (raw.tracks[trackIndex]?.layers[layerIndex]?.bus?.duckNamed) {
        return { ok: false, error: `Track "${track.name}": duck() listens to a track named "${bus.duckBy}"; no track has that name. ${existing}` };
      }
      if (bus.duck) undipped.add(track.name);
    }
  }
  for (const [index, group] of (score.groups ?? []).entries()) {
    if (group.duck && missing(group)) undipped.add(`mix group ${group.name || index + 1}`);
  }
  return {
    ok: true,
    warning: undipped.size
      ? `duck() listens to a track named "${DEFAULT_DUCK_SOURCE}" by default; no track has that name, so these play without ducking: ${[...undipped].join(', ')}. ${existing} Put the kick alone on a track named "${DEFAULT_DUCK_SOURCE}", or name its track: .duck(0.5, 0.18, "name").`
      : '',
  };
}

/**
 * Checks a compile result and applies the source's studio line. Returns
 * `{ ok: true, score, original?, warning }`, where `warning` is a problem the
 * author should see that does not stop the song (or ''), or `{ ok: false, error }`.
 */
export function validateStudioScore(raw, source) {
  const checked = applyStudio(raw, source);
  if (!checked.ok) return checked;
  const ducking = checkDuckSources(checked.score, raw);
  return ducking.ok ? { ...checked, ...ducking } : ducking;
}

function applyStudio(raw, source) {
  const checked = validateSongSynthScore(raw);
  if (!checked.ok) return checked;
  try {
    const settings = readStudio(source);
    for (const key of ['master', 'room', 'hall']) {
      const item = settings[key];
      if (item !== undefined && (!item || typeof item !== 'object' || Array.isArray(item))) throw new Error('Invalid ' + key + ' settings.');
    }
    const { patches = [], sections, lanes = [] } = settings;
    if (!Object.keys(settings).length) return checked;
    if (!Array.isArray(lanes) || lanes.length > 64) throw new Error('Invalid studio lanes.');
    for (const name of lanes) {
      if (typeof name !== 'string' || !name.trim() || name.trim() !== name || name.length > 60) throw new Error('Choose a short lane name.');
      let track = checked.score.tracks.find((item) => item.name === name);
      if (!track) {
        track = { name, layers: [] };
        checked.score.tracks.push(track);
      }
      track.layers.push({ bus: {}, notes: [] });
    }
    if (settings.master) checked.score.master = { ...checked.score.master, ...settings.master };
    if (settings.room) checked.score.room = { ...checked.score.room, ...settings.room };
    if (!Array.isArray(patches) || patches.length > 64) throw new Error('Expected at most 64 layer patches.');
    const seen = new Set();
    for (const patch of patches) {
      const track = checked.score.tracks.find(({ name }) => name === patch.track);
      const layer = Number.isInteger(patch.layer) && track?.layers[patch.layer];
      if (!layer) throw new Error('A studio patch targets a missing layer.');
      if (seen.has(layer)) throw new Error('Duplicate layer patch.');
      seen.add(layer);
      if (patch.vocodeBy === null) delete layer.bus.vocodeBy;
      else if (patch.vocodeBy !== undefined) layer.bus.vocodeBy = patch.vocodeBy;
      if (patch.sound !== undefined && !SONG_SYNTH_DRUMS.includes(patch.sound) && !SONG_SYNTH_WAVES.includes(patch.sound)) throw new Error('Unknown layer sound.');
      for (const key of ['automation', 'notes', 'curves', 'effects', 'voice', 'sample', 'groove']) {
        const item = patch[key];
        if (item !== undefined && (!item || typeof item !== 'object' || Array.isArray(item))) throw new Error('Invalid ' + key + ' settings.');
      }
      if (patch.voice) {
        for (const [name, value] of Object.entries(patch.voice)) {
          const spec = SONG_SYNTH_VOICE_CONTROLS[name];
          if (!spec || (spec.values ? !spec.values.includes(value) : !Number.isFinite(value))) throw new Error('Invalid voice control.');
        }
      }
      if (patch.add) {
        if (!Array.isArray(patch.add)) throw new Error('Expected a list of added notes.');
        for (const { t, n, d, velocity = 1 } of patch.add) {
          if (t >= checked.score.seconds) throw new Error('Move the note inside the song.');
          layer.notes.push({ t, n, d, s: patch.sound || layer.notes[0]?.s || 'sine', p: { velocity } });
        }
      }
      for (const [name, curve] of Object.entries(patch.curves ?? {})) {
        if (!STUDIO_CURVE_NAMES.includes(name)) throw new Error('Unknown automation destination.');
        layer.bus[name] = { curve, bars: checked.score.bars };
      }
      for (const [name, value] of Object.entries(patch.effects ?? {})) {
        if (!STUDIO_EFFECT_NAMES.includes(name) || !Number.isFinite(value)) throw new Error('Invalid inspector effect.');
        if (name === 'delaysync') layer.bus.delaytime = value * checked.score.barSeconds;
        else layer.bus[name] = value;
      }
      if (patch.notes && Object.values(patch.notes).some((edit) => !edit || typeof edit !== 'object' || Array.isArray(edit))) throw new Error('Expected note edits.');
      if (patch.notes && Object.keys(patch.notes).some((key) => !Object.hasOwn(layer.notes, key) || !/^\d+$/.test(key))) throw new Error('A patched note is missing.');
      for (const [index, note] of layer.notes.entries()) {
        const edit = patch.notes?.[index];
        if (edit && (edit.at !== note.t || edit.pitch !== note.n)) throw new Error('The original note changed. Reset its studio patch before editing this pattern.');
        if (edit?.voice && Object.keys(edit.voice).some((key) => !STUDIO_VOICE_NAMES.includes(key))) throw new Error('Unknown note parameter.');
        if (patch.sound) note.s = patch.sound;
        if (edit?.n !== undefined) note.n = edit.n;
        if (edit?.d !== undefined) note.d = edit.d;
        if (edit?.t !== undefined) {
          if (edit.t >= checked.score.seconds) throw new Error('Move the note inside the song.');
          note.t = edit.t;
        }
        note.p = { ...note.p, ...patch.voice, ...edit?.voice, ...(edit?.velocity === undefined ? {} : { velocity: edit.velocity }) };
        note.studioIndex = index;
      }
    }
    // The edit line is user-controlled just like the iframe result. Rebuild
    // through the same bounded validator before a worker sees any overrides.
    const base = validateSongSynthScore(checked.score, true);
    if (!base.ok) return base;
    applyPerformance(base.score, settings);
    if (sections === undefined) return base;
    return { ok: true, original: base.score, score: arrangeScore(base.score, sections) };
  } catch (error) {
    return { ok: false, error: 'Studio edits: ' + error.message };
  }
}
