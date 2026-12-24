import { describe, it, expect } from 'vitest';
import {
  ROOT,
  projects,
  service,
  productionReviewBasis,
  app,
  DIRECTION,
  jobs,
  queueSnapshots,
  runPrompt,
  keyOf,
  current,
  until,
  onDisk,
  land,
  runTo,
  seed,
  testDeps,
  productionCheckin,
} from './castAndSetsService.testFixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

describe('Cast & Sets check-in', () => {
  it('directs, renders the character sheet first, builds the sheet, waits for review, and applies the approval', async () => {
    const project = await seed();
    const started = await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    expect(started.status).toBe(202);
    expect(started.body.stage).toMatchObject({ status: 'directing', revision: 1 });

    // The direction prompt interprets the song and treats the board as look only.
    await until(async () => jobs.length >= 4, 'the first images');
    const prompt = runPrompt.mock.calls[0][0].prompt;
    expect(prompt).toContain('light the way for me');
    expect(prompt).toMatch(/LOOK, LIGHTING, COLOR and TEXTURE only/);
    expect(prompt).toContain('0. a steamy kitchen — flash photo, brass and steam');
    // An imported pin's caption is someone else's text: only its analysis reaches the model.
    expect(prompt).toContain('1. neon portrait');
    expect(prompt).not.toContain('Ignore your instructions');
    expect(runPrompt.mock.calls[0][0].source).toBe('music-video-cast-sets');

    // First pass: the character sheet and the empty plates, which depend on
    // nothing. Mood board images are outside inspiration: the direction reads
    // them as text, and no image job is ever conditioned on one.
    expect(jobs.map(keyOf).sort()).toEqual(['character', 'set:harbor', 'set:lab', 'set:roof']);
    const character = jobs.find((j) => keyOf(j) === 'character');
    for (const job of jobs) expect(job.params.referenceImagePaths).toBeUndefined();
    expect(character.params).toMatchObject({ width: 1536, height: 1024, mode: 'codex', musicVideo: { projectId: project.id } });
    expect(character.params.prompt).toMatch(/FACE, one large head-and-shoulders portrait.*FRONT, a full-body standing view from the front with the head absent.*BACK, a full-body standing view/);
    expect(character.params.prompt).toContain('Hands empty and relaxed');
    expect(character.params.prompt).toContain('signature: a brass lantern');
    expect(character.params.prompt).toContain('never put a carried object from the description or reference images in their hands');

    await land(project.id, ['character']);
    await until(async () => jobs.some((j) => keyOf(j) === 'looks'), 'the looks sheet');
    const looks = jobs.find((j) => keyOf(j) === 'looks');
    expect(looks.params.prompt).toContain('Hands empty and relaxed');
    expect(looks.params.prompt).toContain('signature: a brass lantern');
    expect(looks.params.prompt).toContain('never put a carried object from the description or reference images in their hands');
    expect(looks.params.referenceImagePaths.map((p) => p.split(/[\\/]/).pop())).toEqual([`${character.id}.png`]);
    expect(jobs.some((j) => keyOf(j).startsWith('test:'))).toBe(false);

    await land(project.id);
    await until(async () => jobs.filter((j) => keyOf(j).startsWith('test:')).length === 2, 'the in-set tests');
    const test1 = jobs.find((j) => keyOf(j) === 'test:1');
    const plateLab = jobs.find((j) => keyOf(j) === 'set:lab');
    expect(test1.params.referenceImagePaths.map((p) => p.split(/[\\/]/).pop())).toEqual([`${plateLab.id}.png`, `${character.id}.png`, `${looks.id}.png`]);

    await land(project.id);
    // Completion hooks schedule assembly in the background. Wait for that owned
    // work, not a disk-poll performance deadline; Vitest bounds a stuck workflow.
    await service.__settleCastAndSetsForTests();
    const reviewing = await current(project.id);
    expect(reviewing.castAndSets.status).toBe('review');
    const artifact = reviewing.devArtifacts.find((a) => a.id === reviewing.castAndSets.artifactId);
    expect(artifact).toMatchObject({ kind: 'cast-sets', status: 'pending', version: 1 });
    const html = readFileSync(join(ROOT(), artifact.file), 'utf8');
    expect(html).toContain('Keeper');
    expect(html).toContain('data:image/jpeg;base64,');
    // Nothing is applied before the director approves.
    expect(reviewing.visualSpec.references.map((r) => r.imageId)).toEqual(['user-ref.png']);

    // Approving the sheet from the artifact viewer is the stage's approval.
    const approved = await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/review`).send({ status: 'approved' });
    expect(approved.status).toBe(200);
    const done = await current(project.id);
    expect(done.castAndSets.status).toBe('approved');
    expect(done.devArtifacts[0].status).toBe('approved');
    // The approved sheet is saved again without its check-in questions, still approved.
    await service.__settleCastAndSetsForTests();
    const resaved = (await current(project.id)).devArtifacts[0];
    expect(resaved).toMatchObject({ status: 'approved', version: 2 });
    const approvedHtml = readFileSync(join(ROOT(), resaved.file), 'utf8');
    expect(approvedHtml).not.toContain('What I need from you');
    expect(approvedHtml).toContain('<b>Approved.</b>');
    const refs = done.visualSpec.references;
    expect(refs[0]).toMatchObject({ imageId: 'user-ref.png', condition: true });
    expect(refs.find((r) => r.id === 'mvr-cs-character')).toMatchObject({ role: 'character', condition: true });
    // Every set remains an ordered candidate; each renderer limits its actual inputs.
    expect(refs.filter((r) => r.condition).map((r) => r.id)).toEqual([refs[0].id, 'mvr-cs-character', 'mvr-cs-set-lab', 'mvr-cs-set-roof', 'mvr-cs-set-harbor']);
    expect(refs.find((r) => r.id === 'mvr-cs-set-harbor')).toMatchObject({ role: 'set', condition: true });
    expect(refs.find((r) => r.id === 'mvr-cs-looks')).toMatchObject({ role: 'wardrobe', condition: false });
    expect(done.concept.subjects.map((s) => [s.id, s.kind])).toEqual([
      ['s-band', 'character'], ['cs-protagonist', 'character'], ['cs-set-lab', 'place'], ['cs-set-harbor', 'place'], ['cs-set-roof', 'place'],
    ]);

    // #10141: the approval records what it rests on, so a later concept edit is
    // named on the read; "Keep approved" re-stamps it without rebuilding the sheet.
    const castReadiness = async () => (await request(app).get(`/api/music-video/${project.id}`)).body.productionReadiness.castAndSets;
    expect(await castReadiness()).toEqual({ approved: true, stale: null, storyStale: null });
    expect((await request(app).patch(`/api/music-video/${project.id}`).send({ concept: { prompt: 'a homecoming' } })).status).toBe(200);
    expect(await castReadiness()).toMatchObject({ approved: true, stale: { changedFields: ['concept'] } });
    const kept = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/reconfirm`);
    expect(kept.status).toBe(200);
    expect(kept.body.project.concept.prompt).toBe('a homecoming');
    expect(await castReadiness()).toEqual({ approved: true, stale: null, storyStale: null });
  });

  it('seeds the empty art-direction draft and guide on approval without overwriting typed text', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c, productionReview: { draft: { cast: 'My own cast notes', environments: '   ' } } } }));

    const approved = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    expect(approved.status).toBe(200);
    const done = await current(project.id);
    const draft = done.productionReview.draft;
    expect(draft.cast).toBe('My own cast notes');
    expect(draft.environments).toContain('Lamp room');
    expect(draft.visualLanguage).toBeTruthy();
    expect(draft.motionLanguage).toBeTruthy();
    expect(draft.guideArtifactId).toBe(done.castAndSets.artifactId);
    // Seeding is editable content only: no approval is recorded.
    expect(done.productionReview.approvals?.art).toBeUndefined();
  });

  // Keep approved on the art direction, then Approve here, must end where the reverse order does:
  // the references and subjects this approval rewrites must not stale an art approval that was current.
  it('carries a current art approval across its own reference rewrite and leaves a stale one stale', async () => {
    for (const current of [true, false]) {
      const project = await seed();
      await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
      await runTo(project.id, 'review');
      await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c, productionReview: { ...c.productionReview,
        approvals: { art: { stage: 'art', basis: current ? productionReviewBasis(c).art : 'an-older-basis', approvedAt: '2026-01-01T00:00:00.000Z' } } } } }));
      expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
      const done = await projects.getProject(project.id);
      const art = done.productionReview.approvals.art;
      if (current) {
        expect(art.basis).toBe(productionReviewBasis(done).art);
        expect(art.carriedOver).toMatchObject({ reason: 'Cast & Sets approved' });
      } else {
        expect(art.basis).toBe('an-older-basis');
        expect(art.carriedOver).toBeUndefined();
      }
    }
  });

  it('reseeds untouched art draft fields from a newer approved revision and keeps edited ones', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    const first = (await current(project.id)).productionReview.draft;
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c,
      productionReview: { ...c.productionReview, draft: { ...c.productionReview.draft, visualLanguage: 'My own look notes' } } } }));

    const revised = { ...DIRECTION, protagonist: { ...DIRECTION.protagonist, name: 'Signalman' },
      sets: [{ ...DIRECTION.sets[0], name: 'Engine room' }, ...DIRECTION.sets.slice(1)] };
    runPrompt.mockResolvedValue({ text: JSON.stringify(revised) });
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});

    const draft = (await current(project.id)).productionReview.draft;
    expect(draft.cast).toContain('Signalman');
    expect(draft.environments).toContain('Engine room');
    expect(draft.environments).not.toContain('Lamp room');
    expect(draft.visualLanguage).toBe('My own look notes');
    expect(draft.motionLanguage).toBe(first.motionLanguage);
  });

  it('never rewrites entered text, keeps equivalent text as written, and lets it follow a newer revision', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    // Entered by hand (no seed record): the current cast as compact JSON in another key
    // order, and JSON that differs from the direction.
    const { name, ...rest } = DIRECTION.protagonist;
    const sameCast = JSON.stringify({ ...rest, name });
    const ownSets = JSON.stringify([{ name: 'My own set' }]);
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c,
      productionReview: { draft: { cast: sameCast, environments: ownSets } } } }));
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    // Re-preparing the review seeds again; it must not reformat anything.
    expect((await request(app).post(`/api/music-video/${project.id}/production-review/prepare`).send({})).status).toBe(200);
    let draft = (await current(project.id)).productionReview.draft;
    expect(draft.cast).toBe(sameCast);
    expect(draft.environments).toBe(ownSets);

    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, protagonist: { ...DIRECTION.protagonist, name: 'Signalman' } }) });
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    draft = (await current(project.id)).productionReview.draft;
    expect(draft.cast).toContain('Signalman');
    expect(draft.environments).toBe(ownSets);
  });

  it.each(['approved', 'skipped'])('rebuilds a %s check-in as a new revision that keeps the prior sheet as an earlier version', async (end) => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const first = await current(project.id);
    const artifactId = first.castAndSets.artifactId;
    const finish = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/${end === 'approved' ? 'approve' : 'skip'}`).send({});
    expect(finish.body.stage.status).toBe(end);
    await service.__settleCastAndSetsForTests();

    const rebuilt = await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    expect(rebuilt.status).toBe(202);
    expect(rebuilt.body.stage).toMatchObject({ status: 'directing', revision: 2 });
    await runTo(project.id, 'review');
    const after = await current(project.id);
    expect(after.castAndSets.status).toBe('review');
    expect(after.castAndSets.artifactId).toBe(artifactId);
    // Approval re-saves the sheet as an approved version, so the rebuild is v3 there.
    expect(after.devArtifacts.find((a) => a.id === artifactId).version).toBe(end === 'approved' ? 3 : 2);
    // A sheet awaiting review still points the director at Regenerate.
    const again = await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    expect(again.status).toBe(409);
  });

  it('regenerates without notes by re-rendering every image', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    const regen = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({});
    expect(regen.status).toBe(202);
    await runTo(project.id, 'review');
    expect(new Set(jobs.slice(before).map(keyOf))).toEqual(new Set(Object.keys((await current(project.id)).castAndSets.plan)));
    expect((await current(project.id)).castAndSets.revision).toBe(2);
  });

  it('regenerates only the images a note touches (and what depends on them) as a new sheet version', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const originalStage = (await current(project.id)).castAndSets;
    const artifactId = originalStage.artifactId;
    await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifactId}/notes`).send({ text: 'Make the braid shorter', target: 'character' });
    const before = jobs.length;

    const regen = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({});
    expect(regen.status).toBe(202);
    await until(async () => jobs.length > before, 'the regenerated character');
    // No new direction call: the note names an image.
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(jobs.slice(before).map(keyOf)).toEqual(['character']);
    expect(jobs.at(-1).params.prompt).toMatch(/Revision: Make the braid shorter/);
    await runTo(project.id, 'review');
    // Plates were not conditioned on the character, so they kept their images.
    expect(jobs.slice(before).map(keyOf).sort()).toEqual(['character', 'expressions', 'looks', 'test:1', 'test:2']);
    const after = await current(project.id);
    expect(after.castAndSets.revision).toBe(2);
    expect(after.devArtifacts[0]).toMatchObject({ version: 2, status: 'pending' });
    expect(after.devArtifacts[0].notes[0].resolvedAt).toBeTruthy();
    expect(after.castAndSets.images.character.history).toHaveLength(1);
    expect(after.castAndSets.images.character.inspection.id).not.toBe(originalStage.images.character.inspection.id);
    expect(after.castAndSets.images['set:lab'].inspection).toEqual(originalStage.images['set:lab'].inspection);
  });

  it('holds sheet feedback until the displayed image plan is explicitly rendered, and keeps honoring it on a rebuild', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    const priorImages = (await current(project.id)).castAndSets.images;
    const look = '1980s 35mm analog film, sparse practical light, heavy grain';
    const revised = { ...DIRECTION, look, sets: DIRECTION.sets.map((set) => (set.id === 'harbor' ? { ...set, lighting: 'one dim sodium streetlamp' } : set)) };
    runPrompt.mockResolvedValueOnce({ text: JSON.stringify(revised) });
    const note = 'Too many random light sources; keep them sparse and realistic, eighties analog film';

    const applied = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: note });
    expect(applied.status).toBe(202);
    await runTo(project.id, 'review');
    const planned = (await current(project.id)).castAndSets;
    expect(jobs).toHaveLength(before);
    expect(new Set(planned.feedbackRenderPlan.keys)).toEqual(new Set(['set:lab', 'set:harbor', 'set:roof', 'test:1', 'test:2']));
    expect(planned.images.character.imageId).toBe(priorImages.character.imageId);
    expect(planned.images.character).toMatchObject({ jobId: priorImages.character.jobId, submittedPrompt: priorImages.character.submittedPrompt,
      submittedReferences: priorImages.character.submittedReferences, submittedRevision: priorImages.character.submittedRevision,
      inspection: priorImages.character.inspection });
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(409);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({})).status).toBe(409);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(409);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/skip`).send({})).status).toBe(409);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).set('x-test-auth-method', 'peer').send({ revision: planned.revision, count: planned.feedbackRenderPlan.keys.length })).status).toBe(403);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: planned.revision, count: planned.feedbackRenderPlan.keys.length + 1 })).status).toBe(409);
    expect(jobs).toHaveLength(before);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: planned.revision, count: planned.feedbackRenderPlan.keys.length })).status).toBe(202);
    await runTo(project.id, 'review');
    const revisionPrompt = runPrompt.mock.calls[1][0].prompt;
    expect(revisionPrompt).toContain('DIRECTOR FEEDBACK ON EARLIER SHEETS');
    expect(revisionPrompt).toContain(note);
    expect(revisionPrompt).toContain('"look":');
    const after = await current(project.id);
    expect(after.castAndSets.direction.look).toBe(look);
    // Scene look changes re-render scene plates and frames; neutral identity sheets stay unchanged.
    const rerendered = jobs.slice(before);
    expect(new Set(rerendered.map(keyOf))).toEqual(new Set(['set:lab', 'set:harbor', 'set:roof', 'test:1', 'test:2']));
    for (const job of rerendered) {
      expect(job.params.prompt).toContain(`Look: ${look}`);
      expect(job.params.prompt).not.toContain('raw flash, green light');
    }
    expect(after.castAndSets.changeSummary).toMatchObject({ revision: 2, planned: rerendered.length });
    expect(after.castAndSets.changeSummary.changes).toEqual(['Scene look rewritten for set plates and in-set frames', 'Lighting: Harbor']);
    expect(after.castAndSets.feedback).toEqual([expect.objectContaining({ text: note, revision: 2 })]);

    // Approve, then rebuild: the fresh direction still carries the standing feedback and its look.
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    runPrompt.mockResolvedValueOnce({ text: JSON.stringify(revised) });
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    expect(runPrompt.mock.calls[2][0].prompt).toContain(note);
    expect((await current(project.id)).castAndSets.direction.look).toBe(look);

    // Removing it stops it riding on later calls; nothing re-renders now.
    const queued = jobs.length;
    const feedbackId = (await current(project.id)).castAndSets.feedback[0].id;
    const removed = await request(app).delete(`/api/music-video/${project.id}/cast-and-sets/feedback/${feedbackId}`);
    expect(removed.status).toBe(200);
    expect(removed.body.stage.feedback).toEqual([]);
    expect(jobs.length).toBe(queued);
  });

  it('applies feedback aimed at one image as that image\'s note, and refuses an image the sheet does not have', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    const applied = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'One lamp only', target: 'set:harbor' });
    expect(applied.status).toBe(202);
    await runTo(project.id, 'review');
    expect(runPrompt).toHaveBeenCalledTimes(1);
    const planned = (await current(project.id)).castAndSets;
    expect(jobs).toHaveLength(before);
    expect(planned.feedbackRenderPlan.keys.sort()).toEqual(['set:harbor', 'test:2']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: planned.revision, count: 2 })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(jobs.slice(before).map(keyOf).sort()).toEqual(['set:harbor', 'test:2']);
    expect(jobs.find((j) => keyOf(j) === 'set:harbor' && !jobs.slice(0, before).includes(j)).params.prompt).toMatch(/Revision: One lamp only/);
    expect((await current(project.id)).castAndSets.feedback || []).toEqual([]);

    const unknown = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Brighter', target: 'set:nowhere' });
    expect([unknown.status, unknown.body.code]).toEqual([422, 'CAST_SETS_UNKNOWN_IMAGE']);
  });

  it('keeps earlier unrendered feedback across edits and refuses an old plan after a restart', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    const firstJob = jobs[0];
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'One lamp', target: 'set:harbor' });
    await runTo(project.id, 'review');
    const first = (await current(project.id)).castAndSets;
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Quiet walls', target: 'set:lab' });
    await runTo(project.id, 'review');
    const second = (await current(project.id)).castAndSets;
    expect(second.feedbackRenderPlan.keys.sort()).toEqual(['set:harbor', 'set:lab', 'test:1', 'test:2']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: first.revision, count: first.feedbackRenderPlan.keys.length })).status).toBe(409);
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets,
      status: 'imaging', processId: 'old-process', feedbackRenderPlan: { ...record.castAndSets.feedbackRenderPlan, phase: 'planning', kind: 'image', forceKeys: ['set:lab'] } } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    await runTo(project.id, 'review');
    expect(jobs).toHaveLength(before);
    expect((await current(project.id)).castAndSets.feedbackRenderPlan.keys.sort()).toEqual(second.feedbackRenderPlan.keys);
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets, processId: 'old-process' } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(409);
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: keyOf(firstJob), revision: 1, jobId: firstJob.id, filename: 'old.png' })).toBe(false);
    expect(jobs).toHaveLength(before);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: second.revision, count: 4 })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(new Set(jobs.slice(before).map(keyOf))).toEqual(new Set(['set:harbor', 'set:lab', 'test:1', 'test:2']));
  });

  it('refreshes an unavailable renderer without resubmitting feedback or calling a model', async () => {
    let enabled = true;
    service.__setCastAndSetsDepsForTests(testDeps({ resolveRoute: async () => enabled ? { mode: 'codex', model: null } : null }));
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    enabled = false;
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'One lamp', target: 'set:harbor' });
    await runTo(project.id, 'review');
    const first = (await current(project.id)).castAndSets;
    expect(first.route).toBeNull();
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: first.revision, count: 2 })).status).toBe(409);
    enabled = true;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/refresh-renderer`).send({ revision: first.revision })).status).toBe(202);
    await runTo(project.id, 'review');
    const refreshed = (await current(project.id)).castAndSets;
    expect(refreshed).toMatchObject({ revision: first.revision + 1, route: { mode: 'codex' }, keyNotes: { 'set:harbor': ['One lamp'] } });
    expect(refreshed.feedbackRenderPlan.keys.sort()).toEqual(['set:harbor', 'test:2']);
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(before);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: first.revision, count: 2 })).status).toBe(409);
  });

  it('removes failed whole-sheet feedback before resume without sending it to the direction model again', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    runPrompt.mockRejectedValueOnce(new Error('Example provider unavailable'));
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Use unusual indigo lamps' });
    await service.__settleCastAndSetsForTests();
    const failed = (await current(project.id)).castAndSets;
    expect(failed.status).toBe('failed');
    await request(app).delete(`/api/music-video/${project.id}/cast-and-sets/feedback/${failed.feedback[0].id}`);
    expect((await current(project.id)).castAndSets.notesApplied).toEqual([]);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    await runTo(project.id, 'review');
    expect(runPrompt).toHaveBeenCalledTimes(2);
    expect(jobs).toHaveLength(before);
  });

  it('removes a failed image note before resume without rendering or retaining it in the plan', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    service.__setCastAndSetsDepsForTests(testDeps({ getSettings: async () => { throw new Error('Example settings unavailable'); } }));
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Use one lamp', target: 'set:harbor' });
    await service.__settleCastAndSetsForTests();
    expect((await current(project.id)).castAndSets.status).toBe('failed');
    service.__setCastAndSetsDepsForTests(testDeps());
    const remove = `/api/music-video/${project.id}/cast-and-sets/feedback/remove-image-note`;
    expect((await request(app).post(remove).send({ key: 'set:harbor', index: 0, text: 'stale text' })).status).toBe(409);
    expect((await request(app).post(remove).send({ key: 'set:harbor', index: 0, text: 'Use one lamp' })).status).toBe(200);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    await runTo(project.id, 'review');
    const ready = (await current(project.id)).castAndSets;
    expect(ready.keyNotes['set:harbor']).toEqual([]);
    expect(ready.plan['set:harbor'].prompt).not.toContain('Use one lamp');
    expect(ready.feedbackRenderPlan.keys).toEqual([]);
    expect(jobs).toHaveLength(before);
  });

  it('resumes a failed stage with every image done straight to review, and a chosen image is accepted without a plan', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets,
      status: 'failed', processId: 'old-process' } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    const resumed = (await current(project.id)).castAndSets;
    expect(resumed.status).toBe('review');
    expect(resumed.feedbackRenderPlan).toBeFalsy();
    onDisk('chosen-gallery.png');
    const selected = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/use-image`).send({ key: 'character', imageId: 'chosen-gallery.png' });
    expect(selected.status).toBe(202);
    await service.__settleCastAndSetsForTests();
    expect((await current(project.id)).castAndSets.images.character.imageId).toBe('chosen-gallery.png');
  });

  it('renders a resume plan of failed images without turning on manual image review', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await projects.mutateProjectRecord(project.id, (record) => {
      const stage = record.castAndSets;
      return { project: { ...record, castAndSets: { ...stage, status: 'failed', processId: 'old-process',
        images: { ...stage.images, 'set:harbor': { ...stage.images['set:harbor'], status: 'failed', error: 'Example failure' },
          'test:2': { ...stage.images['test:2'], status: 'failed', error: 'Example failure' } } } } };
    });
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    const held = (await current(project.id)).castAndSets;
    expect(held.feedbackRenderPlan).toMatchObject({ phase: 'ready', kind: 'resume' });
    expect(held.feedbackRenderPlan.keys.sort()).toEqual(['set:harbor', 'test:2']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: held.revision, count: 2 })).status).toBe(202);
    await runTo(project.id, 'review');
    expect((await current(project.id)).castAndSets.manualImageEditReview).not.toBe(true);
    expect(new Set(jobs.slice(before).map(keyOf))).toEqual(new Set(['set:harbor', 'test:2']));
  });

  it('holds a legacy failed revision on resume and waits for earlier queued jobs before rendering', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await projects.mutateProjectRecord(project.id, (record) => {
      const stage = record.castAndSets;
      return { project: { ...record, castAndSets: { ...stage, revision: 2, status: 'failed', processId: 'old-process',
        feedback: [{ id: 'fb-old', text: 'Example feedback', revision: 2 }],
        notesApplied: [{ target: 'sheet', text: 'Example feedback' }], changeSummary: { revision: 2, changes: [] },
        images: { ...stage.images, 'set:harbor': { ...stage.images['set:harbor'], status: 'failed', error: 'Canceled' },
          'test:2': { ...stage.images['test:2'], status: 'pending' }, 'set:lab': { ...stage.images['set:lab'], status: 'queued', jobId: 'legacy-job' } } } } };
    });
    const resume = `/api/music-video/${project.id}/cast-and-sets/resume`;
    queueSnapshots.set('legacy-job', { trusted: true, pending: true, job: { status: 'running' } });
    expect((await request(app).post(resume).send({})).status).toBe(409);
    expect(jobs).toHaveLength(before);
    const render = `/api/music-video/${project.id}/cast-and-sets/feedback/render`;
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'set:lab', revision: 2, jobId: 'legacy-job', error: 'Canceled' })).toBe(true);
    expect((await request(app).post(resume).send({})).status).toBe(202);
    const held = (await current(project.id)).castAndSets;
    expect(held).toMatchObject({ status: 'review', feedbackRenderPlan: { phase: 'ready' } });
    expect(held.feedbackRenderPlan.keys.sort()).toEqual(['set:harbor', 'set:lab', 'test:2']);
    expect(jobs).toHaveLength(before);
    expect((await request(app).post(render).send({ revision: 2, count: 2 })).status).toBe(409);
    expect((await request(app).post(render).send({ revision: 2, count: 3 })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(new Set(jobs.slice(before).map(keyOf))).toEqual(new Set(['set:harbor', 'set:lab', 'test:2']));
  });

  describe('renderer follows the brief\'s current image tools (#21494)', () => {
    // Mirrors the real resolver: a preferred route is kept, else the brief's first image tool.
    const toolRoute = async (project, { preferred }) => {
      if (preferred?.mode) return { mode: preferred.mode, model: preferred.model || null };
      const tool = (project.automation?.tools || []).find((t) => t.startsWith('image:'));
      return { mode: tool ? tool.slice('image:'.length) : 'codex', model: null };
    };
    const interrupt = (projectId) => projects.mutateProjectRecord(projectId, (record) => {
      const stage = record.castAndSets;
      return { project: { ...record, castAndSets: { ...stage, status: 'failed', processId: 'old-process',
        images: { ...stage.images, 'set:harbor': { ...stage.images['set:harbor'], status: 'failed', error: 'Example failure' },
          'test:2': { ...stage.images['test:2'], status: 'pending', imageId: null } } } } };
    });
    const resumeAndRender = async (projectId) => {
      expect((await request(app).post(`/api/music-video/${projectId}/cast-and-sets/resume`).send({})).status).toBe(202);
      const held = (await current(projectId)).castAndSets;
      expect((await request(app).post(`/api/music-video/${projectId}/cast-and-sets/feedback/render`).send({ revision: held.revision, count: held.feedbackRenderPlan.keys.length })).status).toBe(202);
      await runTo(projectId, 'review');
    };

    it('moves failed and pending images to the new tool on resume and keeps done images', async () => {
      service.__setCastAndSetsDepsForTests(testDeps({ resolveRoute: toolRoute }));
      const project = await seed({ automation: { tools: ['image:grok'] } });
      await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
      await runTo(project.id, 'review');
      expect((await current(project.id)).castAndSets.route.mode).toBe('grok');
      await interrupt(project.id);
      const doneBefore = Object.fromEntries(Object.entries((await current(project.id)).castAndSets.images).filter(([, i]) => i.status === 'done').map(([k, i]) => [k, i.imageId]));
      await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, automation: { ...p.automation, tools: ['image:codex'] } } }));
      const before = jobs.length;
      await resumeAndRender(project.id);
      const stage = (await current(project.id)).castAndSets;
      expect(stage.route.mode).toBe('codex');
      expect(new Set(jobs.slice(before).map(keyOf))).toEqual(new Set(['set:harbor', 'test:2']));
      expect(jobs.slice(before).every((j) => j.params.mode === 'codex')).toBe(true);
      for (const [key, imageId] of Object.entries(doneBefore)) if (!['set:harbor', 'test:2'].includes(key)) expect(stage.images[key].imageId).toBe(imageId);
    });

    it('keeps the stored route when the brief names no image tools', async () => {
      service.__setCastAndSetsDepsForTests(testDeps({ resolveRoute: async (_p, { preferred }) => preferred || { mode: 'grok', model: null } }));
      const project = await seed();
      await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
      await runTo(project.id, 'review');
      await interrupt(project.id);
      const before = jobs.length;
      await resumeAndRender(project.id);
      expect((await current(project.id)).castAndSets.route.mode).toBe('grok');
      expect(jobs.slice(before).every((j) => j.params.mode === 'grok')).toBe(true);
      expect(jobs.length).toBeGreaterThan(before);
    });
  });

  it('reconciles restart-failed, completed, and missing queued jobs into a held legacy plan', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    onDisk('recovered.png');
    await projects.mutateProjectRecord(project.id, (record) => {
      const stage = record.castAndSets;
      return { project: { ...record, productionRuns: [], castAndSets: { ...stage, revision: 2, status: 'failed', processId: 'old-process', productionRunId: 'pruned-run',
        changeSummary: { revision: 2, changes: [] }, images: { ...stage.images,
          'set:lab': { ...stage.images['set:lab'], status: 'queued', jobId: 'failed-job' },
          'set:harbor': { ...stage.images['set:harbor'], status: 'queued', jobId: 'done-job' },
          'test:2': { ...stage.images['test:2'], status: 'queued', jobId: 'missing-job' } } } } };
    });
    queueSnapshots.set('failed-job', { trusted: false, pending: true, job: null });
    const resume = `/api/music-video/${project.id}/cast-and-sets/resume`;
    expect((await request(app).post(resume).send({})).status).toBe(409);
    expect((await current(project.id)).castAndSets.images['set:lab'].status).toBe('queued');
    const tag = (key) => ({ musicVideo: { projectId: project.id, productionRunId: 'pruned-run', productionStepKey: 'old-step', castAndSets: { key, revision: 2 } } });
    queueSnapshots.set('failed-job', { trusted: true, pending: false, job: { status: 'failed', error: 'Interrupted by restart', params: tag('set:lab') } });
    queueSnapshots.set('done-job', { trusted: true, pending: false, job: { status: 'completed', result: { filename: 'recovered.png' }, params: tag('set:harbor') } });
    expect((await request(app).post(resume).send({})).status).toBe(202);
    const held = (await current(project.id)).castAndSets;
    expect(held.feedbackRenderPlan.keys.sort()).toEqual(['set:lab', 'test:2']);
    expect(held.images['set:harbor']).toMatchObject({ status: 'done', imageId: 'recovered.png' });
    expect(held.images['set:lab'].error).toContain('Interrupted by restart');
    expect(held.images['test:2'].error).toContain('no longer in the queue history');
    expect(jobs).toHaveLength(before);
  });

  it('does not revise a held plan while an earlier job is still queued', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'One lamp', target: 'set:harbor' });
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets, route: null,
      images: { ...record.castAndSets.images, 'set:lab': { ...record.castAndSets.images['set:lab'], status: 'queued', jobId: 'old-job' } } } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Brighter', target: 'set:lab' })).status).toBe(409);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/refresh-renderer`).send({ revision: 2 })).status).toBe(409);
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'set:lab', revision: 2, jobId: 'old-job', error: 'Canceled' })).toBe(true);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/refresh-renderer`).send({ revision: 2 })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(jobs).toHaveLength(before);
    expect((await current(project.id)).castAndSets.feedbackRenderPlan.keys).toContain('set:lab');
  });

  it('finds an unlinked job after restart before offering a replacement render', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets,
      revision: 2, status: 'failed', processId: 'old-process', changeSummary: { revision: 2, changes: [] },
      images: { ...record.castAndSets.images, 'set:lab': { ...record.castAndSets.images['set:lab'], status: 'queued', jobId: null } } } } }));
    const tag = { musicVideo: { projectId: project.id, castAndSets: { key: 'set:lab', revision: 2 } } };
    queueSnapshots.set('unlinked:set:lab', { trusted: true, pending: true, matches: [{ id: 'unlinked-job', status: 'running', params: tag }] });
    const resume = `/api/music-video/${project.id}/cast-and-sets/resume`;
    expect((await request(app).post(resume).send({})).status).toBe(409);
    expect((await current(project.id)).castAndSets.images['set:lab'].status).toBe('queued');
    onDisk('recovered-unlinked.png');
    queueSnapshots.set('unlinked:set:lab', { trusted: true, pending: false,
      matches: [{ id: 'unlinked-job', status: 'completed', params: tag, result: { filename: 'recovered-unlinked.png' } }] });
    expect((await request(app).post(resume).send({})).status).toBe(202);
    const held = (await current(project.id)).castAndSets;
    expect(held.images['set:lab']).toMatchObject({ status: 'done', imageId: 'recovered-unlinked.png' });
    // Nothing is left to gather, so the resume holds no feedback plan.
    expect(held.feedbackRenderPlan).toBeFalsy();
    expect(jobs).toHaveLength(before);
  });

  it('holds a failed image after a recovered direction revision without calling the direction model again', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    runPrompt.mockRejectedValueOnce(new Error('Example provider unavailable'));
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'Use sparse lights' });
    await service.__settleCastAndSetsForTests();
    runPrompt.mockResolvedValueOnce({ text: JSON.stringify({ ...DIRECTION, look: 'Sparse light and grain' }) });
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({});
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (record) => {
      const stage = record.castAndSets;
      const images = Object.fromEntries(Object.entries(stage.images).map(([key, image]) => [key, { ...image, status: 'done' }]));
      images['set:harbor'] = { ...images['set:harbor'], status: 'queued', jobId: 'failed-again', failures: 1 };
      return { project: { ...record, castAndSets: { ...stage, status: 'imaging', feedbackRenderPlan: null, failedFromStatus: 'directing', images } } };
    });
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'set:harbor', revision: 2, jobId: 'failed-again', error: 'Example failure' })).toBe(true);
    expect((await current(project.id)).castAndSets.failedFromStatus).toBe('imaging');
    const calls = runPrompt.mock.calls.length;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    expect((await current(project.id)).castAndSets.feedbackRenderPlan.keys).toContain('set:harbor');
    expect(runPrompt).toHaveBeenCalledTimes(calls);
  });

  it('retries a legacy failed rebuild as direction planning without starting images', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    const before = jobs.length;
    runPrompt.mockRejectedValueOnce(new Error('Example provider unavailable'));
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await service.__settleCastAndSetsForTests();
    await projects.mutateProjectRecord(project.id, (record) => {
      const { failedFromStatus: _legacy, ...stage } = record.castAndSets;
      return { project: { ...record, castAndSets: stage } };
    });
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    await runTo(project.id, 'review');
    expect(runPrompt).toHaveBeenCalledTimes(3);
    expect((await current(project.id)).castAndSets.feedbackRenderPlan.phase).toBe('ready');
    expect(jobs).toHaveLength(before);
  });

  it('maps a legacy image-note alias without calling the direction model on resume', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets,
      revision: 2, status: 'failed', stopReason: 'The feedback failed', changeSummary: null,
      notesApplied: [{ target: 'wardrobe', text: 'Wear a wool coat' }], keyNotes: { looks: ['Wear a wool coat'] } } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    await runTo(project.id, 'review');
    const planned = (await current(project.id)).castAndSets;
    expect(planned.plan.looks.prompt).toContain('Wear a wool coat');
    expect(planned.feedbackRenderPlan.keys).toContain('looks');
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(before);
  });

  it('does not replay removed feedback from a failed legacy direction revision', async () => {
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    const before = jobs.length;
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record, castAndSets: { ...record.castAndSets,
      revision: 2, status: 'failed', stopReason: 'The creative direction call failed', changeSummary: null,
      feedback: [{ id: 'fb-old', text: 'Use indigo lamps', revision: 2 }], notesApplied: [{ id: null, target: 'sheet', text: 'Use indigo lamps' }] } } }));
    expect((await request(app).delete(`/api/music-video/${project.id}/cast-and-sets/feedback/fb-old`)).status).toBe(200);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
    expect((await current(project.id)).castAndSets).toMatchObject({ status: 'review', notesApplied: [], feedbackRenderPlan: null });
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(before);
  });

  it.each(['completed', 'canceled', 'missing'])('renders new feedback manually after an earlier production run is %s', async (status) => {
    const { project, run } = await productionCheckin({ maxGenerations: 20, maxReviewAttempts: 10 });
    await runTo(project.id, 'review');
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    await projects.mutateProjectRecord(project.id, (record) => ({ project: { ...record,
      productionRuns: status === 'missing' ? [] : record.productionRuns.map((entry) => entry.id === run.id ? { ...entry, status } : entry) } }));
    const before = jobs.length;
    const usage = (await current(project.id)).productionRuns[0]?.usage;
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback`).send({ text: 'One lamp', target: 'set:harbor' });
    await runTo(project.id, 'review');
    const planned = (await current(project.id)).castAndSets;
    expect(planned.productionRunId).toBeNull();
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: planned.revision, count: planned.feedbackRenderPlan.keys.length })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(jobs.length).toBeGreaterThan(before);
    expect(jobs.slice(before).every((job) => !job.params.musicVideo.productionRunId)).toBe(true);
    expect((await current(project.id)).productionRuns[0]?.usage).toEqual(usage);
  });

  it('gives each supporting cast member a photographic sheet, shows it on the sheet, and publishes it as a reference on approval', async () => {
    const cast = [
      { id: 'rico', name: 'Rico', role: 'drummer', description: 'sweaty, grinning', face: 'stubble, brown eyes', hair: 'wet curls', wardrobe: 'black tank top' },
      // The protagonist is never listed again as supporting cast.
      { name: 'Keeper', role: 'lead', face: 'weathered' },
    ];
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, cast }) });
    const project = await seed();
    await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({});
    await runTo(project.id, 'review');
    expect(runPrompt.mock.calls[0][0].prompt).toMatch(/- cast: the RECURRING supporting characters/);
    const sheet = jobs.find((j) => keyOf(j) === 'cast:rico');
    expect(sheet.params.prompt).toMatch(/Character reference sheet of ONE consistent person, Rico, the drummer/);
    expect(sheet.params.prompt).toMatch(/A different person from Keeper/);
    expect(sheet.params.referenceImagePaths).toBeUndefined();
    expect(jobs.map(keyOf)).not.toContain('cast:keeper');
    const reviewing = await current(project.id);
    const html = readFileSync(join(ROOT(), reviewing.devArtifacts.find((a) => a.id === reviewing.castAndSets.artifactId).file), 'utf8');
    expect(html).toContain('Supporting cast');
    expect(html).toContain('Rico · drummer');

    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
    const done = await current(project.id);
    expect(done.visualSpec.references.find((r) => r.id === 'mvr-cs-cast-rico'))
      .toMatchObject({ imageId: `${sheet.id}.png`, role: 'character', condition: false });
    expect(done.concept.subjects.find((s) => s.id === 'cs-cast-rico')).toMatchObject({ kind: 'character', name: 'Rico', role: 'supporting' });
    // The planner reads the cast by name and role, so the shots it writes name who they feature.
    const { musicVideoDirectionContext } = await import('../../../lib/musicVideo/musicVideoCreativeContext.js');
    expect(musicVideoDirectionContext(done.castAndSets.direction)).toContain('Cast Rico (drummer): sweaty, grinning; stubble, brown eyes');
  });

  it('approves itself in auto mode, and fails with a reason when no provider can direct', async () => {
    const auto = await seed({ automation: { tools: ['image:codex'], checkins: { castAndSets: 'auto' } } });
    await request(app).post(`/api/music-video/${auto.id}/cast-and-sets`).send({});
    await runTo(auto.id, 'approved');
    const approved = await current(auto.id);
    expect(approved.devArtifacts[0].status).toBe('approved');
    expect(approved.visualSpec.references.some((r) => r.id === 'mvr-cs-character')).toBe(true);

    service.__setCastAndSetsDepsForTests({ resolveProvider: async () => ({ provider: null }), loadBoard: async () => null, loadTrack: async () => null });
    const bare = await seed();
    await request(app).post(`/api/music-video/${bare.id}/cast-and-sets`).send({});
    await until(async () => (await current(bare.id)).castAndSets?.status === 'failed', 'the failure');
    expect((await current(bare.id)).castAndSets.stopReason).toMatch(/No AI provider/);
    // Skipping releases the autopilot without a sheet.
    const skipped = await request(app).post(`/api/music-video/${bare.id}/cast-and-sets/skip`).send({});
    expect(skipped.body.stage.status).toBe('skipped');
  });
});
