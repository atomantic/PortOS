/** Decode audio returned by a hosted provider, then publish it as a library file with its own track record. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { importUploadedTrack, deleteMusicTrack } from './musicLibrary.js';
import { createTrack } from '../tracks/index.js';

function audioFormat(buffer) {
  if (buffer.toString('ascii', 8, 12) === 'WAVE' && ['RIFF', 'RF64'].includes(buffer.toString('ascii', 0, 4))) return 'wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

/**
 * `record` holds the track fields (title, engine, modelId, prompt…). `fail(message)` builds the provider's own error.
 * Decoding never touches the network. Resolves to `{ trackId, filename, mediaSec }`, with the measured length in `mediaSec`.
 */
export async function importGeneratedAudio(buffer, { provider, fail, record }) {
  const format = audioFormat(buffer);
  if (!format) throw fail(`${provider} did not return a supported audio file (WAV, MP3 or Ogg).`);
  const bin = await findFfmpeg();
  if (!bin) throw fail(`Install FFmpeg in Settings → Software before importing ${provider} audio.`);
  const dir = await mkdtemp(join(tmpdir(), 'portos-generated-audio-'));
  try {
    const path = join(dir, `generated.${format}`);
    await writeFile(path, buffer);
    const inputOptions = ['-protocol_whitelist', 'file', '-f', format];
    const [duration, decode] = await Promise.all([
      probeVideoDuration(path, { inputOptions }),
      runFfmpegProcess({
        bin, args: ['-nostdin', '-v', 'error', '-xerror', ...inputOptions, '-i', path, '-map', '0:a:0', '-f', 'null', '-'],
        timeoutMs: 120_000,
      }),
    ]);
    if (!decode.ok || !(duration > 0)) throw fail(`${provider} returned audio that PortOS could not play.`);
    return await withBackupAssetPublication(async () => {
      const { filename } = await importUploadedTrack(path, `${record.title}.${format}`);
      try {
        const track = await createTrack({ ...record, audioFilename: filename, durationSec: Math.max(1, Math.round(duration)) });
        return { trackId: track.id, filename, mediaSec: Math.round(duration * 1000) / 1000 };
      } catch (error) {
        await deleteMusicTrack(filename).catch(() => {});
        throw error;
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
