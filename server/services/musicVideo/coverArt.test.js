/**
 * Release cover art, through the real project store: composing writes one
 * square cover onto the kit (title from the project, tag from the DistroKid
 * artist) and frees the previous one; "make a cover image" queues one tagged
 * image job, and its completion composes the cover from the result, or
 * records why it failed. The lettering itself renders through real sharp once.
 */
import { describe, expect, it, vi, afterAll, beforeAll, beforeEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-cover-art-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const projects = await import('./projects/projects.js');
const { musicVideoEvents } = await import('./events.js');
const cover = await import('./coverArt.js');
const { composeCoverArt, normalizeCoverDesign } = await import('./coverArtCompose.js');

afterAll(() => cleanupTempDataRoots());

// The first text render pays one-time renderer setup (fontconfig builds its font cache on a cold
// Windows runner, #12802). Pay it here, under its own hook budget, not inside the lettering test.
beforeAll(async () => {
  const sharp = (await import('sharp')).default;
  await sharp({ text: { text: 'Example Song', rgba: true } }).png().toBuffer();
}, 120_000);

const compose = vi.fn(async ({ out }) => { await writeFile(out, 'jpeg'); return { width: 3000, height: 3000 }; });
const enqueue = vi.fn(async () => ({ jobId: 'job-example' }));
const jobStatus = vi.fn(async () => 'queued');
const DRAFT = { imagePrompt: 'Example image prompt: a grainy profile in blue light', rationale: 'Example reason.', design: { layout: 'top-center', typeface: 'serif', weight: 'light', letterCase: 'lower', titleColor: '#f0e6d2', accentColor: '#3366ff', backdrop: 'none', tagStyle: 'plain' } };
const runPrompt = vi.fn(async () => ({ text: JSON.stringify(DRAFT) }));
const defaultRoute = vi.fn(async () => ({ mode: 'grok', model: null }));

const depsFor = () => ({
  compose, enqueue, defaultRoute, jobStatus,
  runner: async () => ({ resolveProviderAndModel: async () => ({ provider: { id: 'example-provider' }, selectedModel: null }), runPromptThroughProvider: runPrompt }),
  getSettings: async () => ({}),
  getPlatforms: async () => ({ distrokid: { enabled: true, account: 'Example Artist' } }),
  imageParams: async (_settings, route, common) => ({ ...common, provider: route.mode }),
  withStyle: async (_project, params) => params,
  fonts: async () => [],
  registerFonts: async () => {},
  artistStyle: async () => null,
});

beforeEach(() => {
  compose.mockClear(); enqueue.mockReset(); enqueue.mockResolvedValue({ jobId: 'job-example' }); defaultRoute.mockClear();
  jobStatus.mockReset(); jobStatus.mockResolvedValue('queued');
  runPrompt.mockReset(); runPrompt.mockResolvedValue({ text: JSON.stringify(DRAFT) });
  cover.__setCoverArtDepsForTests(depsFor());
});

async function projectWithThumbnail(name = 'Example Song') {
  const { id } = await projects.createProject({ name });
  await mkdir(PATHS.videoThumbnails, { recursive: true });
  const thumb = `thumb-${id.slice(3, 11)}.jpg`;
  await writeFile(join(PATHS.videoThumbnails, thumb), 'jpeg');
  await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, publishKit: { thumbnails: [thumb], thumbnail: thumb } } }));
  return { id, thumb };
}

describe('release cover art', () => {
  it('bounds implicit cover lettering without renaming the project', async () => {
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    const { id, thumb } = await projectWithThumbnail(name);
    const { project } = await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
    expect(project.name).toBe(name);
    expect(project.publishKit.coverArt.title.length).toBeLessThanOrEqual(60);
    expect(project.publishKit.coverArt.title).toBeTruthy();
  });

  it('composes a cover from a kit thumbnail with the project title and the DistroKid artist, and frees the one it replaces', async () => {
    const { id, thumb } = await projectWithThumbnail();
    const events = [];
    const onCover = (e) => events.push(e);
    musicVideoEvents.on('cover-art', onCover);
    try {
      const { project } = await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
      const art = project.publishKit.coverArt;
      expect(art).toMatchObject({ title: 'Example Song', tag: 'Example Artist', focusX: 0.5, source: { kind: 'thumbnail', filename: thumb } });
      expect(compose).toHaveBeenCalledWith(expect.objectContaining({ source: join(PATHS.videoThumbnails, thumb), title: 'Example Song', tag: 'Example Artist' }));
      expect(existsSync(join(PATHS.videoThumbnails, art.filename))).toBe(true);
      // The thumbnail stays the YouTube thumbnail; the cover is its own file.
      expect(project.publishKit.thumbnail).toBe(thumb);

      // A re-compose keeps the source and edits only what it names.
      const again = (await cover.composeProjectCoverArt(id, { title: 'Example Retitle', focusX: 0.2 })).project.publishKit.coverArt;
      expect(again).toMatchObject({ title: 'Example Retitle', tag: 'Example Artist', focusX: 0.2, source: { kind: 'thumbnail', filename: thumb } });
      expect(existsSync(join(PATHS.videoThumbnails, art.filename))).toBe(false);
      expect(events.map((e) => e.projectId)).toEqual([id, id]);
    } finally {
      musicVideoEvents.off('cover-art', onCover);
    }
  });

  it('clears a cover render whose job the queue no longer knows on project read and preserves a held one', async () => {
    const { id } = await projectWithThumbnail();
    const { presentProjectForRead } = await import('./projects/projectPresentation.js');
    const pending = { requestId: 'req-cover', jobId: 'job-cover', mode: 'codex', requestedAt: '2020-01-01T00:00:00.000Z' };
    const coverArt = { pending, lastError: null };
    await projects.mutateProjectRecord(id, (current) => ({
      project: { ...current, publishKit: { ...current.publishKit, coverArt } },
    }));
    const read = async () => (await presentProjectForRead(await projects.getProject(id))).publishKit.coverArt;

    jobStatus.mockResolvedValue('running');
    expect(await read()).toMatchObject(coverArt);
    expect((await projects.getProject(id)).publishKit.coverArt).toMatchObject(coverArt);

    jobStatus.mockResolvedValue(null);
    const healed = { pending: null, lastError: 'The render job no longer exists' };
    expect(await read()).toMatchObject(healed);
    expect((await projects.getProject(id)).publishKit.coverArt).toMatchObject(healed);
  });

  it('refuses a thumbnail the kit did not cut and a gallery image that is not there', async () => {
    const { id } = await projectWithThumbnail();
    await expect(cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: 'other.jpg' } })).rejects.toMatchObject({ status: 422 });
    await expect(cover.composeProjectCoverArt(id, { source: { kind: 'image', filename: 'missing-example.png' } })).rejects.toMatchObject({ status: 422, code: 'PUBLISH_ASSET_MISSING' });
    await expect(cover.composeProjectCoverArt(id, {})).rejects.toMatchObject({ status: 422 });
    expect(compose).not.toHaveBeenCalled();
  });

  it('queues one tagged cover image on the default image generator, then composes the cover from it when it lands', async () => {
    const { id } = await projectWithThumbnail();
    const { project } = await cover.generateCoverArtSource(id, { notes: 'Close-up profile of the singer' });
    expect(project.publishKit.coverArt.pending).toMatchObject({ jobId: 'job-example', mode: 'grok' });
    // No design yet: the song's own design is drafted first, steered by the notes.
    expect(runPrompt.mock.calls[0][0]).toMatchObject({ source: 'music-video-cover-design' });
    expect(runPrompt.mock.calls[0][0].prompt).toContain('Close-up profile of the singer');
    expect(project.publishKit.coverArt.design).toMatchObject({ layout: 'top-center', typeface: 'serif' });
    const { requestId } = project.publishKit.coverArt.pending;
    const job = enqueue.mock.calls[0][0];
    expect(job).toMatchObject({ kind: 'image', params: { width: 1024, height: 1024, provider: 'grok', musicVideo: { projectId: id, coverArt: { requestId } } } });
    // The route is chosen for the request as built: a reference image needs a backend that takes one (#23018).
    expect(defaultRoute).toHaveBeenCalledExactlyOnceWith(expect.anything(), { needsInputImages: Boolean(job.params.referenceImagePaths?.length) });
    expect(job.params.prompt).toContain('Example image prompt');
    expect(job.params.prompt).toContain('Keep the top of the frame calm');
    expect(job.params.prompt).toContain('No text');
    await expect(cover.generateCoverArtSource(id)).rejects.toMatchObject({ status: 409, code: 'COVER_ART_IN_PROGRESS' });

    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'job-example.png'), 'png');
    expect(await cover.onCoverArtImageSettled({ projectId: id, requestId, filename: 'job-example.png' })).toBe(true);
    const art = (await projects.getProject(id)).publishKit.coverArt;
    expect(art).toMatchObject({ pending: null, generated: ['job-example.png'], source: { kind: 'image', filename: 'job-example.png' } });
    expect(art.filename).toMatch(/^cover-.+\.jpg$/);
  });

  it('previews exactly the prompt, additions and reference the cover image request then sends', async () => {
    const { id } = await projectWithThumbnail();
    await projects.mutateProjectRecord(id, (current) => ({ project: { ...current, publishKit: { ...current.publishKit, coverArt: { design: DRAFT.design, imagePrompt: DRAFT.imagePrompt } } } }));
    const notes = 'Warmer light';
    const preview = await cover.previewCoverArtRequest(id, { notes });
    expect(enqueue).not.toHaveBeenCalled();
    expect(preview).toMatchObject({ needsInitialDesign: false, referenceImage: null });
    expect(preview.promptAdditions.map((a) => a.id)).toEqual(['cover-art-brief', 'cover-art-framing']);
    expect(preview.prompt).toContain('Adjustment from the artist: Warmer light');
    await cover.generateCoverArtSource(id, { notes });
    const job = enqueue.mock.calls[0][0];
    expect(job.params.prompt).toBe(preview.prompt);
    expect(job.params.promptAdditions).toEqual(preview.promptAdditions);
  });

  it('names the chosen reference image, and flags the design pass a new song gets first', async () => {
    const { id } = await projectWithThumbnail();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'ref-example.png'), 'png');
    const preview = await cover.previewCoverArtRequest(id, { notes: 'Close-up', reference: { kind: 'image', filename: 'ref-example.png' } });
    expect(preview.needsInitialDesign).toBe(true);
    expect(preview.referenceImage).toMatchObject({ filename: 'ref-example.png', source: 'chosen' });
    // Notes steer the design draft, so the photo prompt does not carry them yet.
    expect(preview.prompt).not.toContain('Close-up');
    await expect(cover.previewCoverArtRequest(id, { reference: { kind: 'image', filename: 'missing-example.png' } })).rejects.toMatchObject({ status: 422, code: 'PUBLISH_ASSET_MISSING' });
  });

  it('records a failed cover image, and a stale one only joins the pickable sources', async () => {
    const { id } = await projectWithThumbnail();
    const { requestId } = (await cover.generateCoverArtSource(id)).project.publishKit.coverArt.pending;
    expect(await cover.onCoverArtImageSettled({ projectId: id, requestId: 'req-stale', filename: 'stale-example.png' })).toBe(true);
    let art = (await projects.getProject(id)).publishKit.coverArt;
    expect(art.generated).toEqual(['stale-example.png']);
    expect(art.pending.requestId).toBe(requestId);
    expect(compose).not.toHaveBeenCalled();

    await cover.onCoverArtImageSettled({ projectId: id, requestId, status: 'failed', error: 'Codex refused the prompt' });
    art = (await projects.getProject(id)).publishKit.coverArt;
    expect(art).toMatchObject({ pending: null, lastError: 'Codex refused the prompt' });
  });

  it('files a render that settles before the queue call returns, and frees a failed enqueue', async () => {
    const { id } = await projectWithThumbnail();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'fast-example.png'), 'png');
    // The hook fires while enqueue is still in flight: the reservation is already current.
    enqueue.mockImplementationOnce(async (job) => {
      await cover.onCoverArtImageSettled({ projectId: id, requestId: job.params.musicVideo.coverArt.requestId, filename: 'fast-example.png' });
      return { jobId: 'job-fast' };
    });
    const { project } = await cover.generateCoverArtSource(id);
    expect(project.publishKit.coverArt).toMatchObject({ pending: null, source: { kind: 'image', filename: 'fast-example.png' } });

    enqueue.mockRejectedValueOnce(new Error('Codex is signed out'));
    await expect(cover.generateCoverArtSource(id)).rejects.toThrow('Codex is signed out');
    const art = (await projects.getProject(id)).publishKit.coverArt;
    expect(art.pending).toBeNull();
    expect(art.lastError).toMatch(/Codex is signed out/);
  });

  it('lets the director ask again once a pending render is no longer in the queue', async () => {
    const { id } = await projectWithThumbnail();
    const first = (await cover.generateCoverArtSource(id)).project.publishKit.coverArt.pending;
    await expect(cover.generateCoverArtSource(id)).rejects.toMatchObject({ status: 409 });
    // A restart lost the job's terminal event: the queue no longer holds it live.
    jobStatus.mockResolvedValue('failed');
    const next = (await cover.generateCoverArtSource(id)).project.publishKit.coverArt.pending;
    expect(next.requestId).not.toBe(first.requestId);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("drafts the song's own lettering, adjusts it from a direction, and re-sets an existing cover in it", async () => {
    const { id, thumb } = await projectWithThumbnail();
    await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
    expect(compose.mock.calls[0][0].design).toBeNull();

    const drafted = (await cover.designCoverArt(id, { direction: 'quiet and tiny type' })).project.publishKit.coverArt;
    expect(drafted).toMatchObject({ design: { layout: 'top-center', weight: 'light' }, imagePrompt: DRAFT.imagePrompt, rationale: 'Example reason.', direction: 'quiet and tiny type' });
    expect(compose.mock.calls.at(-1)[0].design).toMatchObject({ layout: 'top-center', typeface: 'serif' });

    // An adjustment sends the current design along to be revised.
    runPrompt.mockResolvedValueOnce({ text: JSON.stringify({ ...DRAFT, design: { ...DRAFT.design, scale: 'large', weight: 'banana' } }) });
    const adjusted = (await cover.designCoverArt(id, { direction: 'make the title bigger' })).project.publishKit.coverArt;
    expect(runPrompt.mock.calls.at(-1)[0].prompt).toContain('"layout":"top-center"');
    // An option outside the vocabulary falls back rather than reaching the renderer.
    expect(adjusted.design).toMatchObject({ scale: 'large', weight: 'bold' });

    runPrompt.mockResolvedValueOnce({ text: 'no json here' });
    await expect(cover.designCoverArt(id)).rejects.toMatchObject({ status: 502, code: 'COVER_DESIGN_UNPARSEABLE' });
  });

  it('previews exactly the design prompt with labeled additions, calling no provider, and refuses an over-long direction', async () => {
    const { id } = await projectWithThumbnail();
    cover.__setCoverArtDepsForTests({ ...depsFor(), artistStyle: async () => ({ key: 'example artist', name: 'Example Artist', design: { layout: 'bottom-center' } }) });
    const preview = await cover.previewCoverDesignRequest(id, { direction: 'warmer' });
    expect(runPrompt).not.toHaveBeenCalled();
    expect(preview.promptAdditions.map((a) => a.label)).toEqual(['Artist style', 'Song facts']);
    await cover.designCoverArt(id, { direction: 'warmer' });
    expect(runPrompt.mock.calls[0][0].prompt).toBe(preview.prompt);
    await expect(cover.previewCoverDesignRequest(id, { direction: 'x'.repeat(1501) })).rejects.toMatchObject({ status: 422 });
  });

  it.each([false, true])('keeps lettering saved during a draft with onlyIfMissing=%s and skips its compose', async (onlyIfMissing) => {
    const { id, thumb } = await projectWithThumbnail();
    await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
    compose.mockClear();
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    runPrompt.mockImplementationOnce(() => {
      entered.resolve();
      return reply.promise;
    });
    const drafting = cover.designCoverArt(id, { onlyIfMissing });
    let saved;
    try {
      await entered.promise;
      saved = (await cover.saveCoverDesign(id, { layout: 'bottom-left' })).project.publishKit.coverArt;
    } finally {
      reply.resolve({ text: JSON.stringify(DRAFT) });
    }
    if (onlyIfMissing) await expect(drafting).resolves.toMatchObject({ skipped: true });
    else await expect(drafting).rejects.toMatchObject({ status: 409, code: 'COVER_DESIGN_CHANGED' });
    expect((await projects.getProject(id)).publishKit.coverArt).toEqual(saved);
    expect(compose).toHaveBeenCalledTimes(1);
    expect(compose.mock.calls[0][0].design.layout).toBe('bottom-left');

    runPrompt.mockClear();
    await expect(cover.designCoverArt(id, { onlyIfMissing: true })).resolves.toMatchObject({ skipped: true });
    expect(runPrompt).not.toHaveBeenCalled();
  });

  it('merges lettering edits saved while another edit is looking up fonts', async () => {
    const { id } = await projectWithThumbnail();
    const entered = Promise.withResolvers();
    const fonts = Promise.withResolvers();
    const listFonts = vi.fn(async () => []).mockImplementationOnce(() => {
      entered.resolve();
      return fonts.promise;
    });
    cover.__setCoverArtDepsForTests({ ...depsFor(), fonts: listFonts });
    const saving = cover.saveCoverDesign(id, { scale: 'small' });
    try {
      await entered.promise;
      await cover.saveCoverDesign(id, { titleColor: '#ff8800' });
    } finally {
      fonts.resolve([]);
    }
    const { project } = await saving;
    expect(project.publishKit.coverArt.design).toMatchObject({ scale: 'small', titleColor: '#ff8800' });
  });

  it('uses an image from history as a finished cover with no lettering, until a restyle sets it again', async () => {
    const { id } = await projectWithThumbnail();
    await mkdir(PATHS.images, { recursive: true });
    await writeFile(join(PATHS.images, 'finished-example.png'), 'png');
    const { project } = await cover.composeProjectCoverArt(id, { source: { kind: 'image', filename: 'finished-example.png' }, title: '', lettering: false });
    expect(project.publishKit.coverArt).toMatchObject({ lettering: false, source: { kind: 'image', filename: 'finished-example.png' } });
    expect(compose.mock.calls.at(-1)[0]).toMatchObject({ lettering: false, source: join(PATHS.images, 'finished-example.png') });
    // A recompose (a new crop) keeps it bare; a lettered cover still needs a title.
    await cover.composeProjectCoverArt(id, { focusX: 0.3 });
    expect(compose.mock.calls.at(-1)[0].lettering).toBe(false);
    await expect(cover.composeProjectCoverArt(id, { title: '', lettering: true })).rejects.toMatchObject({ status: 422 });

    const restyled = (await cover.designCoverArt(id, { direction: 'tiny type' })).project.publishKit.coverArt;
    expect(restyled.lettering).toBe(true);
    expect(compose.mock.calls.at(-1)[0].lettering).toBe(true);
  });

  it('sets the lettering from direct controls with no AI call, merging over the current design and re-setting the cover', async () => {
    const { id, thumb } = await projectWithThumbnail();
    await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
    await cover.designCoverArt(id);
    runPrompt.mockClear();
    compose.mockClear();

    const art = (await cover.saveCoverDesign(id, { scale: 'small', titleColor: '#ff8800', titleStyle: 'outline' })).project.publishKit.coverArt;
    expect(runPrompt).not.toHaveBeenCalled();
    // Only what the controls named changed; the rest of the drafted look stays.
    expect(art.design).toMatchObject({ layout: 'top-center', typeface: 'serif', scale: 'small', titleColor: '#ff8800', titleStyle: 'outline', tagLayout: 'opposite-corner' });
    expect(compose).toHaveBeenCalledTimes(1);
    expect(compose.mock.calls[0][0].design).toMatchObject({ scale: 'small', titleStyle: 'outline' });

    // An uploaded font is accepted by its id while it exists, and falls back to the default typeface once it is gone.
    const example = { id: 'example-font', family: 'Example Font', ext: 'ttf', width: 0.5 };
    cover.__setCoverArtDepsForTests({ ...depsFor(), fonts: async () => [example] });
    expect((await cover.saveCoverDesign(id, { typeface: 'font:example-font' })).project.publishKit.coverArt.design.typeface).toBe('font:example-font');
    expect(compose.mock.calls.at(-1)[0].fonts).toEqual([example]);
    cover.__setCoverArtDepsForTests({ ...depsFor(), fonts: async () => [] });
    expect((await cover.saveCoverDesign(id, { scale: 'large' })).project.publishKit.coverArt.design.typeface).toBe('sans');
  });

  it("starts a song's first design from the artist's saved style, offers uploaded fonts, and leaves an existing design's adjustment alone", async () => {
    const { id } = await projectWithThumbnail();
    const style = { key: 'example artist', name: 'Example Artist', design: { layout: 'bottom-center', typeface: 'mono', weight: 'black', titleColor: '#aabbcc' } };
    const artistStyle = vi.fn(async () => style);
    cover.__setCoverArtDepsForTests({ ...depsFor(), artistStyle, fonts: async () => [{ id: 'example-font', family: 'Example Font', ext: 'ttf', width: 0.5 }] });
    await cover.designCoverArt(id);
    expect(artistStyle).toHaveBeenCalledWith('Example Artist');
    const first = runPrompt.mock.calls.at(-1)[0].prompt;
    expect(first).toContain("The artist's saved style");
    expect(first).toContain('"titleColor":"#aabbcc"');
    expect(first).toContain('"font:example-font"');

    artistStyle.mockClear();
    await cover.designCoverArt(id, { direction: 'warmer' });
    expect(artistStyle).not.toHaveBeenCalled();
    expect(runPrompt.mock.calls.at(-1)[0].prompt).not.toContain("The artist's saved style");
  });

  it("sets a song with no design of its own in the artist's saved style, and keeps that as the song's design", async () => {
    const { id, thumb } = await projectWithThumbnail();
    const design = normalizeCoverDesign({ layout: 'top-left', typeface: 'condensed', titleColor: '#aabbcc' });
    const artistStyle = vi.fn(async () => ({ key: 'example artist', name: 'Example Artist', design }));
    cover.__setCoverArtDepsForTests({ ...depsFor(), artistStyle });
    const { project } = await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } });
    expect(artistStyle).toHaveBeenCalledWith('Example Artist');
    expect(compose.mock.calls[0][0].design).toEqual(design);
    expect(project.publishKit.coverArt.design).toEqual(design);

    // It is the song's own from then on: the style is not read again.
    artistStyle.mockClear();
    await cover.composeProjectCoverArt(id, { title: 'Example Retitle' });
    expect(artistStyle).not.toHaveBeenCalled();
    expect(compose.mock.calls[1][0].design).toEqual(design);
  });

  it('keeps the plain look for an artist with no saved style, and never reads a style for a cover used bare', async () => {
    const { id, thumb } = await projectWithThumbnail();
    const artistStyle = vi.fn(async () => null);
    cover.__setCoverArtDepsForTests({ ...depsFor(), artistStyle });
    const plain = (await cover.composeProjectCoverArt(id, { source: { kind: 'thumbnail', filename: thumb } })).project.publishKit.coverArt;
    expect(compose.mock.calls[0][0].design).toBeNull();
    expect(plain.design).toBeUndefined();

    artistStyle.mockClear();
    const bare = (await cover.composeProjectCoverArt(id, { lettering: false })).project.publishKit.coverArt;
    expect(artistStyle).not.toHaveBeenCalled();
    expect(bare.design).toBeUndefined();
  });

  it("queues on the install's own default image generator, never a fixed one", async () => {
    const { id } = await projectWithThumbnail();
    cover.__setCoverArtDepsForTests({
      compose, enqueue, jobStatus,
      runner: async () => ({ resolveProviderAndModel: async () => ({ provider: { id: 'example-provider' }, selectedModel: null }), runPromptThroughProvider: runPrompt }),
      getSettings: async () => ({ imageGen: { mode: 'local' } }),
      getPlatforms: async () => ({}),
      imageParams: async (_settings, route, common) => ({ ...common, provider: route.mode }),
      withStyle: async (_project, params) => params,
    });
    await cover.generateCoverArtSource(id);
    expect(enqueue.mock.calls[0][0].params.provider).toBe('local');
  });

  it('says so when image generation is not set up', async () => {
    const { id } = await projectWithThumbnail();
    defaultRoute.mockResolvedValueOnce(null);
    await expect(cover.generateCoverArtSource(id)).rejects.toMatchObject({ status: 409, code: 'COVER_ART_ROUTE_UNAVAILABLE' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  // #23018: the project's style references ride the cover request, so they choose the route.
  it('routes a style-referenced cover for input images', async () => {
    const { id } = await projectWithThumbnail();
    cover.__setCoverArtDepsForTests({ ...depsFor(), styleReferencePaths: async () => ['/example/style.png'] });
    await cover.generateCoverArtSource(id);
    expect(defaultRoute).toHaveBeenCalledExactlyOnceWith(expect.anything(), { needsInputImages: true });
  });

  describe('a cover that gains input images after its route is chosen', () => {
    const textRoute = { mode: 'external', model: null };
    const imageRoute = { mode: 'codex', model: null };
    const gainsImages = () => cover.__setCoverArtDepsForTests({
      ...depsFor(),
      defaultRoute: vi.fn(async (_settings, { needsInputImages }) => (needsInputImages ? imageRoute : textRoute)),
      styleReferencePaths: async () => [],
      withStyle: async (_project, params) => ({ ...params, referenceImagePaths: ['/example/style.png'] }),
    });

    it('fails loudly under a test runner', async () => {
      const { id } = await projectWithThumbnail();
      gainsImages();
      await expect(cover.generateCoverArtSource(id)).rejects.toThrow(/music-video cover art: the image backend was resolved for a text-only request/);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('is re-resolved once onto a backend that takes input images, and logs both modes', async () => {
      const { id } = await projectWithThumbnail();
      gainsImages();
      const env = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      try {
        const { project } = await cover.generateCoverArtSource(id);
        expect(enqueue.mock.calls[0][0].params.provider).toBe('codex');
        expect(project.publishKit.coverArt.pending.mode).toBe('codex');
        expect(log.mock.calls.flat().filter((line) => String(line).includes('gained input images'))).toEqual([
          '🖼️ music-video cover art: the request gained input images after routing; external → codex',
        ]);
      } finally {
        process.env.NODE_ENV = env.NODE_ENV;
        process.env.VITEST = env.VITEST;
        log.mockRestore();
      }
    });
  });
});

describe('cover lettering', () => {
  it('renders a store-size square JPEG from a wide still', async () => {
    const sharp = (await import('sharp')).default;
    const dir = join(PATHS.videoThumbnails, 'lettering');
    await mkdir(dir, { recursive: true });
    const source = join(dir, 'wide.png');
    await sharp({ create: { width: 640, height: 360, channels: 3, background: '#335577' } }).png().toFile(source);
    const out = join(dir, 'cover.jpg');
    await composeCoverArt({ source, out, title: 'Example Song', tag: 'Example Artist', size: 1000 });
    // Inspect bytes so libvips cannot retain a file mapping that blocks the
    // next overwrite on Windows. Production composes to a fresh filename.
    const meta = await sharp(await readFile(out)).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: 1000, height: 1000 });
    // Every layout renders (the vertical one rotates its line).
    for (const layout of ['top-center', 'center', 'vertical-left']) {
      await composeCoverArt({ source, out, title: 'A Much Longer Example Song Title Here', tag: 'Example Artist', design: { layout, backdrop: 'band', tagStyle: 'boxed', rule: true }, size: 600 });
      expect(await sharp(await readFile(out)).metadata()).toMatchObject({ width: 600, height: 600 });
    }

    // A finished cover is only squared and sized: nothing is set over it. The
    // source is one flat colour, so any lettering or backdrop shows up as variation.
    await composeCoverArt({ source, out, title: 'Example Song', tag: 'Example Artist', size: 600, lettering: false });
    expect(Math.max(...(await sharp(await readFile(out)).stats()).channels.map((c) => c.stdev))).toBeLessThan(2);

    // A portrait phone photo stored landscape with an EXIF rotation crops on the upright image.
    const rotated = join(dir, 'rotated.jpg');
    await sharp({ create: { width: 640, height: 360, channels: 3, background: '#775533' } }).jpeg().withMetadata({ orientation: 6 }).toFile(rotated);
    await composeCoverArt({ source: rotated, out, title: 'Example Song', focusX: 1, size: 1000 });
    expect(await sharp(await readFile(out)).metadata()).toMatchObject({ width: 1000, height: 1000 });
  });
});
