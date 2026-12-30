import { describe, it, expect, vi } from 'vitest';
import { pipelineSpies, mergeSeriesMock, mergeFieldsWithAIMock, makeApp } from './pipeline.testFixtures.js';
import { request } from '../lib/testHelper.js';

describe('pipeline series and issue routes', () => {
  it.each([
    ['patch', '/series/has%20space', { name: 'Updated' }],
    ['delete', '/series/has%20space'],
    ['patch', '/series/has%20space/seasons/season-1', { title: 'Updated' }],
  ])('%s %s returns a record ID error', async (method, path, body) => {
    const response = await request(makeApp())[method](`/api/pipeline${path}`).send(body);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_RECORD_ID');
  });

  it('POST /series → 201 with created series', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/pipeline/series').send({
      name: 'Salt Run',
      universeId: 'u-test',
      logline: 'A foundry city goes silent.',
      premise: 'Long premise...',
      styleNotes: 'moebius linework',
    });
    expect(r.status).toBe(201);
    expect(r.body.id).toMatch(/^ser-/);
    expect(r.body.name).toBe('Salt Run');
  });

  it('POST /series rejects empty name with 400', async () => {
    const app = makeApp();
    const r = await request(app).post('/api/pipeline/series').send({ name: '' });
    expect(r.status).toBe(400);
  });

  it('POST /series rejects a missing universe with 400 (hierarchy invariant)', async () => {
    const app = makeApp();
    const noUni = await request(app).post('/api/pipeline/series').send({ name: 'Orphan' });
    expect(noUni.status).toBe(400);
    const emptyUni = await request(app).post('/api/pipeline/series').send({ name: 'Orphan', universeId: '   ' });
    expect(emptyUni.status).toBe(400);
    const nullUni = await request(app).post('/api/pipeline/series').send({ name: 'Orphan', universeId: null });
    expect(nullUni.status).toBe(400);
  });


  it('serves series names and summary fields without changing the full list', async () => {
    const app = makeApp();
    const created = await request(app).post('/api/pipeline/series').send({
      name: 'Projected', universeId: 'u-test', premise: 'A large bible',
      logline: 'A city', issueCountTarget: 4, arc: { shape: 'man-in-hole', summary: 'Full arc' },
    });
    expect(created.status).toBe(201);
    const names = await request(app).get('/api/pipeline/series/names');
    expect(names.status).toBe(200);
    expect(names.body).toEqual([{ id: created.body.id, name: 'Projected' }]);
    const summaries = await request(app).get('/api/pipeline/series/summaries');
    expect(summaries.status).toBe(200);
    expect(summaries.body[0]).toMatchObject({
      universeId: 'u-test', logline: 'A city', issueCountTarget: 4, arc: { shape: 'man-in-hole' },
    });
    expect(summaries.body[0]).not.toHaveProperty('premise');
    expect(summaries.body[0].arc).not.toHaveProperty('summary');
    const full = await request(app).get('/api/pipeline/series');
    expect(full.body[0]).toMatchObject({ premise: 'A large bible', arc: { summary: 'Full arc' } });
  });

  it('GET /series preserves the bare array and supports bounded pagination', async () => {
    const app = makeApp();
    await request(app).post('/api/pipeline/series').send({ name: 'Alpha', universeId: 'u-test' });
    await request(app).post('/api/pipeline/series').send({ name: 'Beta', universeId: 'u-test' });
    await request(app).post('/api/pipeline/series').send({ name: 'Gamma', universeId: 'u-test' });

    const unpaged = await request(app).get('/api/pipeline/series');
    expect(unpaged.status).toBe(200);
    expect(Array.isArray(unpaged.body)).toBe(true);
    expect(unpaged.body).toHaveLength(3);

    const paged = await request(app).get('/api/pipeline/series?limit=1&offset=1');
    expect(paged.status).toBe(200);
    expect(paged.body.items).toHaveLength(1);
    expect(paged.body.total).toBe(3);
    expect(paged.body.limit).toBe(1);
    expect(paged.body.offset).toBe(1);
  });

  it('GET /series/duplicates returns grouped shape (static path not swallowed by /:id)', async () => {
    const app = makeApp();
    const res = await request(app).get('/api/pipeline/series/duplicates');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('series');
    expect(res.body).toHaveProperty('orphans');
  });

  it('POST /series/merge rejects identical survivor/loser ids with 400 (Zod refine)', async () => {
    // Zod catches same-id at schema level → 400 with generic validation code.
    const app = makeApp();
    const res = await request(app)
      .post('/api/pipeline/series/merge')
      .send({ survivorId: 'ser-1', loserId: 'ser-1' });
    expect(res.status).toBe(400);
  });

  it('POST /series/merge returns { merged: true, cascade } on success', async () => {
    const app = makeApp();
    mergeSeriesMock.mockResolvedValueOnce({
      survivorId: 'ser-uuid-1',
      loserId: 'ser-uuid-2',
      merged: true,
      cascade: { issuesToRepoint: 0, loserCollectionItemCount: 0 },
    });

    const res = await request(app)
      .post('/api/pipeline/series/merge')
      .send({ survivorId: 'ser-uuid-1', loserId: 'ser-uuid-2' });
    expect(res.status).toBe(200);
    expect(res.body.merged).toBe(true);
    expect(res.body).toHaveProperty('cascade');
    expect(res.body.survivorId).toBe('ser-uuid-1');
    expect(mergeSeriesMock).toHaveBeenCalledWith(
      'ser-uuid-1', 'ser-uuid-2', {}, expect.objectContaining({ fieldOverrides: {} }),
    );
  });

  describe('POST /series/merge/ai-resolve error contracts', () => {
    it('400 when survivorId === loserId (Zod schema guard)', async () => {
      const res = await request(makeApp())
        .post('/api/pipeline/series/merge/ai-resolve')
        .send({ survivorId: 'ser-1', loserId: 'ser-1', fields: ['logline'] });
      expect(res.status).toBe(400);
      expect(mergeFieldsWithAIMock).not.toHaveBeenCalled();
    });

    it('400 when survivorId does not match ser-<uuid> pattern', async () => {
      const res = await request(makeApp())
        .post('/api/pipeline/series/merge/ai-resolve')
        .send({ survivorId: 'u-1', loserId: 'ser-uuid-2', fields: ['logline'] });
      expect(res.status).toBe(400);
      expect(mergeFieldsWithAIMock).not.toHaveBeenCalled();
    });

    it('422 MERGE_AI_NO_MERGEABLE_FIELDS when fields are not non-empty strings on both sides', async () => {
      const { ServerError } = await import('../lib/errorHandler.js');
      mergeFieldsWithAIMock.mockRejectedValueOnce(
        new ServerError('No mergeable text fields', { status: 422, code: 'MERGE_AI_NO_MERGEABLE_FIELDS' }),
      );

      // Pre-populate series so the route can fetch them.
      const app = makeApp();
      await request(app).post('/api/pipeline/series').send({ name: 'AI-A', universeId: 'u-1' });
      await request(app).post('/api/pipeline/series').send({ name: 'AI-B', universeId: 'u-1' });
      const seriesSvc = await import('../services/pipeline/series.js');
      const all = await seriesSvc.listSeries();
      const [serA, serB] = all;

      const res = await request(app)
        .post('/api/pipeline/series/merge/ai-resolve')
        .send({ survivorId: serA.id, loserId: serB.id, fields: ['logline'] });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('MERGE_AI_NO_MERGEABLE_FIELDS');
    });

    it('503 MERGE_AI_NO_PROVIDER when no AI provider is configured', async () => {
      const { ServerError } = await import('../lib/errorHandler.js');
      mergeFieldsWithAIMock.mockRejectedValueOnce(
        new ServerError('No AI provider available', { status: 503, code: 'MERGE_AI_NO_PROVIDER' }),
      );

      const app = makeApp();
      await request(app).post('/api/pipeline/series').send({ name: 'P-A', universeId: 'u-1', logline: 'x' });
      await request(app).post('/api/pipeline/series').send({ name: 'P-B', universeId: 'u-1', logline: 'y' });
      const seriesSvc = await import('../services/pipeline/series.js');
      const all = await seriesSvc.listSeries();
      const [serA, serB] = all;

      const res = await request(app)
        .post('/api/pipeline/series/merge/ai-resolve')
        .send({ survivorId: serA.id, loserId: serB.id, fields: ['logline'] });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('MERGE_AI_NO_PROVIDER');
    });

    it('502 LLM_INVALID_JSON when the LLM returns unparseable JSON', async () => {
      const { ServerError } = await import('../lib/errorHandler.js');
      mergeFieldsWithAIMock.mockRejectedValueOnce(
        new ServerError('LLM returned invalid JSON', { status: 502, code: 'LLM_INVALID_JSON' }),
      );

      const app = makeApp();
      await request(app).post('/api/pipeline/series').send({ name: 'J-A', universeId: 'u-1', logline: 'x' });
      await request(app).post('/api/pipeline/series').send({ name: 'J-B', universeId: 'u-1', logline: 'y' });
      const seriesSvc = await import('../services/pipeline/series.js');
      const all = await seriesSvc.listSeries();
      const [serA, serB] = all;

      const res = await request(app)
        .post('/api/pipeline/series/merge/ai-resolve')
        .send({ survivorId: serA.id, loserId: serB.id, fields: ['logline'] });
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('LLM_INVALID_JSON');
    });
  });

  it('DELETE /series/:id removes an existing series', async () => {
    const app = makeApp();
    const created = await request(app).post('/api/pipeline/series').send({ name: 'Example', universeId: 'u-test' });
    expect(created.status).toBe(201);
    const path = `/api/pipeline/series/${created.body.id}`;
    expect((await request(app).delete(path)).status).toBe(200);
    expect((await request(app).get(path)).status).toBe(404);
  });

  it('PATCH /series/:id 404s for unknown id', async () => {
    const app = makeApp();
    const r = await request(app).patch('/api/pipeline/series/ser-nope').send({ name: 'x' });
    expect(r.status).toBe(404);
  });

  it('round-trips an authored series design, validates its shape, preserves omission and honors clear and lock', async () => {
    const app = makeApp();
    const brief = { mode: 'finite', endingCondition: 'Solve the central case.', episodeActivity: '' };
    const created = await request(app).post('/api/pipeline/series').send({ name: 'The Case', universeId: 'u-test', arc: { seriesDesign: brief } });
    expect(created.status).toBe(201);
    const url = `/api/pipeline/series/${created.body.id}`;
    expect((await request(app).get(url)).body.arc.seriesDesign).toMatchObject(brief);
    const edited = await request(app).patch(url).send({ arc: { logline: 'A finite investigation.' } });
    expect(edited.body.arc.seriesDesign).toMatchObject(brief);
    expect((await request(app).patch(url).send({ arc: { seriesDesign: { mode: 'infinite' } } })).status).toBe(400);
    expect((await request(app).patch(url).send({ arc: { seriesDesign: { ...brief, conflictSource: 'x'.repeat(1001) } } })).status).toBe(400);
    await request(app).patch(url).send({ locked: { arc: true } });
    expect((await request(app).patch(url).send({ arc: { seriesDesign: null } })).status).toBe(400);
    await request(app).patch(url).send({ locked: { arc: false } });
    const cleared = await request(app).patch(url).send({ arc: { logline: 'Kept', seriesDesign: null } });
    expect(cleared.status).toBe(200);
    expect(cleared.body.arc.seriesDesign).toBeNull();
    const reedited = await request(app).patch(url).send({ arc: { logline: 'Still cleared' } });
    expect(reedited.body.arc.seriesDesign).toBeNull();
    expect(cleared.body.arc.logline).toBe('Kept');
  });

  it('PATCH /series/:id preserves arc.readerMap through the route schema (no key-strip)', async () => {
    // Regression: arcSchema must list readerMap, or Zod strips it and the
    // wholesale arc replace in updateSeries silently wipes the user's map.
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'RM', universeId: 'u-test' });
    const patch = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      arc: {
        logline: 'spine',
        summary: 'sum',
        readerMap: { hooks: [{ label: 'Who fell?' }], beats: [{ kind: 'reveal', intensity: 0.7 }] },
      },
    });
    expect(patch.status).toBe(200);
    expect(patch.body.arc.readerMap).toBeTruthy();
    expect(patch.body.arc.readerMap.hooks).toHaveLength(1);
    expect(patch.body.arc.readerMap.beats[0].kind).toBe('reveal');
    // And a subsequent arc edit that re-sends the full arc keeps it.
    const edit = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      arc: { ...patch.body.arc, logline: 'new spine' },
    });
    expect(edit.body.arc.logline).toBe('new spine');
    expect(edit.body.arc.readerMap.hooks).toHaveLength(1);
  });

  it('POST /series/:id/issues creates an issue under the series', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Pilot' });
    expect(r.status).toBe(201);
    expect(r.body.id).toMatch(/^iss-/);
    expect(r.body.seriesId).toBe(ser.body.id);
    expect(r.body.number).toBe(1);
    expect(r.body.stages.idea.status).toBe('empty');
  });

  it('GET /series/:id/issues 404s for unknown series', async () => {
    const app = makeApp();
    const r = await request(app).get('/api/pipeline/series/ser-nope/issues');
    expect(r.status).toBe(404);
  });

  describe('GET /issues (most recently edited across series)', () => {
    it('returns a bounded head newest-first with series names and the matching total', async () => {
      const app = makeApp();
      const a = await request(app).post('/api/pipeline/series').send({ name: 'Alpha', universeId: 'u-test' });
      const b = await request(app).post('/api/pipeline/series').send({ name: 'Beta', universeId: 'u-test' });
      const first = await request(app).post(`/api/pipeline/series/${a.body.id}/issues`).send({ title: 'First' });
      await request(app).post(`/api/pipeline/series/${b.body.id}/issues`).send({ title: 'Second' });
      const third = await request(app).post(`/api/pipeline/series/${a.body.id}/issues`).send({ title: 'Third' });
      await request(app).patch(`/api/pipeline/issues/${third.body.id}`).send({ status: 'shipped' });
      await request(app).patch(`/api/pipeline/issues/${first.body.id}`).send({ status: 'needs-review' });

      const r = await request(app).get('/api/pipeline/issues?sort=updated&limit=2&status=draft,needs-review,running');
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(2);
      expect(r.body.items.map((i) => i.title)).toEqual(['First', 'Second']);
      expect(r.body.items[0]).toEqual({
        id: first.body.id, seriesId: a.body.id, seriesName: 'Alpha', number: 1,
        title: 'First', status: 'needs-review', updatedAt: expect.any(String),
      });

      const capped = await request(app).get('/api/pipeline/issues?sort=updated&limit=1');
      expect(capped.body.items).toHaveLength(1);
      expect(capped.body.total).toBe(3);
    });

    it('rejects a missing sort, an unknown status and an out-of-range limit', async () => {
      const app = makeApp();
      expect((await request(app).get('/api/pipeline/issues')).status).toBe(400);
      expect((await request(app).get('/api/pipeline/issues?sort=updated&status=bogus')).status).toBe(400);
      expect((await request(app).get('/api/pipeline/issues?sort=updated&limit=101')).status).toBe(400);
    });
  });

  describe('list endpoints strip runHistory at the HTTP boundary', () => {
    async function seedIssueWithHistory(app) {
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'I' });
      await request(app).post(`/api/pipeline/issues/${iss.body.id}/stages/idea/generate`).send({ seedInput: 'v1' });
      const r = await request(app).post(`/api/pipeline/issues/${iss.body.id}/stages/idea/generate`).send({ seedInput: 'v2' });
      expect(r.body.stage.runHistory).toHaveLength(1);
      return { seriesId: ser.body.id, issueId: iss.body.id };
    }

    it.each([
      ['non-paginated', '', (body) => body, { withHistory: false }],
      ['paginated', '?offset=0&limit=10', (body) => body.items, { paginated: true, withHistory: false }],
    ])('GET /series/:id/issues (%s) strips stages.*.runHistory and forwards withHistory:false', async (_label, qs, pickItems, expectedArgs) => {
      const issuesSvc = await import('../services/pipeline/issues.js');
      const app = makeApp();
      const { seriesId, issueId } = await seedIssueWithHistory(app);
      const spy = vi.spyOn(issuesSvc, 'listIssues');
      const r = await request(app).get(`/api/pipeline/series/${seriesId}/issues${qs}`);
      expect(r.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ seriesId, ...expectedArgs }));
      const items = pickItems(r.body);
      expect(Array.isArray(items)).toBe(true);
      expect(items.find((i) => i.id === issueId).stages.idea.runHistory).toEqual([]);
      spy.mockRestore();
    });

    it.each([
      ['non-paginated', '?view=summary', (body) => body],
      ['paginated', '?view=summary&offset=0&limit=10', (body) => body.items],
    ])('GET /series/:id/issues (%s) returns compact summaries without stage bodies', async (_label, qs, pickItems) => {
      const app = makeApp();
      const { seriesId, issueId } = await seedIssueWithHistory(app);
      const empty = await request(app).post(`/api/pipeline/series/${seriesId}/issues`).send({ title: 'Empty' });
      expect(empty.status).toBe(201);

      const r = await request(app).get(`/api/pipeline/series/${seriesId}/issues${qs}`);
      expect(r.status).toBe(200);
      const items = pickItems(r.body);
      expect(items).toHaveLength(2);
      const populated = items.find((i) => i.id === issueId);
      const blank = items.find((i) => i.id === empty.body.id);
      expect(populated).not.toHaveProperty('stages');
      expect(populated).toMatchObject({ id: issueId, cover: null, hasTextContent: true });
      expect(blank).not.toHaveProperty('stages');
      expect(blank).toMatchObject({ id: empty.body.id, cover: null, hasTextContent: false });
    });

    it('GET /series/:id/issues rejects invalid view values with 400', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const r = await request(app).get(`/api/pipeline/series/${ser.body.id}/issues?view=invalid`);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('VALIDATION_ERROR');
    });
  });

  // -----------------------
  // Season routes (Phase 2 of Story Arc Planning)
  // -----------------------

  it('POST /series/:id/seasons 404s for unknown series', async () => {
    const r = await request(makeApp()).post('/api/pipeline/series/ser-nope/seasons').send({});
    expect(r.status).toBe(404);
  });

  it('POST /series/:id/seasons creates a season and auto-numbers it', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r1 = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    expect(r1.status).toBe(201);
    expect(r1.body.id).toMatch(/^sea-/);
    expect(r1.body.number).toBe(1);
    const r2 = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Aftermath' });
    expect(r2.body.number).toBe(2);
  });

  it('POST /series/:id/seasons rejects entry with neither title nor number', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({});
    expect(r.status).toBe(400);
  });

  it('PATCH /series/:id/seasons/:seasonId updates fields', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    const r = await request(app)
      .patch(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}`)
      .send({ logline: 'L1', status: 'verified' });
    expect(r.status).toBe(200);
    expect(r.body.logline).toBe('L1');
    expect(r.body.status).toBe('verified');
    expect(r.body.title).toBe('Pilot');
  });

  it('PATCH /series/:id/seasons/:seasonId 404s for unknown season', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app)
      .patch(`/api/pipeline/series/${ser.body.id}/seasons/sea-nope`)
      .send({ title: 'x' });
    expect(r.status).toBe(404);
  });

  it('DELETE /series/:id/seasons/:seasonId un-groups child issues by default', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({ seasonId: sea.body.id, arcPosition: 1 });

    const r = await request(app).delete(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}`).send({});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: sea.body.id, reassignedIssueCount: 1, reassignedTo: null });

    const reloaded = await request(app).get(`/api/pipeline/issues/${iss.body.id}`);
    expect(reloaded.body.seasonId).toBe(null);
  });

  it('DELETE /series/:id/seasons/:seasonId reassigns child issues to reassignTo sibling', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const a = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    const b = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Hiatus' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({ seasonId: a.body.id });

    const r = await request(app).delete(`/api/pipeline/series/${ser.body.id}/seasons/${a.body.id}`)
      .send({ reassignTo: b.body.id });
    expect(r.status).toBe(200);
    expect(r.body.reassignedTo).toBe(b.body.id);

    const reloaded = await request(app).get(`/api/pipeline/issues/${iss.body.id}`);
    expect(reloaded.body.seasonId).toBe(b.body.id);
  });

  it('DELETE /series/:id/seasons/:seasonId 400s when reassignTo points at non-existent sibling', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    const r = await request(app).delete(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}`)
      .send({ reassignTo: 'sea-ghost' });
    expect(r.status).toBe(400);
  });

  it('PATCH /issues/:id accepts seasonId + arcPosition', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({ title: 'Pilot' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    const r = await request(app).patch(`/api/pipeline/issues/${iss.body.id}`)
      .send({ seasonId: sea.body.id, arcPosition: 3 });
    expect(r.status).toBe(200);
    expect(r.body.seasonId).toBe(sea.body.id);
    expect(r.body.arcPosition).toBe(3);
  });

  it('exposes climax vocabulary and persists it through PATCH readback', async () => {
    const app = makeApp();
    const config = await request(app).get('/api/pipeline/config');
    expect(config.status).toBe(200);
    expect(config.body.arcRoles).toContain('climax');

    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Choice' });
    const patched = await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({ arcRole: 'climax' });
    expect(patched.status).toBe(200);
    expect(patched.body.arcRole).toBe('climax');
    const readback = await request(app).get(`/api/pipeline/issues/${iss.body.id}`);
    expect(readback.body.arcRole).toBe('climax');
  });

  it('PATCH /issues/:id preserves per-stage locked flags through validation', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    const r = await request(app).patch(`/api/pipeline/issues/${iss.body.id}`)
      .send({ stages: { idea: { locked: true } } });
    expect(r.status).toBe(200);
    expect(r.body.stages.idea.locked).toBe(true);
    expect(r.body.stages.idea.status).toBe('empty');
  });

  it('PATCH /issues/:id audio payload survives the union (audioMode + cues not stripped)', async () => {
    // Regression for the #736-flagged union-arm hazard: the all-optional visual
    // arm could match an audio payload first and strip audioMode/cues. The
    // strict union arms must route the payload to the audio arm intact.
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    const r = await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: {
        audio: {
          status: 'edited',
          audioMode: 'generated',
          lines: [{ text: 'Hello.' }],
          cues: [{ label: 'Act I', prompt: 'warm pads', engine: 'audioldm2', startSec: 0, endSec: 30 }],
        },
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.stages.audio.audioMode).toBe('generated');
    expect(r.body.stages.audio.cues).toHaveLength(1);
    expect(r.body.stages.audio.cues[0]).toMatchObject({
      label: 'Act I', prompt: 'warm pads', engine: 'audioldm2', startSec: 0, endSec: 30,
    });
    expect(r.body.stages.audio.lines).toHaveLength(1);
  });

  it('PATCH /issues/:id visual payload still reaches the visual arm (scenes preserved)', async () => {
    // The strictness change must not regress visual-stage routing.
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'Ep 1' });
    const r = await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
      stages: { storyboards: { status: 'edited', scenes: [{ id: 's1', summary: 'open' }] } },
    });
    expect(r.status).toBe(200);
    expect(r.body.stages.storyboards.scenes).toHaveLength(1);
  });

  it('PATCH /series/:id accepts arc payload', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      arc: { logline: 'Big-picture pitch', themes: ['legacy', 'betrayal'], status: 'draft' },
    });
    expect(r.status).toBe(200);
    expect(r.body.arc).toMatchObject({
      logline: 'Big-picture pitch',
      themes: ['legacy', 'betrayal'],
      status: 'draft',
    });
  });

  it('PATCH /series/:id accepts + persists severityWeights/blockingSeverities (#1616)', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      severityWeights: { high: 20, low: 2 },
      blockingSeverities: { arc: ['high'], editorial: [] },
    });
    expect(r.status).toBe(200);
    expect(r.body.severityWeights).toEqual({ high: 20, low: 2 });
    // Explicit empty array preserved (= nothing blocks the editorial gate).
    expect(r.body.blockingSeverities).toEqual({ arc: ['high'], editorial: [] });
  });

  it('PATCH /series/:id 400s on an invalid severity weight / blocking enum (#1616)', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const neg = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      severityWeights: { high: -1 },
    });
    expect(neg.status).toBe(400);
    const badEnum = await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({
      blockingSeverities: { arc: ['critical'] },
    });
    expect(badEnum.status).toBe(400);
  });

  it('PATCH /series/:id/arc-fields/:field/lock merges a single arc field lock', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({
      name: 'S',
      universeId: 'u-test',
      locked: { arcFields: { logline: true } },
    });
    const r = await request(app)
      .patch(`/api/pipeline/series/${ser.body.id}/arc-fields/themes/lock`)
      .send({ locked: true });
    expect(r.status).toBe(200);
    expect(r.body.locked.arcFields).toEqual({ logline: true, themes: true });
  });

  // -----------------------
  // Arc planning routes (Phase 3 of Story Arc Planning)
  // -----------------------

  it('POST /series/:id/arc/generate returns preview without committing by default', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'Salt Run', universeId: 'u-test' });
    pipelineSpies.arcGenerateSpy = vi.fn(async () => ({
      arc: { logline: 'Whole-arc pitch', summary: 'sum', themes: ['legacy'], protagonistArc: 'P', status: 'draft' },
      seasons: [{ id: 'sea-1', number: 1, title: 'Pilot' }],
      runId: 'run-1',
      providerId: 'claude',
      model: 'opus-4',
    }));
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/arc/generate`).send({});
    expect(r.status).toBe(200);
    expect(r.body.arc.logline).toBe('Whole-arc pitch');
    expect(r.body.seasons).toHaveLength(1);
    expect(r.body.committed).toBe(false);
    expect(r.body.series).toBe(null);

    // Confirm the series wasn't actually mutated.
    const reloaded = await request(app).get(`/api/pipeline/series/${ser.body.id}`);
    expect(reloaded.body.arc).toBe(null);
    expect(reloaded.body.seasons).toEqual([]);
  });

  it('POST /series/:id/arc/generate with commit:true persists arc + seasons', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'Salt Run', universeId: 'u-test' });
    pipelineSpies.arcGenerateSpy = vi.fn(async () => ({
      arc: { logline: 'Pitch', summary: 'sum', themes: [], protagonistArc: '', status: 'draft' },
      seasons: [
        { id: 'sea-1', number: 1, title: 'Pilot', createdAt: '2026-05-10T00:00:00.000Z', updatedAt: '2026-05-10T00:00:00.000Z' },
      ],
      runId: 'run-1', providerId: 'claude', model: 'opus-4',
    }));
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/arc/generate`).send({ commit: true });
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(true);
    expect(r.body.series.arc.logline).toBe('Pitch');
    expect(r.body.series.seasons).toHaveLength(1);

    // Confirm the persisted series reads back the same way.
    const reloaded = await request(app).get(`/api/pipeline/series/${ser.body.id}`);
    expect(reloaded.body.arc.logline).toBe('Pitch');
    expect(reloaded.body.seasons[0].title).toBe('Pilot');
  });

  it('POST /series/:id/seasons/:seasonId/episodes/generate returns preview without committing', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({
      title: 'Pilot', synopsis: 'season synopsis',
    });
    pipelineSpies.seasonEpisodesSpy = vi.fn(async () => ({
      season: sea.body,
      episodes: [
        { number: 1, title: 'Ep 1', logline: 'L', synopsis: 'S', primaryCharacters: ['LINA'], arcRole: 'pilot' },
        { number: 2, title: 'Ep 2', logline: 'L2', synopsis: 'S2', primaryCharacters: ['LINA'], arcRole: 'complication' },
      ],
      runId: 'run-1', providerId: 'p', model: 'm',
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/episodes/generate`)
      .send({});
    expect(r.status).toBe(200);
    expect(r.body.episodes).toHaveLength(2);
    expect(r.body.committed).toBe(false);
    expect(r.body.createdIssues).toEqual([]);

    // No issues actually created.
    const issues = await request(app).get(`/api/pipeline/series/${ser.body.id}/issues`);
    expect(issues.body).toEqual([]);
  });

  it('POST /series/:id/seasons/:seasonId/episodes/generate with commit:true creates one issue per episode', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({
      title: 'Pilot', synopsis: 'season synopsis',
    });
    pipelineSpies.seasonEpisodesSpy = vi.fn(async () => ({
      season: sea.body,
      episodes: [
        { number: 1, title: 'Ep 1', logline: 'L1', synopsis: 'Pilot synopsis', primaryCharacters: ['LINA'], arcRole: 'pilot', lengthProfile: 'extended' },
        { number: 2, title: 'Ep 2', logline: 'L2', synopsis: 'Comp synopsis', primaryCharacters: ['LINA'], arcRole: 'complication' },
      ],
      runId: 'run-2', providerId: 'p', model: 'm',
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/episodes/generate`)
      .send({ commit: true });
    expect(r.status).toBe(200);
    expect(r.body.committed).toBe(true);
    expect(r.body.createdIssues).toHaveLength(2);
    expect(r.body.createdIssues[0].seasonId).toBe(sea.body.id);
    expect(r.body.createdIssues[0].arcPosition).toBe(1);
    expect(r.body.createdIssues[0].title).toBe('Ep 1');
    // Synopsis lands in stages.idea.input so auto-run-text has a seed.
    expect(r.body.createdIssues[0].stages.idea.input).toContain('Pilot synopsis');
    // Non-default lengthProfile must be forwarded from the episode into the created issue.
    expect(r.body.createdIssues[0].lengthProfile).toBe('extended');
    expect(r.body.createdIssues[1].arcPosition).toBe(2);

    const issues = await request(app).get(`/api/pipeline/series/${ser.body.id}/issues`);
    expect(issues.body.map((i) => i.title)).toEqual(['Ep 1', 'Ep 2']);
  });

  it('episodes/generate continuity extract inherits the series LLM when no override is passed', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const extractSpy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u-test', characters: [], places: [], objects: [] },
      results: { characters: { extracted: [] }, places: { extracted: [] }, objects: { extracted: [] } },
    });

    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series')
      .send({ name: 'S', universeId: 'u-test', llm: { provider: 'codex', model: 'gpt-5-codex' } });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({
      title: 'Pilot', synopsis: 'season synopsis',
    });
    pipelineSpies.seasonEpisodesSpy = vi.fn(async () => ({
      season: sea.body,
      episodes: [{ number: 1, title: 'Ep 1', logline: 'L1', synopsis: 'Pilot synopsis', primaryCharacters: ['LINA'], arcRole: 'pilot' }],
      runId: 'run-llm', providerId: 'p', model: 'm',
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/episodes/generate`)
      .send({ commit: true });
    expect(r.status).toBe(200);
    // Continuity extract falls back to the series-pinned provider + model.
    expect(extractSpy.mock.calls[0][1].providerOverride).toBe('codex');
    expect(extractSpy.mock.calls[0][1].modelOverride).toBe('gpt-5-codex');
    extractSpy.mockRestore();
  });

  it('episodes/generate continuity extract does NOT pair a new providerOverride with the stale series model', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const extractSpy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u-test', characters: [], places: [], objects: [] },
      results: { characters: { extracted: [] }, places: { extracted: [] }, objects: { extracted: [] } },
    });

    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series')
      .send({ name: 'S', universeId: 'u-test', llm: { provider: 'codex', model: 'gpt-5-codex' } });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({
      title: 'Pilot', synopsis: 'season synopsis',
    });
    pipelineSpies.seasonEpisodesSpy = vi.fn(async () => ({
      season: sea.body,
      episodes: [{ number: 1, title: 'Ep 1', logline: 'L1', synopsis: 'Pilot synopsis', primaryCharacters: ['LINA'], arcRole: 'pilot' }],
      runId: 'run-llm', providerId: 'p', model: 'm',
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/episodes/generate`)
      .send({ commit: true, providerOverride: 'anthropic' });
    expect(r.status).toBe(200);
    // Provider switched, but the series' codex model must NOT ride along.
    expect(extractSpy.mock.calls[0][1].providerOverride).toBe('anthropic');
    expect(extractSpy.mock.calls[0][1].modelOverride).toBeUndefined();
    extractSpy.mockRestore();
  });

  it('episodes/generate continuity extract forwards an explicit provider + model override', async () => {
    const canonSvc = await import('../services/universeCanon.js');
    const extractSpy = vi.spyOn(canonSvc, 'extractCanonFromProse').mockResolvedValue({
      universe: { id: 'u-test', characters: [], places: [], objects: [] },
      results: { characters: { extracted: [] }, places: { extracted: [] }, objects: { extracted: [] } },
    });

    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series')
      .send({ name: 'S', universeId: 'u-test', llm: { provider: 'codex', model: 'gpt-5-codex' } });
    const sea = await request(app).post(`/api/pipeline/series/${ser.body.id}/seasons`).send({
      title: 'Pilot', synopsis: 'season synopsis',
    });
    pipelineSpies.seasonEpisodesSpy = vi.fn(async () => ({
      season: sea.body,
      episodes: [{ number: 1, title: 'Ep 1', logline: 'L1', synopsis: 'Pilot synopsis', primaryCharacters: ['LINA'], arcRole: 'pilot' }],
      runId: 'run-llm', providerId: 'p', model: 'm',
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/${sea.body.id}/episodes/generate`)
      .send({ commit: true, providerOverride: 'anthropic', modelOverride: 'claude-x' });
    expect(r.status).toBe(200);
    expect(extractSpy.mock.calls[0][1].providerOverride).toBe('anthropic');
    expect(extractSpy.mock.calls[0][1].modelOverride).toBe('claude-x');
    extractSpy.mockRestore();
  });

  it('POST /series/:id/arc/verify forwards to the planner and returns issues', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    pipelineSpies.arcVerifySpy = vi.fn(async () => ({
      issues: [
        { severity: 'high', location: 'season:2/episode:5', problem: 'character is dead in S1', suggestion: 'remove from S2' },
      ],
      runId: 'r', providerId: 'p', model: 'm',
    }));
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/arc/verify`).send({});
    expect(r.status).toBe(200);
    expect(r.body.issues).toHaveLength(1);
    expect(r.body.issues[0].severity).toBe('high');
  });

  it('POST /series/:id/seasons/:seasonId/verify forwards to the volume verifier', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    pipelineSpies.volumeVerifySpy = vi.fn(async (_seriesId, seasonId) => ({
      issues: [
        { severity: 'medium', location: 'episode:3', problem: 'beats plateau', suggestion: 'escalate ep 3' },
      ],
      runId: 'rv', providerId: 'p', model: 'm', seasonId,
    }));
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/seasons/sea-fake/verify`)
      .send({ providerOverride: 'anthropic' });
    expect(r.status).toBe(200);
    expect(r.body.issues).toHaveLength(1);
    expect(r.body.issues[0].location).toBe('episode:3');
    expect(pipelineSpies.volumeVerifySpy).toHaveBeenCalledWith(ser.body.id, 'sea-fake', expect.objectContaining({ providerOverride: 'anthropic' }));
  });
});
