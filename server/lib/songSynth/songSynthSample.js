/** Validate sample descriptors and share the browser and local-render sample limits. */
import { vocalNotes } from './songSynthVocal.js';

export const SYNTH_SAMPLE_RATE = 48_000;
export const LIBRARY_SAMPLE_SECONDS = 300;
export const SYNTH_SAMPLE_TOTAL_FRAMES = SYNTH_SAMPLE_RATE * 600;
export const LIBRARY_SAMPLE_WAV_HEADER_BYTES = 44;
export const MAX_SYNTH_SAMPLE_CHOPS = 32;
export const CHOP_DEFAULT_ROOT = 48;
export const LIBRARY_SAMPLE_FORMATS = Object.freeze({ mp3: 'mp3', wav: 'wav', m4a: 'mov', ogg: 'ogg', flac: 'flac' });

// Match the library's audio extensions and require a portable, flat filename.
// In particular, a colon could name an alternate data stream on Windows.
export function isSynthLibraryFilename(value) {
  if (typeof value !== 'string' || value.length > 255 || value.startsWith('.')) return false;
  const dot = value.lastIndexOf('.');
  return dot > 0
    && !/[/\\:<>|"?*]/u.test(value)
    && !Array.from(value).some((char) => char.charCodeAt(0) < 32)
    && Object.hasOwn(LIBRARY_SAMPLE_FORMATS, value.slice(dot + 1).toLowerCase());
}

export const isSampleSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const librarySampleKey = ({ filename, sha256 }) => 'library:' + JSON.stringify([filename, sha256]);

const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

export const isChoppedSample = (sample) => Array.isArray(sample?.cuts) && sample.cuts.length > 2;
export const sampleChopCount = (sample) => (Array.isArray(sample?.cuts) && sample.cuts.length >= 2 ? sample.cuts.length - 1 : 1);

export function chopIndexForNote(sample, midiNote) {
  if (!isChoppedSample(sample) || !Number.isFinite(midiNote)) return -1;
  const index = Math.floor(midiNote - (sample.root ?? 60));
  return index >= 0 && index < sample.cuts.length - 1 ? index : -1;
}

export function equalSampleCuts(count) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SYNTH_SAMPLE_CHOPS) {
    throw new Error(`Choose between 1 and ${MAX_SYNTH_SAMPLE_CHOPS} chops.`);
  }
  return Array.from({ length: count + 1 }, (_, i) => (
    i === 0 ? 0 : i === count ? 1 : Number((i / count).toFixed(6))
  ));
}

function normalizeSampleCuts(cuts) {
  if (cuts === undefined) return undefined;
  if (!Array.isArray(cuts) || cuts.length < 2 || cuts.length > MAX_SYNTH_SAMPLE_CHOPS + 1) {
    throw new Error(`Check the sample chop boundaries (1 to ${MAX_SYNTH_SAMPLE_CHOPS} chops).`);
  }
  const normalized = new Array(cuts.length);
  for (let i = 0; i < cuts.length; i += 1) {
    const value = cuts[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Check the sample chop boundaries.');
    if (i > 0 && !(value > normalized[i - 1])) throw new Error('Sample chop boundaries must be strictly increasing.');
    normalized[i] = value === 0 ? 0 : value;
  }
  if (normalized[0] !== 0 || normalized[normalized.length - 1] !== 1) {
    throw new Error('Sample chop boundaries must start at 0 and end at 1.');
  }
  return normalized;
}

export function normalizeSynthSample(sample) {
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new Error('Invalid sample settings.');
  const { id, filename, label, sha256, phrase, origin = 'import', root = 60, start = 0, end = 1, reverse, stretch = 1, grain = 0, cuts, choke } = sample;
  if (!within(root, 0, 127) || !within(start, 0, 1) || !within(end, 0, 1) || end <= start
    || !within(stretch, 0.1, 8) || !within(grain, 0, 1)) throw new Error('Check the sample slice and playback settings.');
  if (choke !== undefined && typeof choke !== 'boolean') throw new Error('Check the sample choke setting.');
  const normalizedCuts = normalizeSampleCuts(cuts);
  const playback = {
    origin, root, start, end, reverse: reverse === true, stretch, grain,
    ...(normalizedCuts !== undefined && { cuts: normalizedCuts }),
    ...(choke === true && { choke: true }),
  };
  if (origin === 'library') {
    if (!isSynthLibraryFilename(filename)) throw new Error('Choose a valid music library filename.');
    if (label !== undefined && (typeof label !== 'string' || label.length > 255)) throw new Error('Check the sample label.');
    if (sha256 !== undefined && !isSampleSha256(sha256)) throw new Error('Check the sample SHA-256.');
    return { ...playback, filename, ...(label !== undefined && { label }), ...(sha256 !== undefined && { sha256 }) };
  }
  if (origin === 'chimera') {
    if (!phrase) throw new Error('Check the Chimera phrase.');
    vocalNotes(phrase);
    return { ...playback, phrase };
  }
  if (!['import', 'recording', 'file', 'mic'].includes(origin) || !isSampleSha256(id)) throw new Error('Check the sample ID and source.');
  return { ...playback, id };
}
