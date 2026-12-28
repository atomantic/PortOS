import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { mkdir, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const state = vi.hoisted(() => ({ root: '', history: [] }));
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  state.root = await mkdtemp(join(tmpdir(), 'poster-test-'));
  return { ...actual, PATHS: { ...actual.PATHS, videos: state.root, videoThumbnails: join(state.root, 'thumbs') } };
});
vi.mock('./history.js', async () => {
  const { createFileWriteQueue } = await import('../../lib/fileWriteQueue.js');
  const queue = createFileWriteQueue();
  return { getHistoryItem: async id => state.history.find(item => item.id === id),
    mutateVideoHistory: mutate => queue(async () => { state.history = await mutate(structuredClone(state.history)); }) };
});
import { updateVideoPoster, createSharingCopy } from './poster.js';
import { mutateVideoHistory } from './history.js';
import * as ffmpegModule from '../../lib/ffmpeg.js';
import * as sharedCopiesModule from '../../lib/sharing/sharedCopies.js';
import { isClientDisconnect } from '../../lib/requestAbort.js';
import { findFfmpeg, findFfprobe, probeFrameCount, probeMediaTags, probeVideoDuration } from '../../lib/ffmpeg.js';
const exec = promisify(execFile);
let ffmpeg;
beforeAll(async () => {
  await mkdir(join(state.root, 'thumbs'));
  ffmpeg = await findFfmpeg();
  if (!ffmpeg || !await findFfprobe()) { ffmpeg = null; return; }
  await exec(ffmpeg, ['-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10:d=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=15', '-c:v', 'libx264', '-c:a', 'aac', '-metadata', 'location=+12.3456-045.6789/', '-y', join(state.root, 'example.mp4')]);
  state.history = [{ id: 'example', filename: 'example.mp4', prompt: 'Example clip' }];
}, 30000);
afterAll(async () => { await rm(state.root, { recursive: true, force: true }); });
it('persists a playhead poster, exports only a changed first frame with identical timing and audio, and resets', async context => {
  if (!ffmpeg) context.skip();
  const source = join(state.root, 'example.mp4');
  const original = await readFile(source);
  const updated = await updateVideoPoster('example', 12.4);
  expect(state.history[0]).toMatchObject({ posterSec: 12.4, thumbnail: updated.thumbnail, prompt: 'Example clip' });
  const copy = await createSharingCopy('example');
  try {
    expect(await probeMediaTags(source)).toHaveProperty('location');
    expect(await probeMediaTags(copy.path)).not.toHaveProperty('location');
    expect(await probeFrameCount(copy.path)).toBe(await probeFrameCount(source));
    expect(await probeVideoDuration(copy.path)).toBe(await probeVideoDuration(source));
    const decode = async (path, args) => (await exec(ffmpeg, ['-v', 'error', '-i', path, ...args, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 })).stdout;
    const poster = await decode(join(state.root, 'thumbs', updated.thumbnail), ['-frames:v', '1']);
    const first = await decode(copy.path, ['-frames:v', '1']);
    const mae = (a,b) => a.reduce((sum,value,i) => sum + Math.abs(value-b[i]), 0) / a.length;
    expect(first.length).toBe(poster.length);
    expect(mae(first, poster)).toBeLessThan(8);
    const tail = ['-vf', 'select=gte(n\\,1)', '-fps_mode', 'passthrough'];
    expect(mae(await decode(copy.path, tail), await decode(source, tail))).toBeLessThan(8);
    const audio = async path => (await exec(ffmpeg, ['-v', 'error', '-i', path, '-map', '0:a:0', '-c:a', 'copy', '-f', 'adts', '-'], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 })).stdout;
    // Buffer#equals, not toEqual: Vitest's deep equality walks a media buffer byte by byte (#10643).
    expect((await audio(copy.path)).equals(await audio(source))).toBe(true);
    expect((await readFile(source)).equals(original)).toBe(true);
  } finally { await copy.cleanup(); }
  const clamped = await updateVideoPoster('example', 100);
  expect(clamped.posterSec).toBeCloseTo(14.9);
  const reset = await updateVideoPoster('example', null);
  expect(reset.posterSec).toBeNull();
  expect(state.history[0]).not.toHaveProperty('posterSec');
  expect(reset.thumbnail).not.toBe(updated.thumbnail);
}, 30000);
it('rejects missing and unsafe history entries without creating a download', async () => {
  await expect(updateVideoPoster('missing', 1)).rejects.toMatchObject({ status: 404 });
  state.history.push({ id: 'unsafe', filename: '../private.mp4', thumbnail: '../private.jpg' });
  await expect(createSharingCopy('unsafe')).rejects.toMatchObject({ status: 404 });
});

it('allows history writes during poster generation and removes a poster for a deleted row', async () => {
  const id = 'deleted-during-poster';
  await mutateVideoHistory(history => [...history, { id, filename: 'example.mp4' }]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let file;
  const generate = vi.spyOn(ffmpegModule, 'generateThumbnail').mockImplementationOnce(async (_source, posterId) => {
    file = join(state.root, 'thumbs', `${posterId}.jpg`);
    await writeFile(file, 'synthetic poster');
    entered.resolve();
    await release.promise;
    return file;
  });
  const poster = expect(updateVideoPoster(id, null)).rejects.toMatchObject({ status: 404 });
  let writer;
  try {
    await entered.promise;
    let written = false;
    writer = mutateVideoHistory(history => [...history.filter(row => row.id !== id), { id: 'other', filename: 'other.mp4' }])
      .then(() => { written = true; });
    await vi.waitFor(() => expect(written).toBe(true));
    expect(await readFile(file, 'utf8')).toBe('synthetic poster');
  } finally {
    release.resolve();
    try { await Promise.all([poster, writer]); } finally { generate.mockRestore(); }
  }
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(state.history).toContainEqual({ id: 'other', filename: 'other.mp4' });
});

it('rejects with AbortError and removes temp dir when createSharingCopy is aborted mid-encode', async () => {
  const id = 'abort-sharing-copy';
  const sourceFile = join(state.root, 'abort-source.mp4');
  const thumbFile = join(state.root, 'thumbs', 'abort-thumb.jpg');
  await writeFile(sourceFile, 'video');
  await writeFile(thumbFile, 'thumb');
  await mutateVideoHistory(history => [...history, { id, filename: 'abort-source.mp4', thumbnail: 'abort-thumb.jpg' }]);

  const controller = new AbortController();
  let createdDir;
  const origCreateDir = sharedCopiesModule.createSharedCopyDir;
  const createDirSpy = vi.spyOn(sharedCopiesModule, 'createSharedCopyDir').mockImplementationOnce(async () => {
    createdDir = await origCreateDir();
    return createdDir;
  });
  const findSpy = vi.spyOn(ffmpegModule, 'findFfmpeg').mockResolvedValueOnce('/usr/bin/ffmpeg');
  const runSpy = vi.spyOn(ffmpegModule, 'runFfmpegProcess').mockImplementationOnce(async () => {
    controller.abort();
    return { ok: false, reason: 'cancelled (SIGTERM)' };
  });

  try {
    const err = await createSharingCopy(id, { signal: controller.signal }).catch(e => e);
    expect(err.name).toBe('AbortError');
    expect(isClientDisconnect(err, { destroyed: true, writableFinished: false, errored: null })).toBe(true);
    await expect(stat(createdDir)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    createDirSpy.mockRestore();
    findSpy.mockRestore();
    runSpy.mockRestore();
  }
});

it('still throws 422 on non-aborted encode failure and cleans up temp dir', async () => {
  const id = 'fail-sharing-copy';
  const sourceFile = join(state.root, 'fail-source.mp4');
  const thumbFile = join(state.root, 'thumbs', 'fail-thumb.jpg');
  await writeFile(sourceFile, 'video');
  await writeFile(thumbFile, 'thumb');
  await mutateVideoHistory(history => [...history, { id, filename: 'fail-source.mp4', thumbnail: 'fail-thumb.jpg' }]);

  let createdDir;
  const origCreateDir = sharedCopiesModule.createSharedCopyDir;
  const createDirSpy = vi.spyOn(sharedCopiesModule, 'createSharedCopyDir').mockImplementationOnce(async () => {
    createdDir = await origCreateDir();
    return createdDir;
  });
  const findSpy = vi.spyOn(ffmpegModule, 'findFfmpeg').mockResolvedValueOnce('/usr/bin/ffmpeg');
  const runSpy = vi.spyOn(ffmpegModule, 'runFfmpegProcess').mockResolvedValueOnce({ ok: false, reason: 'ffmpeg exit 1' });

  try {
    const err = await createSharingCopy(id, { signal: new AbortController().signal }).catch(e => e);
    expect(err).toMatchObject({ status: 422, message: 'Could not prepare sharing download' });
    await expect(stat(createdDir)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    createDirSpy.mockRestore();
    findSpy.mockRestore();
    runSpy.mockRestore();
  }
});
