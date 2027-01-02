/**
 * Per-shot render segments, against real ffmpeg on tiny generated clips: the
 * stitched segments are the picture the whole-film graph draws (cut effects
 * and glitches that cross a cut included), a tweak to one shot re-renders only
 * the segments it reaches, and a film look change keeps every base segment.
 */
import { describe, it, expect, vi, afterAll, afterEach, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-shot-segments-test-');
vi.mock('../../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));

const fixture = { clips: [], audioPath: null, coldOpen: null, soundBed: null };
vi.mock('./renderPlan.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    planMusicVideoRender: vi.fn(async () => ({
      ffmpeg: 'ffmpeg', audioPath: fixture.audioPath, composed: true, clips: fixture.clips.map((c) => ({ ...c })),
      audioDurationSec: 3, soundBed: fixture.soundBed, aspect: null, coldOpen: fixture.coldOpen,
    })),
  };
});

// The look pass draws in a browser; here it keeps the base picture, which is
// enough to follow which look file each segment lands in.
vi.mock('../filmLookFinish.js', () => ({ applyFilmLookFinish: vi.fn(async () => true) }));
vi.mock('../projects/projects.js', async original => {
  const store = await original();
  return { ...store, getProject: vi.fn(async id => id === fixture.project?.id ? fixture.project : store.getProject(id)) };
});

const { planShotSegments, shotSegmentDir, rememberSegmentOwners } = await import('./shotSegmentPlan.js');
const { renderMissingSegments, renderSegment, segmentConcurrency, stitchSegments, segmentRendering } = await import('./shotSegmentRender.js');
const { pruneSegments, cleanupShotSegments, getSegmentCleanup, cleanupAfterShot } = await import('./shotSegmentCleanup.js');
const { listFilmLooks, deleteFilmLook } = await import('./shotFilmLooks.js');
const { buildRenderPreview } = await import('./shotRenderPreview.js');
const { getShotRenderStatus, startShotRender, cancelShotRender } = await import('./shotRenderJobs.js');
const { assertSegmentCleanupIdle } = await import('./shotSegmentActivity.js');
const { buildMusicVideoFfmpegArgs } = await import('./renderFfmpegArgs.js');
const { projectRenders } = await import('./renderActivityState.js');
const { assertRenderCleanupIdle } = await import('./renderCleanupActivity.js');
const { musicVideoEvents } = await import('../events.js');
const { applyFilmLookFinish } = await import('../filmLookFinish.js');
const { planMusicVideoRender } = await import('./renderPlan.js');
const { removeProjectSegments, sweepPartialSegments } = await import('./shotSegmentPaths.js');
const { createProject, updateProject } = await import('../projects/projects.js');

afterAll(cleanupTempDataRoots);
// A test that makes the look pass fail leaves it passing again for the next one.
afterEach(() => { applyFilmLookFinish.mockReset(); applyFilmLookFinish.mockResolvedValue(true); });

// Runs against the installed ffmpeg; skipped where none is on PATH.
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const run = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
const probe = (path, entries) => execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', entries, '-of', 'default=nw=1:nk=1', path]).toString().trim().split(/\r?\n/);

const project = (over = {}) => ({
  id: 'mv-segments-test', name: 'Example', composition: { mode: 'composed' },
  scenes: [{ sceneId: 'a', order: 0 }, { sceneId: 'b', order: 1 }, { sceneId: 'c', order: 2 }],
  ...over,
});
const footage = (sceneId, path, over = {}) => ({
  sceneId, videoPath: path, width: 320, height: 180, fps: 24, duration: 1, sourceSec: 2, inSec: 0, outSec: 1, loop: false, frameFit: 'fill', ...over,
});

let media;
beforeAll(() => {
  if (!hasFfmpeg) return;
  media = join(ROOT(), 'fixture');
  mkdirSync(media, { recursive: true });
  for (const [name, src] of [['a', 'testsrc2'], ['b', 'smptebars'], ['c', 'rgbtestsrc']]) {
    run(['-f', 'lavfi', '-i', `${src}=s=320x180:r=24`, '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(media, `${name}.mp4`)]);
  }
  fixture.audioPath = join(media, 'song.wav');
  run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-y', fixture.audioPath]);
  fixture.clips = [
    // A dissolves into B (B's footage is read over A's end) with a glitch on the cut.
    footage('a', join(media, 'a.mp4'), { cutEffect: { enabled: true, style: 'dissolve', overlapSec: 0.5 }, transitionOut: 'vhs-glitch' }),
    footage('b', join(media, 'b.mp4')),
    footage('c', join(media, 'c.mp4')),
  ];
});

describe('segmentConcurrency', () => {
  const GB = 1024 ** 3;
  it('renders at most four shots at once, fewer on a small machine', () => {
    expect(segmentConcurrency({ cores: 18, memoryBytes: 128 * GB, override: undefined })).toBe(4);
    expect(segmentConcurrency({ cores: 4, memoryBytes: 128 * GB, override: undefined })).toBe(2);
    expect(segmentConcurrency({ cores: 18, memoryBytes: 4 * GB, override: undefined })).toBe(1);
  });
  it('takes a positive override, capped at 32, and ignores anything else', () => {
    expect(segmentConcurrency({ cores: 18, memoryBytes: 128 * GB, override: '6' })).toBe(6);
    expect(segmentConcurrency({ cores: 18, memoryBytes: 128 * GB, override: '99' })).toBe(32);
    expect(segmentConcurrency({ cores: 18, memoryBytes: 128 * GB, override: '0' })).toBe(4);
    expect(segmentConcurrency({ cores: 18, memoryBytes: 128 * GB, override: 'many' })).toBe(4);
  });
});

describe.skipIf(!hasFfmpeg)('shot segments', () => {
  it('stitch to the picture the whole-film graph draws, with the song under it', async () => {
    const plan = await planShotSegments(project());
    expect(plan.segments.map((s) => [s.sceneId, s.frames])).toEqual([['a', 24], ['b', 24], ['c', 24]]);
    // Each shot a final render finishes is announced, so an open shot card can play it mid-render.
    const announced = [];
    const onShot = (event) => announced.push(`${event.projectId}:${event.sceneId}:${event.state}`);
    musicVideoEvents.on('shot-render', onShot);
    expect(await renderMissingSegments(plan, { concurrency: 2 })).toBe(0);
    musicVideoEvents.off('shot-render', onShot);
    expect(announced.sort()).toEqual(['a', 'b', 'c'].map((id) => `mv-segments-test:${id}:rendered`));
    const out = join(ROOT(), 'stitched.mp4');
    await stitchSegments(plan, out);
    expect(probe(out, 'stream=codec_type').sort()).toEqual(['audio', 'video']);
    expect(probe(out, 'stream=nb_read_frames')).toContain('72');

    // The whole film through the one-graph path, then compared frame by frame.
    const whole = join(ROOT(), 'whole.mp4');
    const { args } = buildMusicVideoFfmpegArgs(fixture.clips, fixture.audioPath, whole, { audioDurationSec: 3 });
    // Encoded at the segments' preset, and both sides given the segments' BT.709
    // tags: ffmpeg 7 converts between differently tagged inputs before
    // comparing, which scores matching pixels around 27 dB.
    run(args.filter((a, i) => a !== '-progress' && args[i - 1] !== '-progress').map((a, i, all) => (all[i - 1] === '-preset' ? 'medium' : a)));
    const tags = 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';
    const lavfi = `[0:v]${tags}[a];[1:v]${tags}[b];[a][b]psnr`;
    // psnr prints its summary on stderr; read it directly rather than through a
    // POSIX shell pipeline so the test also runs where no `sh` is on PATH.
    const report = spawnSync('ffmpeg', ['-hide_banner', '-i', out, '-i', whole, '-lavfi', lavfi, '-f', 'null', '-'], { encoding: 'utf8' });
    const average = /average:([0-9.inf]+)/.exec(`${report.stderr}`)?.[1];
    expect(average === 'inf' || Number(average) > 35).toBe(true);
  }, 60000);

  it("files an intercut piece under the shot whose span it plays in, with that shot's look", async () => {
    const saved = fixture.clips;
    // C's span plays a piece of B's spare footage in its middle (an intercut partner).
    fixture.clips = [saved[0], saved[1], { ...saved[2], outSec: 0.5, duration: 0.5 },
      { ...saved[1], inSec: 1, outSec: 1.25, duration: 0.25, intercutOf: 'c' }, { ...saved[2], inSec: 0.75, outSec: 1, duration: 0.25 }];
    const pinned = { preset: 'polaroid', grain: 0.2 };
    const scenes = project().scenes.map((s) => (s.sceneId === 'c' ? { ...s, filmLook: pinned } : s));
    const plan = await planShotSegments(project({ scenes })).finally(() => { fixture.clips = saved; });
    expect(plan.segments.map((s) => s.sceneId)).toEqual(['a', 'b', 'c', 'c', 'c']);
    expect(plan.segments[3].look).toMatchObject({ preset: 'polaroid' });
  }, 60000);

  it('re-renders only the segments a shot tweak reaches, and keeps bases through a look change', async () => {
    const before = await planShotSegments(project());
    // B played faster: B changes, and so does A, which shows B's footage in its dissolve.
    fixture.clips[1] = { ...fixture.clips[1], rate: 1.5 };
    const tweaked = await planShotSegments(project());
    expect(tweaked.segments.map((s, i) => s.baseKey === before.segments[i].baseKey)).toEqual([false, false, true]);
    expect(tweaked.segments.map((s) => existsSync(s.path))).toEqual([false, false, true]);

    // Mirroring the last shot flips only its own picture: the shots before it keep their cached segments.
    fixture.clips[2] = { ...fixture.clips[2], mirror: true };
    const mirrored = await planShotSegments(project());
    expect(mirrored.segments.map((s, i) => s.baseKey === tweaked.segments[i].baseKey)).toEqual([true, true, false]);
    delete fixture.clips[2].mirror;

    const look = { preset: 'vhs', grain: 0.3 };
    const looked = await planShotSegments(project({ filmLook: look }));
    expect(looked.segments.map((s, i) => s.baseKey === tweaked.segments[i].baseKey)).toEqual([true, true, true]);
    expect(looked.segments.every((s) => s.lookKey && s.path !== s.basePath)).toBe(true);

    // A shot with its own look keeps it when the video's look changes.
    const pinned = { preset: 'polaroid', grain: 0.2 };
    const scenes = project().scenes.map((s) => (s.sceneId === 'c' ? { ...s, filmLook: pinned } : s));
    const a = await planShotSegments(project({ scenes, filmLook: look }));
    const b = await planShotSegments(project({ scenes, filmLook: { preset: 'super8' } }));
    expect(a.segments[2].path).toBe(b.segments[2].path);
    expect(a.segments[0].path).not.toBe(b.segments[0].path);
    // A shot set to a clean look skips the look pass under a looked video.
    const clean = await planShotSegments(project({ scenes: scenes.map((s) => (s.sceneId === 'c' ? { ...s, filmLook: { preset: 'none' } } : s)), filmLook: look }));
    expect(clean.segments[2].path).toBe(clean.segments[2].basePath);
  }, 60000);

  it('renders a shot again after its clip file was replaced under the same name', async () => {
    const saved = fixture.clips;
    const path = join(media, 'replaced.mp4');
    writeFileSync(path, 'first upload');
    fixture.clips = [saved[0], saved[1], { ...saved[2], videoPath: path }];
    try {
      const before = await planShotSegments(project());
      writeFileSync(path, 'a second upload');
      const after = await planShotSegments(project());
      expect(after.segments.map((s, i) => s.path === before.segments[i].path)).toEqual([true, true, false]);
    } finally { fixture.clips = saved; }
  });

  // Protects both stage placement and selective invalidation through the public plan/render boundary.
  it('draws steady cards only in overlapping song look stages, or after a frame hold', async () => {
    const titleCard = { title: 'Song', style: 'mtv', startSec: 0, endSec: 0.75 };
    const input = project({ id: 'steady-title-segments', filmLook: { preset: 'vhs', grain: 0.4 }, titleCard });
    const original = await planShotSegments(input);
    const changed = await planShotSegments({ ...input, titleCard: { ...titleCard, title: 'Edited' } });
    expect(changed.segments.map(s => s.baseKey)).toEqual(original.segments.map(s => s.baseKey));
    expect(changed.segments[0].lookKey).not.toBe(original.segments[0].lookKey);
    expect(changed.segments.slice(1).map(s => s.path)).toEqual(original.segments.slice(1).map(s => s.path));
    expect(original.segments.every(s => s.cues.every(cue => !cue.titleCard))).toBe(true);
    await renderMissingSegments(original, { concurrency: 1 });
    expect(applyFilmLookFinish.mock.calls.map(([o]) => [o.offsetSec, o.titleCard?.title])).toEqual([[0, 'Song'], [1, undefined], [2, undefined]]);
    expect(applyFilmLookFinish.mock.calls[0][0].titleCardUntilSec).toBe(3);

    const moving = await planShotSegments({ ...input, titleCard: { ...titleCard, steady: false } });
    expect(moving.segments[0].baseKey).not.toBe(original.segments[0].baseKey);
    expect(moving.segments[0].cues.some(cue => cue.titleCard)).toBe(true);
    expect(moving.segments.every(s => !s.titleCard)).toBe(true);
    const neutral = await planShotSegments({ ...input, scenes: input.scenes.map(s => ({ ...s, filmLook: { preset: 'none' } })) });
    expect(neutral.segments[0].cues.some(cue => cue.titleCard)).toBe(true);
    const held = await planShotSegments({ ...input, productionMedium: 'stepped' });
    expect(held.deferredTitleCard).toMatchObject({ title: 'Song' });
    expect(held.segments.every(s => !s.titleCard && s.cues.every(cue => !cue.titleCard))).toBe(true);
    const heldNeutral = await planShotSegments({ ...input, filmLook: null, productionMedium: 'stepped' });
    expect(heldNeutral.segments.every(s => s.cues.every(cue => !cue.titleCard))).toBe(true);

    fixture.coldOpen = { clips: [footage('c', join(media, 'c.mp4'))] };
    try {
      const bookended = await planShotSegments({ ...input, creditsOutro: { enabled: true, title: 'Credits' }, titleCard: { ...titleCard, endSec: 30 } });
      expect(bookended.segments[0].coldOpen).toBe(true);
      expect(bookended.segments[0].titleCard).toBeUndefined();
      expect(bookended.outro).toBeTruthy();
      expect(bookended.outro.titleCard).toBeUndefined();
    } finally { fixture.coldOpen = null; }
  }, 60000);

  it('keeps each film look to swap back to, plays what is rendered so far, and deletes a look', async () => {
    const lookA = { preset: 'vhs', grain: 0.3 };
    const lookB = { preset: 'super8', grain: 0.6 };
    fixture.project = project({ filmLook: lookA });
    const planA = await planShotSegments(fixture.project);
    await renderMissingSegments(planA, { concurrency: 2 });

    const whole = await buildRenderPreview(fixture.project.id);
    expect(whole).toMatchObject({ shots: 3, totalShots: 3, complete: true });
    expect(whole.durationSec).toBeCloseTo(3, 5);
    const wholePath = join(planA.dir, whole.name);
    expect(probe(wholePath, 'stream=codec_type').sort()).toEqual(['audio', 'video']);

    fixture.project = project({ filmLook: lookB });
    const planB = await planShotSegments(fixture.project);
    await renderMissingSegments(planB, { concurrency: 2 });
    await pruneSegments(planB);
    // The other look's files survive the prune: switching back only stitches.
    expect(planA.segments.every((s) => existsSync(s.path))).toBe(true);
    const listed = await listFilmLooks(fixture.project.id);
    expect(listed.total).toBe(3);
    expect(listed.looks.map((l) => [l.look.preset, l.current, l.rendered])).toEqual([['super8', true, 3], ['vhs', false, 3]]);

    // The final render reads these files.
    projectRenders.set(fixture.project.id, 'job-1');
    await expect(deleteFilmLook(fixture.project.id, listed.looks[1].id)).rejects.toMatchObject({ code: 'RENDER_IN_PROGRESS' });
    projectRenders.delete(fixture.project.id);
    expect(planA.segments.every((s) => existsSync(s.path))).toBe(true);
    // An unknown look is not the look in use.
    await deleteFilmLook(fixture.project.id, '0'.repeat(32));
    expect(planB.segments.every((s) => existsSync(s.path))).toBe(true);

    const left = await deleteFilmLook(fixture.project.id, listed.looks[1].id);
    expect(left.looks.map((l) => l.look.preset)).toEqual(['super8']);
    expect(planA.segments.some((s) => existsSync(s.path))).toBe(false);
    expect(planB.segments.every((s) => existsSync(s.path))).toBe(true);

    // A missing shot in the middle: the player stops before it.
    rmSync(planB.segments[1].path);
    const partial = await buildRenderPreview(fixture.project.id);
    expect(partial).toMatchObject({ shots: 1, totalShots: 3, complete: false });
    expect(partial.durationSec).toBeCloseTo(1, 5);
    // Only the newest preview is kept.
    expect(existsSync(wholePath)).toBe(false);
    expect(probe(join(planB.dir, partial.name), 'stream=nb_read_frames')).toContain('24');
  }, 60000);

  it('deletes the look in use from a cache made before looks were listed, and keeps a pinned shot\'s old look for comparison', async () => {
    fixture.project = project({ filmLook: { preset: 'polaroid', grain: 0.4 } });
    const plan = await planShotSegments(fixture.project);
    await renderMissingSegments(plan, { concurrency: 2 });
    rmSync(join(plan.dir, 'looks.json'));
    const listed = await listFilmLooks(fixture.project.id);
    const inUse = listed.looks.find((l) => l.current);
    expect(inUse.rendered).toBe(3);
    rmSync(join(plan.dir, 'looks.json'));
    const left = await deleteFilmLook(fixture.project.id, inUse.id);
    expect(plan.segments.some((s) => existsSync(s.path))).toBe(false);
    expect(left.looks.map((l) => l.rendered)).toEqual([0]);

    // Changing only a shot's film look keeps its previous effect for comparison.
    const pin = (grain) => project({ scenes: project().scenes.map((sc) => (sc.sceneId === 'c' ? { ...sc, filmLook: { preset: 'polaroid', grain } } : sc)) });
    const before = await planShotSegments(pin(0.2));
    await renderMissingSegments(before, { concurrency: 2 });
    const after = await planShotSegments(pin(0.5));
    await renderMissingSegments(after, { concurrency: 2 });
    await pruneSegments(after);
    expect(existsSync(before.segments[2].path)).toBe(true);
    expect(existsSync(after.segments[2].path)).toBe(true);
  }, 60000);

  it('keeps an older cached take selected after a final render snapshot', async () => {
    fixture.project = project({ id: 'mv-current-cache' });
    const originalClips = fixture.clips;
    try {
      const original = await planShotSegments(fixture.project);
      await renderMissingSegments(original, { concurrency: 2 });
      fixture.clips = originalClips.map(clip => clip.sceneId === 'c' ? { ...clip, inSec: 0.1, outSec: 1.1 } : clip);
      const rendered = await planShotSegments(fixture.project);
      await renderMissingSegments(rendered, { concurrency: 2 });
      // The director switches back to a previously cached take as finalization runs.
      fixture.clips = originalClips;
      await pruneSegments(rendered, { current: true });
      expect(existsSync(original.segments[2].path)).toBe(true);
      expect(existsSync(rendered.segments[2].path)).toBe(false);
    } finally { fixture.clips = originalClips; }
  });

  it('retires only a successfully replaced shot while another edited shot still needs its replacement', async () => {
    fixture.project = project({ id: 'mv-shot-replacement' });
    const originalClips = fixture.clips;
    const before = await planShotSegments(fixture.project);
    await renderMissingSegments(before, { concurrency: 2 });
    fixture.clips = originalClips.map(clip => ['a', 'b'].includes(clip.sceneId) ? { ...clip, inSec: 0.1, outSec: 1.1 } : clip);
    const after = await planShotSegments(fixture.project);
    let listener;
    const cleaned = new Promise(resolve => {
      listener = event => {
        if (event.projectId !== fixture.project.id) return;
        musicVideoEvents.off('render-cleanup', listener);
        resolve();
      };
      musicVideoEvents.on('render-cleanup', listener);
    });
    try {
      expect(await startShotRender(fixture.project.id, 'a')).toMatchObject({ state: 'rendering' });
      await cleaned;
      expect(existsSync(before.segments[0].path)).toBe(false);
      expect(existsSync(after.segments[0].path)).toBe(true);
      expect(existsSync(before.segments[1].path)).toBe(true);
      expect(existsSync(after.segments[1].path)).toBe(false);
      expect(existsSync(before.segments[2].path)).toBe(true);
    } finally {
      musicVideoEvents.off('render-cleanup', listener);
      fixture.clips = originalClips;
    }
  });

  it.each(['rendered', 'failed', 'canceled'])('drains successful replacements after the last overlapping shot is %s', async (outcome) => {
    const id = `mv-overlapping-${outcome}`;
    fixture.project = project({ id, filmLook: { preset: 'vhs', grain: 0.1 } });
    const originalClips = fixture.clips;
    const before = await planShotSegments(fixture.project);
    await renderMissingSegments(before, { concurrency: 2 });
    fixture.clips = originalClips.map(clip => ['a', 'b'].includes(clip.sceneId) ? { ...clip, inSec: 0.1, outSec: 1.1 } : clip);
    const after = await planShotSegments(fixture.project);
    const release = {};
    const started = {};
    const held = Object.fromEntries(['a', 'b'].map(scene => [scene, new Promise(resolve => { release[scene] = resolve; })]));
    const ready = ['a', 'b'].map(scene => new Promise(resolve => { started[scene] = resolve; }));
    applyFilmLookFinish.mockImplementation(async ({ label, signal }) => {
      const scene = ['a', 'b'].find(key => label.endsWith(`shot ${key}`));
      started[scene]();
      await held[scene];
      if (scene === 'b' && outcome === 'failed') throw new Error('Synthetic look failure');
      if (signal.aborted) throw Object.assign(new Error('Synthetic cancellation'), { code: 'CANCELED' });
      return true;
    });
    let onShot;
    let settleLast;
    const lastDone = new Promise(resolve => { settleLast = resolve; });
    const firstDone = new Promise(resolve => {
      onShot = event => {
        if (event.projectId !== id) return;
        if (event.sceneId === 'a' && event.state === 'rendered') resolve();
        if (event.sceneId === 'b' && ['rendered', 'failed', 'canceled'].includes(event.state)) settleLast(event.state);
      };
    });
    let onCleanup;
    const cleaned = new Promise(resolve => {
      onCleanup = event => { if (event.projectId === id) resolve(); };
    });
    musicVideoEvents.on('shot-render', onShot);
    musicVideoEvents.on('render-cleanup', onCleanup);
    try {
      await startShotRender(id, 'a');
      await startShotRender(id, 'b');
      await Promise.all(ready);
      release.a();
      await firstDone;
      expect(existsSync(before.segments[0].path)).toBe(true);
      if (outcome === 'canceled') expect(cancelShotRender(id, 'b')).toBe(true);
      release.b();
      expect(await lastDone).toBe(outcome);
      await cleaned;
      await vi.waitFor(() => { assertSegmentCleanupIdle(id); assertRenderCleanupIdle(id); });
      expect(existsSync(before.segments[0].path)).toBe(false);
      expect(existsSync(after.segments[0].path)).toBe(true);
      expect(existsSync(before.segments[1].path)).toBe(outcome !== 'rendered');
      expect(existsSync(after.segments[1].path)).toBe(outcome === 'rendered');
      const status = await getShotRenderStatus(id);
      expect(status).toMatchObject({
        ready: outcome === 'rendered' ? 3 : 2,
        total: 3,
        shots: [
          { sceneId: 'a', state: 'rendered', files: [basename(after.segments[0].path)] },
          { sceneId: 'b', state: outcome === 'canceled' ? 'stale' : outcome },
          { sceneId: 'c', state: 'rendered' },
        ],
      });
      if (outcome === 'failed') {
        // Retain the fixture's project record to observe the state after its cache is removed.
        await removeProjectSegments(id);
        expect(await getShotRenderStatus(id)).toMatchObject({
          ready: 0,
          shots: [{ state: 'stale' }, { state: 'stale', files: [] }, { state: 'stale' }],
        });
      }
    } finally {
      release.a(); release.b();
      await vi.waitFor(() => { assertSegmentCleanupIdle(id); assertRenderCleanupIdle(id); });
      musicVideoEvents.off('shot-render', onShot);
      musicVideoEvents.off('render-cleanup', onCleanup);
      fixture.clips = originalClips;
    }
  }, 60000);

  it('tries a shot whose film look failed again before failing the render', async () => {
    fixture.project = project({ id: 'mv-segments-retry-test', filmLook: { preset: 'vhs', grain: 0.7 } });
    const plan = await planShotSegments(fixture.project);
    applyFilmLookFinish.mockRejectedValueOnce(new Error('render seek timed out @ 0.021s'));
    await renderMissingSegments(plan, { concurrency: 1 });
    expect(plan.segments.every((s) => existsSync(s.path))).toBe(true);

    const again = await planShotSegments(project({ id: 'mv-segments-retry-test', filmLook: { preset: 'vhs', grain: 0.8 } }));
    // A shot that fails both times fails the render.
    applyFilmLookFinish.mockClear().mockRejectedValue(new Error('stalled'));
    await expect(renderMissingSegments(again, { concurrency: 1 })).rejects.toThrow(/stalled/);
    expect(applyFilmLookFinish).toHaveBeenCalledTimes(4);
  }, 60000);

  describe('film look failures across workers', () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
    const tick = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    const shotOf = (opts) => opts.label.replace('Music-video film look shot ', '');
    // A look pass that never finishes by itself: it ends when its signal aborts.
    const hangUntilAborted = (opts, onAbort) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => { onAbort?.(); reject(new Error('aborted')); }, { once: true });
    });

    it('aborts the sibling shots in flight when one fails for good, and reports that failure', async () => {
      const plan = await planShotSegments(project({ id: 'mv-segments-failfast-test', filmLook: { preset: 'vhs', grain: 0.71 } }));
      const [a, b] = plan.segments;
      let aAborted = false;
      let aStarted;
      const aInFlight = new Promise((r) => { aStarted = r; });
      // b fails only once a's look pass is in flight, so the terminal failure
      // always has a running sibling to stop (a's ffmpeg base render can be slow).
      applyFilmLookFinish.mockClear().mockImplementation((opts) => {
        if (shotOf(opts) === a.sceneId.slice(0, 8)) {
          aStarted();
          return hangUntilAborted(opts, () => { aAborted = true; });
        }
        return aInFlight.then(() => { throw new Error('stalled'); });
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const outcome = renderMissingSegments(plan, { concurrency: 2, segments: [a, b] }).then(() => null, (err) => err);
      let err = null;
      // Bounded by wall time (Date.now is not faked): the real ffmpeg base render is slow on a loaded host.
      const deadline = Date.now() + 45000;
      while (!err && Date.now() < deadline) {
        await tick();
        await vi.advanceTimersByTimeAsync(1000);
        err = await Promise.race([outcome, tick().then(() => null)]);
      }
      expect(err?.message).toMatch(/stalled/);
      expect(err.name).not.toBe('AbortError');
      expect(aAborted).toBe(true);
      // The aborted sibling is not retried; the failing one got its two attempts.
      expect(applyFilmLookFinish.mock.calls.filter(([o]) => shotOf(o) === a.sceneId.slice(0, 8))).toHaveLength(1);
      expect(applyFilmLookFinish.mock.calls.filter(([o]) => shotOf(o) === b.sceneId.slice(0, 8))).toHaveLength(2);
    }, 60000);

    it('still reports a caller cancellation as a cancellation', async () => {
      const plan = await planShotSegments(project({ id: 'mv-segments-cancel-test', filmLook: { preset: 'vhs', grain: 0.72 } }));
      const caller = new AbortController();
      applyFilmLookFinish.mockClear().mockImplementation((opts) => hangUntilAborted(opts));
      const outcome = renderMissingSegments(plan, { concurrency: 2, signal: caller.signal, segments: plan.segments.slice(0, 2) });
      const settled = outcome.then(() => null, (e) => e);
      await vi.waitFor(() => expect(applyFilmLookFinish).toHaveBeenCalledTimes(2));
      caller.abort();
      const err = await settled;
      expect(err?.code).toBe('CANCELED');
    }, 60000);

    it('logs a handled retry to stdout and waits an abortable backoff when the shot is last in the queue', async () => {
      const plan = await planShotSegments(project({ id: 'mv-segments-backoff-test', filmLook: { preset: 'vhs', grain: 0.73 } }));
      const only = plan.segments.slice(0, 1);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let calls = 0;
      let secondStarted;
      const second = new Promise((r) => { secondStarted = r; });
      applyFilmLookFinish.mockClear().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) throw new Error('render seek timed out');
        secondStarted();
        return true;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const rendered = renderMissingSegments(plan, { concurrency: 1, segments: only });
      // Wait on wall time, not timers: vi.waitFor would advance the faked backoff timer.
      const retryLogged = () => log.mock.calls.some(([line]) => String(line).startsWith('🔁 '));
      const deadline = Date.now() + 45000;
      while (!retryLogged() && Date.now() < deadline) await tick();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🔁 .*render seek timed out; trying it again/));
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      await tick();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await second;
      await rendered;
      expect(calls).toBe(2);
    }, 60000);
  });

  it('retires a replaced look only after current shot success, retaining earlier settings and sources', async () => {
    const id = 'mv-retire-comparison-look';
    fixture.project = project({ id, filmLook: { preset: 'vhs', grain: 0.15 } });
    const before = await planShotSegments(fixture.project);
    await renderMissingSegments(before, { concurrency: 2 });
    fixture.project = project({ id, filmLook: { preset: 'super8', grain: 0.2 } });
    const after = await planShotSegments(fixture.project);
    await pruneSegments(before, { current: true });
    expect(existsSync(before.segments[0].path)).toBe(true);
    await renderSegment(after, after.segments[0]);
    await cleanupAfterShot(id, 'a');
    expect(existsSync(before.segments[0].path)).toBe(false);
    expect(existsSync(after.segments[0].path)).toBe(true);
    expect(existsSync(after.segments[0].basePath)).toBe(true);
    expect(existsSync(before.segments[1].path)).toBe(true);
    expect(existsSync(join(media, 'a.mp4'))).toBe(true);
    await renderMissingSegments(after, { concurrency: 2 });
    await pruneSegments(after, { current: true });
    const listed = await listFilmLooks(id);
    expect(listed.looks.map(l => [l.look.preset, l.rendered])).toEqual([['super8', 3], ['vhs', 0]]);
    expect(existsSync(before.segments[1].path)).toBe(false);
  }, 60000);

  it.each(['garbage', 'short', 'wrong-size', 'wrong-fps'])('holds previous valid cache for %s replacement', async kind => {
    const id = 'mv-invalid-replacement-' + kind;
    fixture.project = project({ id, filmLook: { preset: 'vhs', grain: 0.15 } });
    const before = await planShotSegments(fixture.project);
    await renderSegment(before, before.segments[0]);
    fixture.project = project({ id, filmLook: { preset: 'super8', grain: 0.2 } });
    const after = await planShotSegments(fixture.project);
    const replacement = after.segments[0].path;
    if (kind === 'garbage') writeFileSync(replacement, 'not a movie');
    else run(['-f', 'lavfi', '-i', 'testsrc2=s=' + (kind === 'wrong-size' ? '160x90' : after.width + 'x' + after.height) + ':r=' + (kind === 'wrong-fps' ? 12 : after.fps),
      '-frames:v', String(kind === 'short' ? 2 : after.segments[0].frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', replacement]);
    await cleanupAfterShot(id, 'a');
    expect(existsSync(before.segments[0].path)).toBe(true);
    rmSync(replacement);
    await renderSegment(after, after.segments[0]);
    await cleanupAfterShot(id, 'a');
    expect(existsSync(before.segments[0].path)).toBe(false);
  }, 60000);

  it('holds a shared earlier segment while another owner lacks a complete replacement', async () => {
    const id = 'mv-retire-shared-derivative';
    fixture.project = project({ id, filmLook: { preset: 'vhs', grain: 0.15 } });
    const before = await planShotSegments(fixture.project);
    await renderMissingSegments(before, { concurrency: 2 });
    const shared = before.segments[0];
    await rememberSegmentOwners(before, [{ ...shared, sceneId: 'b' }]);
    fixture.project = project({ id, filmLook: { preset: 'super8', grain: 0.2 } });
    const after = await planShotSegments(fixture.project);
    await renderSegment(after, after.segments[0]);
    writeFileSync(after.segments[1].path, '');
    await cleanupAfterShot(id, 'a');
    expect(existsSync(shared.path)).toBe(true);
    rmSync(after.segments[1].path);
    await renderMissingSegments(after, { concurrency: 2 });
    await pruneSegments(after, { current: true });
    expect(existsSync(shared.path)).toBe(false);
    expect(existsSync(after.segments[0].path)).toBe(true);
  }, 60000);

  it('lists a look rendered only shot by shot, and drops an un-pinned shot\'s old look', async () => {
    const id = 'mv-segments-shot-test';
    const lookA = { preset: 'vhs', grain: 0.1 };
    fixture.project = project({ id, filmLook: lookA });
    const planA = await planShotSegments(fixture.project);
    await renderSegment(planA, planA.segments[0]);
    fixture.project = project({ id, filmLook: { preset: 'super8', grain: 0.1 } });
    const planB = await planShotSegments(fixture.project);
    await renderSegment(planB, planB.segments[0]);
    const listed = await listFilmLooks(id);
    expect(listed.looks.map((l) => [l.look.preset, l.rendered])).toEqual([['super8', 1], ['vhs', 1]]);
    await pruneSegments(planB);
    expect(existsSync(planA.segments[0].path)).toBe(true);

    // A shot-pinned look also stays for comparison until explicitly purged.
    const pinnedScenes = project().scenes.map((sc) => (sc.sceneId === 'c' ? { ...sc, filmLook: { preset: 'polaroid', grain: 0.2 } } : sc));
    const pinned = await planShotSegments(project({ id, scenes: pinnedScenes, filmLook: fixture.project.filmLook }));
    await renderSegment(pinned, pinned.segments[2]);
    expect(pinned.segments[2].path).not.toBe(pinned.segments[2].basePath);
    const unpinned = await planShotSegments(fixture.project);
    await pruneSegments(unpinned);
    expect(existsSync(pinned.segments[2].path)).toBe(true);
    expect(existsSync(pinned.segments[2].basePath)).toBe(true);
    const inventory = await getSegmentCleanup(id);
    expect(inventory.unusedLooks.map(file => file.name)).toContain(basename(pinned.segments[2].path));
    await cleanupShotSegments(id, { unusedLooks: true });
    expect(existsSync(pinned.segments[2].path)).toBe(false);
    expect(existsSync(pinned.segments[2].basePath)).toBe(true);
    expect(existsSync(planB.segments[0].path)).toBe(true);
    expect(existsSync(planA.segments[0].path)).toBe(false);
  }, 60000);
});

describe.skipIf(!hasFfmpeg)('cold open before the song', () => {
  afterEach(() => { fixture.coldOpen = null; });
  // The clip's own sound (a 3 kHz tone) under the cold open, then the 440 Hz song.
  const level = (path, start, duration, extra = '') => {
    const report = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(start), '-t', String(duration), '-i', path,
      '-af', `${extra}volumedetect`, '-f', 'null', '-'], { encoding: 'utf8' });
    return Number(/mean_volume: (-?[0-9.]+) dB/.exec(report.stderr)?.[1] ?? -200);
  };

  it('leads the cut with its own shots and sound, then plays the song from its first note', async () => {
    const booth = join(media, 'booth.mp4');
    run(['-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24', '-f', 'lavfi', '-i', 'sine=frequency=3000',
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', booth]);
    fixture.coldOpen = { clips: [footage('booth', booth, { outSec: 1.5, duration: 1.5 })] };
    const cold = project({ id: 'mv-cold-open-test', scenes: [
      { sceneId: 'booth', order: 0, preMusic: { durationSec: 1.5, clipVolume: 1, layers: [{ effect: 'play-button', atSec: 1.2 }] } },
      { sceneId: 'a', order: 1 }, { sceneId: 'b', order: 2 }, { sceneId: 'c', order: 3 }] });
    const plan = await planShotSegments(cold);
    expect(plan.segments.map((s) => [s.sceneId, s.frames, !!s.coldOpen])).toEqual([['booth', 36, true], ['a', 24, false], ['b', 24, false], ['c', 24, false]]);
    // Song time is unchanged; the cold open sits before 0.
    expect([plan.segments[0].startSec, plan.segments[1].startSec, plan.songSec]).toEqual([-1.5, 0, 3]);
    await renderMissingSegments(plan, { concurrency: 2 });
    const out = join(ROOT(), 'cold-open.mp4');
    expect(await stitchSegments(plan, out)).toMatchObject({ durationSec: 4.5, songSec: 3, leadSec: 1.5 });
    expect(probe(out, 'stream=nb_read_frames')).toContain('108');
    // The clip's tone plays under the cold open, the song's after it.
    const high = 'highpass=f=1500,highpass=f=1500,highpass=f=1500,';
    const low = 'lowpass=f=900,lowpass=f=900,lowpass=f=900,';
    expect(level(out, 0.2, 0.8, high)).toBeGreaterThan(level(out, 0.2, 0.8, low) + 20);
    expect(level(out, 2, 2, low)).toBeGreaterThan(level(out, 2, 2, high) + 20);

    // A sound-only cold-open edit renames no segment but must remix the preview.
    fixture.project = cold;
    const before = await buildRenderPreview(cold.id);
    fixture.project = { ...cold, scenes: cold.scenes.map((sc) => (sc.preMusic ? { ...sc, preMusic: { ...sc.preMusic, clipVolume: 0.4 } } : sc)) };
    const quieter = await planShotSegments(fixture.project);
    expect(quieter.segments.map((sg) => sg.path)).toEqual(plan.segments.map((sg) => sg.path));
    expect((await buildRenderPreview(cold.id)).name).not.toBe(before.name);
  }, 60000);

  it('is silent when a shot has no sound chosen', async () => {
    fixture.coldOpen = { clips: [footage('c', join(media, 'c.mp4'))] };
    const cold = project({ id: 'mv-cold-open-silent', scenes: [
      { sceneId: 'c', order: 0, preMusic: { durationSec: 1 } }, { sceneId: 'a', order: 1 }, { sceneId: 'b', order: 2 }] });
    const plan = await planShotSegments(cold);
    await renderMissingSegments(plan, { concurrency: 2 });
    const out = join(ROOT(), 'cold-open-silent.mp4');
    await stitchSegments(plan, out);
    expect(level(out, 0, 0.9)).toBeLessThan(-80);
    expect(level(out, 1.2, 1)).toBeGreaterThan(-40);
  }, 60000);
});

describe.skipIf(!hasFfmpeg)('sound mix of a finished film', () => {
  // One pure tone per source. The tones sit far apart and none is a harmonic of another, so a
  // band measures only its own source: the song, the sound bed, a timeline audio layer, a shot's sound.
  const TONES = { song: 440, bed: 1000, layer: 2600, shot: 3700 };
  const band = (path, freq) => {
    const report = spawnSync('ffmpeg', ['-hide_banner', '-ss', '1.1', '-t', '0.8', '-i', path,
      '-af', `bandpass=f=${freq}:t=h:w=150,bandpass=f=${freq}:t=h:w=150,volumedetect`, '-f', 'null', '-'], { encoding: 'utf8' });
    return Number(/mean_volume: (-?[0-9.]+) dB/.exec(report.stderr)?.[1] ?? -200);
  };
  const levels = (path) => Object.fromEntries(Object.entries(TONES).map(([name, freq]) => [name, band(path, freq)]));
  let sources;
  beforeAll(() => {
    sources = { bed: join(media, 'tone-bed.wav'), layer: join(media, 'tone-layer.wav'), shot: join(media, 'tone-shot.mp4') };
    run(['-f', 'lavfi', '-i', `sine=frequency=${TONES.bed}:duration=3`, '-y', sources.bed]);
    run(['-f', 'lavfi', '-i', `sine=frequency=${TONES.layer}:duration=3`, '-y', sources.layer]);
    run(['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24', '-f', 'lavfi', '-i', `sine=frequency=${TONES.shot}:duration=2`,
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', sources.shot]);
  });
  afterEach(() => { fixture.soundBed = null; });

  // Shot b plays its own sound from the sound clip, over song time 1-2 s; the bed runs under the whole
  // song and the audio layer from 0.5 s to 2.5 s.
  const film = async (name, base, { bed = true, layer = true, shot = true }) => {
    const [a, b, c] = base;
    const shotClip = { ...b, videoPath: sources.shot, ...(shot ? { clipSound: { volume: 1, musicLevel: 1 } } : {}) };
    fixture.clips = [a, shotClip, c];
    const layers = layer ? [{ layerId: 'tone', assetPath: sources.layer, offsetSec: 0, startSec: 0.5, durationSec: 2, volume: 1 }] : [];
    fixture.soundBed = { path: bed ? sources.bed : null, volume: 1, layers };
    const plan = await planShotSegments(project());
    await renderMissingSegments(plan, { concurrency: 2 });
    const out = join(ROOT(), `sound-mix-${name}.mp4`);
    await stitchSegments(plan, out);
    return levels(out);
  };

  it('mixes the song, bed, audio layer and shot sound into the film, and each source drops out alone', async () => {
    const saved = fixture.clips;
    try {
      // Built here, not read from the fixture: earlier cases leave their own rate and mirror edits on it.
      const base = [
        footage('a', join(media, 'a.mp4'), { cutEffect: { enabled: true, style: 'dissolve', overlapSec: 0.5 }, transitionOut: 'vhs-glitch' }),
        footage('b', join(media, 'b.mp4')),
        footage('c', join(media, 'c.mp4')),
      ];
      const all = await film('all', base, {});
      for (const name of Object.keys(TONES)) expect(all[name], `${name} is in the film`).toBeGreaterThan(-40);
      const without = {
        bed: await film('no-bed', base, { bed: false }),
        layer: await film('no-layer', base, { layer: false }),
        shot: await film('no-shot', base, { shot: false }),
      };
      // The song is the only source that stays when the other three are dropped, so it is checked as a whole below.
      expect(without.bed.bed).toBeLessThan(all.bed - 20);
      expect(without.layer.layer).toBeLessThan(all.layer - 20);
      expect(without.shot.shot).toBeLessThan(all.shot - 20);
      for (const [dropped, levelsWithout] of Object.entries(without)) {
        for (const name of Object.keys(TONES).filter((n) => n !== dropped)) expect(Math.abs(levelsWithout[name] - all[name])).toBeLessThan(3);
      }
    } finally { fixture.clips = saved; }
  }, 120000);
});

describe.skipIf(!hasFfmpeg)('pruneSegments time floor', () => {
  it('keeps a file written after the render started and still removes older unplanned ones', async () => {
    fixture.project = project({ id: 'mv-segments-floor-test' });
    const plan = await planShotSegments(fixture.project);
    mkdirSync(plan.dir, { recursive: true });
    const older = join(plan.dir, 'older-take.mp4');
    const newer = join(plan.dir, 'newer-look.mp4');
    writeFileSync(older, 'x');
    writeFileSync(newer, 'x');
    const startedAtMs = Date.now();
    utimesSync(older, (startedAtMs - 5000) / 1000, (startedAtMs - 5000) / 1000);
    utimesSync(newer, (startedAtMs + 5000) / 1000, (startedAtMs + 5000) / 1000);
    await pruneSegments(plan, { startedAtMs });
    expect(existsSync(older)).toBe(false);
    expect(existsSync(newer)).toBe(true);
  });
});

describe('cleanup after changing render styles', () => {
  it('allows project saves during planning and leaves the cache intact after a concurrent edit', async () => {
    const saved = await createProject({ name: 'Example cleanup', composition: { mode: 'composed' } });
    // Use the synthetic composed planner while the real store owns project writes.
    fixture.project = { ...saved, composition: { mode: 'composed' } };
    const dir = shotSegmentDir(saved.id);
    mkdirSync(dir, { recursive: true });
    const stale = join(dir, 'previous-segment.mp4');
    writeFileSync(stale, 'cached segment');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const inputs = { ffmpeg: 'ffmpeg', audioPath: join(dir, 'song.wav'), clips: [footage('a', join(dir, 'a.mp4'))], audioDurationSec: 1 };
    planMusicVideoRender.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return inputs;
    });
    const cleanup = cleanupShotSegments(saved.id);
    let edit;
    let edited;
    try {
      await entered.promise;
      edit = updateProject(saved.id, { name: 'Edited during planning' }).then(next => {
        edited = next;
        fixture.project = { ...fixture.project, name: next.name, updatedAt: next.updatedAt };
      });
      await vi.waitFor(() => expect(edited?.name).toBe('Edited during planning'));
    } finally {
      release.resolve();
      await Promise.all([cleanup, edit]);
    }
    expect(existsSync(stale)).toBe(true);
    planMusicVideoRender.mockResolvedValueOnce(inputs);
    await cleanupShotSegments(saved.id);
    expect(existsSync(stale)).toBe(false);
  });
  it('reports and removes abandoned shot caches, preserving unfinished files', async () => {
    fixture.project = project({ id: 'mv-abandoned-cache', composition: { mode: 'document' } });
    const dir = shotSegmentDir(fixture.project.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'superseded.mp4'), 'cache');
    writeFileSync(join(dir, 'unfinished.partial.mp4'), 'partial');
    expect((await getSegmentCleanup(fixture.project.id)).stale.map(file => file.name)).toEqual(['superseded.mp4']);
    await cleanupShotSegments(fixture.project.id);
    expect(existsSync(join(dir, 'superseded.mp4'))).toBe(false);
    expect(existsSync(join(dir, 'unfinished.partial.mp4'))).toBe(true);
  });
  it('a boot sweep removes only unfinished shot files, so a render resumed after a restart reuses the finished ones', async () => {
    const dir = shotSegmentDir('mv-boot-sweep');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'finished.mp4'), 'cache');
    writeFileSync(join(dir, 'unfinished.partial.mp4'), 'partial');
    await sweepPartialSegments();
    expect(existsSync(join(dir, 'unfinished.partial.mp4'))).toBe(false);
    expect(existsSync(join(dir, 'finished.mp4'))).toBe(true);
  });
});

describe('renderSegment after a cancel', () => {
  const deferred = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };

  it('starts a fresh render instead of joining the aborted one still tearing down', async () => {
    const dir = join(ROOT(), 'cancel-rejoin');
    mkdirSync(dir, { recursive: true });
    const segment = { sceneId: 'scene-cancel', startSec: 0, look: { id: 'look' }, ownLook: true, basePath: join(dir, 'base.mp4'), path: join(dir, 'final.mp4') };
    writeFileSync(segment.basePath, 'base');
    const plan = { dir, project: { id: 'p' } };
    const first = deferred();
    const second = deferred();
    applyFilmLookFinish.mockReset();
    applyFilmLookFinish.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const cancel = new AbortController();
    const cancelled = renderSegment(plan, segment, { signal: cancel.signal });
    await vi.waitFor(() => expect(applyFilmLookFinish).toHaveBeenCalledTimes(1));
    cancel.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'CANCELED' });
    expect(segmentRendering(segment)).toBe(true); // old render still tearing down

    const retry = renderSegment(plan, segment);
    await vi.waitFor(() => expect(applyFilmLookFinish).toHaveBeenCalledTimes(2));

    first.release(true); // the old render settles; it must not evict the new entry
    await new Promise((r) => setTimeout(r, 20));
    expect(segmentRendering(segment)).toBe(true);

    second.release(true);
    await expect(retry).resolves.toBe(segment.path);
    expect(segmentRendering(segment)).toBe(false);
  });

  it('goes on for the final render when the shot card that shares it is canceled', async () => {
    const dir = join(ROOT(), 'cancel-shared');
    mkdirSync(dir, { recursive: true });
    const segment = { sceneId: 'scene-shared', startSec: 0, look: { id: 'look' }, ownLook: true, basePath: join(dir, 'base.mp4'), path: join(dir, 'final.mp4') };
    writeFileSync(segment.basePath, 'base');
    const plan = { dir, project: { id: 'p' } };
    const look = deferred();
    applyFilmLookFinish.mockReset();
    applyFilmLookFinish.mockReturnValueOnce(look.promise);
    const card = new AbortController();
    const canceled = renderSegment(plan, segment, { signal: card.signal });
    const final = renderSegment(plan, segment);
    await vi.waitFor(() => expect(applyFilmLookFinish).toHaveBeenCalledOnce());
    card.abort();
    await expect(canceled).rejects.toMatchObject({ code: 'CANCELED' });
    expect(applyFilmLookFinish.mock.calls[0][0].signal.aborted).toBe(false);
    look.release(true);
    await expect(final).resolves.toBe(segment.path);
  });

  it.skipIf(!hasFfmpeg)('stamps every rendering event of one attempt with the same startedAt', async () => {
    const id = 'mv-attempt-started-at';
    fixture.project = project({ id });
    const rendering = [];
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    const onShot = (event) => {
      if (event.projectId !== id) return;
      if (event.state === 'rendering') rendering.push(event);
      else settle(event.state);
    };
    musicVideoEvents.on('shot-render', onShot);
    try {
      const before = Date.now();
      await startShotRender(id, 'a');
      expect(await settled).toBe('rendered');
      expect(rendering.length).toBeGreaterThan(0);
      const attempt = rendering[0].startedAt;
      expect(attempt).toBeGreaterThanOrEqual(before);
      expect(attempt).toBeLessThanOrEqual(Date.now());
      expect(rendering.map((event) => event.startedAt)).toEqual(rendering.map(() => attempt));
    } finally {
      musicVideoEvents.off('shot-render', onShot);
      await vi.waitFor(() => { assertSegmentCleanupIdle(id); assertRenderCleanupIdle(id); });
    }
  }, 60000);
});
