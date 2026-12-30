/** Uploaded clips reach the gallery without their filming location (#27873). Real ffmpeg over temp directories. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findFfmpeg, findFfprobe } from '../lib/ffmpeg.js';
import { saveUploadedGalleryVideoBuffer, saveUploadedGalleryVideoFile } from './videoUpload.js';

const state = vi.hoisted(() => ({ root: '', history: [], noFfmpeg: false, noFfprobe: false }));
vi.mock('../lib/fileUtils.js', async (original) => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS,
    get videos() { return `${state.root}/videos`; },
    get videoThumbnails() { return `${state.root}/thumbnails`; },
  } };
});
vi.mock('../lib/ffmpeg/discovery.js', async (original) => {
  const actual = await original();
  return { ...actual,
    findFfmpeg: (...args) => (state.noFfmpeg ? Promise.resolve(null) : actual.findFfmpeg(...args)),
    findFfprobe: (...args) => (state.noFfprobe ? Promise.resolve(null) : actual.findFfprobe(...args)),
  };
});
vi.mock('./videoGen/history.js', () => ({ mutateVideoHistory: vi.fn(async (mutate) => { state.history = mutate(state.history); }) }));

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
const PLACE = '+12.3456-045.6789/';
const PARAMETERS = 'Paper boat\nSteps: 20, Seed: 42, Size: 64x32';

describe.skipIf(!ffmpeg || !ffprobe)('gallery upload location stripping', () => {
  const fixtures = mkdtempSync(join(tmpdir(), 'portos-upload-location-'));
  const clip = (name, args = []) => {
    const path = join(fixtures, name);
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x32:r=10:d=0.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...args, '-y', path]);
    return path;
  };
  const located = () => clip('located.mov', ['-metadata', `location=${PLACE}`, '-metadata', `comment=${PARAMETERS}`]);
  const stored = (entry) => readFileSync(join(state.root, 'videos', entry.filename));
  const videos = () => readdirSync(join(state.root, 'videos'));

  beforeEach(() => {
    state.root = mkdtempSync(join(fixtures, 'library-'));
    Object.assign(state, { history: [], noFfmpeg: false, noFfprobe: false });
  });
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  it('stores a location-free clip from a file or a buffer and keeps the generation metadata', async () => {
    const source = located();
    for (const entry of [await saveUploadedGalleryVideoFile(source), await saveUploadedGalleryVideoBuffer(readFileSync(source))]) {
      expect(stored(entry).includes('12.3456')).toBe(false);
      expect(entry).toMatchObject({ prompt: 'Paper boat', seed: 42, width: 64, height: 32 });
      expect(entry).not.toHaveProperty('importWarnings');
    }
    expect(readFileSync(source).includes('12.3456')).toBe(true);
  });

  it('keeps the bytes of a clip that names no location', async () => {
    const source = clip('plain.mp4', ['-metadata', 'title=Example']);
    expect(stored(await saveUploadedGalleryVideoFile(source)).equals(readFileSync(source))).toBe(true);
  });

  it('strips an H.264 MKV with a subtitle track, which the WebM muxer refuses', async () => {
    const subtitles = join(fixtures, 'track.srt');
    writeFileSync(subtitles, '1\n00:00:00,000 --> 00:00:00,300\n12.3456N\n');
    const source = join(fixtures, 'drone.mkv');
    execFileSync(ffmpeg, ['-v', 'error', '-i', clip('base.mp4'), '-i', subtitles, '-map', '0', '-map', '1', '-c:v', 'copy', '-c:s', 'srt', '-y', source]);
    const entry = await saveUploadedGalleryVideoFile(source);
    expect(stored(entry).includes('12.3456')).toBe(false);
    expect(videos()).toEqual([entry.filename]);
  });

  it('refuses a located clip it cannot strip and leaves nothing behind', async () => {
    const source = located();
    state.noFfmpeg = true;
    await expect(saveUploadedGalleryVideoFile(source)).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });
    expect(videos()).toEqual([]);
    expect(state.history).toEqual([]);
  });

  it('strips when the location cannot be read, and records it when that is impossible too', async () => {
    const source = located();
    state.noFfprobe = true;
    const stripped = await saveUploadedGalleryVideoFile(source);
    expect(stored(stripped).includes('12.3456')).toBe(false);
    state.noFfmpeg = true;
    const unchecked = await saveUploadedGalleryVideoFile(source);
    expect(stored(unchecked).equals(readFileSync(source))).toBe(true);
    expect(unchecked.importWarnings).toContainEqual(expect.stringContaining('Location data could not be checked'));
  });
});
