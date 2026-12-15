/** Validate and apply expressive layer edits shared by the studio and prompt composer. */
import { vocalNotes } from './songSynthVocal.js';
import { hashUnit, SONG_SYNTH_MASTER_CONTROLS, SONG_SYNTH_BUS_CONTROLS as bus, SONG_SYNTH_VOICE_CONTROLS as voice, SONG_SYNTH_LIMITS } from './songSynthLanguage.js';

export const EXPRESSION = { bend: { min: -24, max: 24 }, pressure: { min: 0, max: 2 }, brightness: { min: -6, max: 6 } };
export const MOD_SOURCES = ['envelope', 'velocity', 'lfo', 'key', 'pressure'];
export const MOD_TARGETS = ['pitch', 'filter', 'morph', 'amp', 'blend', 'pan', 'fm', 'pw', 'resonance', 'drive'];
export const GROUP_CONTROLS = Object.fromEntries(Object.entries(bus).filter(([key]) => !['cut', 'delaysync', 'evolve', 'vocoder', 'vocattack', 'vocrelease', 'vocair'].includes(key)));
export const AUTOMATION = Object.fromEntries(Object.entries({ ...voice, ...bus }).filter(([key, spec]) => !spec.values && !['cut', 'delaysync'].includes(key)));

export const LIVE_EFFECTS = Object.fromEntries(Object.entries(bus).filter(([key]) => Object.hasOwn(AUTOMATION, key)));

function number(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error('Expected a value between ' + min + ' and ' + max + '.');
  return value;
}

function controls(data, specs) {
  const result = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (!Object.hasOwn(specs, key)) throw new Error('Unknown parameter ' + key);
    const { values, min, max } = specs[key];
    if (values && !values.includes(value)) throw new Error('Invalid ' + key);
    result[key] = values ? value : number(value, min, max);
  }
  return result;
}

function curves(data, specs, length, context = '') {
  const result = {};
  for (const [key, lane] of Object.entries(data ?? {})) {
    const label = context ? `${context}.${key}` : key;
    if (!Object.hasOwn(specs, key)) throw new Error(`Invalid automation destination "${label}".`);
    if (!lane || typeof lane !== 'object' || Array.isArray(lane)) throw new Error(`Expected a point lane ({ points: [...] }) for ${label}.`);
    const { points, shape = 'linear', repeat = 0, from = 0, to = length } = lane;
    if (!Array.isArray(points) || !points.length || points.length > 1024 || !['linear', 'bezier', 'exp', 'step'].includes(shape)) {
      throw new Error(`Check automation points and shape for ${label}.`);
    }
    const { min, max } = specs[key];
    let previous = -1;
    number(from, 0, length);
    number(to, from, length);
    number(repeat, 0, length);
    result[key] = { shape, from, to, repeat, points: points.map(([x, y, tension = 0.5]) => {
      if (x <= previous || (shape === 'exp' && y <= 0)) throw new Error(`Use increasing times and positive exponential values for ${label}.`);
      previous = number(x, 0, length);
      return [x, number(y, min, max), number(tension, 0, 1)];
    }) };
  }
  return result;
}

export function linkedControls(macros, score) {
  if (!Array.isArray(macros) || macros.length > 16) throw new Error('Use up to 16 linked controls.');
  return macros.map(({ name, targets }) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 40 || !Array.isArray(targets) || !targets.length || targets.length > 16) {
      throw new Error('Name the control and choose 1–16 targets.');
    }
    const seen = new Set();
    return { name, targets: targets.map(({ track, layer, group, key, low, high }) => {
      if (group !== undefined) {
        const id = JSON.stringify(['group', group, key]);
        if (!Number.isInteger(group) || group < 0 || group >= (score.groups?.length ?? 0) || typeof key !== 'string' || !Object.hasOwn(GROUP_CONTROLS, key) || seen.has(id)) {
          throw new Error('Choose distinct linked effects on existing layers or groups.');
        }
        seen.add(id);
        const { min, max } = GROUP_CONTROLS[key];
        return { group, key, low: number(low, min, max), high: number(high, min, max) };
      }
      const part = score.tracks.find((t) => t.name === track);
      const id = JSON.stringify([track, layer, key]);
      if (!Number.isInteger(layer) || !part?.layers[layer] || typeof key !== 'string' || !Object.hasOwn(LIVE_EFFECTS, key) || seen.has(id)) {
        throw new Error('Choose distinct linked effects on existing layers or groups.');
      }
      seen.add(id);
      const { min, max } = LIVE_EFFECTS[key];
      return { track, layer, key, low: number(low, min, max), high: number(high, min, max) };
    }) };
  });
}

export function applyPerformance(score, settings) {
  const { groups = [], hall } = settings;
  const motion = settings.master?.automation;
  if (motion !== undefined) {
    if (!motion || typeof motion !== 'object' || Array.isArray(motion)) throw new Error('Expected master automation lanes.');
    score.master.automation = curves(motion, SONG_SYNTH_MASTER_CONTROLS, SONG_SYNTH_LIMITS.bars, 'master.automation');
  }
  if (!Array.isArray(groups) || groups.length > 8) throw new Error('Choose up to eight groups.');
  if (groups.length) score.groups = groups.map((group, groupIndex) => {
    if (!group || typeof group !== 'object' || Array.isArray(group)) throw new Error('Invalid mix group.');
    const { name, automation, duckBy, ...parameters } = group;
    const mix = controls(parameters, GROUP_CONTROLS);
    if (name !== undefined) {
      if (typeof name !== 'string' || name.length > 40) throw new Error('Use a short group name.');
      mix.name = name.trim();
    }
    if (duckBy) {
      if (!score.tracks.some(({ name: trackName }) => trackName === duckBy)) throw new Error('Unknown sidechain source.');
      mix.duckBy = duckBy;
    }
    if (automation !== undefined) {
      if (!automation || typeof automation !== 'object' || Array.isArray(automation)) throw new Error('Expected group automation lanes.');
      for (const [key, lane] of Object.entries(curves(automation, GROUP_CONTROLS, SONG_SYNTH_LIMITS.bars, `groups[${groupIndex}].automation`))) {
        mix[key] = { ...lane, base: mix[key] };
      }
    }
    return mix;
  });
  if (settings.macros !== undefined) score.macros = linkedControls(settings.macros, score);
  if (hall) score.hall = { size: 0.94, damp: 0.3, ...score.hall, ...controls(hall, {
    size: { min: 0, max: 1 }, damp: { min: 0, max: 1 }, predelay: { min: 0, max: 0.5 }, fade: { min: 0.1, max: 12 },
    mod: { min: 0, max: 1 }, lowcut: { min: 0, max: 2000 }, shimmer: { min: 0, max: 0.7 },
  }) };
  for (const patch of settings.patches ?? []) {
    const track = score.tracks.find(({ name }) => name === patch.track);
    const layer = track.layers[patch.layer];
    if (patch.intensity !== undefined) track.intensity = number(patch.intensity, 0, 1);
    if (patch.group !== undefined) {
      if (!Number.isInteger(patch.group)) throw new Error('Invalid group.');
      track.group = number(patch.group, 0, groups.length - 1);
    }
    if (patch.duckBy) {
      if (!score.tracks.some(({ name }) => name === patch.duckBy)) throw new Error('Unknown sidechain source.');
      layer.bus.duckBy = patch.duckBy;
    }
    if (patch.table !== undefined) {
      if (!Array.isArray(patch.table) || patch.table.length < 2 || patch.table.length > 256) throw new Error('Draw a cycle with 2–256 values.');
      layer.table = patch.table.map((v) => number(v, -1, 1));
    }
    if (patch.sample) {
      const { id, root = 60, start = 0, end = 1, reverse, stretch = 1, grain = 0, origin = 'import' } = patch.sample;
      const phrase = patch.sample.phrase;
      if (origin === 'chimera') {
        if (!phrase || end <= start) throw new Error('Check Chimera phrase and slice.');
        vocalNotes(phrase);
      } else if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !['import', 'recording'].includes(origin) || end <= start) throw new Error('Check sample ID and slice.');
      layer.sample = { ...(origin === 'chimera' ? { phrase } : { id }), origin, reverse: reverse === true, root: number(root, 0, 127), start: number(start, 0, 1), end: number(end, 0, 1), stretch: number(stretch, 0.1, 8), grain: number(grain, 0, 1) };
    }
    if (patch.routes !== undefined) {
      if (!Array.isArray(patch.routes) || patch.routes.length > 16) throw new Error('Use up to 16 modulation routes.');
      layer.routes = patch.routes.map(({ source, target, amount }) => {
        if (!MOD_SOURCES.includes(source) || !MOD_TARGETS.includes(target)) throw new Error('Invalid modulation route.');
        return { source, target, amount: number(amount, -1, 1) };
      });
    }
    if (patch.sample && patch.table) throw new Error('Choose either a sample or an oscillator table.');
    const patchCtx = `${patch.track}[${patch.layer}]`;
    const automation = curves(patch.automation, AUTOMATION, SONG_SYNTH_LIMITS.bars, `${patchCtx}.automation`);
    for (const [key, lane] of Object.entries(automation)) {
      if (Object.hasOwn(bus, key)) layer.bus[key] = { ...lane, base: layer.bus[key] };
      else (layer.motion ??= {})[key] = lane;
    }
    if (patch.echo !== undefined) {
      const { unit, amount } = patch.echo;
      if (!['beat', 'bar'].includes(unit)) throw new Error('Choose beat or bar echo timing.');
      layer.echo = { unit, amount: number(amount, 1 / 64, 4) };
    }
    // Each insert falls through to the original curve, including its phase and repeat.
    if (patch.punches !== undefined) {
      if (!Array.isArray(patch.punches) || patch.punches.length > 64) throw new Error('Use at most 64 punches per layer.');
      for (const { key, from, to, points } of patch.punches) {
        if (typeof key !== 'string' || !Object.hasOwn(LIVE_EFFECTS, key) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
          throw new Error('Choose a bus effect and a positive punch range.');
        }
        const lane = curves({ [key]: { from, to, points, shape: 'step' } }, LIVE_EFFECTS, SONG_SYNTH_LIMITS.bars)[key];
        if (lane.points[0][0] !== 0 || lane.points.at(-1)[0] > to - from + 1e-8) throw new Error('Keep punch points inside the range, starting at zero.');
        layer.bus[key] = { ...lane, punch: true, base: layer.bus[key] };
      }
    }
    const { swing = 0, human = 0, accent = 0, grid = 4, quantize = 0, crescendo = 0 } = patch.groove ?? {};
    controls(patch.groove, { swing: { min: 0, max: 0.8 }, human: { min: 0, max: 0.1 }, accent: { min: 0, max: 1 },
      grid: { min: 1, max: 16 }, quantize: { min: 0, max: 1 }, crescendo: { min: -1, max: 1 } });
    layer.nextIndex = layer.notes.length;
    const step = 60 / score.bpm / grid;
    layer.notes = layer.notes.filter((note) => {
      const edit = patch.notes?.[note.studioIndex];
      if (edit?.remove === true) return false;
      if (edit?.expression) note.expression = curves(edit.expression, EXPRESSION, 1, `${patchCtx}.notes[${note.studioIndex}].expression`);
      if (patch.groove) {
        note.anchor = { at: edit?.at ?? note.t, pitch: edit?.pitch ?? note.n };
        const i = Math.round(note.t / step);
        const offset = quantize * (i * step - note.t) + (i % 2) * swing * step + human * (hashUnit(score.seed, note.studioIndex) * 2 - 1);
        note.t = Math.max(0, Math.min(score.seconds - 0.001, note.t + offset));
        note.p ??= {};
        note.p.velocity = Math.min(2, (note.p.velocity ?? 1) * (1 + crescendo * note.t / score.seconds) * (i % grid ? 1 - accent : 1));
      }
      return true;
    }).sort((a, b) => a.t - b.t);
  }
}
