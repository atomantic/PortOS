/**
 * The YouTube thumbnail, through the real project store and real sharp: it is
 * composed 16:9 from a kit frame in the cover's lettering, the YouTube post
 * uploads it over the bare frame, a new cover design re-sets it, and the
 * Test & Compare set keeps up to three variants whose files outlive the next
 * thumbnail and go once removed. "Paint the title" queues one tagged image
 * job whose prompt carries the brief as a labeled addition, and its landing
 * makes the painted image the thumbnail, bare.
 */
import { describe, expect, it, vi, afterAll, beforeAll, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-yt-thumb-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const { resolveInputImages } = await import('../imageGen/inputImages.js');
const projects = await import('./projects/projects.js');
const thumbs = await import('./youtubeThumbnail.js');
const cover = await import('./coverArt.js');
const { buildPublishPayload } = await import('./publish/payloads.js');
const { normalizeCoverDesign } = await import('../../lib/musicVideo/musicVideoCoverOverlay.js');
const sharp = (await import('sharp')).default;
const { settingsEvents, updateSettingsWith } = await import('../settings.js');

afterAll(() => cleanupTempDataRoots());
// The remembered lettering choice is install-wide: each test starts without one.
beforeEach(() => updateSettingsWith((current) => ({ ...current, musicVideoPublishing: {} })));

// The first text render pays one-time renderer setup (fontconfig builds its font cache on a cold
// Windows runner, which once outlasted the 30s test timeout on the first lettering test, #12802).
// Pay it here, under its own hook budget, so no test's budget carries it.
beforeAll(async () => {
  await sharp({ text: { text: 'Example Song', rgba: true } }).png().toBuffer();
}, 120_000);

async function projectWithFrame(name = 'Example Song') {
  const { id } = await projects.createProject({ name });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  const frame = `frame-${id.slice(3, 11)}.jpg`;
  // A square frame, so the 16:9 crop has height to spare and focusY moves it.
  await sharp({ create: { width: 800, height: 800, channels: 3, background: '#446688' } }).jpeg().toFile(join(PATHS.videoThumbnails, frame));
  await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, publishKit: { thumbnails: [frame], thumbnail: frame } } }));
  return { id, frame };
}
const kitOf = async (id) => (await projects.getProject(id)).publishKit;

describe('YouTube thumbnail', () => {
  it('bounds default thumbnail lettering without renaming the release', async () => {
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    const { id, frame } = await projectWithFrame(name);
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame } });
    const project = await projects.getProject(id);
    expect(project.name).toBe(name);
    expect(project.publishKit.youtubeThumbnail.title.length).toBeLessThanOrEqual(60);
    expect(project.publishKit.youtubeThumbnail.title).toBeTruthy();
  });

  it('composes a 1280x720 thumbnail with the title, which the YouTube post uploads over the bare frame', async () => {
    const { id, frame } = await projectWithFrame();
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, focusY: 0.2 });
    const made = (await kitOf(id)).youtubeThumbnail;
    expect(made).toMatchObject({ source: { kind: 'thumbnail', filename: frame }, title: 'Example Song', focusY: 0.2, lettering: true });
    const image = sharp(await readFile(join(PATHS.videoThumbnails, made.filename)));
    expect(await image.metadata()).toMatchObject({ format: 'jpeg', width: 1280, height: 720 });
    // The title is drawn over the flat frame.
    expect(Math.max(...(await image.stats()).channels.map((c) => c.stdev))).toBeGreaterThan(5);

    const project = await projects.getProject(id);
    const payload = buildPublishPayload('youtube', { ...project, publishKit: { ...project.publishKit, master: { filename: 'master.mp4' }, copy: { youtube: { title: 'Example title' } } } }, {});
    expect(payload.thumbnail).toMatchObject({ dir: 'videoThumbnails', name: made.filename, made: true });

    // Going back to the frame drops the made file.
    await thumbs.clearProjectYoutubeThumbnail(id);
    expect((await kitOf(id)).youtubeThumbnail).toBeUndefined();
    expect(existsSync(join(PATHS.videoThumbnails, made.filename))).toBe(false);
  });

  it('starts a new release with the lettering choice of the last thumbnail made', async () => {
    const make = async (choice) => {
      const { id, frame } = await projectWithFrame();
      const { project } = await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, ...choice });
      return project.publishKit.youtubeThumbnail.lettering;
    };
    expect(await make({ lettering: false })).toBe(false);
    expect(await make({})).toBe(false);
    expect(await make({ lettering: true })).toBe(true);
    expect(await make({})).toBe(true);
  });

  it('writes settings only when the lettering choice changes', async () => {
    const { id, frame } = await projectWithFrame();
    const make = () => thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, lettering: false });
    await make();
    const changed = vi.fn();
    settingsEvents.on('settings:updated', changed);
    try {
      await make();
    } finally {
      settingsEvents.off('settings:updated', changed);
    }
    expect(changed).not.toHaveBeenCalled();
  });

  it("sets a first thumbnail in the artist's saved style when the song has no design of its own", async () => {
    const { id, frame } = await projectWithFrame();
    const design = normalizeCoverDesign({ typeface: 'condensed', titleColor: '#aabbcc' });
    cover.__setCoverArtDepsForTests({ artistStyle: async () => ({ key: 'example artist', name: 'Example Artist', design }), getPlatforms: async () => ({}) });
    try {
      const { project } = await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame } });
      expect(project.publishKit.coverArt.design).toEqual(design);
      // A bare thumbnail on another song leaves that song without a design.
      const other = await projectWithFrame();
      const bare = await thumbs.composeProjectYoutubeThumbnail(other.id, { source: { kind: 'thumbnail', filename: other.frame }, lettering: false });
      expect(bare.project.publishKit.coverArt).toBeUndefined();
    } finally {
      cover.__setCoverArtDepsForTests({});
    }
  });

  it('re-sets a lettered thumbnail when the cover lettering changes', async () => {
    const { id, frame } = await projectWithFrame();
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example' });
    const before = (await kitOf(id)).youtubeThumbnail.filename;
    const { project } = await cover.saveCoverDesign(id, { layout: 'top-center' });
    expect(project.publishKit.youtubeThumbnail.filename).not.toBe(before);
    expect(project.publishKit.youtubeThumbnail.title).toBe('Example');
    expect(existsSync(join(PATHS.videoThumbnails, before))).toBe(false);
  });

  it('still re-sets a thumbnail made from a kit frame after a rebuild drops that frame from the kit', async () => {
    const { id, frame } = await projectWithFrame();
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example' });
    // A rebuild: the kit names new frames and frees the old ones no project still holds.
    const { releaseKitFiles } = await import('./publishKit.js');
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, publishKit: { ...current.publishKit, thumbnails: ['newer.jpg'], thumbnail: 'newer.jpg' } } }));
    await releaseKitFiles([frame]);
    expect(existsSync(join(PATHS.videoThumbnails, frame))).toBe(true);
    const before = (await kitOf(id)).youtubeThumbnail.filename;
    const { project } = await cover.saveCoverDesign(id, { layout: 'top-center' });
    expect(project.publishKit.youtubeThumbnail.filename).not.toBe(before);
    expect(project.publishKit.youtubeThumbnail.source).toEqual({ kind: 'thumbnail', filename: frame });
    // A re-crop of the dropped frame is allowed too.
    await thumbs.composeProjectYoutubeThumbnail(id, { focusY: 0.9 });
    expect((await kitOf(id)).youtubeThumbnail).toMatchObject({ focusY: 0.9, source: { kind: 'thumbnail', filename: frame } });
    // Painting the title over that same kept frame still finds it.
    const enqueue = vi.fn(async () => ({ jobId: 'job-example' }));
    thumbs.__setYoutubeThumbnailDepsForTests({
      getSettings: async () => ({}), defaultRoute: async () => ({ mode: 'codex', model: null }),
      imageParams: async (_s, route, common) => ({ ...common, provider: route.mode }), enqueue, jobStatus: async () => 'queued',
    });
    await thumbs.paintYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example' });
    expect(enqueue.mock.calls[0][0].params.referenceImagePaths).toEqual([join(PATHS.videoThumbnails, frame)]);
  });

  it('keeps up to three variants for Test & Compare, past the next thumbnail, and frees one once removed', async () => {
    const { id, frame } = await projectWithFrame();
    await expect(thumbs.addYoutubeThumbnailTest(id)).rejects.toMatchObject({ status: 422 });
    const kept = [];
    for (const title of ['One', 'Two', 'Three']) {
      await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title });
      await thumbs.addYoutubeThumbnailTest(id);
      await thumbs.addYoutubeThumbnailTest(id); // adding the same one twice keeps one
      kept.push((await kitOf(id)).youtubeThumbnail.filename);
    }
    expect((await kitOf(id)).youtubeThumbnailTests.map((t) => t.title)).toEqual(['One', 'Two', 'Three']);
    // Making the next thumbnail leaves every variant's file in place.
    await thumbs.composeProjectYoutubeThumbnail(id, { title: 'Four' });
    for (const f of kept) expect(existsSync(join(PATHS.videoThumbnails, f))).toBe(true);
    await expect(thumbs.addYoutubeThumbnailTest(id)).rejects.toMatchObject({ status: 422 });

    await thumbs.removeYoutubeThumbnailTest(id, kept[0]);
    expect((await kitOf(id)).youtubeThumbnailTests).toHaveLength(2);
    expect(existsSync(join(PATHS.videoThumbnails, kept[0]))).toBe(false);
    // A name the set never held is never deleted.
    await thumbs.removeYoutubeThumbnailTest(id, frame);
    expect(existsSync(join(PATHS.videoThumbnails, frame))).toBe(true);
  });

  it('defers thumbnail clear and test variant removal until a backup snapshot cut finishes', async () => {
    const { acquireBackupSnapshotCut, _backupSnapshotWaitersForTests } = await import('../../lib/backupSnapshotBoundary.js');
    const { id, frame } = await projectWithFrame();
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Variant' });
    await thumbs.addYoutubeThumbnailTest(id);
    const variantFile = (await kitOf(id)).youtubeThumbnailTests[0].filename;
    await thumbs.composeProjectYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Current' });
    const currentFile = (await kitOf(id)).youtubeThumbnail.filename;

    const releaseClearCut = await acquireBackupSnapshotCut();
    let clearing;
    try {
      clearing = thumbs.clearProjectYoutubeThumbnail(id);
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      expect((await kitOf(id)).youtubeThumbnail?.filename).toBe(currentFile);
      expect(existsSync(join(PATHS.videoThumbnails, currentFile))).toBe(true);
    } finally {
      releaseClearCut();
    }
    await clearing;
    expect((await kitOf(id)).youtubeThumbnail).toBeUndefined();
    expect(existsSync(join(PATHS.videoThumbnails, currentFile))).toBe(false);

    const releaseRemoveCut = await acquireBackupSnapshotCut();
    let removing;
    try {
      removing = thumbs.removeYoutubeThumbnailTest(id, variantFile);
      await vi.waitFor(() => expect(_backupSnapshotWaitersForTests().publications).toBeGreaterThanOrEqual(1));
      expect((await kitOf(id)).youtubeThumbnailTests.map(t => t.filename)).toEqual([variantFile]);
      expect(existsSync(join(PATHS.videoThumbnails, variantFile))).toBe(true);
    } finally {
      releaseRemoveCut();
    }
    await removing;
    expect((await kitOf(id)).youtubeThumbnailTests).toEqual([]);
    expect(existsSync(join(PATHS.videoThumbnails, variantFile))).toBe(false);
  });
});

describe('painting the title with the image model', () => {
  it('only recognizes a kit frame by its absolute path in the thumbnail store', async () => {
    const { frame } = await projectWithFrame();
    for (const reference of [frame, join(PATHS.videoThumbnails, 'nested', frame), join(PATHS.videoThumbnails, 'missing.jpg')]) {
      expect(() => resolveInputImages({ mode: 'codex', referenceImagePaths: [reference] }))
        .toThrow(expect.objectContaining({ code: 'IMAGE_INPUT_UNAVAILABLE' }));
    }
  });

  it('queues the frame with the brief as an addition, and makes the painted image the thumbnail when it lands', async () => {
    const { id, frame } = await projectWithFrame();
    const framePath = join(PATHS.videoThumbnails, frame);
    const enqueue = vi.fn(async ({ params }) => {
      const { paths } = resolveInputImages({ mode: 'codex', referenceImagePaths: params.referenceImagePaths });
      expect(paths).toEqual([framePath]);
      return { jobId: 'job-example' };
    });
    thumbs.__setYoutubeThumbnailDepsForTests({
      getSettings: async () => ({}), defaultRoute: async () => ({ mode: 'codex', model: null }),
      imageParams: async (_s, route, common) => ({ ...common, provider: route.mode }), enqueue, jobStatus: async () => 'queued',
    });
    await thumbs.paintYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example Song', notes: 'chrome letters' });
    const { params } = enqueue.mock.calls[0][0];
    expect(params.prompt).toBe(thumbs.buildThumbnailPaintPrompt({ title: 'Example Song', notes: 'chrome letters' }).prompt);
    expect(params.prompt).toContain('"Example Song"');
    expect(params.prompt.endsWith('chrome letters')).toBe(true);
    expect(params.promptAdditions).toEqual([expect.objectContaining({ id: 'youtube-thumbnail-brief' })]);
    expect(params.referenceImagePaths).toEqual([framePath]);
    const requestId = params.musicVideo.youtubeThumbnail.requestId;
    expect((await kitOf(id)).youtubeThumbnail.pending).toMatchObject({ requestId, jobId: 'job-example' });
    await expect(thumbs.paintYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example Song' })).rejects.toMatchObject({ status: 409 });

    // The painted image lands in the gallery; it becomes the thumbnail with nothing set over it.
    await mkdir(PATHS.images, { recursive: true });
    await sharp({ create: { width: 1536, height: 864, channels: 3, background: '#884422' } }).png().toFile(join(PATHS.images, 'painted-example.png'));
    expect(await thumbs.onThumbnailImageSettled({ projectId: id, requestId, filename: 'painted-example.png' })).toBe(true);
    const made = (await kitOf(id)).youtubeThumbnail;
    expect(made).toMatchObject({ source: { kind: 'image', filename: 'painted-example.png' }, lettering: false, pending: null, generated: ['painted-example.png'] });
    const stats = await sharp(await readFile(join(PATHS.videoThumbnails, made.filename))).stats();
    expect(Math.max(...stats.channels.map((c) => c.stdev))).toBeLessThan(2);
  });

  it('clears a paint whose job the queue no longer knows and still accepts the next one', async () => {
    const { id, frame } = await projectWithFrame();
    await projects.mutateProjectRecord(id, (current) => ({
      project: {
        ...current,
        publishKit: {
          ...current.publishKit,
          youtubeThumbnail: {
            pending: { requestId: 'req-dead', jobId: 'job-dead', mode: 'codex', requestedAt: '2020-01-01T00:00:00.000Z' },
            lastError: null,
          },
        },
      },
    }));
    thumbs.__setYoutubeThumbnailDepsForTests({ jobStatus: async () => null });
    const healed = await thumbs.reconcileInterruptedYoutubeThumbnail(await projects.getProject(id));
    expect(healed.publishKit.youtubeThumbnail).toMatchObject({ pending: null, lastError: 'The render job no longer exists' });
    expect((await kitOf(id)).youtubeThumbnail).toMatchObject({ pending: null, lastError: 'The render job no longer exists' });

    const enqueue = vi.fn(async () => ({ jobId: 'job-next' }));
    thumbs.__setYoutubeThumbnailDepsForTests({
      getSettings: async () => ({}), defaultRoute: async () => ({ mode: 'codex', model: null }),
      imageParams: async (_s, _r, common) => common, enqueue, jobStatus: async () => 'queued',
    });
    await thumbs.paintYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example Song' });
    expect((await kitOf(id)).youtubeThumbnail.pending).toMatchObject({ jobId: 'job-next' });
    thumbs.__setYoutubeThumbnailDepsForTests({});
  });

  it('leaves a live paint and a fresh reservation with no job id', async () => {
    const { id } = await projectWithFrame();
    const stamp = async (pending) => projects.mutateProjectRecord(id, (current) => ({
      project: { ...current, publishKit: { ...current.publishKit, youtubeThumbnail: { pending, lastError: null } } },
    }));
    thumbs.__setYoutubeThumbnailDepsForTests({ jobStatus: async () => 'running' });
    await stamp({ requestId: 'req-live', jobId: 'job-live', mode: 'codex', requestedAt: '2020-01-01T00:00:00.000Z' });
    const live = await thumbs.reconcileInterruptedYoutubeThumbnail(await projects.getProject(id));
    expect(live.publishKit.youtubeThumbnail.pending).toMatchObject({ jobId: 'job-live' });
    expect((await kitOf(id)).youtubeThumbnail.pending.jobId).toBe('job-live');

    await stamp({ requestId: 'req-reserved', jobId: null, mode: 'codex', requestedAt: new Date().toISOString() });
    const reserved = await thumbs.reconcileInterruptedYoutubeThumbnail(await projects.getProject(id));
    expect(reserved.publishKit.youtubeThumbnail.pending).toMatchObject({ requestId: 'req-reserved', jobId: null });

    await stamp({ requestId: 'req-stale', jobId: null, mode: 'codex', requestedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString() });
    const stale = await thumbs.reconcileInterruptedYoutubeThumbnail(await projects.getProject(id));
    expect(stale.publishKit.youtubeThumbnail).toMatchObject({ pending: null, lastError: 'The render job no longer exists' });
    thumbs.__setYoutubeThumbnailDepsForTests({});
  });

  it('records why a paint failed', async () => {
    const { id, frame } = await projectWithFrame();
    const enqueue = vi.fn(async () => ({ jobId: 'job-failing' }));
    thumbs.__setYoutubeThumbnailDepsForTests({
      getSettings: async () => ({}), defaultRoute: async () => ({ mode: 'codex', model: null }),
      imageParams: async (_s, _r, common) => common, enqueue, jobStatus: async () => 'queued',
    });
    await thumbs.paintYoutubeThumbnail(id, { source: { kind: 'thumbnail', filename: frame }, title: 'Example Song' });
    const requestId = enqueue.mock.calls[0][0].params.musicVideo.youtubeThumbnail.requestId;
    await thumbs.onThumbnailImageSettled({ projectId: id, requestId, status: 'failed', error: 'The model refused' });
    expect((await kitOf(id)).youtubeThumbnail).toMatchObject({ pending: null, lastError: 'The model refused' });
  });
});
