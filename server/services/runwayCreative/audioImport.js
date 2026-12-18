/** Decode only the audio formats advertised by Creative, with no network input. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { importUploadedTrack, deleteMusicTrack } from '../pipeline/musicLibrary.js';
import { createTrack } from '../tracks/index.js';
import { creativeError } from './client.js';

function audioFormat(buffer) {
  if (buffer.toString('ascii', 8, 12) === 'WAVE' && ['RIFF', 'RF64'].includes(buffer.toString('ascii', 0, 4))) return 'wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

export async function saveCreativeAudio(buffer, { title, model, prompt, referenceTaskId, uploadedReference }) {
  const format = audioFormat(buffer);
  if (!format) throw creativeError('Runway did not return a supported audio file (WAV, MP3 or Ogg).');
  const bin = await findFfmpeg();
  if (!bin) throw creativeError('Install FFmpeg in Settings → Software before importing Runway audio.');
  const dir = await mkdtemp(join(tmpdir(), 'portos-runway-audio-'));
  try {
    const path = join(dir, `runway.${format}`);
    await writeFile(path, buffer);
    const inputOptions = ['-protocol_whitelist', 'file', '-f', format];
    const [duration, decode] = await Promise.all([
      probeVideoDuration(path, { inputOptions }),
      runFfmpegProcess({
        bin, args: ['-nostdin', '-v', 'error', '-xerror', ...inputOptions, '-i', path, '-map', '0:a:0', '-f', 'null', '-'],
        timeoutMs: 120_000,
      }),
    ]);
    if (!decode.ok || !(duration > 0)) throw creativeError('Runway returned audio that PortOS could not play.');
    return await withBackupAssetPublication(async () => {
      const { filename } = await importUploadedTrack(path, `${title}.${format}`);
      try {
        const track = await createTrack({
          title, modelId: model, engine: 'Runway Creative', prompt, audioFilename: filename,
          durationSec: Math.max(1, Math.round(duration)),
          ...(referenceTaskId ? { concept: `Runway video reference task: ${referenceTaskId}` }
            : uploadedReference ? { concept: 'Soundtrack from an uploaded video reference.' } : {}),
        });
        return { trackId: track.id, filename };
      } catch (error) {
        await deleteMusicTrack(filename).catch(() => {});
        throw error;
      }
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
