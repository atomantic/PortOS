import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Festival variants through their routes on the file-backed project store: the lines a variant
// renders with, its render landing beside the master, and an Unlisted YouTube publication.
const ROOT = () => lazyTempDataRoot('festival-variants-test-');
vi.mock('../lib/paths.js', async actual => makePathsProxy(await actual(), { dataRoot: ROOT }));
vi.mock('../lib/fileUtils.js', async actual => makePathsProxy(await actual(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { getSettings: vi.fn(async () => ({})), settingsEvents: new EventEmitter() };
});
const h = vi.hoisted(() => ({ variant: null, pages: [] }));
// The render is a stub: stand in for one that carries a filming location, so a copy goes up instead of it.
vi.mock('../lib/ffmpeg.js', async actual => ({ ...await actual(), withoutLocationTag: async (_path, outPath) => outPath }));
vi.mock('../services/musicVideo/render/render.js', () => ({
  renderMusicVideoVariant: vi.fn(async (_projectId, variant) => { h.variant = variant; return { jobId: 'job-variant-1' }; }),
}));
vi.mock('../services/musicVideo/publish/payloads.js', () => ({
  buildPublishPayload: vi.fn((_target, _project, { youtubeAiDisclosure }) => ({ youtubeAiDisclosure, video: { dir: 'videos', name: 'kit-master.mp4' }, title: 'Example Song', description: 'About the song', tags: [], thumbnail: null, captions: null })),
}));
vi.mock('../services/musicVideo/publish/browser.js', () => ({
  serializeBrowserOperation: (fn) => fn(),
  connectPortosBrowser: vi.fn(async () => ({ browser: { close: async () => {} }, context: { newPage: async () => { const page = { bringToFront: async () => {} }; h.pages.push(page); return page; } } })),
}));
vi.mock('../services/musicVideo/publish/youtube.js', () => ({
  youtubeAdapter: {
    prepare: vi.fn(async (_page, payload) => ({ title: payload.title, link: 'https://youtu.be/example01', visibility: payload.visibility })),
    submit: vi.fn(async () => ({ url: 'https://youtu.be/example01' })),
  },
}));

const { default: router } = await import('./musicVideoFestivalVariants.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { PATHS } = await import('../lib/fileUtils.js');
const { youtubeAdapter } = await import('../services/musicVideo/publish/youtube.js');
const { sanitizeRecordForWire } = await import('../lib/syncWire.js');

// Drive the routes over HTTP, mounted where musicVideo/index.js mounts them, with the
// production JSON parser and error middleware.
const app = express();
app.use(express.json());
app.use('/api/music-video', router);
app.use(errorMiddleware);
async function call(method, path, params, body) {
  const url = `/api/music-video${path.replace(/:(\w+)/g, (_, key) => encodeURIComponent(params[key]))}`;
  const pending = request(app)[method](url);
  const res = await (body === undefined || method === 'get' ? pending : pending.send(body));
  if (res.status >= 400) throw new Error(res.body?.error?.message || res.body?.error || `Request rejected with ${res.status}`);
  return res.body;
}
afterAll(cleanupTempDataRoots);

const READY = {
  renderHistoryId: 'master-1',
  titleCard: { enabled: true, title: 'Example Song', artist: 'Example Artist', year: '2026', extra: '', style: 'mtv', startSec: 2, endSec: 8 },
  creditsOutro: { enabled: true, title: 'Example Song', artist: 'Example Artist', lines: [{ role: 'Directed by', name: 'Example Director' }] },
};

describe('festival variant routes', () => {
  it('renders a variant with the festival on the title card and credits, then publishes it Unlisted once', async () => {
    const project = await projects.createProject({ name: 'Example Film' });
    const id = project.id;
    const created = await call('post', '/:id/festival-variants', { id }, { festival: '  Example AI Film Festival  ' });
    expect(created.blocker).toMatch(/Render the final video first/);
    const [variant] = created.variants;
    expect(variant).toMatchObject({ festival: 'Example AI Film Festival', renderState: 'none',
      lines: { titleCardLine: 'Example AI Film Festival', creditsRole: 'Official submission', creditsLine: 'Example AI Film Festival' } });
    await expect(call('post', '/:id/festival-variants', { id }, { festival: 'example ai film festival' })).rejects.toThrow(/already has a variant/);
    await expect(call('post', '/:id/festival-variants/:variantId/render', { id, variantId: variant.id })).rejects.toThrow(/Render the final video first/);

    await projects.updateProject(id, { ...READY, publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'yes' } } } });
    const params = { id, variantId: variant.id };
    expect(await call('post', '/:id/festival-variants/:variantId/render', params)).toEqual({ jobId: 'job-variant-1' });
    const rendered = h.variant.apply(await projects.getProject(id));
    expect(rendered.titleCard).toMatchObject({ title: 'Example Song', extra: 'Example AI Film Festival' });
    expect(rendered.creditsOutro.lines).toEqual([{ role: 'Directed by', name: 'Example Director' }, { role: 'Official submission', name: 'Example AI Film Festival' }]);

    // The job's terminal write applies only the variant's record; the master stays the final.
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, ...h.variant.record(current, { jobId: 'job-variant-1', filename: 'variant.mp4', renderedAt: '2026-11-29T00:00:00.000Z' }) } }));
    let listed = await call('get', '/:id/festival-variants', { id });
    expect(listed.variants[0]).toMatchObject({ renderState: 'current', download: '/data/videos/variant.mp4', publications: { 'youtube-unlisted': { state: 'none' } } });
    expect((await projects.getProject(id)).renderHistoryId).toBe('master-1');
    // Renders name this install's files, so variants stay off the peer wire.
    expect(sanitizeRecordForWire('musicVideoProject', await projects.getProject(id))).not.toHaveProperty('festivalVariants');

    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'variant.mp4'), 'video');
    await projects.updateProject(id, { publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'studio' } } } });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', { ...params, destination: 'youtube-unlisted' })).rejects.toThrow(/Choose the release’s truthful YouTube AI disclosure/);
    expect(youtubeAdapter.prepare).not.toHaveBeenCalled();
    await projects.updateProject(id, { publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'yes' } } } });
    listed = await call('post', '/:id/festival-variants/:variantId/publish/:destination', { ...params, destination: 'youtube-unlisted' });
    expect(youtubeAdapter.prepare).toHaveBeenCalledWith(h.pages[0], expect.objectContaining({
      visibility: 'unlisted', youtubeAiDisclosure: 'yes', title: 'Example Song (Example AI Film Festival)', video: { path: expect.stringMatching(/portos-share-.*variant\.mp4$/) },
    }));
    expect(listed.variants[0].publications['youtube-unlisted']).toMatchObject({ state: 'current', url: 'https://youtu.be/example01', historyId: 'job-variant-1' });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', { ...params, destination: 'youtube-unlisted' })).rejects.toThrow(/Publish again/);
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', { ...params, destination: 'vimeo' })).rejects.toThrow(/Validation failed/);

    // A changed line makes the render, and so the link, stale.
    listed = await call('patch', '/:id/festival-variants/:variantId', params, { titleCardLine: 'Official Selection · Example AI Film Festival' });
    expect(listed.variants[0]).toMatchObject({ renderState: 'stale', publications: { 'youtube-unlisted': { state: 'stale' } } });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', { ...params, destination: 'youtube-unlisted' })).rejects.toThrow(/Render the Example AI Film Festival variant first/);

    // A clone keeps the festival lines but not this final's renders and links.
    const clone = await projects.cloneProjectWith(id, {});
    expect(clone.festivalVariants[0]).toMatchObject({ festival: 'Example AI Film Festival', render: null, published: {} });

    listed = await call('delete', '/:id/festival-variants/:variantId', params);
    expect(listed.variants).toEqual([]);
  });

  it('does not submit even an Unlisted upload if Studio did not confirm the AI disclosure', async () => {
    const { id } = await projects.createProject({ name: 'Synthetic festival release' });
    await projects.updateProject(id, { ...READY, publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'no' } } } });
    const created = await call('post', '/:id/festival-variants', { id }, { festival: 'Synthetic Festival' });
    const variantId = created.variants[0].id;
    const params = { id, variantId, destination: 'youtube-unlisted' };
    await call('post', '/:id/festival-variants/:variantId/render', params);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, ...h.variant.record(current, { jobId: 'job-variant-1', filename: 'disclosure-variant.mp4', renderedAt: '2026-11-29T00:00:00.000Z' }) } }));
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'disclosure-variant.mp4'), 'video');
    const signIn = new ServerError('Sign in first', { status: 409, code: 'PUBLISH_LOGIN_REQUIRED' });
    youtubeAdapter.prepare.mockRejectedValueOnce(signIn);
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params)).rejects.toThrow(/Sign in first/);
    expect((await call('get', '/:id/festival-variants', { id })).variants[0].publications['youtube-unlisted']).not.toHaveProperty('pending');

    youtubeAdapter.prepare.mockResolvedValueOnce({ visibility: 'unlisted', aiDisclosureNeedsReview: true });
    const before = youtubeAdapter.submit.mock.calls.length;
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params)).rejects.toThrow(/AI disclosure needs your review/);
    expect(youtubeAdapter.submit).toHaveBeenCalledTimes(before);
    let publication = (await call('get', '/:id/festival-variants', { id })).variants[0].publications['youtube-unlisted'];
    expect(publication).toMatchObject({ state: 'none', pending: { historyId: 'job-variant-1', startedAt: expect.any(String) } });
    expect((await projects.getProject(id)).festivalVariants[0].pendingPublication).toMatchObject({ 'youtube-unlisted': publication.pending });
    const clone = await projects.cloneProjectWith(id, {});
    expect(clone.festivalVariants[0].pendingPublication).toBeUndefined();
    const prepared = youtubeAdapter.prepare.mock.calls.length;
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params)).rejects.toThrow(/previous upload may have left a Studio draft/);
    expect(youtubeAdapter.prepare).toHaveBeenCalledTimes(prepared);
    expect(youtubeAdapter.submit).toHaveBeenCalledTimes(before);
    youtubeAdapter.prepare.mockRejectedValueOnce(signIn);
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params, { uploadAgain: true })).rejects.toThrow(/Sign in first/);
    expect((await call('get', '/:id/festival-variants', { id })).variants[0].publications['youtube-unlisted'].pending).toEqual(publication.pending);

    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    youtubeAdapter.prepare.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      return { visibility: 'unlisted' };
    });
    const retry = call('post', '/:id/festival-variants/:variantId/publish/:destination', params, { uploadAgain: true });
    try {
      await entered.promise;
      await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params, { uploadAgain: true })).rejects.toThrow(/already running/);
      expect(youtubeAdapter.prepare).toHaveBeenCalledTimes(prepared + 2);
    } finally { gate.resolve(); }
    publication = (await retry).variants[0].publications['youtube-unlisted'];
    expect(publication).toMatchObject({ state: 'current', url: 'https://youtu.be/example01' });
    expect(publication).not.toHaveProperty('pending');

    // A later attempted re-publication must not erase the earlier receipt.
    youtubeAdapter.prepare.mockResolvedValueOnce({ visibility: 'unlisted', aiDisclosureNeedsReview: true });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params, { again: true })).rejects.toThrow(/AI disclosure needs your review/);
    publication = (await call('get', '/:id/festival-variants', { id })).variants[0].publications['youtube-unlisted'];
    expect(publication).toMatchObject({ state: 'current', url: 'https://youtu.be/example01', pending: { historyId: 'job-variant-1' } });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params, { again: true })).rejects.toThrow(/previous upload may have left a Studio draft/);
  });

  it.each(['disclosure', 'render', 'reservation'])('holds the upload if its exact %s changes during preparation', async changed => {
    const { id } = await projects.createProject({ name: 'Synthetic deferred release' });
    await projects.updateProject(id, { ...READY, publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'yes' } } } });
    const created = await call('post', '/:id/festival-variants', { id }, { festival: 'Synthetic Festival' });
    const variantId = created.variants[0].id;
    const params = { id, variantId, destination: 'youtube-unlisted' };
    await call('post', '/:id/festival-variants/:variantId/render', params);
    await projects.mutateProjectRecord(id, current => ({ project: { ...current, ...h.variant.record(current, { jobId: 'job-variant-1', filename: 'deferred-variant.mp4', renderedAt: '2026-11-29T00:00:00.000Z' }) } }));
    await mkdir(PATHS.videos, { recursive: true });
    await writeFile(join(PATHS.videos, 'deferred-variant.mp4'), 'video');
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    youtubeAdapter.prepare.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      return { visibility: 'unlisted' };
    });
    const submits = youtubeAdapter.submit.mock.calls.length;
    const upload = call('post', '/:id/festival-variants/:variantId/publish/:destination', params);
    const result = upload.catch(err => err);
    let original;
    try {
      await entered.promise;
      original = (await projects.getProject(id)).festivalVariants[0].pendingPublication['youtube-unlisted'];
      expect(original.attemptId).toEqual(expect.any(String));
      if (changed === 'disclosure') await projects.updateProject(id, { publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'studio' } } } });
      if (changed === 'render') await projects.updateProject(id, { renderHistoryId: 'later-master' });
      if (changed === 'reservation') await projects.mutateProjectRecord(id, current => ({ project: { ...current,
        festivalVariants: current.festivalVariants.map(variant => ({ ...variant, pendingPublication: undefined })),
      } }));
    } finally { gate.resolve(); }
    expect(await result).toMatchObject({ message: expect.stringContaining('changed while preparing') });
    expect(youtubeAdapter.submit).toHaveBeenCalledTimes(submits);
    const publication = (await call('get', '/:id/festival-variants', { id })).variants[0].publications['youtube-unlisted'];
    expect(publication).toMatchObject({ state: 'none', pending: original });
    await expect(call('post', '/:id/festival-variants/:variantId/publish/:destination', params)).rejects.toThrow(/previous upload may have left a Studio draft/);
  });

  it('refuses a variant with no festival name', async () => {
    const project = await projects.createProject({ name: 'Example Film' });
    await expect(call('post', '/:id/festival-variants', { id: project.id }, { festival: '   ' })).rejects.toThrow(/Validation failed/);
  });
});
