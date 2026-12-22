import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { findFfmpeg, findFfprobe } from '../../lib/ffmpeg.js';
import { saveCreativeAudio } from './audioImport.js';

const mocks = vi.hoisted(() => ({ createTrack: vi.fn(), importTrack: vi.fn(), removeTrack: vi.fn() }));
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: fn => fn() }));
vi.mock('../pipeline/musicLibrary.js', () => ({ importUploadedTrack: mocks.importTrack, deleteMusicTrack: mocks.removeTrack }));
vi.mock('../tracks/index.js', () => ({ createTrack: mocks.createTrack }));

function tone() {
  const n = 8000;
  const buffer = Buffer.alloc(44 + n * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(n, 24);
  buffer.writeUInt32LE(n * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buffer.writeInt16LE(Math.round(1000 * Math.sin(i * 2 * Math.PI * 440 / n)), 44 + i * 2);
  return buffer;
}

const hasTools = !!(await findFfmpeg() && await findFfprobe());
const input = { title: 'Runway soundtrack', model: 'seed-audio-1.5', prompt: 'Rain at the station.', referenceTaskId: 'fictional-video' };

describe('Creative audio file publication', () => {
  it.skipIf(!hasTools)('fully decodes a fixture before saving the selected model and exact prompt', async () => {
    const buffer = tone();
    mocks.importTrack.mockImplementationOnce(async (path, name) => {
      expect(await readFile(path)).toEqual(buffer);
      expect(name).toBe('Runway soundtrack.wav');
      return { filename: 'soundtrack.wav' };
    });
    mocks.createTrack.mockResolvedValueOnce({ id: 'track-fixture' });
    expect(await saveCreativeAudio(buffer, input)).toEqual({ trackId: 'track-fixture', filename: 'soundtrack.wav', mediaSec: 1 });
    expect(mocks.createTrack).toHaveBeenCalledExactlyOnceWith({
      title: input.title, modelId: input.model, engine: 'Runway Creative', prompt: input.prompt,
      concept: 'Runway video reference task: fictional-video', durationSec: 1, audioFilename: 'soundtrack.wav',
    });
    mocks.createTrack.mockClear();
    mocks.importTrack.mockClear();
  });

  it.skipIf(!hasTools)('does not save truncated audio even when its header claims it is a WAV', async () => {
    await expect(saveCreativeAudio(tone().subarray(0, 100), input)).rejects.toThrow('could not play');
    expect(mocks.importTrack).not.toHaveBeenCalled();
  });

  it('rejects playlists or error pages before dispatching an FFmpeg process', async () => {
    await expect(saveCreativeAudio(Buffer.from('#EXTM3U\nhttps://example.test/audio'), input)).rejects.toThrow('supported audio file');
    expect(mocks.importTrack).not.toHaveBeenCalled();
  });
});
