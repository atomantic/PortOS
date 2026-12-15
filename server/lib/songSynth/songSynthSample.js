/** Validate sample descriptors and share the browser and local-render sample limits. */
import { vocalNotes } from './songSynthVocal.js';

export const SYNTH_SAMPLE_RATE = 48_000;
export const LIBRARY_SAMPLE_SECONDS = 300;
export const SYNTH_SAMPLE_TOTAL_FRAMES = SYNTH_SAMPLE_RATE * 600;
export const LIBRARY_SAMPLE_WAV_HEADER_BYTES = 44;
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

export function normalizeSynthSample(sample) {
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new Error('Invalid sample settings.');
  const { id, filename, label, sha256, phrase, origin = 'import', root = 60, start = 0, end = 1, reverse, stretch = 1, grain = 0 } = sample;
  if (!within(root, 0, 127) || !within(start, 0, 1) || !within(end, 0, 1) || end <= start
    || !within(stretch, 0.1, 8) || !within(grain, 0, 1)) throw new Error('Check the sample slice and playback settings.');
  const playback = { origin, root, start, end, reverse: reverse === true, stretch, grain };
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
