/**
 * PortOS Synth song language: turns a song module (notation strings and chained part methods) into a plain JSON score.
 *
 * This file has no imports on purpose. The client inlines its source into a
 * network-blocked sandbox frame, so authored song code never runs in the
 * PortOS origin; only the JSON score leaves the frame. The engine
 * (`songSynthEngine.js`) plays that score.
 *
 * The shape of the language (named parts, bar-long notation strings, chained
 * sound methods, intensity groups in `song()`) follows Walzer
 * (github.com/DominikScholz/walzer, MIT, Copyright (c) 2026 Dominik Scholz).
 * The notation's symbols come from Tidal Cycles' mini-notation, and `x(3,8)`
 * rhythms follow E. Bjorklund's algorithm. This is an independent
 * implementation; none of their code is used.
 */

export const SONG_SYNTH_VERSION = '1.15.0';

export const SONG_SYNTH_LIMITS = Object.freeze({
  // Bound the expanded grid, including silent bars, just like note expansion.
  bars: 60000,
  tracks: 32,
  layers: 64,
  notes: 60000,
  notation: 4000,
  name: 60,
});

const fail = (message) => { throw new Error(message); };
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const clampNumber = (value, min, max) => Math.min(max, Math.max(min, value));

// ---------------------------------------------------------------------------
// Seeded randomness: the same song always compiles to the same score.

/** A 0..1 hash of two integers. */
export const hashUnit = (a, b) => {
  let h = (Math.imul(a | 0, 0x9e3779b1) ^ Math.imul((b | 0) + 0x7f4a7c15, 0x85ebca6b)) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12; h = Math.imul(h, 0x297a2d39) >>> 0;
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
};

// ---------------------------------------------------------------------------
// Notation: one string is one round (a bar unless .fast()/.slow() says otherwise).

const WORD_CHAR = /[A-Za-z0-9#.\-:+/]/;

function parseNotation(source) {
  const text = String(source);
  if (text.length > SONG_SYNTH_LIMITS.notation) fail(`A notation string is longer than ${SONG_SYNTH_LIMITS.notation} characters.`);
  let at = 0;
  const peek = () => text[at];
  const skipSpace = () => { while (at < text.length && /\s/.test(text[at])) at += 1; };
  const bad = (what) => fail(`Notation "${text.length > 60 ? `${text.slice(0, 57)}…` : text}": ${what} at character ${at + 1}.`);

  const readNumber = () => {
    const start = at;
    while (at < text.length && /[0-9.]/.test(text[at])) at += 1;
    const value = Number(text.slice(start, at));
    if (start === at || !Number.isFinite(value)) bad('expected a number');
    return value;
  };

  const readStep = (closer) => {
    let node;
    const ch = peek();
    if (ch === '[') { at += 1; node = readStack(']'); } else if (ch === '<') {
      at += 1;
      const inner = readStack('>');
      const seqs = inner.type === 'par' ? inner.seqs : [inner];
      const alts = seqs.map((seq) => ({ type: 'alt', steps: seq.steps.map((step) => step.node) }));
      node = alts.length === 1 ? alts[0] : { type: 'par', seqs: alts.map((alt) => ({ type: 'seq', steps: [{ node: alt, weight: 1 }] })) };
    } else if (ch === '~') { at += 1; node = { type: 'rest' }; } else if (ch === '_') { at += 1; return { hold: true }; } else if (ch !== undefined && WORD_CHAR.test(ch)) {
      const start = at;
      while (at < text.length && WORD_CHAR.test(text[at])) at += 1;
      const word = text.slice(start, at);
      node = word === '-' ? { type: 'rest' } : { type: 'atom', value: word };
    } else bad(ch === undefined ? `missing "${closer}"` : `unexpected "${ch}"`);

    let weight = 1;
    let copies = 1;
    for (;;) {
      const mod = peek();
      if (mod === '*') {
        at += 1;
        const times = readNumber();
        if (!(times >= 1 && times <= 64 && Number.isInteger(times))) bad('"*" takes a whole number from 1 to 64');
        node = { type: 'fast', node, times };
      } else if (mod === '!') {
        at += 1;
        copies = /[0-9]/.test(peek() || '') ? readNumber() : 2;
        if (!(copies >= 1 && copies <= 64 && Number.isInteger(copies))) bad('"!" takes a whole number from 1 to 64');
      } else if (mod === '@') {
        at += 1;
        weight = readNumber();
        if (!(weight > 0 && weight <= 64)) bad('"@" takes a length from 0 to 64');
      } else if (mod === '?') {
        at += 1;
        node = { type: 'maybe', node, chance: /[0-9.]/.test(peek() || '') ? clampNumber(readNumber(), 0, 1) : 0.5 };
      } else if (mod === '(') {
        at += 1;
        skipSpace();
        const hits = readNumber(); skipSpace();
        if (peek() !== ',') bad('a rhythm is written "(hits,steps)"');
        at += 1; skipSpace();
        const steps = readNumber(); skipSpace();
        let rotate = 0;
        if (peek() === ',') { at += 1; skipSpace(); rotate = readNumber(); skipSpace(); }
        if (peek() !== ')') bad('missing ")"');
        at += 1;
        if (!(Number.isInteger(hits) && Number.isInteger(steps) && steps >= 1 && steps <= 64 && hits >= 0 && hits <= steps)) bad('a rhythm needs 0 to "steps" hits and at most 64 steps');
        node = { type: 'euclid', node, hits, steps, rotate: Math.round(rotate) };
      } else break;
    }
    return { node, weight, copies };
  };

  function readStack(closer) {
    const seqs = [];
    let steps = [];
    for (;;) {
      skipSpace();
      const ch = peek();
      if (ch === undefined) { if (closer) bad(`missing "${closer}"`); break; }
      if (closer && ch === closer) { at += 1; break; }
      if (ch === ',') { at += 1; seqs.push({ type: 'seq', steps }); steps = []; continue; }
      if (ch === ']' || ch === '>') bad(`unexpected "${ch}"`);
      const step = readStep(closer);
      if (step.hold) {
        if (!steps.length) bad('"_" needs a step before it');
        steps[steps.length - 1].weight += 1;
      } else for (let copy = 0; copy < step.copies; copy += 1) steps.push({ node: step.node, weight: step.weight });
    }
    seqs.push({ type: 'seq', steps });
    return seqs.length === 1 ? seqs[0] : { type: 'par', seqs };
  }

  const tree = readStack(null);
  return tree;
}

/** Bjorklund's evenly spread rhythm: `hits` onsets over `steps`. */
function euclidSteps(hits, steps, rotate) {
  const pattern = [];
  for (let step = 0; step < steps; step += 1) pattern.push(((step * hits) % steps) < hits);
  const shift = ((rotate % steps) + steps) % steps;
  return pattern.map((_, index) => pattern[(index + shift) % steps]);
}

/** Events of one round: `{ start, length, value }` with times as fractions of the round. */
function queryNotation(tree, round, seed) {
  const out = [];
  const emit = (node, start, length, iteration) => {
    if (node.type === 'atom') out.push({ start, length, value: node.value });
    else if (node.type === 'seq') {
      let total = 0;
      for (const step of node.steps) total += step.weight;
      let acc = 0;
      for (const step of node.steps) {
        emit(step.node, start + (acc / total) * length, (step.weight / total) * length, iteration);
        acc += step.weight;
      }
    } else if (node.type === 'par') for (const seq of node.seqs) emit(seq, start, length, iteration);
    else if (node.type === 'alt') {
      const count = node.steps.length;
      if (count) emit(node.steps[iteration % count], start, length, Math.floor(iteration / count));
    } else if (node.type === 'fast') {
      for (let i = 0; i < node.times; i += 1) emit(node.node, start + (i * length) / node.times, length / node.times, iteration * node.times + i);
    } else if (node.type === 'euclid') {
      const pattern = euclidSteps(node.hits, node.steps, node.rotate);
      pattern.forEach((on, i) => { if (on) emit(node.node, start + (i * length) / node.steps, length / node.steps, iteration); });
    } else if (node.type === 'maybe') {
      if (hashUnit(seed + round * 7919, Math.round(start * 100000)) >= node.chance) emit(node.node, start, length, iteration);
    }
  };
  emit(tree, 0, 1, round);
  out.sort((a, b) => a.start - b.start);
  return out;
}

// ---------------------------------------------------------------------------
// Pitch and harmony.

const NOTE_OFFSETS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** "c4" → 60 (middle C), "f#2", "bb3"; a bare letter sits in octave 3; a number is MIDI. */
export function noteNumber(value) {
  if (isNumber(value)) return value;
  const text = String(value).trim();
  const match = /^([a-gA-G])([#sb]*)(-?\d+)?$/.exec(text);
  if (!match) {
    const number = Number(text);
    if (text !== '' && Number.isFinite(number)) return number;
    fail(`"${text}" is not a note. Write notes as c3, f#2 or bb4.`);
  }
  let pitch = NOTE_OFFSETS[match[1].toLowerCase()];
  for (const accidental of match[2]) pitch += accidental === 'b' ? -1 : 1;
  const octave = match[3] === undefined ? 3 : Number(match[3]);
  return (octave + 1) * 12 + pitch;
}

const CHORD_QUALITIES = {
  '': [0, 4, 7], M: [0, 4, 7], maj: [0, 4, 7], m: [0, 3, 7], min: [0, 3, 7],
  dim: [0, 3, 6], aug: [0, 4, 8], sus2: [0, 2, 7], sus4: [0, 5, 7], sus: [0, 5, 7],
  5: [0, 7], 6: [0, 4, 7, 9], m6: [0, 3, 7, 9],
  7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], M7: [0, 4, 7, 11], m7: [0, 3, 7, 10], min7: [0, 3, 7, 10],
  mM7: [0, 3, 7, 11], m7b5: [0, 3, 6, 10], dim7: [0, 3, 6, 9], '7sus4': [0, 5, 7, 10],
  9: [0, 4, 7, 10, 14], maj9: [0, 4, 7, 11, 14], M9: [0, 4, 7, 11, 14], m9: [0, 3, 7, 10, 14],
  add9: [0, 4, 7, 14], madd9: [0, 3, 7, 14], 69: [0, 4, 7, 9, 14],
  11: [0, 7, 10, 14, 17], m11: [0, 3, 7, 10, 14, 17], 13: [0, 4, 10, 14, 21],
};

/** "Am7", "F#maj7", "C/E" → `{ root, tones, bass }` with root as a pitch class. */
function parseChord(symbol) {
  const text = String(symbol).trim();
  const match = /^([A-G])([#b]?)([^/]*)(?:\/([A-G])([#b]?))?$/.exec(text);
  if (!match) fail(`"${text}" is not a chord. Write chords as Am7, F#maj7 or C/E.`);
  const pitchClass = (letter, accidental) => (NOTE_OFFSETS[letter.toLowerCase()] + (accidental === '#' ? 1 : accidental === 'b' ? -1 : 0) + 12) % 12;
  const tones = CHORD_QUALITIES[match[3]];
  if (!tones) fail(`"${text}": the chord type "${match[3]}" is not known. Try m, 7, maj7, m7, m9, sus4, dim, aug, add9.`);
  return {
    root: pitchClass(match[1], match[2]),
    tones,
    bass: match[4] ? pitchClass(match[4], match[5]) : null,
  };
}

// ---------------------------------------------------------------------------
// Signals: values that move over the song, in bars.

function makeSignal(spec) {
  const next = (patch) => makeSignal({ ...spec, ...patch });
  const needNumber = (value, what) => (isNumber(value) ? value : fail(`${spec.shape}.${what}() takes numbers.`));
  return Object.freeze({
    __signal: spec,
    /** Maps 0..1 onto `low`..`high`. */
    range: (low, high) => next({ low: needNumber(low, 'range'), high: needNumber(high, 'range'), exp: false }),
    /** Like range(), on a ratio scale: right for frequencies. */
    exp: (low, high) => {
      if (!(needNumber(low, 'exp') > 0 && needNumber(high, 'exp') > 0)) fail(`${spec.shape}.exp() takes two numbers above 0.`);
      return next({ low, high, exp: true });
    },
    /** One sweep takes `bars` bars. */
    slow: (bars) => next({ period: spec.period * (needNumber(bars, 'slow') > 0 ? bars : fail('slow() takes a number above 0.')) }),
    fast: (times) => next({ period: spec.period / (needNumber(times, 'fast') > 0 ? times : fail('fast() takes a number above 0.')) }),
    /** Starts the sweep `turns` of a cycle in (0..1). */
    phase: (turns) => next({ phase: needNumber(turns, 'phase') }),
    /** Picks another random stream; fractions count, so seed(1) and seed(1.5) differ. */
    seed: (seed) => next({ seed: Math.round(needNumber(seed, 'seed') * 1000) | 0 }),
  });
}

/** The value of a signal spec at `bars` from the start. Also used by the engine. */
export function signalAt(spec, bars) {
  const turns = bars / spec.period + (spec.phase || 0);
  const frac = turns - Math.floor(turns);
  let unit;
  if (spec.shape === 'sine') unit = 0.5 - 0.5 * Math.cos(frac * 2 * Math.PI);
  else if (spec.shape === 'saw') unit = frac;
  else if (spec.shape === 'tri') unit = 1 - Math.abs(2 * frac - 1);
  else if (spec.shape === 'square') unit = frac < 0.5 ? 0 : 1;
  else unit = hashUnit(spec.seed || 0, Math.floor(turns * 64));
  return spec.exp ? spec.low * (spec.high / spec.low) ** unit : spec.low + (spec.high - spec.low) * unit;
}

const baseSignal = (shape) => makeSignal({ shape, period: 1, low: 0, high: 1, exp: false, phase: 0, seed: 0 });

// ---------------------------------------------------------------------------
// Controls: every sound setting a part method can set.

const VOWELS = ['a', 'e', 'i', 'o', 'u'];
const FILTER_TYPES = ['svf', 'ladder', 'band', 'high', 'notch'];

export const SONG_SYNTH_WAVES = Object.freeze(['sine', 'triangle', 'sawtooth', 'square', 'pulse', 'supersaw', 'noise', 'crackle', 'wavetable', 'string', 'modal', 'reed']);
export const SONG_SYNTH_DRUMS = Object.freeze(['kick', 'snare', 'clap', 'hat', 'openhat', 'rim', 'tom', 'crash', 'ride', 'cowbell', 'shaker']);
const SOUND_ALIASES = {
  bd: 'kick', sd: 'snare', cp: 'clap', hh: 'hat', oh: 'openhat', cr: 'crash', rd: 'ride', cb: 'cowbell', sh: 'shaker',
  saw: 'sawtooth', tri: 'triangle', white: 'noise', pink: 'noise', brown: 'noise',
  kickSynth: 'kick', kickSoft: 'kick', snareSynth: 'snare', snareSoft: 'snare', hatSynth: 'hat', rimclick: 'rim', snap: 'rim',
};

/**
 * Named instruments: a built-in sound plus the settings that shape it. A
 * song's own settings win over these. Every one is synthesized; the names
 * follow the Walzer sound list so songs written for it play here.
 */
export const SONG_SYNTH_PRESETS = Object.freeze({
  coin: { sound: 'modal', values: { material: 'metal', strike: 0.24, hardness: 0.94, ringtime: 0.52, attack: 0, sustain: 1, release: 0.54 } },
  ceramic: { sound: 'modal', values: { material: 'glass', strike: 0.36, ringtime: 2.9, attack: 0.001, sustain: 1, release: 2 } },
  hollowWood: { sound: 'modal', values: { material: 'wood', hardness: 0.3, ringtime: 0.39, attack: 0, sustain: 1 } },
  wind: { sound: 'reed', values: { breath: 0.32, bore: 0.53, attack: 0.08, sustain: 0.82, release: 0.27, vibrato: 0.09 } },
  syllable: { sound: 'sawtooth', values: { onset: 's', vowel: 'a', vowelto: 'i', coda: 'n', attack: 0.003, release: 0.04 } },
  kick808: { sound: 'kick', values: { tune: -4, decay: 0.9 } },
  snareElectronic: { sound: 'snare', values: { tune: 3, decay: 0.16 } },
  lt: { sound: 'tom', values: { tune: -5 } },
  mt: { sound: 'tom', values: {} },
  ht: { sound: 'tom', values: { tune: 5 } },
  sub: { sound: 'sine', values: { attack: 0.005, release: 0.12 } },
  bass: { sound: 'sawtooth', values: { sub: 0.5, lpf: 700, lpenv: 2, lpdecay: 0.15 } },
  lead: { sound: 'sawtooth', values: { unison: 3, lpf: 5000 } },
  pluck: { sound: 'sawtooth', values: { lpf: 1800, lpenv: 3, lpdecay: 0.12, decay: 0.3, sustain: 0, release: 0.2 } },
  pad: { sound: 'supersaw', values: { attack: 0.4, release: 1.2, lpf: 3200 } },
  keys: { sound: 'sine', values: { fm: 1.2, fmh: 2, fmdecay: 0.3, decay: 0.9, sustain: 0.3, release: 0.3 } },
  grand: { sound: 'sine', values: { fm: 2.2, fmh: 1, fmdecay: 0.45, attack: 0.002, decay: 1.8, sustain: 0, release: 0.45, sub: 0.15 } },
  piano: { sound: 'sine', values: { fm: 2.2, fmh: 1, fmdecay: 0.45, attack: 0.002, decay: 1.8, sustain: 0, release: 0.45, sub: 0.15 } },
  bell: { sound: 'sine', values: { fm: 3, fmh: 3.5, fmdecay: 1.2, decay: 2.5, sustain: 0, release: 1.2 } },
  tubularBells: { sound: 'sine', values: { fm: 4, fmh: 3.5, fmdecay: 2, decay: 4, sustain: 0, release: 2 } },
  glass: { sound: 'sine', values: { fm: 2, fmh: 7, fmdecay: 0.6, decay: 2, sustain: 0, release: 1 } },
  vibraphone: { sound: 'sine', values: { fm: 1, fmh: 4, fmdecay: 0.4, decay: 2.2, sustain: 0, release: 1, vibrato: 0.08 } },
  marimba: { sound: 'sine', values: { fm: 1.6, fmh: 4, fmdecay: 0.08, decay: 0.5, sustain: 0, release: 0.3 } },
  kalimba: { sound: 'sine', values: { fm: 1.8, fmh: 5, fmdecay: 0.1, decay: 0.7, sustain: 0, release: 0.4 } },
  harp: { sound: 'triangle', values: { lpf: 3000, lpenv: 2, lpdecay: 0.2, decay: 1.4, sustain: 0, release: 0.6 } },
});

/** A sound name as written → `{ id, values }`: the built-in sound and its preset settings. */
const resolveSound = (value) => {
  const text = String(value);
  const preset = Object.hasOwn(SONG_SYNTH_PRESETS, text) ? SONG_SYNTH_PRESETS[text] : null;
  const name = preset ? preset.sound : Object.hasOwn(SOUND_ALIASES, text) ? SOUND_ALIASES[text] : text;
  if (!SONG_SYNTH_WAVES.includes(name) && !SONG_SYNTH_DRUMS.includes(name)) {
    fail(`"${value}" is not a sound. Synths: ${SONG_SYNTH_WAVES.join(', ')}. Drums: ${SONG_SYNTH_DRUMS.join(', ')}. Instruments: ${Object.keys(SONG_SYNTH_PRESETS).join(', ')}.`);
  }
  return { id: name, values: preset ? preset.values : null };
};

const numberControl = (min, max) => ({ min, max });
const enumControl = (values) => ({ values });

const CONSONANTS = ['none', 's', 'sh', 'f', 'h', 't', 'k', 'p', 'ch', 'm', 'n', 'l', 'r', 'w', 'z'];

/** Per-note settings, read when each note starts. */
export const SONG_SYNTH_VOICE_CONTROLS = Object.freeze({
  onset: enumControl(CONSONANTS), coda: enumControl(CONSONANTS),
  consonant: numberControl(0.005, 0.3), consonantgain: numberControl(0, 2),
  material: enumControl(['metal', 'wood', 'glass', 'skin']),
  strike: numberControl(0.01, 0.99), hardness: numberControl(0, 1), ringtime: numberControl(0.03, 12),
  inharmonic: numberControl(0, 1), breath: numberControl(0, 1), bore: numberControl(0, 1),
  osc2: enumControl(['sine', 'triangle', 'sawtooth', 'square', 'pulse']),
  blend: numberControl(0, 1), interval: numberControl(-36, 36), detune2: numberControl(-1, 1), sync: numberControl(0, 1),
  ring: numberControl(0, 1), drift: numberControl(0, 1), fmfeedback: numberControl(0, 1),
  velcut: numberControl(-6, 6), velattack: numberControl(0, 1), velmorph: numberControl(-1, 1), keytrack: numberControl(-1, 2),
  articulation: enumControl(['poly', 'legato', 'mono']),
  filter2: enumControl(['low', 'high', 'band', 'notch']), cutoff2: numberControl(20, 20000),
  resonance2: numberControl(0, 20), parallel: numberControl(0, 1), resonate: numberControl(0, 1),
  modattack: numberControl(0, 10), moddecay: numberControl(0.001, 20),
  modsustain: numberControl(0, 1), modrelease: numberControl(0.001, 20),
  morph: numberControl(0, 1), morphdepth: numberControl(0, 1), morphrate: numberControl(0, 30),
  damping: numberControl(0, 1),
  modrate: numberControl(0, 30), lfodelay: numberControl(0, 4), lfofilter: numberControl(-6, 6), lfopitch: numberControl(-12, 12),
  lfomorph: numberControl(-1, 1), lfoamp: numberControl(-1, 1), envpitch: numberControl(-12, 12),
  envmorph: numberControl(-1, 1), envfilter: numberControl(-6, 6),
  gain: numberControl(0, 4),
  velocity: numberControl(0, 2),
  pan: numberControl(0, 1),
  attack: numberControl(0, 10),
  decay: numberControl(0.001, 20),
  sustain: numberControl(0, 1),
  release: numberControl(0.001, 20),
  lpf: numberControl(20, 20000),
  lpq: numberControl(0, 30),
  lpenv: numberControl(-8, 8),
  lpattack: numberControl(0, 10),
  lpdecay: numberControl(0.001, 20),
  hpf: numberControl(10, 16000),
  ftype: enumControl(FILTER_TYPES),
  drive: numberControl(0, 1),
  unison: numberControl(1, 9),
  detune: numberControl(0, 2),
  spread: numberControl(0, 1),
  sub: numberControl(0, 1),
  noise: numberControl(0, 1),
  pw: numberControl(0.05, 0.95),
  fm: numberControl(0, 30),
  fmh: numberControl(0.1, 16),
  fmdecay: numberControl(0.001, 20),
  vowel: enumControl(VOWELS),
  vowelto: enumControl(VOWELS), voweltime: numberControl(0.005, 4), throat: numberControl(-12, 12),
  scoop: numberControl(-24, 24), scooptime: numberControl(0.005, 4),
  glide: numberControl(0, 2),
  vibrato: numberControl(0, 2),
  vibrate: numberControl(0.1, 20),
  vibdelay: numberControl(0, 4),
  tune: numberControl(-36, 36),
});

// Shared before the master compressor and on individual parts and mix groups.
export const SONG_SYNTH_MASTER_CONTROLS = Object.freeze({
  volume: numberControl(0, 2),
  lowtrim: numberControl(-18, 12), midtrim: numberControl(-18, 12), hightrim: numberControl(-18, 12),
  lowcross: numberControl(40, 800), highcross: numberControl(900, 12000),
  lowwidth: numberControl(0, 2), midwidth: numberControl(0, 2), highwidth: numberControl(0, 2),
  lowdrive: numberControl(0, 1), middrive: numberControl(0, 1), highdrive: numberControl(0, 1),
  bias: numberControl(-1, 1), sag: numberControl(0, 1), wander: numberControl(0, 1),
});

export function masterTone(master) {
  const out = {};
  for (const [key, spec] of Object.entries(SONG_SYNTH_MASTER_CONTROLS)) {
    if (isNumber(master?.[key])) out[key] = clampNumber(master[key], spec.min, spec.max);
  }
  return out;
}

/** Per-part settings that run for the whole song: a number or a signal. */
export const SONG_SYNTH_BUS_CONTROLS = Object.freeze({
  vocoder: numberControl(0, 1), vocattack: numberControl(0.001, 0.2), vocrelease: numberControl(0.005, 1), vocair: numberControl(0, 1),
  ...SONG_SYNTH_MASTER_CONTROLS,
  eqfreq: numberControl(20, 20000), eqq: numberControl(0.2, 12), eqgain: numberControl(-18, 18),
  eq2freq: numberControl(20, 20000), eq2q: numberControl(0.2, 12), eq2gain: numberControl(-18, 18),
  threshold: numberControl(-60, 0), ratio: numberControl(1, 20), compattack: numberControl(0.001, 1),
  comprelease: numberControl(0.005, 2), makeup: numberControl(-12, 24),
  width: numberControl(0, 2), midgain: numberControl(-24, 12), hall: numberControl(0, 1),
  buslpf: numberControl(20, 20000),
  bushpf: numberControl(10, 16000),
  evolve: numberControl(0, 1),
  busq: numberControl(0, 20),
  chorus: numberControl(0, 1),
  wow: numberControl(0, 1),
  saturate: numberControl(0, 1),
  coarse: numberControl(1, 64),
  crush: numberControl(0, 1),
  phaser: numberControl(0, 1),
  phaserrate: numberControl(0.01, 10),
  delay: numberControl(0, 1),
  delaytime: numberControl(0.001, 2),
  delaysync: numberControl(1 / 64, 2),
  delayfeedback: numberControl(0, 0.95),
  delaytone: numberControl(0, 1),
  delayping: numberControl(0, 1),
  room: numberControl(0, 1),
  duck: numberControl(0, 1),
  duckrelease: numberControl(0.01, 2),
  transient: numberControl(-1, 1),
  gatedverb: numberControl(0, 1),
  gatetime: numberControl(0.04, 1),
  cut: numberControl(0, 16),
});

const constrain = (name, spec, value) => {
  if (spec.values) {
    if (!spec.values.includes(String(value))) fail(`.${name}() takes one of: ${spec.values.join(', ')}.`);
    return String(value);
  }
  const number = typeof value === 'string' ? Number(value) : value;
  if (!isNumber(number)) fail(`.${name}() takes a number, got "${value}".`);
  return clampNumber(number, spec.min, spec.max);
};

// A setting is a fixed value, a notation string read at each note's start, or a signal.
const toSetting = (name, spec, value, { busOnly = false } = {}) => {
  if (value && value.__signal) {
    if (spec.values) fail(`.${name}() takes a name, not a signal.`);
    return { kind: 'signal', signal: value.__signal };
  }
  if (typeof value === 'string' && !spec.values && !/^\s*-?[0-9.]+\s*$/.test(value)) {
    if (busOnly) fail(`.${name}() takes a number or a signal such as sine.range(200, 4000).slow(8).`);
    return { kind: 'notation', tree: parseNotation(value) };
  }
  if (typeof value === 'string' && spec.values && /[\s<[]/.test(value.trim())) {
    return { kind: 'notation', tree: parseNotation(value) };
  }
  return { kind: 'fixed', value: constrain(name, spec, value) };
};

// ---------------------------------------------------------------------------
// Parts.

const parseWindows = (windows) => {
  const pairs = typeof windows === 'string'
    ? windows.split(/[\s,]+/).filter(Boolean).map((item) => {
      const match = /^(-?[0-9.]+)-(-?[0-9.]+)$/.exec(item);
      if (!match) fail(`.during("${windows}"): write bar windows as "0-4 8-12".`);
      return [Number(match[1]), Number(match[2])];
    })
    : Array.isArray(windows) ? windows : fail('.during() takes "0-4 8-12" or a list of [start, end] pairs.');
  return pairs.map((pair) => {
    if (!Array.isArray(pair) || !isNumber(pair[0]) || !isNumber(pair[1]) || pair[1] <= pair[0]) fail('.during(): each window is [start, end] with end after start.');
    return [pair[0], pair[1]];
  });
};

const emptyLeaf = (mode, tree) => ({
  mode, tree, speed: 1, shift: 0, swing: null, windows: null, struct: null, arp: null,
  adds: [], legato: 1, humanize: 0, chance: 1, octave: null, voicing: null, rootOctave: null,
  controls: {}, bus: {}, duckBy: null, duckNamed: false, sound: mode === 'sound' ? null : 'sawtooth',
  nudge: null, accents: [], rates: [], intensity: null, room: {}, routes: [], echo: null,
});

// "5:0.2" is the same as two values: several sound methods take their values either way.
const colonValues = (args) => (args.length === 1 && typeof args[0] === 'string' && args[0].includes(':')
  ? args[0].split(':').map((item) => Number(item))
  : args);
const UNIT_GAIN = numberControl(0, 4);
/** A track's name as the score holds it; .duck() cleans its source the same way so the two match. */
const cleanTrackName = (name) => String(name).trim().slice(0, SONG_SYNTH_LIMITS.name);
/** The track .duck() follows when it names none. */
export const DEFAULT_DUCK_SOURCE = 'kick';

function makePart(leaves) {
  const each = (change) => makePart(leaves.map((leaf) => ({ ...leaf, ...change(leaf) })));
  const part = {
    __part: leaves,
    /** Fits `times` rounds of the notation into a bar. */
    fast: (times) => (isNumber(times) && times > 0 ? each((leaf) => ({ speed: leaf.speed * times })) : fail('.fast() takes a number above 0.')),
    /** One round of the notation takes `bars` bars. */
    slow: (bars) => (isNumber(bars) && bars > 0 ? each((leaf) => ({ speed: leaf.speed / bars })) : fail('.slow() takes a number above 0.')),
    late: (bars) => (isNumber(bars) ? each((leaf) => ({ shift: leaf.shift + bars })) : fail('.late() takes a number of bars.')),
    early: (bars) => (isNumber(bars) ? each((leaf) => ({ shift: leaf.shift - bars })) : fail('.early() takes a number of bars.')),
    /** Delays notes in the second half of each of `slices` equal parts of the bar. */
    swing: (amount, slices = 4) => (isNumber(amount) && isNumber(slices) && slices >= 1
      ? each(() => ({ swing: [clampNumber(amount, 0, 0.9), Math.round(slices)] }))
      : fail('.swing() takes an amount from 0 to 0.9.')),
    /** Plays only in these bars: `.during("0-4 8-12")`, counted from 0, end excluded. */
    during: (windows) => { const parsed = parseWindows(windows); return each(() => ({ windows: parsed })); },
    /** Takes the rhythm from "x ~ x x": each x plays what the part holds then. */
    struct: (rhythm) => { const tree = parseNotation(rhythm); return each(() => ({ struct: tree })); },
    /** Plays held notes one after another: the numbers pick them from the bottom, wrapping an octave up. */
    arp: (order) => { const tree = parseNotation(order); return each(() => ({ arp: tree })); },
    /** Adds semitones: a number, or notation such as "<0 3 5>". */
    add: (amount) => {
      const setting = toSetting('add', numberControl(-48, 48), amount);
      return each((leaf) => ({ adds: [...leaf.adds, setting] }));
    },
    mod: (source, destination, amount) => {
      const key = `${source}${destination}`;
      if (!['lfo', 'env'].includes(source) || !['filter', 'pitch', 'morph', 'amp'].includes(destination)
        || !Object.hasOwn(SONG_SYNTH_VOICE_CONTROLS, key)) fail('Unsupported modulation route.');
      return part[key](amount);
    },
    atSeconds: (times) => {
      if (!Array.isArray(times) || times.length > 1024 || !times.length
        || !Array.from(times).every((t) => isNumber(t) && t >= 0)) fail('Use 1–1024 nonnegative cue times in seconds.');
      return each(() => ({ cueTimes: [...times] }));
    },
    groove: (name, amount = 1) => {
      if (!isNumber(amount) || !['shuffle', 'late', 'mpc'].includes(name)) fail('Choose shuffle, late or mpc and a numeric groove amount.');
      const depth = clampNumber(amount, 0, 1);
      if (name === 'late') return part.nudge(0.022 * depth);
      return part.swing((name === 'shuffle' ? 1 / 3 : 0.16) * depth, name === 'shuffle' ? 4 : 8);
    },
    scale: (root, mode = 'major') => {
      const intervals = {
        major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10],
        dorian: [0, 2, 3, 5, 7, 9, 10], pentatonic: [0, 2, 4, 7, 9],
      };
      if (!Object.hasOwn(intervals, mode)) fail('Choose major, minor, dorian or pentatonic.');
      const tonic = noteNumber(root);
      if (!Number.isInteger(tonic)) fail('Use a whole note number for the root.');
      return each(() => ({ scale: { tonic, intervals: intervals[mode] } }));
    },
    voicelead: (anchor = 'c4') => {
      const voicing = noteNumber(anchor);
      if (!(voicing >= 0 && voicing <= 135)) fail('Choose an anchor within MIDI 0–135.');
      return each(() => ({ voicing, rootOctave: null, leadVoices: true }));
    },
    transpose: (amount) => part.add(amount),
    /** Scales each note's length: 1 fills its step, 0.5 is staccato, 2 overlaps the next. */
    legato: (factor) => (isNumber(factor) && factor > 0 ? each(() => ({ legato: clampNumber(factor, 0.01, 16) })) : fail('.legato() takes a number above 0.')),
    /** Lowers each note's velocity at random by up to `amount` (0 to 1). */
    humanize: (amount) => (isNumber(amount) ? each(() => ({ humanize: clampNumber(amount, 0, 1) })) : fail('.humanize() takes a number from 0 to 1.')),
    /** Keeps each note with this chance (0 to 1), decided by the song's seed. */
    prob: (chance) => (isNumber(chance) ? each(() => ({ chance: clampNumber(chance, 0, 1) })) : fail('.prob() takes a number from 0 to 1.')),
    /** The octave of a chord's root (default 3). */
    octave: (octave) => (isNumber(octave) ? each(() => ({ octave: Math.round(octave) })) : fail('.octave() takes a whole number.')),
    /** Keeps chords close to `anchor` so they move smoothly instead of jumping. */
    voicing: (anchor = 'c4') => { const center = noteNumber(anchor); return each(() => ({ voicing: center, rootOctave: null })); },
    /** Plays only each chord's bass note, in this octave. */
    rootNotes: (octave = 2) => (isNumber(octave) ? each(() => ({ rootOctave: Math.round(octave), voicing: null })) : fail('.rootNotes() takes a whole number.')),
    /** The synth or drum that plays the part. */
    sound: (name) => {
      if (typeof name === 'string' && /[\s<[]/.test(name.trim())) {
        const tree = parseNotation(name);
        return each(() => ({ sound: { tree } }));
      }
      resolveSound(name);
      return each(() => ({ sound: String(name) }));
    },
    /** Moves each note by seconds (a number, notation or a signal): `.nudge(rand.range(0, 0.012))` loosens the timing. */
    nudge: (seconds) => { const setting = toSetting('nudge', numberControl(-0.25, 0.25), seconds); return each(() => ({ nudge: setting })); },
    /** Multiplies each note's velocity: `.accent("1 0.6 0.8 0.6")` or a signal. */
    accent: (amount) => { const setting = toSetting('accent', UNIT_GAIN, amount); return each((leaf) => ({ accents: [...leaf.accents, setting] })); },
    /** The part's level after its own settings; it multiplies like accent. */
    postgain: (amount) => part.accent(amount),
    /** Playback rate of a sound: 2 is an octave up, 0.5 an octave down. */
    speed: (rate) => { const setting = toSetting('speed', numberControl(-8, 8), rate); return each((leaf) => ({ rates: [...leaf.rates, setting] })); },
    /** The track joins once the intensity reaches this (0 to 1); the same as a numeric group in song(). */
    intensity: (threshold) => (isNumber(threshold) && threshold >= 0 && threshold <= 1 ? each(() => ({ intensity: threshold })) : fail('.intensity() takes a number from 0 to 1.')),
    /** Note length, as legato: kept for songs that use the older name. */
    gate: (factor) => part.legato(factor),
    clip: (factor) => part.legato(factor),
    /** Vibrato as rate (Hz) and depth (semitones): `.vib(5, 0.2)` or `.vib("5:0.2")`. */
    vib: (...args) => {
      const [rate, depth] = colonValues(args);
      const withRate = rate === undefined ? part : part.vibrate(rate);
      return depth === undefined ? withRate : withRate.vibrato(depth);
    },
    /** Waveshaping, distortion and tube drive all feed the part's soft clipper. */
    shape: (amount) => part.saturate(amount),
    distort: (amount) => part.saturate(amount),
    triode: (amount) => part.saturate(amount),
    cutoff: (hz) => part.lpf(hz),
    s: (name) => part.sound(name),
    /** A shared effect group in other engines. Here every part has its own echo and all share one reverb, so the number changes nothing. */
    bus: (group) => (isNumber(Number(group)) ? part : fail('.bus() takes a number.')),
    orbit: (group) => part.bus(group),
    /** Shape of the shared reverb, set from any part: size in seconds, low-pass in Hz. The song uses the largest size and the darkest low-pass asked for. */
    roomsize: (seconds) => (isNumber(seconds) ? each((leaf) => ({ room: { ...leaf.room, size: clampNumber(seconds / 8, 0, 1) } })) : fail('.roomsize() takes a number.')),
    size: (seconds) => part.roomsize(seconds),
    roomlp: (hz) => (isNumber(hz) && hz > 0
      ? each((leaf) => ({ room: { ...leaf.room, damp: clampNumber(1 - Math.log2(hz / 1000) / 4, 0, 1) } }))
      : fail('.roomlp() takes a frequency in Hz.')),
    /** Compatibility alias for the shared high-frequency damping control. */
    roomdim: (hz) => (isNumber(hz) && hz <= 0 ? part : part.roomlp(hz)),
    roomfade: (seconds) => (isNumber(seconds) ? each((leaf) => ({ room: { ...leaf.room, fade: clampNumber(seconds, 0.1, 12) } })) : fail('.roomfade() takes a number.')),
    roompredelay: (seconds) => (isNumber(seconds) ? each((leaf) => ({ room: { ...leaf.room, predelay: clampNumber(seconds, 0, 0.5) } })) : fail('.roompredelay() takes a number.')),
    roommod: (amount) => (isNumber(amount) ? each((leaf) => ({ room: { ...leaf.room, mod: clampNumber(amount, 0, 1) } })) : fail('.roommod() takes a number.')),
    roomlowcut: (hz) => (isNumber(hz) ? each((leaf) => ({ room: { ...leaf.room, lowcut: clampNumber(hz, 0, 2000) } })) : fail('.roomlowcut() takes a number.')),
    roomshimmer: (amount) => (isNumber(amount) ? each((leaf) => ({ room: { ...leaf.room, shimmer: clampNumber(amount, 0, 0.7) } })) : fail('.roomshimmer() takes a number.')),
    /** Expressive modulation matrix route: `.route("pressure", "filter", 0.5)` or `.route("lfo", "pw", 0.35)`. */
    route: (source, target, amount = 0.5) => {
      if (!['envelope', 'velocity', 'lfo', 'key', 'pressure'].includes(source)
        || !['pitch', 'filter', 'morph', 'amp', 'blend', 'pan', 'fm', 'pw', 'resonance', 'drive'].includes(target)
        || !isNumber(amount)) fail('.route() takes a modulation source, target and numeric amount (-1..1).');
      const entry = { source, target, amount: clampNumber(amount, -1, 1) };
      return each((leaf) => {
        if (leaf.routes.length >= 16) fail('Use up to 16 modulation routes per part.');
        return { routes: [...leaf.routes, entry] };
      });
    },
    /** Tempo-following echo timing: `.echo("beat", 0.75)` or `.echo("bar", 0.1875)`. */
    echo: (unit, amount) => {
      if (!['beat', 'bar'].includes(unit) || !isNumber(amount)) fail('.echo() takes "beat" or "bar" and a length (1/64..4).');
      return each(() => ({ echo: { unit, amount: clampNumber(amount, 1 / 64, 4) } }));
    },
    adsr: (attack, decay, sustain, release) => part.attack(attack).decay(decay).sustain(sustain).release(release),
    vocode: (source, amount = 1) => {
      if (typeof source !== 'string' || !source.trim()) fail('.vocode() needs a modulator track name.');
      const vocoder = toSetting('vocoder', SONG_SYNTH_BUS_CONTROLS.vocoder, amount, { busOnly: true });
      return each((leaf) => ({ bus: { ...leaf.bus, vocoder }, vocodeBy: source.trim() }));
    },
    /** Dips the part whenever the kick (or the track named `by`) plays. */
    duck: (amount = 0.5, release = 0.18, by) => {
      const duckNamed = by !== undefined;
      if (duckNamed && (typeof by !== 'string' || !by.trim())) fail('.duck(): the third value is a track name.');
      const duckBy = duckNamed ? cleanTrackName(by) : DEFAULT_DUCK_SOURCE;
      const settings = {
        duck: toSetting('duck', SONG_SYNTH_BUS_CONTROLS.duck, amount, { busOnly: true }),
        duckrelease: toSetting('duckrelease', SONG_SYNTH_BUS_CONTROLS.duckrelease, release, { busOnly: true }),
      };
      return each((leaf) => ({ bus: { ...leaf.bus, ...settings }, duckBy, duckNamed }));
    },
  };
  for (const [name, spec] of Object.entries(SONG_SYNTH_VOICE_CONTROLS)) {
    part[name] = (value) => {
      const setting = toSetting(name, spec, value);
      return each((leaf) => ({ controls: { ...leaf.controls, [name]: setting } }));
    };
  }
  for (const [name, spec] of Object.entries(SONG_SYNTH_BUS_CONTROLS)) {
    if (part[name]) continue;
    part[name] = (value) => {
      const setting = toSetting(name, spec, value, { busOnly: true });
      return each((leaf) => ({ bus: { ...leaf.bus, [name]: setting } }));
    };
  }
  // These take several values in one call, so they replace the one-value forms made above.
  const single = { phaser: part.phaser, delay: part.delay };
  /** `.phaser(amount)`, or `.phaser(rate, depth)` with the rate in Hz. */
  part.phaser = (...args) => {
    const values = colonValues(args);
    return values.length < 2 ? single.phaser(values[0]) : single.phaser(values[1]).phaserrate(values[0]);
  };
  /** `.delay(amount)`, or `.delay(amount, seconds, feedback)`. */
  part.delay = (...args) => {
    const [mix, time, feedback] = colonValues(args);
    let next = single.delay(mix);
    if (time !== undefined) next = next.delaytime(time);
    if (feedback !== undefined) next = next.delayfeedback(feedback);
    return next;
  };
  return Object.freeze(part);
}

const notationPart = (mode, notation, what) => {
  if (typeof notation !== 'string' && !isNumber(notation)) fail(`${what}() takes a notation string.`);
  return makePart([emptyLeaf(mode, parseNotation(String(notation)))]);
};

/** Pitches as note names (c4 is middle C) or MIDI numbers: `note("c3 e3 [g3 c4]")`. */
export const note = (notation) => notationPart('note', notation, 'note');
/** Drums and synths by name, one per step: `sound("kick ~ snare ~")`. */
export const sound = (notation) => notationPart('sound', notation, 'sound');
/** Chord symbols: `chord("<Dm7 G7 Cmaj7>")`. */
export const chord = (notation) => notationPart('chord', notation, 'chord');
/** Several parts as one track; each keeps its own sound. */
export const stack = (...parts) => {
  const leaves = [];
  for (const part of parts.flat()) {
    if (!part || !part.__part) fail('stack() takes parts made with note(), sound() or chord().');
    leaves.push(...part.__part);
  }
  if (!leaves.length) fail('stack() needs at least one part.');
  return makePart(leaves);
};

export const sine = baseSignal('sine');
export const saw = baseSignal('saw');
export const tri = baseSignal('tri');
export const square = baseSignal('square');
export const rand = baseSignal('rand');

// ---------------------------------------------------------------------------
// Expansion: a part's notes over the whole song.

const settingAt = (setting, bars, seed) => {
  if (setting.kind === 'fixed') return setting.value;
  if (setting.kind === 'signal') return signalAt(setting.signal, bars);
  const round = Math.floor(bars + 1e-9);
  const within = bars - round;
  const events = queryNotation(setting.tree, round, seed);
  let found = null;
  for (const event of events) {
    if (event.start <= within + 1e-9 && within < event.start + event.length - 1e-9) found = event;
  }
  return found ? found.value : null;
};

const chordNotes = (symbol, leaf) => {
  const { root, tones, bass } = parseChord(symbol);
  if (leaf.rootOctave !== null) return [(leaf.rootOctave + 1) * 12 + (bass ?? root)];
  const base = ((leaf.octave ?? 3) + 1) * 12 + root;
  let notes = tones.map((tone) => base + tone);
  if (leaf.voicing !== null) {
    notes = notes.map((pitch) => {
      let moved = pitch;
      while (moved > leaf.voicing) moved -= 12;
      while (moved <= leaf.voicing - 12) moved += 12;
      return moved;
    }).sort((a, b) => a - b);
  }
  if (bass !== null) {
    const low = Math.min(...notes);
    notes.unshift(low - ((((low - bass) % 12) + 12) % 12 || 12));
  }
  return notes;
};

/** One leaf's notes in bars: `{ start, length, sound, note, values }`. */
function expandLeaf(leaf, song, layerSeed) {
  const { bars, seed } = song;
  const roundBars = 1 / leaf.speed;
  const held = [];
  for (let round = 0; round * roundBars < bars - 1e-9; round += 1) {
    for (const event of queryNotation(leaf.tree, round, seed + layerSeed)) {
      const start = (round + event.start) * roundBars;
      if (start >= bars - 1e-9) continue;
      held.push({ start: start + leaf.shift, length: event.length * roundBars, value: event.value });
    }
    if (held.length > SONG_SYNTH_LIMITS.notes) fail(`A part plays more than ${SONG_SYNTH_LIMITS.notes} notes.`);
  }

  // What sounds at a time: the note(s) the notation holds there.
  let previous = null;
  const pitchesOf = (event) => {
    if (leaf.mode === 'chord') {
      const pitches = chordNotes(event.value, leaf);
      if (!leaf.leadVoices) return pitches;
      // Try each inversion in nearby octaves. Retain explicit slash basses.
      let best = pitches;
      if (previous && !String(event.value).includes('/')) {
        let cost = Infinity;
        for (let k = 0; k < pitches.length; k += 1) {
          const inversion = [...pitches.slice(k), ...pitches.slice(0, k).map((n) => n + 12)];
          for (const shift of [-12, 0, 12]) {
            const candidate = inversion.map((n) => n + shift);
            const motion = candidate.reduce((sum, n, i) => sum + Math.abs(n - previous[Math.min(i, previous.length - 1)]), 0);
            if (motion < cost && candidate[0] >= 0 && candidate.at(-1) <= 135) {
              cost = motion;
              best = candidate;
            }
          }
        }
      }
      previous = best;
      return best;
    }
    if (leaf.mode === 'note') return [noteNumber(event.value)];
    return [null];
  };
  let steps = held.map((event) => ({ start: event.start, length: event.length, value: event.value, pitches: pitchesOf(event) }));

  const reshaped = (tree, pick) => {
    const out = [];
    for (let bar = 0; bar < bars; bar += 1) {
      for (const hit of queryNotation(tree, bar, seed + layerSeed)) {
        const start = bar + hit.start;
        const source = steps.filter((step) => step.start <= start + 1e-9 && start < step.start + step.length - 1e-9);
        for (const step of source) {
          const picked = pick(step, hit);
          if (picked) out.push({ start, length: hit.length, value: step.value, pitches: picked });
        }
      }
    }
    return out;
  };
  if (leaf.struct) steps = reshaped(leaf.struct, (step, hit) => (/^(x|1)$/i.test(hit.value) ? step.pitches : null));
  if (leaf.arp) {
    steps = reshaped(leaf.arp, (step, hit) => {
      const index = Number(hit.value);
      if (!Number.isInteger(index)) fail(`.arp("…"): "${hit.value}" is not a whole number.`);
      const sorted = [...step.pitches].sort((a, b) => a - b);
      const count = sorted.length;
      const wrapped = ((index % count) + count) % count;
      return [sorted[wrapped] + 12 * Math.floor(index / count)];
    });
  }

  if (leaf.cueTimes) {
    const first = steps[0];
    if (!first || leaf.cueTimes.some((time) => time >= song.barSeconds * bars)) fail('Each cue needs a sound and must start before the song ends.');
    steps = leaf.cueTimes.map((time) => ({ ...first, start: time / song.barSeconds }));
  }
  const notes = [];
  let serial = 0;
  for (const step of steps) {
    let start = step.start;
    if (leaf.swing) {
      const slice = 1 / leaf.swing[1];
      const within = (((start % slice) + slice) % slice) / slice;
      if (within >= 0.5 - 1e-9) start += leaf.swing[0] * slice * 0.5 * ((1 - within) * 2);
    }
    if (song.loop) start = ((start % bars) + bars) % bars;
    if (start < 0 || start >= bars - 1e-9) continue;
    if (leaf.windows && !leaf.windows.some(([from, to]) => start >= from - 1e-9 && start < to - 1e-9)) continue;
    // Timing and level feel are read at the written time, so a nudged note keeps its own values.
    const at = start;
    if (leaf.nudge) {
      const seconds = Number(settingAt(leaf.nudge, at, seed + layerSeed)) || 0;
      start = clampNumber(at + clampNumber(seconds, -0.25, 0.25) / song.barSeconds, 0, bars - 1e-6);
    }
    for (const pitch of step.pitches) {
      serial += 1;
      if (leaf.chance < 1 && hashUnit(seed + layerSeed, serial * 31 + 7) >= leaf.chance) continue;
      const values = {};
      for (const [name, setting] of Object.entries(leaf.controls)) {
        const raw = settingAt(setting, at, seed + layerSeed);
        if (raw === null || raw === '~') continue;
        values[name] = constrain(name, SONG_SYNTH_VOICE_CONTROLS[name], raw);
      }
      let written;
      if (leaf.mode === 'sound') written = String(step.value).split(':')[0];
      else if (leaf.sound && leaf.sound.tree) {
        written = settingAt({ kind: 'notation', tree: leaf.sound.tree }, at, seed + layerSeed);
        if (written === null) continue;
      } else written = leaf.sound;
      const resolved = resolveSound(written);
      const soundId = resolved.id;
      if (resolved.values) for (const [name, value] of Object.entries(resolved.values)) if (values[name] === undefined) values[name] = value;
      let semitones = 0;
      for (const rate of leaf.rates) {
        const value = Math.abs(Number(settingAt(rate, at, seed + layerSeed)) || 0);
        if (value > 0) semitones += 12 * Math.log2(value);
      }
      let midi = pitch;
      if (midi !== null) {
        for (const add of leaf.adds) {
          const amount = settingAt(add, at, seed + layerSeed);
          if (amount !== null) midi += Number(amount) || 0;
        }
        midi += semitones;
        if (leaf.scale) {
          const { tonic, intervals } = leaf.scale;
          const base = tonic + 12 * Math.floor((midi - tonic) / 12);
          midi = [...intervals, 12].reduce((best, offset) => (
            Math.abs(base + offset - midi) < Math.abs(best - midi) ? base + offset : best
          ), base);
        }
        if (!isNumber(midi) || midi < 0 || midi > 135) fail(`A note (${midi}) is outside the playable range.`);
      } else if (semitones) values.tune = clampNumber((values.tune ?? 0) + semitones, -36, 36);
      for (const accent of leaf.accents) {
        const amount = settingAt(accent, at, seed + layerSeed);
        if (amount !== null && amount !== '~') values.velocity = clampNumber((values.velocity ?? 1) * constrain('accent', UNIT_GAIN, amount), 0, 2);
      }
      if (leaf.humanize > 0) {
        values.velocity = (values.velocity ?? 1) * (1 - leaf.humanize * hashUnit(seed + layerSeed + 17, serial));
      }
      notes.push({ start, length: step.length * leaf.legato, sound: soundId, note: midi, values });
    }
  }
  notes.sort((a, b) => a.start - b.start);
  return notes;
}

// ---------------------------------------------------------------------------
// song(): the module's default export.

const round6 = (value) => Math.round(value * 1e6) / 1e6;

const busSettings = (leaf, barSeconds) => {
  const bus = {};
  for (const [name, setting] of Object.entries(leaf.bus)) {
    bus[name] = setting.kind === 'signal' ? { ...setting.signal } : setting.value;
  }
  if (isNumber(bus.delaysync)) {
    bus.delaytime = clampNumber(bus.delaysync * barSeconds, 0.001, 2);
  }
  delete bus.delaysync;
  if (leaf.vocodeBy) bus.vocodeBy = leaf.vocodeBy;
  if (leaf.duckBy && bus.duck !== undefined) bus.duckBy = leaf.duckBy;
  // Only `validateStudioScore` reads this, to tell a named source from the default; the validated score drops it.
  if (leaf.duckNamed) bus.duckNamed = true;
  if (bus.cut !== undefined) bus.cut = Math.round(bus.cut);
  return bus;
};

const masterSettings = (master) => {
  const out = { ...masterTone(master), gain: isNumber(master.gain) ? clampNumber(master.gain, 0, 4) : 1 };
  if (master.truePeak === true) out.truePeak = true;
  if (isNumber(master.ceiling)) out.ceiling = clampNumber(master.ceiling, -24, 0);
  const comp = master.compressor;
  if (comp && typeof comp === 'object') {
    const pick = (value, min, max, fallback) => (isNumber(value) ? clampNumber(value, min, max) : fallback);
    out.compressor = {
      threshold: pick(comp.threshold, -60, 0, -18),
      ratio: pick(comp.ratio, 1, 20, 2),
      attack: pick(comp.attack, 0.0005, 0.5, 0.01),
      release: pick(comp.release, 0.005, 2, 0.15),
      knee: pick(comp.knee, 0, 24, 6),
      makeup: pick(comp.makeup, -12, 24, 0),
    };
  }
  return out;
};

/**
 * Builds the score. `options`: `{ title, bpm, bars, beats, loop, seed, each, master, room: { size, damp } }`.
 * `master`: `{ gain, ceiling (dBFS), compressor: { threshold (dB), ratio, attack, release (seconds), knee (dB), makeup (dB) } }`.
 * `each`: a function every track's part passes through, for one shared treatment.
 * `tracks`: `{ name: part }`; a numeric key groups tracks that join once the
 * intensity reaches it: `{ kick, bass, 0.5: { lead } }`.
 */
export function song(options, tracks) {
  if (!options || typeof options !== 'object') fail('song() takes the settings first: song({ bpm: 120, bars: 8 }, { kick, bass }).');
  if (!tracks || typeof tracks !== 'object') fail('song() takes the tracks second: song({ bpm: 120, bars: 8 }, { kick, bass }).');
  const bpm = options.bpm;
  const bars = options.bars;
  const beats = options.beats ?? 4;
  if (!isNumber(bpm) || bpm < 30 || bpm > 300) fail('song(): bpm is a number from 30 to 300.');
  if (!Number.isInteger(bars) || bars < 1 || bars > SONG_SYNTH_LIMITS.bars) fail(`song(): bars is a whole number from 1 to ${SONG_SYNTH_LIMITS.bars}.`);
  if (!Number.isInteger(beats) || beats < 1 || beats > 16) fail('song(): beats (per bar) is a whole number from 1 to 16.');
  const barSeconds = (60 / bpm) * beats;
  const seconds = bars * barSeconds;
  const seed = Number.isInteger(options.seed) ? options.seed : 1;
  const loop = options.loop !== false;

  const shared = options.each;
  if (shared !== undefined && typeof shared !== 'function') fail('song(): each is a function that takes a part and returns it changed.');
  const named = [];
  const addTrack = (name, written, group) => {
    const part = shared && written && written.__part ? shared(written) : written;
    if (!part || !part.__part) fail(`song(): track "${name}" is not a part. Make it with note(), sound(), chord() or stack().`);
    const own = part.__part.find((leaf) => leaf.intensity !== null);
    const intensity = group ?? (own ? own.intensity : null);
    const clean = cleanTrackName(name);
    if (!clean) fail('song(): a track has no name.');
    if (named.some((track) => track.name === clean)) fail(`song(): two tracks are named "${clean}".`);
    named.push({ name: clean, part, intensity });
  };
  for (const [key, value] of Object.entries(tracks)) {
    const threshold = Number(key);
    if (key.trim() !== '' && Number.isFinite(threshold) && value && !value.__part && typeof value === 'object') {
      if (threshold < 0 || threshold > 1) fail(`song(): the intensity group ${key} must be from 0 to 1.`);
      for (const [name, part] of Object.entries(value)) addTrack(name, part, threshold);
    } else addTrack(key, value, null);
  }
  if (!named.length) fail('song() needs at least one track.');
  if (named.length > SONG_SYNTH_LIMITS.tracks) fail(`song(): ${named.length} tracks; the limit is ${SONG_SYNTH_LIMITS.tracks}.`);

  let total = 0;
  let layerCount = 0;
  // The bars a whole track plays in, when every part of it shares them: what a lane editor can move.
  const trackWindows = (leaves) => {
    const key = (leaf) => (leaf.windows ? JSON.stringify(leaf.windows) : '');
    if (leaves.some((leaf) => key(leaf) !== key(leaves[0]))) return null;
    return leaves[0].windows ? leaves[0].windows.map(([from, to]) => [from, to]) : [[0, bars]];
  };
  const scoreTracks = named.map((track, trackIndex) => ({
    name: track.name,
    ...(track.intensity === null ? {} : { intensity: track.intensity }),
    ...(trackWindows(track.part.__part) ? { windows: trackWindows(track.part.__part) } : {}),
    layers: track.part.__part.map((leaf, layerIndex) => {
      layerCount += 1;
      if (layerCount > SONG_SYNTH_LIMITS.layers) fail(`song(): more than ${SONG_SYNTH_LIMITS.layers} parts in total.`);
      const notes = expandLeaf(leaf, { bars, seed, loop, barSeconds }, trackIndex * 131 + layerIndex * 17).map((item) => ({
        t: round6(item.start * barSeconds),
        d: round6(Math.max(0.005, item.length * barSeconds)),
        s: item.sound,
        ...(item.note === null ? {} : { n: round6(item.note) }),
        ...(Object.keys(item.values).length ? { p: item.values } : {}),
      }));
      total += notes.length;
      if (total > SONG_SYNTH_LIMITS.notes) fail(`song(): more than ${SONG_SYNTH_LIMITS.notes} notes.`);
      return {
        bus: busSettings(leaf, barSeconds),
        notes,
        ...(leaf.routes.length ? { routes: leaf.routes } : {}),
        ...(leaf.echo ? { echo: leaf.echo } : {}),
      };
    }),
  }));

  const master = options.master && typeof options.master === 'object' ? options.master : {};
  const room = options.room && typeof options.room === 'object' ? options.room : {};
  const hallOption = options.hall && typeof options.hall === 'object' ? options.hall : null;
  // Reverb shape asked for on parts: the largest room and the darkest tone win; song options override both.
  const asked = named.flatMap((track) => track.part.__part.map((leaf) => leaf.room));
  const REVERB_EXTRAS = [['predelay', 0, 0.5], ['fade', 0.1, 12], ['mod', 0, 1], ['lowcut', 0, 2000], ['shimmer', 0, 0.7]];
  const timing = {};
  for (const [name, min, max] of REVERB_EXTRAS) {
    const requests = asked.map((item) => item[name]).filter(isNumber);
    if (isNumber(room[name])) timing[name] = clampNumber(room[name], min, max);
    else if (requests.length) timing[name] = Math.max(...requests);
  }
  const askedSize = asked.reduce((most, item) => (item.size === undefined ? most : Math.max(most ?? 0, item.size)), null);
  const askedDamp = asked.reduce((most, item) => (item.damp === undefined ? most : Math.max(most ?? 0, item.damp)), null);
  const hall = hallOption ? {
    ...Object.fromEntries(REVERB_EXTRAS.filter(([name]) => isNumber(hallOption[name])).map(([name, min, max]) => [name, clampNumber(hallOption[name], min, max)])),
    size: isNumber(hallOption.size) ? clampNumber(hallOption.size, 0, 1) : 0.94,
    damp: isNumber(hallOption.damp) ? clampNumber(hallOption.damp, 0, 1) : 0.3,
  } : null;
  return {
    format: 'portos-song-synth',
    version: 1,
    title: typeof options.title === 'string' ? options.title.slice(0, 200) : '',
    bpm,
    bars,
    beats,
    seconds: round6(seconds),
    barSeconds: round6(barSeconds),
    loop,
    seed,
    master: masterSettings(master),
    room: {
      ...timing,
      size: isNumber(room.size) ? clampNumber(room.size, 0, 1) : askedSize ?? 0.5,
      damp: isNumber(room.damp) ? clampNumber(room.damp, 0, 1) : askedDamp ?? 0.5,
    },
    ...(hall ? { hall } : {}),
    tracks: scoreTracks,
  };
}

/** Everything a song module can use, by name. */
export const SONG_SYNTH_API = Object.freeze({ note, sound, chord, stack, song, sine, saw, tri, square, rand });

/** Module names a song may import from; keep this compiler source import-free for the sandbox frame. */
export const SONG_SYNTH_MODULE_NAMES = Object.freeze(['portos-synth', 'portos', 'synth', 'walzerjs']);

/**
 * Compiles a song module's source into a score. The module may open with
 * `import { note, song } from "portos-synth"` and must end in
 * `export default song(...)`. Throws an Error whose message starts with
 * `Line N:` when the failing line is known.
 */
export function compileSongSynth(source) {
  if (typeof source !== 'string' || !source.trim()) fail('There is no song code.');
  let sawExport = false;
  // Rewrites keep every line in place so error line numbers stay true.
  const body = source
    .replace(/^([ \t]*)import\s*\{[^}]*\}\s*from\s*["']([^"']+)["'];?/gm, (line, indent, name) => {
      if (!SONG_SYNTH_MODULE_NAMES.includes(name)) fail(`A song can only import from "portos-synth", not "${name}".`);
      return `${indent}${line.slice(indent.length).replace(/[^\n]/g, ' ')}`;
    })
    .replace(/^([ \t]*)export\s+default\s+/m, (_line, indent) => { sawExport = true; return `${indent}return `; });
  if (!sawExport) fail('The song must end with: export default song({ bpm, bars }, { ...tracks })');
  if (/^\s*(?:import|export)\s/m.test(body)) fail('A song has one import line and one "export default song(...)"; other imports and exports are not supported.');

  const names = Object.keys(SONG_SYNTH_API);
  let result;
  try {
    const run = new Function(...names, `"use strict";\n${body}`);
    result = run(...names.map((name) => SONG_SYNTH_API[name]));
  } catch (error) {
    const message = String(error?.message || error || 'The song failed to compile');
    const stack = String(error?.stack || '');
    const match = /<anonymous>:(\d+):\d+/.exec(stack) || /Function:(\d+):\d+/.exec(stack);
    // `new Function` adds two lines before the body, and "use strict" a third.
    const line = match ? Number(match[1]) - 3 : null;
    const total = source.split('\n').length;
    throw new Error(line && line >= 1 && line <= total && !/^Line \d+:/.test(message) ? `Line ${line}: ${message}` : message);
  }
  if (!result || result.format !== 'portos-song-synth') fail('The song must end with: export default song({ bpm, bars }, { ...tracks })');
  return result;
}
