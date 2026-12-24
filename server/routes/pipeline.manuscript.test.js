import { describe, it, expect, vi } from 'vitest';
import { pipelineSpies, startCompletenessReviewMock, makeApp } from './pipeline.testFixtures.js';
import { request } from '../lib/testHelper.js';

describe('pipeline manuscript routes', () => {
  it('POST /series/:id/arc/derive-from-manuscript returns the preview', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    pipelineSpies.deriveSpy = vi.fn(async () => ({
      arc: { logline: 'L' }, volume: { title: 'V' }, bible: { logline: 'L', premise: 'P', issueCountTarget: 3 },
      issues: [{ id: 'i1', number: 1, title: 'One', synopsisSuggestion: 'syn' }],
      runId: 'rd', providerId: 'p', model: 'm',
    }));
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/arc/derive-from-manuscript`).send({});
    expect(r.status).toBe(200);
    expect(r.body.volume.title).toBe('V');
    expect(r.body.issues).toHaveLength(1);
    expect(pipelineSpies.deriveSpy).toHaveBeenCalledWith(ser.body.id, expect.any(Object));
  });

  it('POST /series/:id/arc/derive-from-manuscript/commit forwards the edited proposal', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    pipelineSpies.deriveCommitSpy = vi.fn(async () => ({ series: { id: ser.body.id, seasons: [{ id: 'sea-1' }] }, volumeId: 'sea-1', issueCount: 3 }));
    const proposal = {
      arc: { logline: 'L', summary: 'S' },
      bible: { logline: 'L', premise: 'S', issueCountTarget: 3 },
      volume: { title: 'The Giant' },
      issues: [{ id: 'i1', title: 'Act One', synopsis: 'syn one' }],
    };
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/arc/derive-from-manuscript/commit`).send(proposal);
    expect(r.status).toBe(200);
    expect(r.body.issueCount).toBe(3);
    expect(pipelineSpies.deriveCommitSpy).toHaveBeenCalledWith(ser.body.id, expect.objectContaining({ volume: { title: 'The Giant' } }));
  });

  it('POST /series/:id/manuscript/completeness returns categorized findings', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    pipelineSpies.completenessSpy = vi.fn(async () => ({
      issues: [{ severity: 'high', category: 'missing-content', location: 'Issue 2', problem: 'no climax', suggestion: 'add one' }],
      runId: 'rc', providerId: 'p', model: 'm',
    }));
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/manuscript/completeness`).send({});
    expect(r.status).toBe(200);
    expect(r.body.issues[0].category).toBe('missing-content');
    expect(pipelineSpies.completenessSpy).toHaveBeenCalledWith(ser.body.id, expect.any(Object));
    // The completeness pass also seeds a persisted review the editor reads.
    expect(Array.isArray(r.body.review?.comments)).toBe(true);
  });

  it('POST /series/:id/manuscript/completeness/stream starts the runner + returns sseUrl', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    startCompletenessReviewMock.mockClear();
    const r = await request(app)
      .post(`/api/pipeline/series/${ser.body.id}/manuscript/completeness/stream`)
      .send({ mode: 'fresh', effortOverride: 'high' });
    expect(r.status).toBe(200);
    expect(r.body.runId).toBe('cr-run-1');
    expect(r.body.sseUrl).toContain(`/manuscript/completeness/progress`);
    expect(startCompletenessReviewMock).toHaveBeenCalledWith(
      ser.body.id,
      expect.objectContaining({ mode: 'fresh', effortOverride: 'high' }),
    );
  });

  it('GET /series/:id/manuscript/completeness/status reports active flag', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript/completeness/status`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ active: false });
  });

  it('POST /series/:id/manuscript/completeness/cancel returns the cancel result', async () => {
    const app = makeApp();
    const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
    const r = await request(app).post(`/api/pipeline/series/${ser.body.id}/manuscript/completeness/cancel`).send({});
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ canceled: true });
  });

  describe('manuscript editor routes', () => {
    it('GET /series/:id/manuscript returns sections + primaryStageId; review starts empty', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'One' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: { prose: { output: 'A drafted scene.', status: 'ready' } },
      });
      const ms = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript`);
      expect(ms.status).toBe(200);
      expect(ms.body.sections).toHaveLength(1);
      expect(ms.body.sections[0]).toMatchObject({ stageId: 'prose', content: 'A drafted scene.' });
      expect(ms.body.primaryStageId).toBe('prose');

      const review = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript/review`);
      expect(review.status).toBe(200);
      expect(review.body.comments).toEqual([]);
    });

    it('switches manuscript format via ?type and reports the pinned primary', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'One' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: {
          prose: { output: 'Prose draft.', status: 'ready' },
          teleplay: { output: 'INT. ROOM - DAY', status: 'ready' },
        },
      });
      // Default view resolves to the detected dominant format; availableTypes lists both.
      const def = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript`);
      expect(def.body.availableTypes.sort()).toEqual(['prose', 'teleplay']);
      // Explicit format switch.
      const tele = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript?type=teleplay`);
      expect(tele.body.viewType).toBe('teleplay');
      expect(tele.body.sections[0].content).toBe('INT. ROOM - DAY');
      // Pin a primary in the bible; it round-trips on the next load.
      await request(app).patch(`/api/pipeline/series/${ser.body.id}`).send({ primaryManuscriptType: 'teleplay' });
      const pinned = await request(app).get(`/api/pipeline/series/${ser.body.id}/manuscript`);
      expect(pinned.body.pinnedPrimary).toBe('teleplay');
      expect(pinned.body.viewType).toBe('teleplay');
    });

    it('PUT section save versions the edit; restore reverts it', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'One' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: { prose: { output: 'First draft.', status: 'ready' } },
      });
      // Versioned save snapshots the prior text.
      const saved = await request(app)
        .put(`/api/pipeline/series/${ser.body.id}/manuscript/sections/${iss.body.id}`)
        .send({ stageId: 'prose', output: 'Second draft.' });
      expect(saved.status).toBe(200);
      expect(saved.body.section.content).toBe('Second draft.');
      expect(saved.body.section.versions).toHaveLength(1);
      // Revert through the stage-restore route.
      const runId = saved.body.section.versions[0].runId;
      const restored = await request(app)
        .post(`/api/pipeline/issues/${iss.body.id}/stages/prose/restore`)
        .send({ runId });
      expect(restored.status).toBe(200);
      expect(restored.body.stage.output).toBe('First draft.');
      // Non-manuscript stage is rejected.
      const bad = await request(app)
        .put(`/api/pipeline/series/${ser.body.id}/manuscript/sections/${iss.body.id}`)
        .send({ stageId: 'idea', output: 'x' });
      expect(bad.status).toBe(400);
    });

    it('PATCH unknown comment is a 404; accept rejects a missing find with a 400', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const patch = await request(app)
        .patch(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/mrc-nope`)
        .send({ status: 'dismissed' });
      expect(patch.status).toBe(404);

      const accept = await request(app)
        .post(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/mrc-nope/accept`)
        .send({ replace: 'x' }); // missing required `find`
      expect(accept.status).toBe(400);

      const acceptMissingReplace = await request(app)
        .post(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/mrc-nope/accept`)
        .send({ find: 'x' }); // legacy accept must still include `replace`
      expect(acceptMissingReplace.status).toBe(400);
    });

    it('accept captures an undo snapshot; undo restores the pre-edit text and re-opens (#1609)', async () => {
      const app = makeApp();
      const ser = await request(app).post('/api/pipeline/series').send({ name: 'S', universeId: 'u-test' });
      const iss = await request(app).post(`/api/pipeline/series/${ser.body.id}/issues`).send({ title: 'One' });
      await request(app).patch(`/api/pipeline/issues/${iss.body.id}`).send({
        stages: { prose: { output: 'Hello old world.', status: 'ready' } },
      });
      // Seed a review comment anchored to this issue by id (not number — the
      // shared test DB reuses series ids across tests, so a number lookup is
      // ambiguous; the explicit id resolves to this issue regardless).
      const { seedReviewFromFindings } = await import('../services/pipeline/manuscriptReview.js');
      const seeded = await seedReviewFromFindings(ser.body.id, [{
        problem: 'wording', anchorQuote: 'old', issueId: iss.body.id, stageId: 'prose',
      }]);
      const commentId = seeded.comments[0].id;

      // Accept applies the edit + records the pre-edit snapshot.
      const accepted = await request(app)
        .post(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/${commentId}/accept`)
        .send({ edits: [{ issueId: iss.body.id, stageId: 'prose', issueNumber: 1, find: 'old', replace: 'new' }] });
      expect(accepted.status).toBe(200);
      expect(accepted.body.comment.status).toBe('accepted');
      expect(accepted.body.comment.acceptedSnapshot.sections[0].priorText).toBe('Hello old world.');
      expect(accepted.body.section.content).toBe('Hello new world.');

      // Undo restores the pre-edit text and re-opens the finding.
      const undone = await request(app)
        .post(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/${commentId}/undo`)
        .send({});
      expect(undone.status).toBe(200);
      expect(undone.body.comment.status).toBe('open');
      expect(undone.body.comment.acceptedSnapshot).toBeNull();
      expect(undone.body.section.content).toBe('Hello old world.');

      // Undo again is a 400 — nothing left to undo.
      const again = await request(app)
        .post(`/api/pipeline/series/${ser.body.id}/manuscript/review/comments/${commentId}/undo`)
        .send({});
      expect(again.status).toBe(400);
    });
  });
});
