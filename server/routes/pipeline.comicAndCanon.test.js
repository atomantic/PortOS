import { describe, it, expect, vi } from 'vitest';
import { universeSvc, makeApp } from './pipeline.testFixtures.js';
import { request } from '../lib/testHelper.js';

describe('pipeline comic rendering and canon routes', () => {
  it('POST /issues/:id/stages/comicPages/extract-pages 400s when comicScript is empty', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.code || r.body.error).toMatch(/PIPELINE_NO_SOURCE_FOR_PAGE_EXTRACT|empty/i);
  });

  it('POST /issues/:id/stages/comicPages/extract-pages 409s when comicPages already has pages (no force)', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicScript: { status: 'ready', output: '## Page 1\n\n### Panel 1\n\n**Description:** x\n' },
        comicPages: { pages: [{ panels: [{ description: 'pre-existing', caption: '', dialogue: [], sfx: '' }] }] },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({});
    expect(r.status).toBe(409);
    expect(r.body.code || r.body.error).toMatch(/PIPELINE_COMIC_PAGES_NOT_EMPTY|force/i);
  });

  it('POST /issues/:id/stages/comicPages/extract-pages parses comicScript output and persists pages', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const script = [
      '## Page 1',
      '',
      '### Panel 1',
      '',
      '**Description:** A wide-shot of the foundry.',
      '**Caption:** The city woke late.',
      '**Dialogue:** ALICE: It\'s quiet.',
      '**SFX:** (none)',
      '',
      '### Panel 2',
      '',
      '**Description:** Close on a hand.',
      '**Caption:** (none)',
      '**Dialogue:** (none)',
      '**SFX:** TINK',
      '',
      '## Page 2',
      '',
      '### Panel 1',
      '',
      '**Description:** A door swings open.',
      '**Caption:** (none)',
      '**Dialogue:** (none)',
      '**SFX:** (none)',
    ].join('\n');
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { comicScript: { status: 'ready', output: script } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.pageCount).toBe(2);
    expect(r.body.panelCount).toBe(3);
    expect(r.body.stage.status).toBe('ready');
    expect(r.body.stage.pages).toHaveLength(2);
    expect(r.body.stage.pages[0].panels).toHaveLength(2);
    // (none) sentinels normalized to '' / [] per the parser docstring
    expect(r.body.stage.pages[0].panels[0].sfx).toBe('');
    expect(r.body.stage.pages[0].panels[1].caption).toBe('');
    expect(r.body.stage.pages[0].panels[1].dialogue).toEqual([]);
    expect(r.body.stage.pages[0].panels[0].dialogue[0]).toEqual({ character: 'ALICE', line: 'It\'s quiet.' });
  });

  it('POST /issues/:id/stages/comicPages/extract-pages with force=true replaces existing pages', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicScript: { status: 'ready', output: '## Page 1\n\n### Panel 1\n\n**Description:** Fresh.\n**Caption:** (none)\n**Dialogue:** (none)\n**SFX:** (none)\n' },
        comicPages: { pages: [{ panels: [{ description: 'stale' }] }] },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({ force: true });
    expect(r.status).toBe(200);
    expect(r.body.pageCount).toBe(1);
    expect(r.body.stage.pages[0].panels[0].description).toBe('Fresh.');
  });

  it('POST /issues/:id/stages/comicPages/extract-pages seeds blank cover.script from parsed coverConcept', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const script = [
      '## Cover concept',
      'A lone figure stands on a crumbling bridge.',
      '',
      '## Page 1',
      '',
      'Panel 1',
      '**Description:** The bridge at dusk.',
      '**Caption:** (none)',
      '**Dialogue:** (none)',
      '**SFX:** (none)',
    ].join('\n');
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { comicScript: { status: 'ready', output: script } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({});
    expect(r.status).toBe(200);
    // Response reflects the seeded cover
    expect(r.body.stage.cover.script).toBe('A lone figure stands on a crumbling bridge.');
    expect(r.body.stage.cover.imageJobId).toBeNull();
    expect(r.body.stage.cover.prompt).toBeNull();
    // Persisted issue also carries the seeded cover
    expect(r.body.issue.stages.comicPages.cover.script).toBe('A lone figure stands on a crumbling bridge.');
  });

  it('POST /issues/:id/stages/comicPages/extract-pages does not clobber an existing cover.script', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const script = [
      '## Cover concept',
      'A brand-new concept from the re-run.',
      '',
      '## Page 1',
      '',
      'Panel 1',
      '**Description:** The bridge at dawn.',
      '**Caption:** (none)',
      '**Dialogue:** (none)',
      '**SFX:** (none)',
    ].join('\n');
    // Pre-seed the issue with an existing user-edited cover script
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicScript: { status: 'ready', output: script },
        comicPages: { cover: { script: 'user edit', imageJobId: 'old-job', prompt: 'old prompt' } },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/extract-pages`)
      .send({});
    expect(r.status).toBe(200);
    // The existing cover must be preserved exactly — no clobber
    expect(r.body.stage.cover.script).toBe('user edit');
    expect(r.body.issue.stages.comicPages.cover.script).toBe('user edit');
  });

  // ---- :stageId/extract-canon (manual canon extraction from comicScript / teleplay) ----

  it('POST /issues/:id/stages/:stageId/extract-canon 400s for a stage that cannot source canon', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // `idea` is not a canon-extraction source (prose/comicScript/teleplay are).
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/idea/extract-canon`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PIPELINE_CANON_EXTRACT_BAD_STAGE');
  });

  it('POST /issues/:id/stages/:stageId/extract-canon 400s when the script stage is empty', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicScript/extract-canon`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PIPELINE_CANON_EXTRACT_NO_CORPUS');
  });

  it('POST /issues/:id/stages/:stageId/extract-canon 400s when series has no linked universe', async () => {
    const app = makeApp();
    // The POST /series route now requires a universe, but legacy/imported
    // orphan series can still exist on disk — create one via the (permissive)
    // service directly to exercise the extract-canon no-universe guard.
    const seriesSvc = await import('../services/pipeline/series.js');
    const ser = await seriesSvc.createSeries({ name: 'S', universeId: null });
    const iss = await request(app).post(`/api/pipeline/series/${ser.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { comicScript: { status: 'ready', output: '## Page 1\n\n### Panel 1\n**Description:** A barkeep slides a glass.' } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicScript/extract-canon`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PIPELINE_CANON_EXTRACT_NO_UNIVERSE');
  });

  it('POST /issues/:id/stages/comicScript/extract-canon merges into the linked universe and returns counts', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockImplementation(async (universeId, opts) => ({
      universe: { id: universeId, name: 'U', characters: [{ id: 'c1', name: 'Barkeep' }], places: [], objects: [] },
      results: {
        characters: { extracted: [{ name: 'Barkeep' }], runId: 'run-c' },
        places: { extracted: [], runId: 'run-p' },
        objects: { extracted: [], runId: 'run-o' },
      },
      _spiedOpts: opts,
    }));

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: uni.id });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicScript: { status: 'ready', output: '## Page 1\n\n### Panel 1\n**Description:** A barkeep slides a glass to Lina.' },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicScript/extract-canon`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.sourceStage).toBe('comicScript');
    expect(r.body.extracted).toEqual({ characters: 1, places: 0, objects: 0 });
    expect(r.body.universe.id).toBe(uni.id);
    expect(r.body.truncated).toBe(false);

    // Service was called with the script's output as corpus + stamp opts.
    expect(spy).toHaveBeenCalledTimes(1);
    const [calledUniverseId, calledOpts] = spy.mock.calls[0];
    expect(calledUniverseId).toBe(uni.id);
    expect(calledOpts.corpus).toContain('A barkeep slides a glass to Lina.');
    expect(calledOpts.parallel).toBe(true);
    expect(calledOpts.autoLock).toBe(true);
    expect(calledOpts.sourceSeriesId).toBe(ser.body.id);
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/:stageId/extract-canon truncates corpus over 200K chars and flags it', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u-mock', characters: [], places: [], objects: [] },
      results: {
        characters: { extracted: [] },
        places: { extracted: [] },
        objects: { extracted: [] },
      },
    });

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: uni.id });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // 250K chars — exceeds the 200K extract cap (well under STAGE_OUTPUT_MAX=400K).
    const oversized = 'PANEL DESCRIPTION. '.repeat(14_000);
    expect(oversized.length).toBeGreaterThan(200_000);
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { comicScript: { status: 'ready', output: oversized } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicScript/extract-canon`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.truncated).toBe(true);
    // Service receives a clamped corpus, not the full 250K input.
    expect(spy.mock.calls[0][1].corpus.length).toBe(200_000);
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/teleplay/extract-canon reads the teleplay stage output', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u-mock', characters: [], places: [], objects: [] },
      results: {
        characters: { extracted: [{ name: 'Hostess' }, { name: 'Bouncer' }] },
        places: { extracted: [{ name: 'The Velvet Room' }] },
        objects: { extracted: [] },
      },
    });

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: uni.id });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        teleplay: { status: 'ready', output: 'INT. VELVET ROOM - NIGHT\n\nHOSTESS greets the BOUNCER at the door.' },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/teleplay/extract-canon`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.sourceStage).toBe('teleplay');
    expect(r.body.extracted).toEqual({ characters: 2, places: 1, objects: 0 });
    expect(spy.mock.calls[0][1].corpus).toContain('VELVET ROOM');
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/prose/extract-canon allows prose, forwards model, and stamps a partial canonExtraction marker', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u', characters: [{ id: 'c1', name: 'Barkeep' }], places: [], objects: [] },
      results: {
        characters: { extracted: [{ name: 'Barkeep' }] },
        places: { extracted: [] },
        objects: { extracted: [] },
      },
      failures: [{ kind: 'object', error: 'safety refused' }],
    });

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: uni.id });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { prose: { status: 'ready', output: 'A barkeep slides a glass to Lina.' } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/prose/extract-canon`)
      .send({ providerOverride: 'anthropic', model: 'claude-x' });
    expect(r.status).toBe(200);
    expect(r.body.sourceStage).toBe('prose');
    expect(r.body.canonExtraction.status).toBe('partial');
    expect(r.body.canonExtraction.failedKinds).toEqual(['object']);
    expect(r.body.failures).toEqual([{ kind: 'object', error: 'safety refused' }]);
    // Marker is persisted on the returned issue (survives reload).
    expect(r.body.issue.stages.prose.canonExtraction.status).toBe('partial');
    // provider/model forwarded to the service.
    expect(spy.mock.calls[0][1].providerOverride).toBe('anthropic');
    expect(spy.mock.calls[0][1].modelOverride).toBe('claude-x');
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/prose/extract-canon does NOT pair a new providerOverride with the stale series model', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u', characters: [], places: [], objects: [] },
      results: { characters: { extracted: [] }, places: { extracted: [] }, objects: { extracted: [] } },
      failures: [],
    });

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    // Series LLM is codex/gpt-5-codex; the retry picks anthropic + Default model.
    const ser = await request(app).post('/api/pipeline/series')
      .send({ name: 'S', universeId: uni.id, llm: { provider: 'codex', model: 'gpt-5-codex' } });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { prose: { status: 'ready', output: 'some prose' } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/prose/extract-canon`)
      .send({ providerOverride: 'anthropic' });
    expect(r.status).toBe(200);
    // Provider switched, but the series' codex model must NOT be forwarded to
    // anthropic — leave modelOverride unset so anthropic's default resolves.
    expect(spy.mock.calls[0][1].providerOverride).toBe('anthropic');
    expect(spy.mock.calls[0][1].modelOverride).toBeUndefined();
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/prose/extract-canon keeps the series model when the override matches the series provider', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u', characters: [], places: [], objects: [] },
      results: { characters: { extracted: [] }, places: { extracted: [] }, objects: { extracted: [] } },
      failures: [],
    });

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series')
      .send({ name: 'S', universeId: uni.id, llm: { provider: 'codex', model: 'gpt-5-codex' } });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { prose: { status: 'ready', output: 'some prose' } },
    });
    // No override at all → inherit both series provider and model.
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/prose/extract-canon`)
      .send({});
    expect(r.status).toBe(200);
    expect(spy.mock.calls[0][1].providerOverride).toBe('codex');
    expect(spy.mock.calls[0][1].modelOverride).toBe('gpt-5-codex');
    spy.mockRestore();
  });

  it('POST /issues/:id/stages/prose/extract-canon stamps `failed` before re-throwing on a hard failure', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const issuesSvc = await import('../services/pipeline/issues.js');
    const err = Object.assign(new Error('all kinds failed'), { status: 502, code: 'UNIVERSE_CANON_EXTRACT_ALL_FAILED' });
    const spy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockRejectedValue(err);

    const app = makeApp();
    const uni = await universeSvc.createUniverse({ name: 'U' });
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: uni.id });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { prose: { status: 'ready', output: 'some prose' } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/prose/extract-canon`)
      .send({});
    expect(r.status).toBe(502);
    // The marker was still stamped so the UI banner survives the 5xx.
    const after = await issuesSvc.getIssue(iss.body.id);
    expect(after.stages.prose.canonExtraction.status).toBe('failed');
    spy.mockRestore();
  });

  // ---- comicPages/pages/:pageIndex/render ----

  it('POST /issues/:id/stages/comicPages/pages/:pageIndex/render 400s for a non-integer pageIndex', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/abc/render`)
      .send({});
    expect(r.status).toBe(400);
    expect(r.body.code || r.body.error).toMatch(/PIPELINE_COMIC_PAGE_BAD_INDEX|integer/i);
  });

  it('POST /issues/:id/stages/comicPages/pages/:pageIndex/render persists imageJobId + prompt onto the target page', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicPages: {
          pages: [
            { panels: [{ description: 'p1', caption: '', dialogue: [], sfx: '' }] },
            { panels: [{ description: 'p2', caption: '', dialogue: [], sfx: '' }] },
          ],
        },
      },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/1/render`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.jobId).toMatch(/^page-job-/);
    // pageNumber is pageIndex + 1, so /pages/1/render renders the *2nd* page.
    expect(r.body.prompt).toMatch(/page 2/);
    // No explicit target → defaults to proof (per the route schema).
    // The render lands on pages[1].proofImage, not the legacy imageJobId slot.
    expect(r.body.stage.pages[1].proofImage.jobId).toBe(r.body.jobId);
    expect(r.body.stage.pages[1].proofImage.prompt).toBe(r.body.prompt);
    expect(r.body.stage.pages[1].proofImage.filename).toBeNull();
    // Other page untouched — has no slot record either.
    expect(r.body.stage.pages[0].proofImage).toBeFalsy();
    expect(r.body.stage.status).toBe('edited');
  });

  it('POST /issues/:id/stages/comicPages/pages/:pageIndex/render 404s when pageIndex is out of range', async () => {
    // The service throws on out-of-range pageIndex; the route validates the
    // page exists up front and returns 404 instead of letting the service
    // bubble a generic Error.
    const visualStages = await import('../services/pipeline/visualStages.js');
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { comicPages: { pages: [] } },
    });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/99/render`)
      .send({});
    expect(r.status).toBe(404);
    expect(r.body.code || r.body.error).toMatch(/PIPELINE_COMIC_PAGE_NOT_FOUND|out of range/i);
    // The render+persist service is never reached when the page doesn't exist
    // (the route pre-validates the page index before dispatching).
    expect(visualStages.renderComicPage).not.toHaveBeenCalled();
  });

  // ---- comicPages/cover/render ----

  it('POST /issues/:id/stages/comicPages/cover/render returns jobId + prompt and persists cover on the issue', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ coverScript: 'Hero stands atop the foundry, smoke rising' });
    expect(r.status).toBe(200);
    expect(r.body.jobId).toMatch(/^cover-job-/);
    expect(r.body.prompt).toBe('cover art prompt');
    // Persistence: cover carries the user's script + the proof slot
    // record. No `target` in the request → defaults to 'proof' per schema.
    expect(r.body.cover.script).toBe('Hero stands atop the foundry, smoke rising');
    expect(r.body.cover.proofImage.jobId).toBe(r.body.jobId);
    expect(r.body.cover.proofImage.prompt).toBe(r.body.prompt);
    expect(r.body.cover.proofImage.filename).toBeNull();
    // Top-level issue + stage are also returned.
    expect(r.body.issue.id).toBe(iss.body.id);
    expect(r.body.stage.cover.proofImage.jobId).toBe(r.body.jobId);
  });

  it('POST /issues/:id/stages/comicPages/cover/render 404s for an unknown issue', async () => {
    const app = makeApp();
    const r = await request(app)
      .post('/api/pipeline/issues/iss-nope/stages/comicPages/cover/render')
      .send({});
    expect(r.status).toBe(404);
  });

  it('POST /issues/:id/stages/comicPages/cover/render 400s when the body fails schema validation', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // `width` must be an integer; sending a string triggers Zod validation failure.
    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ width: 'not-a-number' });
    expect(r.status).toBe(400);
  });

  // ---- proof/final target + useProofAsBase semantics ----
  // The render schemas (comicCoverRenderSchema + comicPageRenderSchema) carry a
  // `target` enum ('proof'|'final', default 'proof') and `useProofAsBase`
  // boolean. The route uses `slotKeyForVariant(result.variant)` to land the
  // in-flight job on the matching slot (proofImage vs finalImage) and stamps
  // `fromProof` on final-slot records so the UI can show "(upscaled from
  // proof)" provenance.

  it('POST /issues/:id/stages/comicPages/cover/render target=final + useProofAsBase=true persists onto finalImage with fromProof:true, leaving the prior proof slot untouched', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // Seed a prior proof via the render route (the PATCH /issues schema strips
    // unknown cover fields, so proofImage can only land here via render).
    const proof = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ coverScript: 'Hero stands atop the foundry' });
    expect(proof.status).toBe(200);
    const priorProofJobId = proof.body.cover.proofImage.jobId;

    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(r.status).toBe(200);
    expect(r.body.cover.finalImage.jobId).toBe(r.body.jobId);
    expect(r.body.cover.finalImage.filename).toBeNull();
    expect(r.body.cover.finalImage.fromProof).toBe(true);
    // sanitizeRenderSlot only stamps fromProof on the final slot — proof
    // records omit the field. Assert absence so a future schema regression
    // that leaks fromProof onto proof slots fails loud.
    expect(r.body.cover.proofImage.jobId).toBe(priorProofJobId);
    expect(r.body.cover.proofImage).not.toHaveProperty('fromProof');
  });

  it('POST /issues/:id/stages/comicPages/pages/:pageIndex/render target=final + useProofAsBase=true persists onto pages[i].finalImage with fromProof:true, leaving the prior proof slot untouched', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        comicPages: {
          pages: [{ panels: [{ description: 'p1', caption: '', dialogue: [], sfx: '' }] }],
        },
      },
    });
    // Seed a prior proof via the render route (default target = 'proof').
    const proof = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/0/render`)
      .send({});
    expect(proof.status).toBe(200);
    const priorProofJobId = proof.body.stage.pages[0].proofImage.jobId;

    const r = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/0/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(r.status).toBe(200);
    expect(r.body.stage.pages[0].finalImage.jobId).toBe(r.body.jobId);
    expect(r.body.stage.pages[0].finalImage.filename).toBeNull();
    expect(r.body.stage.pages[0].finalImage.fromProof).toBe(true);
    expect(r.body.stage.pages[0].proofImage.jobId).toBe(priorProofJobId);
    expect(r.body.stage.pages[0].proofImage).not.toHaveProperty('fromProof');
  });

  it('POST page+cover render schemas reject invalid `target` enum values with 400', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // Zod enum on comicPageRenderSchema rejects before the service dispatches,
    // so no pages-seeding is needed — validation happens on body parse.
    const pageRes = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/pages/0/render`)
      .send({ target: 'bogus' });
    expect(pageRes.status).toBe(400);
    const coverRes = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ target: 'bogus' });
    expect(coverRes.status).toBe(400);
  });

  // ---- cover-script write semantics ----
  // The four cover render routes only write `script` when the request body
  // actually carried the script field. Blur-save owns the field; the render
  // route races against it, so writing the *resolved* value (which falls back
  // to the persisted record's script when absent) would clobber a concurrent
  // blur. Distinguish absent (preserve) from empty string (intentional clear).

  it('POST /issues/:id/stages/comicPages/cover/render preserves persisted cover.script when body omits coverScript', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    // Seed the script via a first render carrying it.
    const first = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ coverScript: 'Hero stands atop the foundry' });
    expect(first.status).toBe(200);
    expect(first.body.cover.script).toBe('Hero stands atop the foundry');
    // Second render omits coverScript — the script must NOT be overwritten
    // with the service's fallback ('default cover concept' in the mock).
    const second = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(second.status).toBe(200);
    expect(second.body.cover.script).toBe('Hero stands atop the foundry');
  });

  it('POST /issues/:id/stages/comicPages/cover/render clears cover.script when body carries empty string', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ coverScript: 'Hero stands atop the foundry' });
    // Explicit empty string is an intentional clear — distinct from absent.
    const cleared = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/cover/render`)
      .send({ coverScript: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.cover.script).toBe('');
  });

  it('POST /issues/:id/stages/comicPages/back-cover/render preserves persisted backCover.script when body omits backCoverScript', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
    const first = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/back-cover/render`)
      .send({ backCoverScript: 'Quiet rain over the empty market' });
    expect(first.status).toBe(200);
    expect(first.body.backCover.script).toBe('Quiet rain over the empty market');
    const second = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/back-cover/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(second.status).toBe(200);
    expect(second.body.backCover.script).toBe('Quiet rain over the empty market');
    // Explicit empty string clears — distinct from absent.
    const cleared = await request(app)
      .post(`/api/pipeline/issues/${iss.body.id}/stages/comicPages/back-cover/render`)
      .send({ backCoverScript: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.backCover.script).toBe('');
  });

  it('POST /series/:id/seasons/:seasonId/cover/render preserves persisted cover.script when body omits coverScript', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Vol 1' });
    const first = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/cover/render`)
      .send({ coverScript: 'Collected arc hero shot' });
    expect(first.status).toBe(200);
    expect(first.body.season.cover.script).toBe('Collected arc hero shot');
    const second = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/cover/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(second.status).toBe(200);
    expect(second.body.season.cover.script).toBe('Collected arc hero shot');
    const cleared = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/cover/render`)
      .send({ coverScript: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.season.cover.script).toBe('');
  });

  it('POST /series/:id/seasons/:seasonId/back-cover/render preserves persisted backCover.script when body omits backCoverScript', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Vol 1' });
    const first = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/back-cover/render`)
      .send({ backCoverScript: 'Atmospheric companion image' });
    expect(first.status).toBe(200);
    expect(first.body.season.backCover.script).toBe('Atmospheric companion image');
    const second = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/back-cover/render`)
      .send({ target: 'final', useProofAsBase: true });
    expect(second.status).toBe(200);
    expect(second.body.season.backCover.script).toBe('Atmospheric companion image');
    const cleared = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/back-cover/render`)
      .send({ backCoverScript: '' });
    expect(cleared.status).toBe(200);
    expect(cleared.body.season.backCover.script).toBe('');
  });
});
