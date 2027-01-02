/**
 * Continuing shots against a real ffmpeg: the handoff frame is the last frame
 * the cut shows of the previous shot's clip, and it becomes this shot's start
 * frame (optionally moving the planned still to the end frame).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'mv-continue-shot-'));
const mocks = vi.hoisted(() => ({ project: null, started: [] }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, videos: join(ROOT, 'videos'), images: join(ROOT, 'images') } };
});
// The gallery resolver reads PATHS from paths.js.
vi.mock('../../lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, videos: join(ROOT, 'videos'), images: join(ROOT, 'images') } };
});
vi.mock('../instanceIdentity.js',() => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'local-inst' }));
vi.mock('../videoGen/history.js', () => ({ getHistoryItem: vi.fn(async (id) => (['clip-a', 'clip-30'].includes(id) ? { id, filename: `${id}.mp4` } : null)) }));
vi.mock('./projects/projects.js', () => ({
  getProject: vi.fn(async () => mocks.project),
}));
// Spied, not replaced: the mirror cases read the arguments ffmpeg was really run with.
vi.mock('../../lib/ffmpeg.js', { spy: true });
vi.mock('./projects/projectBoardEdits.js', () => ({
  // The take and selection writes (one edit-result write) are covered in routes/musicVideoEditResult.test.js.
  useSceneHandoffFrame: vi.fn(async (_id, sceneId, input) => { mocks.started.push(input); return { scene: { sceneId }, edit: { sceneIds: [sceneId] } }; }),
}));

const { findFfmpeg, runFfmpegProcess, probeVideoStreamInfo } = await import('../../lib/ffmpeg.js');
const { continueFromPreviousShot, endFromNextShot } = await import('./continueShot.js');
const ffmpeg = await findFfmpeg();

describe.skipIf(!ffmpeg)('shot frame handoffs', () => {
  beforeAll(async () => {
    mkdirSync(join(ROOT, 'videos'), { recursive: true });
    // A 3 s clip under a 1 s shot.
    const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3', '-pix_fmt', 'yuv420p', join(ROOT, 'videos', 'clip-a.mp4')] });
    expect(made.ok).toBe(true);
    const thirty = await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=1', '-pix_fmt', 'yuv420p', join(ROOT, 'videos', 'clip-30.mp4')] });
    expect(thirty.ok).toBe(true);
  });
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  it('extracts the frame at the previous shot\'s out-point and keeps the planned still as the end frame', async () => {
    mocks.project = { id: 'mv-1', scenes: [
      { sceneId: 'a', startSec: 0, endSec: 1, loop: false, videoHistoryId: 'clip-a' },
      { sceneId: 'b', startSec: 1, endSec: 3, referenceImageId: 'planned.png' },
    ] };
    const { frame } = await continueFromPreviousShot('mv-1', 'b', { keepStillAsEnd: true });
    expect(frame).toEqual({ imageId: 'handoff-clip-a-958.png', atSec: 0.958, fromSceneId: 'a' });
    expect(existsSync(join(ROOT, 'images', frame.imageId))).toBe(true);
    expect((await probeVideoStreamInfo(join(ROOT, 'images', frame.imageId))).width).toBe(320);
    expect(mocks.started).toEqual([{ imageId: 'handoff-clip-a-958.png', kind: 'image', keepStillAsEnd: true, prompt: 'Out-frame of the previous shot at 0.958s of its clip' }]);
  });

  // Uniquely catches a handoff frame with no owner: its delete would send peers no realtime frame.
  it('names this machine as the handoff frame\'s origin and refreshes the stamp when the frame is re-extracted', async () => {
    mocks.project = { id: 'mv-1', scenes: [
      { sceneId: 'a', startSec: 0, endSec: 1, loop: false, videoHistoryId: 'clip-a' },
      { sceneId: 'b', startSec: 1, endSec: 3 },
    ] };
    const sidecar = join(ROOT, 'images', 'handoff-clip-a-958.metadata.json');
    await continueFromPreviousShot('mv-1', 'b');
    const first = JSON.parse(readFileSync(sidecar, 'utf8'));
    expect(first.originInstanceId).toBe('local-inst');
    expect(first.handoffFrom).toEqual({ clip: 'clip-a.mp4', atSec: 0.958 });
    expect(Number.isFinite(Date.parse(first.createdAt))).toBe(true);
    // Same name, kept frame: the sidecar is left as it is.
    await continueFromPreviousShot('mv-1', 'b');
    expect(JSON.parse(readFileSync(sidecar, 'utf8'))).toEqual(first);
    // Deleted and extracted again under the same name: a stale sidecar is replaced with a newer stamp.
    unlinkSync(join(ROOT, 'images', 'handoff-clip-a-958.png'));
    writeFileSync(sidecar, JSON.stringify({ originInstanceId: 'old', createdAt: '2000-01-01T00:00:00.000Z' }));
    await continueFromPreviousShot('mv-1', 'b');
    const again = JSON.parse(readFileSync(sidecar, 'utf8'));
    expect(again.originInstanceId).toBe('local-inst');
    expect(Date.parse(again.createdAt)).toBeGreaterThan(Date.parse(first.createdAt) - 1);
  });

  // Uniquely catches a still shot handing over the stale clip it kept, which the cut never shows.
  it('starts from a still shot\'s end frame, never its stale clip', async () => {
    mocks.started.length = 0;
    mocks.project = { id: 'mv-1', composition: { mode: 'composed' }, scenes: [
      { sceneId: 'a', startSec: 0, endSec: 1, visualLayer: 'still', imageEffect: 'end-glitch', referenceImageId: 'still.png', endImageId: 'end.png', videoHistoryId: 'clip-a' },
      { sceneId: 'b', startSec: 1, endSec: 3 },
    ] };
    const { frame } = await continueFromPreviousShot('mv-1', 'b');
    expect(frame).toEqual({ imageId: 'end.png', atSec: null, fromSceneId: 'a' });
    expect(mocks.started.map((input) => input.imageId)).toEqual(['end.png']);
  });

  it('continues from the last displayed photo in a repeating still sequence', async () => {
    mocks.started.length = 0;
    mocks.project = { id: 'mv-1', composition: { mode: 'composed' }, scenes: [
      { sceneId: 'a', startSec: 0, endSec: 1, visualLayer: 'still', referenceImageId: 'unused.png',
        photoSequence: { imageIds: ['one.png', 'two.png', 'three.png', 'four.png', 'five.png'], intervalFrames: 6 } },
      { sceneId: 'b', startSec: 1, endSec: 3 },
    ] };
    const { frame } = await continueFromPreviousShot('mv-1', 'b');
    expect(frame).toEqual({ imageId: 'four.png', atSec: null, fromSceneId: 'a' });
    expect(mocks.started.map((input) => input.imageId)).toEqual(['four.png']);
  });

  it.each([
    { offsetFrames: 12, expected: 0.5 },
    { offsetFrames: 12, reverse: true, expected: 2.458 },
    { sourceTake: { sceneId: 'a', offsetSec: 0.75 }, videoHistoryId: null, expected: 0.75 },
  ])('extracts the first on-screen frame from the next shot ($expected seconds)', async ({ expected, ...timing }) => {
    mocks.started.length = 0;
    mocks.project = { id: 'mv-1', scenes: [
      { sceneId: 'b', startSec: 1, endSec: 2, videoHistoryId: 'clip-a', ...timing },
      { sceneId: 'a', startSec: 0, endSec: 1, videoHistoryId: 'clip-a' },
    ] };
    const { frame } = await endFromNextShot('mv-1', 'a');
    expect(frame).toMatchObject({ atSec: expected, fromSceneId: 'b' });
    expect(existsSync(join(ROOT, 'images', frame.imageId))).toBe(true);
    expect(mocks.started).toEqual([expect.objectContaining({ imageId: frame.imageId, kind: 'endImage', keepStillAsEnd: false })]);
  });

  describe.each([
    ['continue', continueFromPreviousShot, 'b', 'a', 'handoff-clip-a-958'],
    ['end frame', endFromNextShot, 'a', 'b', 'handoff-clip-a-0'],
  ])('%s with a mirrored shot', (_label, join_, target, neighbour, name) => {
    it.each([
      ['only the neighbor', [neighbour], true],
      ['only this shot', [target], true],
      ['both', [neighbour, target], false],
      ['neither', [], false],
    ])('flips the frame only when one of the two is mirrored (%s)', async (_which, mirrored, flipped) => {
      mocks.project = { id: 'mv-1', scenes: [
        { sceneId: 'a', startSec: 0, endSec: 1, loop: false, videoHistoryId: 'clip-a' },
        { sceneId: 'b', startSec: 1, endSec: 2, videoHistoryId: 'clip-a' },
      ].map((scene) => ({ ...scene, mirror: mirrored.includes(scene.sceneId) })) };
      const expected = `${name}${flipped ? '-flip' : ''}.png`;
      rmSync(join(ROOT, 'images', expected), { force: true });
      vi.mocked(runFfmpegProcess).mockClear();
      const { frame } = await join_('mv-1', target);
      expect(frame.imageId).toBe(expected);
      expect(vi.mocked(runFfmpegProcess).mock.calls.at(-1)[0].args.includes('hflip')).toBe(flipped);
    });
  });

  it('hands over a flipped copy of a mirrored still, leaving the still as it was', async () => {
    const still = join(ROOT, 'images', 'facing.png');
    await runFfmpegProcess({ bin: ffmpeg, args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1:duration=1', '-frames:v', '1', still] });
    const original = readFileSync(still);
    mocks.started.length = 0;
    mocks.project = { id: 'mv-1', composition: { mode: 'composed' }, scenes: [
      { sceneId: 'a', startSec: 0, endSec: 1, visualLayer: 'still', referenceImageId: 'facing.png', mirror: true },
      { sceneId: 'b', startSec: 1, endSec: 3 },
    ] };
    const { frame } = await continueFromPreviousShot('mv-1', 'b');
    expect(frame.imageId).toBe('handoff-facing-png-0-flip.png');
    expect(mocks.started.map((input) => input.imageId)).toEqual([frame.imageId]);
    expect(existsSync(join(ROOT, 'images', frame.imageId))).toBe(true);
    expect(readFileSync(still)).toEqual(original);
  });

  it('refuses the first shot and a previous shot without a clip', async () => {
    mocks.project = { id: 'mv-1', scenes: [{ sceneId: 'a', startSec: 0, endSec: 1 }, { sceneId: 'b', startSec: 1, endSec: 2 }] };
    await expect(continueFromPreviousShot('mv-1', 'a')).rejects.toMatchObject({ code: 'MUSIC_VIDEO_NO_PREVIOUS_SHOT' });
    await expect(continueFromPreviousShot('mv-1', 'b')).rejects.toMatchObject({ code: 'MUSIC_VIDEO_PREVIOUS_CLIP_MISSING' });
  });

  it('uses the composed render frame rate when continuing a photo sequence', async () => {
    mocks.started.length = 0;
    mocks.project = { id: 'mv-1', composition: { mode: 'composed' }, scenes: [
      { sceneId: 'lead', order: 0, startSec: 0, endSec: 0.5, videoHistoryId: 'clip-30' },
      { sceneId: 'photos', order: 1, startSec: 0.5, endSec: 1.5, visualLayer: 'still',
        photoSequence: { imageIds: ['one.png', 'two.png', 'three.png', 'four.png', 'five.png'], intervalFrames: 6 } },
      { sceneId: 'next', order: 2, startSec: 1.5, endSec: 3 },
    ] };
    const { frame } = await continueFromPreviousShot('mv-1', 'next');
    expect(frame).toEqual({ imageId: 'five.png', atSec: null, fromSceneId: 'photos' });
  });
});
