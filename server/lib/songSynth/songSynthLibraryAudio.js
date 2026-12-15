/** Resolve and decode music-library samples for Synth playback and local rendering. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { decodeAudioToPcm } from '../audioBeatDsp.js';
import { ServerError } from '../errorHandler.js';
import { PATHS } from '../paths.js';
import {
  isSynthLibraryFilename, LIBRARY_SAMPLE_FORMATS, LIBRARY_SAMPLE_SECONDS, LIBRARY_SAMPLE_WAV_HEADER_BYTES, SYNTH_SAMPLE_RATE,
} from './songSynthSample.js';

const MAX_LIBRARY_FILE_BYTES = 256 * 1024 * 1024;
const missingFile = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};

export async function loadSynthLibraryAudio({ filename, sha256 }, { signal, maxFrames = LIBRARY_SAMPLE_SECONDS * SYNTH_SAMPLE_RATE } = {}) {
  if (!isSynthLibraryFilename(filename)) throw new ServerError('Choose a valid music library filename.', { status: 400 });
  signal?.throwIfAborted();
  const root = await realpath(PATHS.music).catch(missingFile);
  const candidate = root && join(root, filename);
  const info = candidate && await lstat(candidate).catch(missingFile);
  const file = info?.isFile() && await realpath(candidate).catch(missingFile);
  if (!file || dirname(file) !== root) {
    throw new ServerError(`Music library sample "${filename}" is missing. Choose an audio file in the library.`, { status: 404 });
  }
  if (info.size > MAX_LIBRARY_FILE_BYTES) {
    throw new ServerError(`Music library sample "${filename}" exceeds 256 MiB.`, { status: 413 });
  }

  if (sha256) {
    const hash = createHash('sha256');
    // The upper read offset also bounds a source that grows while hashing.
    for await (const chunk of createReadStream(file, { signal, end: MAX_LIBRARY_FILE_BYTES })) hash.update(chunk);
    if (hash.digest('hex') !== sha256) {
      throw new ServerError(`Music library sample "${filename}" has changed.`, { status: 409 });
    }
  }

  // Read one more frame than the remaining score budget to detect overflow
  // without decoding a full stem when the budget has almost been spent.
  const inputFormat = LIBRARY_SAMPLE_FORMATS[extname(filename).slice(1).toLowerCase()];
  const result = await decodeAudioToPcm(file, {
    inputFormat, signal, sampleRate: SYNTH_SAMPLE_RATE,
    maxDurationSec: Math.min(LIBRARY_SAMPLE_SECONDS, (maxFrames + 1) / SYNTH_SAMPLE_RATE),
  });
  signal?.throwIfAborted();
  if (!result) {
    throw new ServerError(`Could not decode music library sample "${filename}". Check the file and the host's FFmpeg installation.`, { status: 422 });
  }
  if (result.samples.length > maxFrames) throw new ServerError('Reduce the total size of loaded samples to ten minutes.', { status: 413 });
  return result.samples;
}

// IEEE float mono WAV puts the samples at the same fixed offset for browser
// playback and preview. The header travels separately to avoid copying PCM.
export function synthSampleWavHeader(pcmBytes) {
  const header = Buffer.alloc(LIBRARY_SAMPLE_WAV_HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SYNTH_SAMPLE_RATE, 24);
  header.writeUInt32LE(SYNTH_SAMPLE_RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes, 40);
  return header;
}
