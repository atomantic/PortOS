import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  catalogDispatch,
  fileUtils,
  access,
  mkdir,
  mkdtemp,
  writeFile,
  rm,
  getImageModels,
  downloadHfRepo,
  remoteDelete,
  mediaUsage,
  imageGen,
  mediaJobQueue,
  getSettings,
  app,
} from './fixtures/imageGen.testFixtures.js';
import { basename, dirname, join as pathJoin } from 'node:path';
import { tmpdir } from 'node:os';
import { request, startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { expectHostDetailsHidden } from '../test/helpers/hostControlTestHarness.js';
import { repoToDirName } from '../lib/hfCache.js';
import imageGenRoutes from './imageGen.js';

const catalogViewEditAttachment = vi.hoisted(() => vi.fn());
vi.mock('../services/catalog/catalogViewEdit.js', () => ({ catalogViewEditAttachment }));

describe('Image Gen Routes', () => {
  describe('pinned Hugging Face snapshots', () => {
    const modelsPath = '/api/image-gen/models';
    const revision = 'a'.repeat(40);
    const otherRevision = 'b'.repeat(40);
    const model = { id: 'example-model', runner: 'z-image', repo: 'org/model', revision };
    const flux2 = {
      ...model, runner: 'flux2',
      textEncoderRepo: 'org/encoder', textEncoderRevision: 'c'.repeat(40),
      tokenizerRepo: 'org/tokenizer', tokenizerRevision: 'd'.repeat(40),
      basePipelineRepo: 'org/base', basePipelineRevision: 'e'.repeat(40),
      kvRepo: 'org/kv', kvRevision: 'f'.repeat(40),
    };
    let cache;
    let previousCache;
    beforeEach(async () => {
      cache = await mkdtemp(pathJoin(tmpdir(), 'portos-image-hf-'));
      previousCache = process.env.HF_HUB_CACHE;
      process.env.HF_HUB_CACHE = cache;
    });
    afterEach(async () => {
      if (previousCache === undefined) delete process.env.HF_HUB_CACHE;
      else process.env.HF_HUB_CACHE = previousCache;
      downloadHfRepo.mockReset();
      await rm(cache, { recursive: true, force: true });
    });

    const weightName = 'weights.bin';
    const snapshot = (repo, pin) => pathJoin(cache, repoToDirName(repo), 'snapshots', pin);
    const writeWeights = async (repo, pin, contents = 'fixture') => {
      await mkdir(snapshot(repo, pin), { recursive: true });
      await writeFile(pathJoin(snapshot(repo, pin), weightName), contents);
    };

    it('downloads just the Omni transformer and shared Qwen files, keeping the stock model unavailable', async () => {
      const { getShippedMediaRegistry } = await vi.importActual('../lib/mediaModels.js');
      const { image } = getShippedMediaRegistry();
      const omni = image.find(m => m.id === 'qwen-image-2.1-omni-fp8');
      const stock = image.find(m => m.id === 'qwen-image-2.1');
      const header = Buffer.from(JSON.stringify({ t: { dtype: 'U8', shape: [1], data_offsets: [0, 1] } }));
      const length = Buffer.alloc(8);
      length.writeBigUInt64LE(BigInt(header.length));
      const tensor = Buffer.concat([length, header, Buffer.of(1)]);
      downloadHfRepo.mockImplementation(({ repo, revision, only }) => ({
        promise: Promise.all(only.map(async file => {
          const path = pathJoin(snapshot(repo, revision), file);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, file.endsWith('.safetensors') ? tensor : '{}');
        })).then(() => ({ ok: true })),
        kill: vi.fn(),
      }));
      getImageModels.mockReturnValueOnce([omni, stock]);
      const response = await request(app).post(`${modelsPath}/${omni.id}/download`);
      expect(response.text).toContain('"type":"complete"');
      expect(downloadHfRepo.mock.calls.map(([{ repo, revision, only }]) => [repo, revision, only])).toEqual([
        [omni.repo, omni.revision, omni.repoFiles],
        [stock.repo, stock.revision, omni.requiredWeights[0].files],
      ]);
      getImageModels.mockReturnValueOnce([omni, stock]);
      const status = await request(app).get(`${modelsPath}/status`);
      expect(status.body).toMatchObject([
        { id: omni.id, cached: true, pendingRepos: [] },
        { id: stock.id, cached: false, pendingRepos: [stock.repo] },
      ]);
    });

    it.each([
      ['a whole repo', model, [[model.repo, revision]]],
      ['legacy mflux FLUX.1 dev', { id: 'dev', revision, steps: 20, guidance: 3.5 }, [['black-forest-labs/FLUX.1-dev', revision]]],
      ['FLUX.2 with auxiliaries', flux2, [
        [flux2.repo, revision], [flux2.textEncoderRepo, flux2.textEncoderRevision],
        [flux2.tokenizerRepo, flux2.tokenizerRevision], [flux2.basePipelineRepo, flux2.basePipelineRevision],
        [flux2.kvRepo, flux2.kvRevision],
      ]],
    ])('uses exact revisions for %s across status, download, verify, and repair', async (_name, entry, sources) => {
      const repos = sources.map(([repo]) => repo);
      const pending = sources.length > 1 ? sources.slice(1) : sources;
      for (const repo of repos) await writeWeights(repo, otherRevision);
      if (sources.length > 1) await writeWeights(entry.repo, entry.revision);
      getImageModels.mockReturnValue([entry]);
      try {
        const status = await request(app).get(`${modelsPath}/status`);
        expect(status.body).toEqual([expect.objectContaining({
          id: entry.id, cached: false, requiredRepos: repos, pendingRepos: pending.map(([repo]) => repo), integrity: null,
        })]);

        downloadHfRepo.mockImplementation(({ repo, revision: pin }) => ({
          promise: writeWeights(repo, pin).then(() => ({ ok: true, sizeBytes: 7 })),
          kill: vi.fn(),
        }));
        const downloaded = await request(app).post(`${modelsPath}/${entry.id}/download`);
        expect(downloaded.text).toContain('"type":"complete"');
        expect(downloadHfRepo.mock.calls.map(([spec]) => [spec.repo, spec.revision])).toEqual(pending);
        const cached = await request(app).get(`${modelsPath}/status`);
        expect(cached.body[0]).toMatchObject({ cached: true, pendingRepos: [], integrity: { status: 'ok' } });

        for (const [repo, pin] of sources) await writeWeights(repo, pin, '');
        const verified = await request(app).post(`${modelsPath}/verify`).send({ modelId: entry.id, deep: true });
        expect(verified.body).toMatchObject({ deep: true, models: [{ id: entry.id, status: 'bad' }] });
        expect(verified.body.models[0].badFiles).toHaveLength(sources.length);
        const repaired = await request(app).post(`${modelsPath}/${entry.id}/repair`).send({ deep: true });
        expect(repaired.body).toEqual({ deep: true, repos, deleted: repos.map(repo => ({ repo, name: weightName })) });
        for (const [repo, pin] of sources) {
          await expect(access(pathJoin(snapshot(repo, pin), weightName))).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(access(pathJoin(snapshot(repo, otherRevision), weightName))).resolves.toBeUndefined();
        }
      } finally {
        getImageModels.mockImplementation((await vi.importActual('../lib/mediaModels.js')).getImageModels);
      }
    });
  });

  it('removes both the multipart upload and its staged copy when queue submission fails', async () => {
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex: { enabled: true } } });
    mediaJobQueue.enqueueJob.mockRejectedValueOnce(new Error('Synthetic queue failure'));
    const unlink = vi.spyOn(fileUtils, 'unlinkGuarded');
    const server = await startLoopbackServer(app);
    try {
      const form = new FormData();
      form.set('prompt', 'a red cube');
      form.set('initImage', new Blob(['synthetic image'], { type: 'image/png' }), 'reference.png');
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/image-gen/generate`, { method: 'POST', body: form });
      expect(response.status).toBe(500);
      await response.json();
      const stagedPath = mediaJobQueue.enqueueJob.mock.calls[0][0].params.initImagePath;
      expect(stagedPath).toBe(pathJoin(fileUtils.PATHS.imageRefs, basename(stagedPath)));
      const uploadPath = unlink.mock.calls.map(([path]) => path).find(path => path !== stagedPath);
      expect(uploadPath).toBeTruthy();
      await expect(access(uploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
      unlink.mockRestore();
      await closeLoopbackServer(server);
    }
  });

  it('removes a staged reference after local model validation fails and preserves the gallery reference', async () => {
    const galleryName = 'dispatch-owned-by-gallery.png';
    await mkdir(fileUtils.PATHS.images, { recursive: true });
    const galleryPath = pathJoin(fileUtils.PATHS.images, galleryName);
    await writeFile(galleryPath, 'synthetic gallery image');
    getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { modelId: 'flux2-klein-9b' } } });
    const copy = vi.spyOn(fileUtils, 'copyFileGuarded');
    const server = await startLoopbackServer(app);
    try {
      const form = new FormData();
      form.set('prompt', 'a red cube');
      form.set('modelId', 'unknown-fixture-model');
      form.set('referenceImageFiles', galleryName);
      form.set('referenceImage1', new Blob(['synthetic reference'], { type: 'image/png' }), 'uploaded.png');
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/image-gen/generate`, { method: 'POST', body: form });
      expect([response.status, (await response.json()).code]).toEqual([400, 'IMAGE_GEN_UNKNOWN_MODEL']);
      expect(copy).toHaveBeenCalledOnce();
      const [uploadPath, stagedPath] = copy.mock.calls[0];
      await expect(access(uploadPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(galleryPath)).resolves.toBeUndefined();
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
      await closeLoopbackServer(server);
    }
  });

  // Uniquely catches the HTTP schema stripping the catalog basis before preparation.
  it('accepts current unapproved catalog references and refuses a stale page before queueing', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    for (const file of ['catalog-live.png', 'catalog-updated.png']) await writeFile(pathJoin(fileUtils.PATHS.images, file), 'fixture');
    const basis = 'a'.repeat(64);
    const project = { scenes: [{ sceneId: 's1' }], castAndSets: { source: 'catalog',
      catalogCheckin: { approved: false, problems: [], items: [], basis } } };
    catalogDispatch.getProject.mockResolvedValue(project);
    catalogDispatch.hydrate.mockImplementation(async value => value);
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex: { enabled: true } } });
    const body = { mode: 'codex', prompt: 'A synthetic scene', referenceImageFiles: ['catalog-live.png'],
      musicVideo: { projectId: 'mv-example', sceneId: 's1', catalogBasis: basis } };
    try {
      const current = await request(app).post('/api/image-gen/generate').send(body);
      expect(current.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({
        musicVideo: { catalogBasis: basis }, musicVideoCatalogBasis: basis,
        referenceImagePaths: [pathJoin(fileUtils.PATHS.images, 'catalog-live.png')],
      });
      project.castAndSets.catalogCheckin.basis = 'b'.repeat(64);
      mediaJobQueue.enqueueJob.mockClear();
      const stale = await request(app).post('/api/image-gen/generate').send(body);
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('CAST_SETS_CATALOG_REFERENCE_CHANGED');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      const refreshed = await request(app).post('/api/image-gen/generate').send({ ...body,
        referenceImageFiles: ['catalog-updated.png'], musicVideo: { ...body.musicVideo, catalogBasis: project.castAndSets.catalogCheckin.basis } });
      expect(refreshed.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths)
        .toEqual([pathJoin(fileUtils.PATHS.images, 'catalog-updated.png')]);
    } finally {
      catalogDispatch.getProject.mockResolvedValue(null);
      getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
    }
  });

  it('deletes an image on the machine that owns it and reports a pending delete as pending', async () => {
    const res = await request(app).delete('/api/image-gen/fox.png');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'pending', pendingDelete: { peerId: 'rec-owner', queuedAt: '2026-01-01T00:00:00.000Z' }, peerName: 'Example Owner' });
    expect(remoteDelete.deleteMediaAnywhere).toHaveBeenCalledWith('image', 'fox.png');
    const cancel = await request(app).post('/api/image-gen/fox.png/cancel-delete');
    expect(cancel.body).toEqual({ ok: true, cancelled: true });
    expect(remoteDelete.cancelPendingDelete).toHaveBeenCalledWith('image', 'fox.png');
  });

  it('refuses to delete an image records still use until the user forces it', async () => {
    const { ServerError } = await import('../lib/errorHandler.js');
    const usages = [{ source: 'music-video', label: 'Music video', id: 'mv-1', title: 'Example', role: 'Shot 1', href: '/music-video/mv-1/scene/s-1' }];
    mediaUsage.assertMediaDeletable.mockImplementation(async (key, { force }) => {
      if (!force) throw new ServerError('In use', { status: 409, code: 'MEDIA_IN_USE', context: { usages } });
    });
    const refused = await request(app).delete('/api/image-gen/fox.png');
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'MEDIA_IN_USE', context: { usages } });
    expect(remoteDelete.deleteMediaAnywhere).not.toHaveBeenCalled();
    const forced = await request(app).delete('/api/image-gen/fox.png?force=1');
    expect(forced.status).toBe(200);
    expect(mediaUsage.assertMediaDeletable).toHaveBeenLastCalledWith('image:fox.png', { force: true });
    expect(remoteDelete.deleteMediaAnywhere).toHaveBeenCalledWith('image', 'fox.png');
    mediaUsage.assertMediaDeletable.mockImplementation(async () => {});
  });

  it('binds quick-edit preview to provider defaults and persists the exact composition without changing authored text', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    await writeFile(pathJoin(fileUtils.PATHS.images, 'quick-edit-prompt.png'), 'reviewed bytes');
    const body = { prompt: '  Make the coat red.  ', quickEdit: true, referenceImageFiles: ['quick-edit-prompt.png'] };
    const settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    getSettings.mockResolvedValue(settings);
    const preview = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, reviewReference: true });
    expect(preview.status).toBe(200);
    expect(preview.body.sentPrompt).toContain('Edit the reference image:   Make the coat red.  . Keep everything else');
    expect(preview.body.promptAdditions.map(a => a.id)).toEqual(['quick-edit-prefix', 'quick-edit-preservation', 'agent-instructions']);
    const reviewed = { ...body, reviewedReferenceDigest: preview.body.reviewedReferenceDigest, reviewedPromptDigest: preview.body.reviewedPromptDigest };
    getSettings.mockResolvedValue({ imageGen: { ...settings.imageGen, codex: { enabled: true, model: 'changed-model' } } });
    const stale = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('REVIEWED_PROMPT_CHANGED');
    expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    getSettings.mockResolvedValue(settings);
    const sent = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(sent.status).toBe(200);
    const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
    expect(params.authoredPrompt).toBe(body.prompt);
    expect(params.sentPrompt).toBe(preview.body.sentPrompt);
    expect(params.promptAdditions).toEqual(preview.body.promptAdditions.slice(0, 2));
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
  });

  it('queues a reviewed contextual view edit with durable unassigned candidate lineage', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    await writeFile(pathJoin(fileUtils.PATHS.images, 'view-source.png'), 'reviewed bytes');
    getSettings.mockResolvedValue({ imageGen: { mode: 'codex', codex: { enabled: true } } });
    const context = { slot: 'front', mediaKey: 'view-source.png', kind: 'reference' };
    const tag = { ingredientId: 'record', kind: 'reference', role: 'view-edit:front',
      library: { guide: false, derivedFrom: { mediaKey: 'view-source.png', kind: 'reference' } } };
    catalogViewEditAttachment.mockResolvedValue(tag);
    const body = { prompt: 'Change trim', quickEdit: true, referenceImageFiles: ['view-source.png'],
      catalogIngredientId: 'record', catalogMediaKind: 'reference', catalogViewEdit: context };
    const preview = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, reviewReference: true });
    expect(preview.status).toBe(200);
    const reviewed = { ...body, reviewedReferenceDigest: preview.body.reviewedReferenceDigest, reviewedPromptDigest: preview.body.reviewedPromptDigest };
    const sent = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(sent.status).toBe(200);
    expect(catalogViewEditAttachment).toHaveBeenCalledWith('record', context);
    const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
    expect(params.catalogAttach).toEqual(tag);
    expect(params.catalogViewEdit).toBeUndefined();
    mediaJobQueue.enqueueJob.mockClear();
    const mismatched = await request(app).post('/api/image-gen/generate').send({ ...reviewed, catalogViewEdit: { ...context, mediaKey: 'other.png' } });
    expect(mismatched.status).toBe(400);
    const { ServerError } = await import('../lib/errorHandler.js');
    catalogViewEditAttachment.mockRejectedValueOnce(new ServerError('The view changed', { status: 409, code: 'CATALOG_VIEW_CHANGED' }));
    const stale = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(stale.status).toBe(409);
    expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
  });

  it('sends a catalog image-reference file after the edited image and refuses one replaced after review', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    await fileUtils.ensureDir(fileUtils.PATHS.imageRefs);
    const extra = pathJoin(fileUtils.PATHS.imageRefs, 'quick-edit-place.png');
    await writeFile(pathJoin(fileUtils.PATHS.images, 'quick-edit-subject.png'), 'subject bytes');
    await writeFile(extra, 'place bytes');
    const body = { prompt: 'Put her in the rink from image 2', quickEdit: true, referenceImageFiles: ['quick-edit-subject.png', 'quick-edit-place.png'] };
    const settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    getSettings.mockResolvedValue(settings);
    const preview = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, reviewReference: true });
    expect(preview.status).toBe(200);
    expect(preview.body.sentPrompt).toContain('Edit the first reference image: Put her in the rink from image 2. Use the other reference images only as visual references for this change. Keep everything else');
    expect(preview.body.promptAdditions.map(a => a.id).slice(0, 3)).toEqual(['quick-edit-prefix', 'quick-edit-references', 'quick-edit-preservation']);
    expect(preview.body.referenceImages.map(r => r.source)).toEqual(['Input image 1 · Image to edit', 'Input image 2 · Visual reference']);
    expect(preview.body.reviewedReferenceImage).toContain(Buffer.from('subject bytes').toString('base64'));
    const reviewed = { ...body, reviewedReferenceDigest: preview.body.reviewedReferenceDigest, reviewedPromptDigest: preview.body.reviewedPromptDigest };
    const sent = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(sent.status).toBe(200);
    expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths.map(p => p.split(/[/\\]/).pop())).toEqual(['quick-edit-subject.png', 'quick-edit-place.png']);
    expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths[1]).toBe(extra);
    await writeFile(extra, 'replacement bytes');
    const stale = await request(app).post('/api/image-gen/generate').send(reviewed);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('REVIEWED_PROMPT_CHANGED');
    getSettings.mockResolvedValue({ imageGen: { mode: 'agy', agy: { enabled: true } } });
    const files = ['a', 'b', 'c', 'd'].map(name => `quick-edit-many-${name}.png`);
    for (const file of files) await writeFile(pathJoin(fileUtils.PATHS.images, file), file);
    const over = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, referenceImageFiles: files, reviewReference: true });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('TOO_MANY_INPUT_IMAGES');
    getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
  });

  it('refuses complete quick-edit prompts over the limit with a count before queue admission', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    await writeFile(pathJoin(fileUtils.PATHS.images, 'quick-edit-limit.png'), 'reviewed bytes');
    getSettings.mockResolvedValueOnce({ imageGen: { mode: 'codex', codex: { enabled: true } } });
    const response = await request(app).post('/api/image-gen/prompt-preview').send({
      prompt: 'x'.repeat(31999), quickEdit: true, referenceImageFiles: ['quick-edit-limit.png'], reviewReference: true,
    });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/\d+\/32000 characters/);
    expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
  });

  it('rejects a reference replaced after preview before admitting a quick edit', async () => {
    await fileUtils.ensureDir(fileUtils.PATHS.images);
    const path = pathJoin(fileUtils.PATHS.images, 'quick-edit-reviewed.png');
    await writeFile(path, 'reviewed bytes');
    const body = { prompt: 'Change the coat', mode: 'codex', referenceImageFiles: ['quick-edit-reviewed.png'] };
    const settings = { imageGen: { mode: 'codex', codex: { enabled: true } } };
    getSettings.mockResolvedValueOnce(settings);
    const preview = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, reviewReference: true });
    expect(preview.status).toBe(200);
    expect(preview.body.reviewedReferenceImage).toContain(Buffer.from('reviewed bytes').toString('base64'));
    await writeFile(path, 'replacement bytes');
    getSettings.mockResolvedValueOnce(settings);
    const response = await request(app).post('/api/image-gen/generate').send({ ...body, reviewedReferenceDigest: preview.body.reviewedReferenceDigest });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('REVIEWED_REFERENCE_CHANGED');
    expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
  });

  describe('GET /api/image-gen/gallery', () => {
    it('answers a first page of 50, under 400 KB, without parameters', async () => {
      imageGen.local.listGallery.mockResolvedValue(Array.from({ length: 500 }, (_, i) => ({
        filename: `example-${i}.png`, path: `/data/images/example-${i}.png`, prompt: 'p'.repeat(4_200),
      })));
      const response = await request(app).get('/api/image-gen/gallery');
      expect(response.body).toMatchObject({ total: 500, limit: 50, offset: 0 });
      expect(response.body.items).toHaveLength(50);
      expect(Buffer.byteLength(response.text)).toBeLessThan(400_000);
    });

    it('pages and searches the test disk fallback', async () => {
      const items = [
        { filename: 'a.png', prompt: 'red fox', path: '/data/images/a.png', seed: 42 },
        { filename: 'b.png', prompt: 'red fox', path: '/data/images/b.png' },
        { filename: 'c.png', prompt: 'blue fox', hidden: true },
      ];
      imageGen.local.listGallery.mockResolvedValue(items);
      const page = await request(app).get('/api/image-gen/gallery?limit=1&offset=1&q=red&hidden=false');
      expect(page.status).toBe(200);
      expect(page.body).toEqual({ items: [items[1]], total: 2, limit: 1, offset: 1 });
      const summary = await request(app).get('/api/image-gen/gallery?limit=5&hidden=false&summary=true');
      expect(summary.body).toEqual({ items: items.slice(0, 2), total: 2, hiddenTotal: 1, limit: 5, offset: 0 });
      const preview = await request(app).get('/api/image-gen/gallery?limit=1&filename=c.png');
      expect(preview.body).toEqual({ items: [items[2]], total: 1, limit: 1, offset: 0 });
      const empty = await request(app).get('/api/image-gen/gallery?q=missing');
      expect(empty.body).toEqual({ items: [], total: 0, limit: 50, offset: 0 });
    });

    it('excludes timeline renders from clip search totals and pages when requested', async () => {
      const historyFile = pathJoin(fileUtils.PATHS.data, 'video-history.json');
      const videos = [
        { id: 'render', filename: 'render.mp4', prompt: 'red fox', timelineProjectId: 'p1', createdAt: '2026-01-04' },
        { id: 'second', filename: 'second.mp4', prompt: 'red fox', createdAt: '2026-01-03' },
        { id: 'hidden', filename: 'hidden.mp4', prompt: 'red fox', hidden: true, createdAt: '2026-01-02' },
        { id: 'first', filename: 'first.mp4', prompt: 'red fox', createdAt: '2026-01-01' },
      ];
      await writeFile(historyFile, JSON.stringify(videos), { flag: 'wx' });
      const url = '/api/image-gen/gallery?kind=video&media=true&hidden=false&compact=true&limit=1';
      try {
        const first = await request(app).get(`${url}&excludeTimelineRenders=true`);
        expect(first.status).toBe(200);
        expect(first.body).toMatchObject({ total: 2, items: [{ kind: 'video', data: { id: 'second' } }] });

        const next = await request(app).get(`${url}&excludeTimelineRenders=true&q=red+fox&offset=1`);
        expect(next.status).toBe(200);
        expect(next.body).toMatchObject({ total: 2, items: [{ kind: 'video', data: { id: 'first' } }] });

        const all = await request(app).get(url);
        expect(all.body).toMatchObject({ total: 3, items: [{ kind: 'video', data: { id: 'render' } }] });
      } finally {
        await rm(historyFile, { force: true });
      }
    });

    it.each(['0', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects an invalid video size threshold %s', async value => {
      expect((await request(app).get(`/api/image-gen/gallery?videoSizeOverBytes=${value}`)).status).toBe(400);
    });

    it('filters the gallery to original files on this machine when requested', async () => {
      const items = [{ filename: 'local-filter.png' }, { filename: 'hosted-filter.png' }];
      imageGen.local.listGallery.mockResolvedValue(items);
      await mkdir(fileUtils.PATHS.images, { recursive: true });
      await writeFile(pathJoin(fileUtils.PATHS.images, items[0].filename), 'local image');
      const page = await request(app).get('/api/image-gen/gallery?localOnly=true&summary=true');
      expect(page.status).toBe(200);
      expect(page.body).toMatchObject({ items: [items[0]], total: 1, hiddenTotal: 0 });
    });

    // #8292: migrated consumers opt into compact card rows; search and visible
    // counts still read the full stored metadata, and older callers keep full records.
    it('projects compact visible rows on request while searching the full prompt', async () => {
      const longPrompt = 'harbor at dawn '.repeat(60) + 'lighthouse';
      const items = [
        { filename: 'a.png', prompt: longPrompt, negativePrompt: 'blur '.repeat(200), path: '/data/images/a.png', seed: 3, width: 64, height: 64, cfgScale: 4, cleanedFrom: 'root.png' },
        { filename: 'b.png', prompt: 'short', hidden: true },
      ];
      imageGen.local.listGallery.mockResolvedValue(items);
      const compact = await request(app).get('/api/image-gen/gallery?limit=5&hidden=false&summary=true&compact=true&q=lighthouse');
      expect(compact.status).toBe(200);
      expect(compact.body).toMatchObject({ total: 1, hiddenTotal: 0 });
      const [row] = compact.body.items;
      expect(row).toMatchObject({ compact: true, filename: 'a.png', path: '/data/images/a.png', seed: 3, width: 64, cleanedFrom: 'root.png' });
      expect(row.prompt.length).toBeLessThanOrEqual(241);
      expect(longPrompt.startsWith(row.prompt.slice(0, -1))).toBe(true);
      expect(row).not.toHaveProperty('negativePrompt');
      expect(row).not.toHaveProperty('cfgScale');
      const visible = await request(app).get('/api/image-gen/gallery?limit=5&hidden=false&summary=true&compact=true');
      expect(visible.body).toMatchObject({ total: 1, hiddenTotal: 1 });
      const full = await request(app).get('/api/image-gen/gallery?limit=5&hidden=false');
      expect(full.body.items).toEqual([items[0]]);
      expect((await request(app).get('/api/image-gen/gallery?compact=yes')).status).toBe(400);
    });

    it('hydrates only requested filenames and rejects an oversized reference batch', async () => {
      const items = [{ filename: 'a.png', prompt: 'first' }, { filename: 'b.png', prompt: 'second' }];
      imageGen.local.listGallery.mockResolvedValue(items);
      const response = await request(app).post('/api/image-gen/gallery/lookup').send({ filenames: ['b.png'] });
      expect(response.status).toBe(200);
      expect(response.body).toEqual([items[1]]);
      const oversized = await request(app).post('/api/image-gen/gallery/lookup').send({ filenames: Array.from({ length: 201 }, (_, n) => `${n}.png`) });
      expect(oversized.status).toBe(400);
    });

    it.each(['limit=0', 'limit=201', 'offset=-1', 'limit=1.5', 'q=a&q=b', 'starred=1', 'summary=yes', 'filename=', 'localOnly=yes'])('rejects invalid paging: %s', async query => {
      const response = await request(app).get('/api/image-gen/gallery?' + query);
      expect(response.status).toBe(400);
      expect(imageGen.local.listGallery).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/image-gen/active', () => {
    it('returns activeJobs, limit and memory-governed info', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        { id: 'img-1', kind: 'image', status: 'running', position: 1, params: { mode: 'local', prompt: 'test 1' } },
        { id: 'img-2', kind: 'image', status: 'running', position: 2, params: { mode: 'local', prompt: 'test 2' } },
      ]);
      const res = await request(app).get('/api/image-gen/active');
      expect(res.status).toBe(200);
      expect(res.body.activeJobs).toHaveLength(2);
      expect(res.body.activeJobs[0].jobId).toBe('img-1');
      expect(res.body.activeJobs[1].jobId).toBe('img-2');
      expect(res.body.limit).toBe(1);
      expect(res.body.memoryGoverned).toBe(true);
      expect(res.body.limitReason).toBe('memory-governed');
    });

    it('strips host filesystem paths and internal markers from activeJob and activeJobs while keeping UI fields', async () => {
      imageGen.getActiveJob.mockResolvedValueOnce({
        id: 'local-1',
        generationId: 'local-1',
        status: 'running',
        progress: 45,
        step: 9,
        totalSteps: 20,
        currentImage: 'base64-frame',
        filename: 'local-1.png',
        mode: 'local',
        prompt: 'a sunlit lighthouse',
        negativePrompt: 'blurry',
        modelId: 'flux2-klein-9b',
        width: 1024,
        height: 768,
        steps: 20,
        guidance: 3.5,
        cfgScale: 7,
        seed: 42,
        quantize: 8,
        loraFilenames: ['style.safetensors'],
        loraScales: [0.8],
        loraPaths: ['/example/HOST-loras/style.safetensors'],
        initImageFilename: 'init.png',
        initImagePath: '/example/HOST-refs/init.png',
        referenceImageFilenames: ['ref.png'],
        referenceImagePaths: ['/example/HOST-refs/ref.png'],
        pythonPath: '/example/HOST-venv/bin/python3',
        uploadedTempPath: '/example/HOST-tmp/upload.png',
        outputTarget: { dir: '/example/HOST-out' },
      });
      imageGen.getActiveJobs.mockResolvedValueOnce([
        {
          id: 'svc-2',
          generationId: 'svc-2',
          mode: 'local',
          prompt: 'second render',
          loraFilenames: ['detail.safetensors'],
          loraPaths: ['/example/HOST-loras/detail.safetensors'],
          pythonPath: '/example/HOST-venv/bin/python3',
        },
      ]);
      mediaJobQueue.listJobs.mockReturnValueOnce([
        {
          id: 'local-1',
          kind: 'image',
          status: 'running',
          position: 1,
          progress: 45,
          params: {
            mode: 'local',
            prompt: 'a sunlit lighthouse',
            negativePrompt: 'blurry',
            modelId: 'flux2-klein-9b',
            width: 1024,
            height: 768,
            steps: 20,
            guidance: 3.5,
            cfgScale: 7,
            seed: 42,
            quantize: 8,
            pythonPath: '/example/HOST-venv/bin/python3',
            initImagePath: '/example/HOST-refs/init.png',
            referenceImagePaths: ['/example/HOST-refs/ref.png'],
            loraPaths: ['/example/HOST-loras/style.safetensors'],
            uploadedTempPath: '/example/HOST-tmp/upload.png',
            outputTarget: { dir: '/example/HOST-out' },
          },
        },
      ]);

      const res = await request(app).get('/api/image-gen/active');
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/HOST-/);
      expect(res.body.activeJob).toEqual({
        id: 'local-1',
        generationId: 'local-1',
        status: 'running',
        progress: 45,
        step: 9,
        totalSteps: 20,
        currentImage: 'base64-frame',
        filename: 'local-1.png',
        mode: 'local',
        prompt: 'a sunlit lighthouse',
        negativePrompt: 'blurry',
        modelId: 'flux2-klein-9b',
        width: 1024,
        height: 768,
        steps: 20,
        guidance: 3.5,
        cfgScale: 7,
        seed: 42,
        quantize: 8,
        loraFilenames: ['style.safetensors'],
        loraScales: [0.8],
        initImageFilename: 'init.png',
        referenceImageFilenames: ['ref.png'],
      });
      expect(res.body.activeJobs).toHaveLength(2);
      expect(res.body.activeJobs[0].params.pythonPath).toBeUndefined();
      expect(res.body.activeJobs[0].params.outputTarget).toBeUndefined();
      expect(res.body.activeJobs[1]).toEqual({
        id: 'svc-2',
        generationId: 'svc-2',
        mode: 'local',
        prompt: 'second render',
        loraFilenames: ['detail.safetensors'],
      });
      expect(res.body.limit).toBe(1);
      expect(res.body.memoryGoverned).toBe(true);
      expect(res.body.limitReason).toBe('memory-governed');
    });

    it('resumes a running federated remoteMedia image job with effective prompt and modelId and no peer paths', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        {
          id: 'fed-img-1',
          kind: 'image',
          status: 'running',
          position: 1,
          startedAt: '2026-12-28T10:00:00.000Z',
          progress: 30,
          params: {
            mode: 'local',
            prompt: '',
            modelId: null,
            width: 1024,
            height: 1024,
            steps: 12,
            remoteMedia: {
              wireVersion: 1,
              peerId: '00000000-0000-4000-8000-0000000000f1',
              request: {
                prompt: 'a watercolor mountain village',
                modelId: 'flux2-klein-9b',
              },
              inputAssets: [
                { role: 'referenceImages', path: '/example/HOST-staged/ref-1.png' },
              ],
            },
          },
        },
      ]);

      const res = await request(app).get('/api/image-gen/active');
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/HOST-/);
      expect(res.body.activeJob).toMatchObject({
        jobId: 'fed-img-1',
        generationId: 'fed-img-1',
        status: 'running',
        position: 1,
        progress: 30,
        prompt: 'a watercolor mountain village',
        modelId: 'flux2-klein-9b',
        width: 1024,
        height: 1024,
        steps: 12,
      });
      expect(res.body.activeJob.remoteMedia).toBeUndefined();
      expect(res.body.activeJob.params.remoteMedia).toBeUndefined();
      expect(res.body.activeJobs[0].params).toMatchObject({
        prompt: 'a watercolor mountain village',
        modelId: 'flux2-klein-9b',
      });
    });

    it('projects effective prompt and modelId for a running reviewedReferenceRequest image job without leaking snapshot metadata', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        {
          id: 'rev-img-1',
          kind: 'image',
          status: 'running',
          position: 1,
          progress: 60,
          params: {
            mode: 'local',
            prompt: '',
            modelId: null,
            pythonPath: null,
            referenceImagePaths: [],
            width: 768,
            height: 768,
            reviewedReferenceRequest: {
              prompt: 'make the jacket emerald green',
              modelId: 'flux2-klein-4b',
              pythonPath: '/example/HOST-venv/bin/python3',
              referenceImagePaths: ['/example/HOST-refs/snapshot-1.png'],
            },
            reviewedReferenceSnapshot: {
              filename: 'snapshot-1.png',
              digest: 'a'.repeat(64),
              sourcePath: '/example/HOST-images/original.png',
            },
          },
        },
      ]);

      const res = await request(app).get('/api/image-gen/active');
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/HOST-/);
      expect(res.body.activeJob).toMatchObject({
        jobId: 'rev-img-1',
        generationId: 'rev-img-1',
        status: 'running',
        progress: 60,
        prompt: 'make the jacket emerald green',
        modelId: 'flux2-klein-4b',
        width: 768,
        height: 768,
      });
      expect(res.body.activeJob.reviewedReferenceRequest).toBeUndefined();
      expect(res.body.activeJob.reviewedReferenceSnapshot).toBeUndefined();
      expect(res.body.activeJobs[0].params).toEqual({
        mode: 'local',
        prompt: 'make the jacket emerald green',
        modelId: 'flux2-klein-4b',
        width: 768,
        height: 768,
      });
    });
  });

  describe('GET /api/image-gen/status', () => {
    it('400s on an over-long modelId and never probes the backend', async () => {
      imageGen.checkConnection.mockClear();
      const response = await request(app).get('/api/image-gen/status?modelId=' + 'x'.repeat(65));
      expect(response.status).toBe(400);
      expect(imageGen.checkConnection).not.toHaveBeenCalled();
    });

    it('should return connection status', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: true, model: 'flux-v1' });

      const response = await request(app).get('/api/image-gen/status');

      expect(response.status).toBe(200);
      expect(response.body.connected).toBe(true);
      expect(response.body.model).toBe('flux-v1');
    });

    it('should return disconnected status', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: false, reason: 'No SD API URL configured' });

      const response = await request(app).get('/api/image-gen/status');

      expect(response.status).toBe(200);
      expect(response.body.connected).toBe(false);
    });

    it('gives the paths of a runtime remedy and the raw cause to an operator only', async () => {
      const status = { connected: false, mode: 'local', reason: 'Not installed', remedy: { kind: 'install-torch-venv', label: 'Install runtime' } };
      imageGen.checkConnection.mockResolvedValue({
        ...status, technicalDetail: 'spawn /example/HOST-bin/codex ENOENT', remedy: { ...status.remedy, venvPath: '/example/HOST-venv', pythonPath: '/example/HOST-python' },
      });
      const { device } = await expectHostDetailsHidden(['/api/image-gen', imageGenRoutes], '/status', /HOST-/);
      expect(device).toEqual(status);
    });

    it('forwards a valid ?mode= query into checkConnection', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: true, mode: 'codex' });
      const response = await request(app).get('/api/image-gen/status?mode=codex');
      expect(response.status).toBe(200);
      expect(imageGen.checkConnection).toHaveBeenCalledWith({ mode: 'codex', reuseProbe: false });
    });

    it('forwards a bounded local model selection into checkConnection', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: true, mode: 'local', modelId: 'flux2-klein-4b' });
      const response = await request(app).get('/api/image-gen/status?mode=local&modelId=flux2-klein-4b');
      expect(response.status).toBe(200);
      expect(imageGen.checkConnection).toHaveBeenCalledWith({ mode: 'local', modelId: 'flux2-klein-4b', reuseProbe: false });
    });

    it('ignores an invalid ?mode= query and uses the saved default', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: true, mode: 'external' });
      const response = await request(app).get('/api/image-gen/status?mode=bogus');
      expect(response.status).toBe(200);
      expect(imageGen.checkConnection).toHaveBeenCalledWith({ mode: undefined, reuseProbe: false });
    });

    // Express turns ?mode=a&mode=b into an array — without the
    // typeof === 'string' guard, that array would either match
    // IMAGE_GEN_MODES.includes() falsely or propagate as a non-string
    // mode to the dispatcher.
    it('ignores a duplicated-key ?mode= array', async () => {
      imageGen.checkConnection.mockResolvedValue({ connected: true, mode: 'external' });
      const response = await request(app).get('/api/image-gen/status?mode=local&mode=codex');
      expect(response.status).toBe(200);
      expect(imageGen.checkConnection).toHaveBeenCalledWith({ mode: undefined, reuseProbe: false });
    });
  });

  describe('POST /api/image-gen/upload', () => {
    it('saves uploaded bytes into the gallery and returns a /data/images path', async () => {
      imageGen.local.saveUploadedGalleryImage.mockResolvedValue({
        filename: 'upload-deadbeef.png',
        path: '/data/images/upload-deadbeef.png',
      });

      const response = await request(app)
        .post('/api/image-gen/upload')
        .send({ data: Buffer.from('fake-png-bytes').toString('base64') });

      expect(response.status).toBe(200);
      expect(response.body.path).toBe('/data/images/upload-deadbeef.png');
      // The service receives the raw base64 string (route doesn't pre-decode).
      expect(imageGen.local.saveUploadedGalleryImage).toHaveBeenCalledWith(
        Buffer.from('fake-png-bytes').toString('base64'),
      );
    });

    it('accepts a data: URL and saves the decoded bytes', async () => {
      imageGen.local.saveUploadedGalleryImage.mockResolvedValue({
        filename: 'upload-cafe1234.png',
        path: '/data/images/upload-cafe1234.png',
      });
      const base64 = Buffer.from('fake-png-bytes').toString('base64');

      const response = await request(app)
        .post('/api/image-gen/upload')
        .send({ data: `data:image/png;base64,${base64}` });

      expect(response.status).toBe(200);
      expect(response.body.filename).toBe('upload-cafe1234.png');
      expect(imageGen.local.saveUploadedGalleryImage).toHaveBeenCalledWith(base64);
    });

    it('rejects a missing data field with 400', async () => {
      const response = await request(app)
        .post('/api/image-gen/upload')
        .send({});

      expect(response.status).toBe(400);
      expect(imageGen.local.saveUploadedGalleryImage).not.toHaveBeenCalled();
    });
  });

  describe('SSE attach + cancel via queue', () => {
    it('GET /:jobId/events returns 404 when no provider owns the job', async () => {
      mediaJobQueue.attachSseClient.mockReturnValueOnce(false);
      const response = await request(app).get('/api/image-gen/missing-job/events');
      expect(response.status).toBe(404);
      expect(response.body.error).toMatch(/not found/i);
      expect(response.body.code).toBe('NOT_FOUND');
      expect(mediaJobQueue.attachSseClient).toHaveBeenCalledWith('missing-job', expect.anything());
    });

    it('POST /cancel returns 404 when the queue has no active image', async () => {
      const response = await request(app).post('/api/image-gen/cancel');
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      expect(mediaJobQueue.cancelJob).not.toHaveBeenCalled();
    });

    it('POST /cancel { all: true } cancels every queued/running image job', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        { id: 'a', status: 'running' },
        { id: 'b', status: 'queued' },
        { id: 'c', status: 'queued' },
      ]);
      const response = await request(app).post('/api/image-gen/cancel').send({ all: true });
      expect(response.status).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.attempted).toBe(3);
      expect(mediaJobQueue.cancelJob).toHaveBeenCalledTimes(3);
      // Queued jobs cancelled before the running one — slot doesn't refill mid-loop.
      expect(mediaJobQueue.cancelJob.mock.calls.map((c) => c[0])).toEqual(['b', 'c', 'a']);
    });

    it('POST /cancel { jobIds } cancels only the named queued/running image jobs', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        { id: 'other', status: 'queued' },
        { id: 'running-owned', status: 'running' },
        { id: 'queued-owned', status: 'queued' },
      ]);
      const response = await request(app).post('/api/image-gen/cancel').send({ jobIds: ['running-owned', 'queued-owned'] });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true, canceled: 2, attempted: 2 });
      expect(mediaJobQueue.cancelJob.mock.calls).toEqual([['queued-owned'], ['running-owned']]);
    });

    it('POST /cancel (no jobId) picks the most-recently-submitted job by queuedAt — NOT the listJobs() ordering', async () => {
      // listJobs() returns jobs in queue-internal order: gpuRunning first,
      // then codexRunning, then queue. Without explicit queuedAt sorting, a
      // bare `/cancel` (the user's "stop the last thing I submitted" gesture)
      // would target the gpuRunning job — even when the user just queued a
      // newer Codex job that should be the cancel target. The route must
      // tie-break by queuedAt DESC so the newest submit always wins.
      mediaJobQueue.listJobs.mockReturnValueOnce([
        // listJobs ordering: gpu-running first (oldest submit, started long ago).
        { id: 'gpu-running', status: 'running', queuedAt: '2026-05-05T08:00:00Z' },
        // Codex job queued AFTER the GPU job started — this is the "most
        // recent submit" and should be the cancel target.
        { id: 'codex-newest', status: 'queued', queuedAt: '2026-05-05T08:30:00Z' },
        // Older queued job, should NOT be picked.
        { id: 'queued-older', status: 'queued', queuedAt: '2026-05-05T08:15:00Z' },
      ]);
      const response = await request(app).post('/api/image-gen/cancel').send({});
      expect(response.status).toBe(200);
      // The newest-submit (codex-newest at 08:30) wins — not 'gpu-running'
      // (which appeared first in listJobs) and not 'queued-older'.
      expect(mediaJobQueue.cancelJob).toHaveBeenCalledTimes(1);
      expect(mediaJobQueue.cancelJob.mock.calls[0][0]).toBe('codex-newest');
    });

    it('POST /cancel (explicit jobId) cancels exactly that job and skips queuedAt selection', async () => {
      // When a jobId is provided, the route must cancel THAT job — even if a
      // newer queued job exists. This locks in that explicit selection wins
      // over the queuedAt fallback (writers-room "cancel this scene").
      mediaJobQueue.listJobs.mockReturnValueOnce([
        { id: 'newest', status: 'queued', queuedAt: '2026-05-05T08:30:00Z' },
        { id: 'middle', status: 'queued', queuedAt: '2026-05-05T08:20:00Z' },
        { id: 'oldest', status: 'running', queuedAt: '2026-05-05T08:00:00Z' },
      ]);
      const response = await request(app).post('/api/image-gen/cancel').send({ jobId: 'middle' });
      expect(response.status).toBe(200);
      expect(mediaJobQueue.cancelJob).toHaveBeenCalledTimes(1);
      expect(mediaJobQueue.cancelJob.mock.calls[0][0]).toBe('middle');
    });
  });

  // Explicit-target contract (#9932): a named id cancels that job or nothing —
  // it never degrades to bulk cancellation or to a different live job.
  describe('POST /cancel explicit-target contract', () => {
    it.each([
      ['array', []],
      ['object', {}],
      ['null', null],
      ['whitespace', '   '],
      ['number', 7],
    ])('rejects a %s jobId with 400 and cancels nothing', async (_label, jobId) => {
      // Validation runs before any job lookup, so no queue state is needed.
      const response = await request(app).post('/api/image-gen/cancel').send({ jobId });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(mediaJobQueue.cancelJob).not.toHaveBeenCalled();
    });

    it('rejects a non-boolean all flag with 400', async () => {
      const response = await request(app).post('/api/image-gen/cancel').send({ all: 'yes' });
      expect(response.status).toBe(400);
      expect(mediaJobQueue.cancelJob).not.toHaveBeenCalled();
    });

    it('409s for a known terminal job without touching live job B or any bulk method', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([
        { id: 'running-b', kind: 'image', status: 'running' },
        { id: 'finished-a', kind: 'image', status: 'completed' },
      ]);
      const response = await request(app).post('/api/image-gen/cancel').send({ jobId: 'finished-a' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('ALREADY_TERMINAL');
      expect(mediaJobQueue.cancelJob).not.toHaveBeenCalled();
    });

    it('404s for an unknown id without touching any provider', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([{ id: 'running-b', kind: 'image', status: 'running' }]);
      const response = await request(app).post('/api/image-gen/cancel').send({ jobId: 'expired-a' });
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NOT_FOUND');
      expect(mediaJobQueue.cancelJob).not.toHaveBeenCalled();
    });

    it('maps a queue-reported ALREADY_TERMINAL race (job finished mid-request) to 409', async () => {
      mediaJobQueue.listJobs.mockReturnValueOnce([{ id: 'racing', kind: 'image', status: 'running' }]);
      mediaJobQueue.cancelJob.mockResolvedValueOnce({ ok: false, code: 'ALREADY_TERMINAL', status: 'completed', error: 'Job is already finishing' });
      const response = await request(app).post('/api/image-gen/cancel').send({ jobId: 'racing' });
      expect(response.status).toBe(409);
      expect(mediaJobQueue.cancelJob.mock.calls).toEqual([['racing']]);
    });
  });
});
