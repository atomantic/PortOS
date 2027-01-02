/** Exercise the nightly draft queue, revisions, paging and render settling in disposable PostgreSQL. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import {
  claimNightlyDraft, decideSketch, deleteCommissionSketch, failInterruptedSketches, insertFinishedSketches, insertSketches, listEarlierSketches, listLatestRatings, listSeedHistory, listSketches, listSketchTasteEvidence, listSketchVerdicts, markExpiredDrafts, queueIdeaDraft, rateSketch,
  readNewSketches, readSketch, requeueSketch, setSketchCodePrompts, setSketchJob, settleSketch, takeMediaRating, updateRunningPrompt,
  getSketchStates, listRunSketchStates, listCommissionSketchOutputs,
} from './store.js';

const identity = vi.hoisted(() => ({ id: 'fixture-instance' }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => identity.id, UNKNOWN_INSTANCE_ID: 'unknown' }));
const spread = vi.hoisted(() => ({ annotate: vi.fn(async () => ({})), feedback: vi.fn(async () => ({})), clear: vi.fn(async () => {}), mind: vi.fn(async () => ({ appended: true })), emit: vi.fn() }));
vi.mock('../mediaAnnotations.js', () => ({ setAnnotation: spread.annotate }));
vi.mock('../creativeCommissions/store.js', () => ({
  submitCommissionFeedback: spread.feedback, clearCommissionFeedback: spread.clear, ERR_NOT_FOUND: 'NOT_FOUND',
}));
vi.mock('../persistent/persistentMindContext.js', () => ({ appendPersistentMindAnnotation: spread.mind }));
vi.mock('../socketIo.js', () => ({ emitToOperators: spread.emit }));

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('creativeSketches/store', health.connected, 'disposable PostgreSQL unavailable');
const source = () => ({ id: randomUUID(), title: 'The room', oneLiner: 'Only the clocks disagree.', notes: 'Keep the camera still.' });
const config = { providerId: 'test', model: 'test-model', kind: 'story', direction: 'Write a short first draft.' };

describe.runIf(runDb)('machine-local draft workbench', () => {
  beforeEach(async () => {
    identity.id = 'fixture-instance';
    await ensureSchema();
    await query('DELETE FROM creative_sketches');
  });
  afterAll(() => close());

  it('reads what each idea of a run came to, also once it was deleted or parked', async () => {
    const base = { kind: 'image', source: 'commission', sourceId: 'commission-1', runId: 'run-1', status: 'queued' };
    const ideas = await insertSketches([{ ...base, title: 'A' }, { ...base, title: 'B' }, { ...base, title: 'C' }]);
    const [deleted, parked] = ideas;
    for (const { id } of [deleted, parked]) await settleSketch(id, { status: 'failed', failureReason: 'No model' });
    await deleteCommissionSketch(deleted.id);
    await decideSketch(parked.id, { action: 'park' });
    const expected = expect.arrayContaining([
      expect.objectContaining({ id: deleted.id, status: 'failed', failureReason: null }),
      expect.objectContaining({ id: parked.id, status: 'failed', failureReason: 'No model' }),
      expect.objectContaining({ id: ideas[2].id, status: 'queued' }),
    ]);
    expect(await getSketchStates(ideas.map(({ id }) => id))).toEqual(expected);
    expect(await listRunSketchStates('run-1')).toEqual(expected);
  });

  it('lists the media of commission ideas, without failed, deleted or text ideas', async () => {
    const base = { kind: 'image', source: 'commission', sourceId: 'commission-1', runId: 'run-1', status: 'ready' };
    const [liked, removed] = await insertSketches([
      { ...base, title: 'A', mediaKey: 'image:a.png' }, { ...base, title: 'B', mediaKey: 'image:b.png' },
      { ...base, title: 'C', status: 'failed' }, { ...base, title: 'D', kind: 'story' },
      { ...base, title: 'E', source: 'mind', mediaKey: 'image:e.png' },
    ]);
    await rateSketch(liked.id, { rating: 'good' });
    await deleteCommissionSketch(removed.id);

    expect(await listCommissionSketchOutputs()).toEqual([
      expect.objectContaining({ run_id: 'run-1', media_key: 'image:a.png', rating: 'good', note: null }),
    ]);
    const all = await listCommissionSketchOutputs({ includeDeleted: true });
    expect(all.map(row => row.media_key).sort()).toEqual(['image:a.png', 'image:b.png']);
    expect(await listCommissionSketchOutputs({ since: new Date(Date.now() + 60_000) })).toEqual([]);
  });

  it('tells the seed picker where earlier sketches started and what the user said, without the failed ones', async () => {
    const idea = source();
    await queueIdeaDraft(idea, config);
    const seed = { type: 'board', refs: [{ kind: 'mood-board', id: 'mb-1', label: 'Kiln' }] };
    const base = { kind: 'image', source: 'commission', sourceId: 'commission-1', runId: 'run-1', status: 'ready' };
    const [liked] = await insertSketches([{ ...base, title: 'A', seed }, { ...base, title: 'B' }, { ...base, title: 'C', seed, status: 'queued' }]);
    await rateSketch(liked.id, { rating: 'good' });
    const [, , failed] = await listSketches({ source: 'commission' }).then(rows => rows.sort((a, b) => a.title.localeCompare(b.title)));
    await settleSketch(failed.id, { status: 'failed', failureReason: 'No renderer' });
    const history = await listSeedHistory();
    expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({ seed, rating: 'good', ratedAt: expect.any(Date), createdAt: expect.any(Date) }),
      expect.objectContaining({ seed: { type: 'idea', refs: [{ kind: 'brain.idea', id: idea.id }] }, rating: null }),
    ]));
  });

  it('deletes a reviewed commission sketch without losing learning or deleting its media', async () => {
    const [made, running, mind] = await insertSketches([
      { kind: 'text', source: 'commission', sourceId: 'commission-1', runId: 'run-1', title: 'First sketch', status: 'ready', output: 'Original writing', sentPrompt: 'Private briefing', mediaKey: 'image:held.png', request: { premise: 'A premise.', prompt: 'A prompt.' } },
      { kind: 'synth', source: 'commission', sourceId: 'commission-1', runId: 'run-1', title: 'In flight', status: 'running' },
      { kind: 'text', source: 'mind', title: 'Mind sketch', status: 'ready', output: 'Mind writing' },
    ]);
    await rateSketch(made.id, { rating: 'bad', note: 'Try a different idea.' });
    expect(await deleteCommissionSketch(made.id)).toEqual({ id: made.id, deleted: true });
    expect(await deleteCommissionSketch(made.id)).toEqual({ id: made.id, deleted: true });
    expect(await listSketches({ source: 'commission' })).toEqual([expect.objectContaining({ id: running.id })]);
    await expect(readSketch(made.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(rateSketch(made.id, { rating: 'good' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(deleteCommissionSketch(running.id)).rejects.toMatchObject({ code: 'SKETCH_STATE' });
    await expect(deleteCommissionSketch(mind.id)).rejects.toMatchObject({ code: 'SKETCH_SOURCE' });
    expect(await listSketches({ source: 'commission', statuses: ['deleted'] })).toEqual([expect.objectContaining({ id: made.id, status: 'deleted', run_id: 'run-1' })]);
    const { rows: [record] } = await query('SELECT output, sent_prompt, request, media_key, rating, note FROM creative_sketches WHERE id = $1', [made.id]);
    expect(record).toMatchObject({ output: null, sent_prompt: null, request: { premise: 'A premise.' }, media_key: 'image:held.png', rating: 'bad', note: 'Try a different idea.' });
    expect(await listEarlierSketches('commission-1', 5)).toContainEqual(expect.objectContaining({ id: made.id, rating: 'bad', note: 'Try a different idea.' }));
    expect(await listSketchTasteEvidence()).toContainEqual(expect.objectContaining({ id: made.id, status: 'deleted', excerpt: null, rating: 'bad' }));
    expect(await settleSketch(made.id, { status: 'ready', output: 'Late output' })).toBeNull();
    expect(await insertFinishedSketches([{ kind: 'image', source: 'commission', sourceId: 'commission-1', title: 'Duplicate media', mediaKey: 'image:held.png' }])).toEqual([]);
    const seed = { type: 'board', refs: [{ kind: 'mood-board', id: 'failed-board' }] };
    const [failed] = await insertSketches([{ kind: 'image', source: 'commission', sourceId: 'commission-1', title: 'Failed', status: 'failed', seed }]);
    await deleteCommissionSketch(failed.id);
    expect((await listSeedHistory()).some(row => row.seed?.refs?.[0]?.id === 'failed-board')).toBe(false);
  });

  it('keeps the last reactions of a commission beside its last 40 sketches, however old they are', async () => {
    const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
    const base = { kind: 'image', source: 'commission', sourceId: 'commission-1', status: 'ready' };
    const made = await insertSketches(Array.from({ length: 45 }, (_, i) => ({ ...base, title: `S${i}`, runId: `run-${i >> 1}` })));
    for (const [i, { id }] of made.entries()) await query('UPDATE creative_sketches SET created_at = $2 WHERE id = $1', [id, day(i + 1)]);
    // S0 to S4 are older than the last 40.
    for (const [i, words] of [[0, { rating: 'bad' }], [1, { rating: 'good' }], [3, { note: 'More fog.' }], [30, { rating: 'good' }]]) await rateSketch(made[i].id, words);
    for (const [i, at] of [[0, 50], [1, 51], [3, 52], [30, 53]]) await query('UPDATE creative_sketches SET rated_at = $2 WHERE id = $1', [made[i].id, day(at)]);

    const titles = async (window) => (await listEarlierSketches('commission-1', window)).map(({ title }) => title);
    const last40 = Array.from({ length: 40 }, (_, i) => `S${44 - i}`);
    expect(await titles(0)).toEqual(last40);
    expect(await titles(3)).toEqual([...last40, 'S3', 'S1']);
    expect(await titles(50)).toEqual([...last40, 'S3', 'S1', 'S0']);
    // S3 came with S2, which is not in the list.
    expect((await listEarlierSketches('commission-1', 3)).find(({ title }) => title === 'S3')).toMatchObject({ note: 'More fog.', run_size: 2 });
  });

  it('retains exact source, only claims one draft per day and revises without overwriting', async () => {
    const idea = source();
    const draft = await queueIdeaDraft(idea, config);
    await expect(queueIdeaDraft(idea, config)).rejects.toMatchObject({ status: 409 });
    const queued = await queueIdeaDraft(source(), config);
    const claims = await Promise.all([claimNightlyDraft('2026-01-05'), claimNightlyDraft('2026-01-05')]);
    const [claimed] = claims.filter(Boolean);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claimed.id).toBe(draft.id);
    expect(claimed.request.idea.oneLiner).toBe(idea.oneLiner);
    expect(await updateRunningPrompt(draft.id, 'exact prompt')).toBe(true);
    await settleSketch(draft.id, { status: 'ready', output: 'first output' });
    expect(await claimNightlyDraft('2026-01-05')).toBeNull();
    expect((await listSketches({ source: 'idea', statuses: ['ready'], limit: 10 })).map(row => row.id)).toEqual([draft.id]);
    const revision = await decideSketch(draft.id, { action: 'revise', feedback: 'Make it quieter.' });
    expect(revision).toMatchObject({ version: 2, parent_id: draft.id, status: 'queued', feedback: 'Make it quieter.' });
    expect(await readSketch(draft.id)).toMatchObject({ output: 'first output', sent_prompt: 'exact prompt', status: 'superseded' });
    expect((await claimNightlyDraft('2026-01-06')).id).toBe(queued.id);
    await settleSketch(queued.id, { status: 'ready', output: 'another output' });
    expect(await decideSketch(queued.id, { action: 'keep' })).toMatchObject({ status: 'kept' });
    expect(await decideSketch(revision.id, { action: 'park' })).toMatchObject({ status: 'parked' });
    expect(await claimNightlyDraft('2026-01-07')).toBeNull();
  });

  it('takes a keep or a park back, unless there is nothing to show or a newer draft took its place', async () => {
    const idea = source();
    const draft = await queueIdeaDraft(idea, config);
    await decideSketch(draft.id, { action: 'park' });
    await expect(decideSketch(draft.id, { action: 'restore' })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
    const second = await queueIdeaDraft(idea, config);
    await settleSketch(second.id, { status: 'ready', output: 'A page.' });
    for (const action of ['keep', 'park']) {
      await decideSketch(second.id, { action });
      expect(await decideSketch(second.id, { action: 'restore' })).toMatchObject({ status: 'ready' });
    }
    await decideSketch(second.id, { action: 'park' });
    const other = await queueIdeaDraft(source(), config);
    await settleSketch(other.id, { status: 'failed', failureReason: 'The model was off.' });
    await decideSketch(other.id, { action: 'park' });
    expect(await decideSketch(other.id, { action: 'restore' })).toMatchObject({ status: 'failed', failure_reason: 'The model was off.' });
    await queueIdeaDraft(idea, config);
    await expect(decideSketch(second.id, { action: 'restore' })).rejects.toMatchObject({ code: 'IDEA_DRAFT_CONFLICT' });
  });

  it('takes an earlier version up again, parks the newer one, and counts on from the highest version', async () => {
    const idea = source();
    const first = await queueIdeaDraft(idea, config);
    await settleSketch(first.id, { status: 'ready', output: 'The better page.' });
    const second = await decideSketch(first.id, { action: 'revise', feedback: 'Shorter.' });
    await settleSketch(second.id, { status: 'ready', output: 'The shorter page.' });

    expect(await decideSketch(first.id, { action: 'restore' })).toMatchObject({ status: 'ready', output: 'The better page.' });
    expect(await readSketch(second.id)).toMatchObject({ status: 'parked', output: 'The shorter page.' });
    await expect(queueIdeaDraft(idea, config)).rejects.toMatchObject({ code: 'IDEA_DRAFT_CONFLICT' });
    const third = await decideSketch(first.id, { action: 'revise', feedback: 'Quieter.' });
    expect(third).toMatchObject({ version: 3, parent_id: first.id });

    // The version that is being written now is not taken away.
    await claimNightlyDraft('2026-01-08');
    await expect(decideSketch(first.id, { action: 'restore' })).rejects.toMatchObject({ code: 'IDEA_DRAFT_CONFLICT' });
    expect(await readSketch(third.id)).toMatchObject({ status: 'running' });
  });

  it('does not dispatch or expose work from a different instance', async () => {
    const draft = await queueIdeaDraft(source(), config);
    identity.id = 'other-instance';
    expect(await claimNightlyDraft('2026-01-04')).toBeNull();
    await expect(readSketch(draft.id)).rejects.toMatchObject({ status: 404 });
    expect(await listSketches()).toEqual([]);
  });

  it('never automatically replays an interrupted attempt', async () => {
    const draft = await queueIdeaDraft(source(), config);
    await claimNightlyDraft('2026-01-04');
    await markExpiredDrafts('2026-01-05');
    expect(await readSketch(draft.id)).toMatchObject({ status: 'failed', failure_reason: 'The draft did not finish before its night window ended.' });
    expect(await claimNightlyDraft('2026-01-05')).toBeNull();
  });

  it('stores the failure reason with a failed settle and clears it on a later ready settle', async () => {
    const failed = await queueIdeaDraft(source(), config);
    await claimNightlyDraft('2026-02-01');
    await settleSketch(failed.id, { status: 'failed', failureReason: 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit.' });
    expect(await readSketch(failed.id)).toMatchObject({ status: 'failed', output: null, failure_reason: expect.stringContaining('over the 16000-token Workbench limit') });
    const ok = await queueIdeaDraft(source(), config);
    await claimNightlyDraft('2026-02-02');
    await settleSketch(ok.id, { status: 'ready', output: 'a draft' });
    expect((await readSketch(ok.id)).failure_reason).toBeNull();
  });

  describe('sketches from a commission or the Mind', () => {
    const image = (patch = {}) => ({ kind: 'image', source: 'commission', sourceId: 'commission-1', runId: 'run-1', title: 'Low tide', status: 'queued',
      request: { premise: 'A piano left on the flats.', prompt: 'A piano on wet sand.' }, seed: { type: 'board', refs: [{ kind: 'mood-board', id: 'b1', label: 'Salt' }] }, ...patch });

    beforeEach(() => vi.clearAllMocks());

    it('stays out of the nightly queue and never blocks it', async () => {
      const [waiting] = await insertSketches([image({ status: 'running' }), image()]);
      expect(await claimNightlyDraft('2026-03-01')).toBeNull();
      const draft = await queueIdeaDraft(source(), config);
      expect((await claimNightlyDraft('2026-03-01')).id).toBe(draft.id);
      await expect(decideSketch(waiting.id, { action: 'keep' })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
      await settleSketch(waiting.id, { status: 'ready', mediaKey: 'image:a.png' });
      await expect(decideSketch(waiting.id, { action: 'revise', feedback: 'Again.' })).rejects.toMatchObject({ code: 'SKETCH_STATE' });
    });

    it('settles once: a late or repeated result cannot reopen a parked sketch', async () => {
      const [sketch] = await insertSketches([image()]);
      await decideSketch(sketch.id, { action: 'park' });
      expect(await settleSketch(sketch.id, { status: 'ready', mediaKey: 'image:a.png' })).toBeNull();
      expect(await readSketch(sketch.id)).toMatchObject({ status: 'parked', media_key: null });
    });

    it('sends a failed tune back as running, which a restart settles, and keeps each try\'s prompts', async () => {
      const [tune, text] = await insertSketches([image({ kind: 'synth', status: 'running' }), image({ kind: 'text', status: 'running' })]);
      for (const { id } of [tune, text]) await settleSketch(id, { status: 'failed', failureReason: 'A note has a wrong length.' });
      await expect(requeueSketch(text.id)).rejects.toMatchObject({ code: 'SKETCH_STATE' });
      expect(await requeueSketch(tune.id)).toMatchObject({ status: 'running', failure_reason: null });
      await setSketchCodePrompts(tune.id, [{ sentPrompt: 'Write it.', promptAdditions: [] }]);
      expect((await readSketch(tune.id)).request).toMatchObject({ prompt: 'A piano on wet sand.', codePrompts: [{ sentPrompt: 'Write it.' }] });
      await failInterruptedSketches();
      expect((await readSketch(tune.id)).status).toBe('failed');
    });

    it('sends a failed picture back once for another render and keeps what the first try ended with', async () => {
      const [sketch, minds] = await insertSketches([image(), image({ source: 'mind', sourceId: null })]);
      await expect(requeueSketch(sketch.id)).rejects.toMatchObject({ status: 409, code: 'SKETCH_STATE' });
      await setSketchJob(sketch.id, 'job-1');
      for (const { id } of [sketch, minds]) await settleSketch(id, { status: 'failed', failureReason: 'The image model is not installed.' });
      const presses = await Promise.allSettled([requeueSketch(sketch.id), requeueSketch(sketch.id)]);
      expect(presses.map(({ status, reason }) => reason?.code ?? status).sort()).toEqual(['SKETCH_STATE', 'fulfilled']);
      const firstTry = { failedAt: expect.any(String), failureReason: 'The image model is not installed.', jobId: 'job-1' };
      expect(await readSketch(sketch.id)).toMatchObject({ status: 'queued', job_id: null, failure_reason: null, request: { prompt: 'A piano on wet sand.', attempts: [firstTry] } });
      await expect(requeueSketch(minds.id)).rejects.toMatchObject({ code: 'SKETCH_STATE' });

      await failInterruptedSketches(); // A restart before the new render is in the queue.
      await requeueSketch(sketch.id);
      await settleSketch(sketch.id, { status: 'ready', mediaKey: 'image:a.png' });
      expect(await readSketch(sketch.id)).toMatchObject({ status: 'ready', failure_reason: null, request: { attempts: [firstTry, { failureReason: expect.stringMatching(/restarted/), jobId: null }] } });
      await expect(requeueSketch(sketch.id)).rejects.toMatchObject({ code: 'SKETCH_STATE' });
    });

    it('takes a picture that arrives after its sketch failed', async () => {
      const [sketch] = await insertSketches([image()]);
      await settleSketch(sketch.id, { status: 'failed', failureReason: 'The render was canceled.' });
      expect(await settleSketch(sketch.id, { status: 'failed', failureReason: 'Again.' })).toBeNull();
      expect(await settleSketch(sketch.id, { status: 'ready', mediaKey: 'image:a.png' })).toMatchObject({ status: 'ready', media_key: 'image:a.png', failure_reason: null });
    });

    it('fails what a restart ended and leaves queued jobs and idea drafts alone', async () => {
      const [tune, lost, queued] = await insertSketches([image({ kind: 'synth', status: 'running' }), image(), image({ kind: 'clip' })]);
      await setSketchJob(queued.id, 'job-1');
      const draft = await queueIdeaDraft(source(), config);
      await failInterruptedSketches();
      const states = await Promise.all([tune, lost, queued, draft].map(async ({ id }) => (await readSketch(id)).status));
      expect(states).toEqual(['failed', 'failed', 'queued', 'queued']);
      expect((await readSketch(lost.id)).failure_reason).toMatch(/restarted before this sketch was finished/);
    });

    it('lists a tune with the file to play, until its track is deleted', async () => {
      const id = 'track-sketch-example';
      await query('DELETE FROM tracks WHERE id = $1', [id]);
      await query("INSERT INTO tracks (id, title, data) VALUES ($1, 'Slow bell', $2::jsonb)", [id, JSON.stringify({ audioFilename: 'slow-bell.wav' })]);
      const [tune] = await insertSketches([image({ kind: 'synth', status: 'running' }), image()]);
      await settleSketch(tune.id, { status: 'ready', mediaKey: `track:${id}` });
      expect((await listSketches({ source: 'commission' })).map(row => row.audio_filename)).toEqual(['slow-bell.wav', null]);
      await query('UPDATE tracks SET deleted = TRUE WHERE id = $1', [id]);
      expect((await listSketches({ kind: 'synth' }))[0].audio_filename).toBeNull();
      await query('DELETE FROM tracks WHERE id = $1', [id]);
    });

    it('pages by latest work, and a reaction does not move a card', async () => {
      const ids = (await insertSketches(Array.from({ length: 5 }, (_, i) => image({ title: `Sketch ${i}` })))).map(row => row.id);
      for (const id of ids) await settleSketch(id, { status: 'ready', mediaKey: `image:${id}.png` });
      await rateSketch(ids[0], { rating: 'good' });
      const first = await listSketches({ source: 'commission', limit: 3 });
      const rest = await listSketches({ source: 'commission', limit: 3, before: first.at(-1).id });
      expect([...first, ...rest].map(row => row.id)).toEqual([...ids].reverse());
      expect(first[0]).toMatchObject({ premise: 'A piano left on the flats.', seed: { type: 'board' } });
      expect((await listSketches({ unrated: true })).map(row => row.id)).toEqual(ids.slice(1).reverse());
    });

    it('takes finished media in once, whatever happened to it since', async () => {
      const { status: _status, ...finished } = image({ source: 'mind', sourceId: null, runId: null, mediaKey: 'image:mind.png' });
      const other = { ...finished, mediaKey: 'image:other.png' };
      const [[first]] = await Promise.all([insertFinishedSketches([finished]), insertFinishedSketches([finished])]).then(sets => sets.filter(rows => rows.length));
      await decideSketch(first.id, { action: 'park' });
      expect((await insertFinishedSketches([finished, other])).map(row => row.media_key)).toEqual(['image:other.png']);
      expect((await listSketches({ source: 'mind' })).map(row => [row.media_key, row.status])).toEqual([['image:other.png', 'ready'], ['image:mind.png', 'parked']]);
    });

    it('counts as new only what is ready, not judged yet and from the last week', async () => {
      expect(await readNewSketches()).toEqual({ count: 0, newest_at: null });
      const media = name => image({ status: 'ready', mediaKey: `image:${name}.png`, title: name });
      const [fresh, rated, kept, old] = await insertSketches([media('fresh'), media('rated'), media('kept'), media('old'), image()]);
      await rateSketch(rated.id, { rating: 'bad' });
      await decideSketch(kept.id, { action: 'keep' });
      await query("UPDATE creative_sketches SET updated_at = NOW() - INTERVAL '8 days', created_at = NOW() - INTERVAL '8 days' WHERE id = $1", [old.id]);
      expect(await readNewSketches()).toEqual({ count: 1, newest_at: (await readSketch(fresh.id)).updated_at });
      expect((await listSketches({ statuses: ['ready', 'kept'] })).map(row => row.title).sort()).toEqual(['fresh', 'kept', 'old', 'rated']);
      const verdicts = await listSketchVerdicts({ source: 'commission', since: new Date(Date.now() - 86_400_000) });
      expect(verdicts.map(row => row.rating).sort()).toEqual(['bad', null, null, null]);
    });

    it('names the commission a sketch came from', async () => {
      await query('DELETE FROM creative_commissions WHERE id = $1', ['commission-named']);
      await query("INSERT INTO creative_commissions (id, name, data) VALUES ('commission-named', 'Morning studies', '{}'::jsonb)");
      await insertSketches([image({ sourceId: 'commission-named' }), image({ source: 'mind', sourceId: null })]);
      expect((await listSketches()).map(row => row.source_name).sort()).toEqual(['Morning studies', null]);
      await query("UPDATE creative_commissions SET deleted = TRUE WHERE id = 'commission-named'");
      expect((await listSketches()).map(row => row.source_name)).toEqual([null, null]);
      await query('DELETE FROM creative_commissions WHERE id = $1', ['commission-named']);
    });

    it('copies a commission rating to the media item and to the run, and takes both back', async () => {
      const [sketch] = await insertSketches([image({ status: 'ready', mediaKey: 'image:a.png' })]);
      expect(await rateSketch(sketch.id, { rating: 'good' })).toMatchObject({ rating: 'good', note: null, rated_at: expect.any(Date) });
      expect(await rateSketch(sketch.id, { note: 'The wet light.' })).toMatchObject({ rating: 'good', note: 'The wet light.' });
      expect(spread.annotate.mock.calls).toEqual([['image:a.png', { rating: 'good' }, { quiet: true }], ['image:a.png', { note: 'The wet light.' }, { quiet: true }]]);
      expect(spread.feedback).toHaveBeenLastCalledWith('commission-1', { runId: 'run-1', sketchId: sketch.id, rating: 'up', note: 'The wet light.' });
      await rateSketch(sketch.id, { rating: 'good', tags: ['keep-anchors'] });
      expect(spread.feedback).toHaveBeenLastCalledWith('commission-1', expect.objectContaining({ sketchId: sketch.id, tags: ['keep-anchors'] }));
      expect(spread.annotate).toHaveBeenLastCalledWith('image:a.png', { rating: 'good' }, { quiet: true });
      expect(await rateSketch(sketch.id, { rating: null, note: '' })).toMatchObject({ rating: null, note: null, rated_at: null });
      expect(spread.clear).toHaveBeenCalledExactlyOnceWith('commission-1', sketch.id);
      expect(spread.mind).not.toHaveBeenCalled();
      expect(spread.emit).toHaveBeenLastCalledWith('creative-sketch:changed', { ids: [sketch.id] });
    });

    it('takes a rating given on the media item, and the last word counts', async () => {
      const [sketch] = await insertSketches([image({ status: 'ready', mediaKey: 'image:a.png' })]);
      const at = (seconds) => new Date(Date.UTC(2026, 0, 5, 12, 0, seconds)).toISOString();
      const take = (rating, seconds, before = null, note = '') => takeMediaRating({ key: 'image:a.png', rating, note, before, at: at(seconds) });
      await take('good', 10, null, 'The wet light.');
      expect(await readSketch(sketch.id)).toMatchObject({ rating: 'good', note: 'The wet light.', rated_at: new Date(at(10)) });
      expect(spread.feedback).toHaveBeenLastCalledWith('commission-1', expect.objectContaining({ sketchId: sketch.id, rating: 'up' }));
      expect(spread.annotate).not.toHaveBeenCalled();
      await take('bad', 5);
      expect((await readSketch(sketch.id)).rating).toBe('good');
      await take('bad', 20, 'good');
      expect(await readSketch(sketch.id)).toMatchObject({ rating: 'bad', rated_at: new Date(at(20)) });
      await take(null, 30, 'good');
      expect((await readSketch(sketch.id)).rating).toBe('bad');
      await take(null, 40, 'bad');
      expect((await readSketch(sketch.id)).rating).toBeNull();
      await takeMediaRating({ key: 'image:other.png', rating: 'good', note: '', before: null, at: at(50) });
      expect((await readSketch(sketch.id)).rating).toBeNull();
    });

    it('ends with the last word in every store when the user changes their mind at once', async () => {
      const [sketch] = await insertSketches([image({ status: 'ready', mediaKey: 'image:a.png' })]);
      const told = [];
      spread.feedback.mockImplementationOnce(async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); told.push('liked'); });
      spread.clear.mockImplementationOnce(async () => { told.push('taken back'); });
      await Promise.all([rateSketch(sketch.id, { rating: 'good' }), rateSketch(sketch.id, { rating: null })]);
      expect(told).toEqual(['liked', 'taken back']);
      expect((await readSketch(sketch.id)).rating).toBeNull();
    });

    it('dates a note without a rating and gives it to the next run', async () => {
      const [sketch] = await insertSketches([image({ status: 'ready' })]);
      expect(await rateSketch(sketch.id, { note: 'More at night.' })).toMatchObject({ rating: null, note: 'More at night.', rated_at: expect.any(Date) });
      expect(await listLatestRatings(5)).toEqual([expect.objectContaining({ title: 'Low tide', rating: null, note: 'More at night.' })]);
      expect(await listSketches({ unrated: true })).toEqual([]);
      expect(await rateSketch(sketch.id, { note: '' })).toMatchObject({ rating: null, note: null, rated_at: null });
      expect(await listLatestRatings(5)).toEqual([]);
    });

    it('still saves the rating when the commission or its run is gone', async () => {
      const [sketch] = await insertSketches([image({ status: 'ready' })]);
      spread.feedback.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }));
      expect(await rateSketch(sketch.id, { rating: 'bad' })).toMatchObject({ rating: 'bad' });
    });

    it('keeps the reaction and makes the other copies when one copy fails, and names the failed one in the log', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const [own, made] = await insertSketches([
        image({ source: 'mind', sourceId: null, runId: null, status: 'ready', mediaKey: 'video:v1' }), image({ status: 'ready', mediaKey: 'image:a.png' }),
      ]);
      spread.mind.mockResolvedValueOnce({ error: 'The Mind is busy' });
      expect(await rateSketch(own.id, { rating: 'good' })).toMatchObject({ rating: 'good' });
      expect(spread.annotate).toHaveBeenCalledWith('video:v1', { rating: 'good' }, { quiet: true });
      expect(logged.mock.calls).toEqual([[expect.stringMatching(/the Mind: The Mind is busy/)]]);
      spread.annotate.mockRejectedValueOnce(new Error('disk full'));
      expect(await rateSketch(made.id, { rating: 'bad' })).toMatchObject({ rating: 'bad' });
      expect(spread.feedback).toHaveBeenCalledWith('commission-1', expect.objectContaining({ sketchId: made.id, rating: 'down' }));
      expect(logged).toHaveBeenLastCalledWith(expect.stringMatching(/its media item: disk full/));
      logged.mockRestore();
      await expect(rateSketch(randomUUID(), { rating: 'good' })).rejects.toMatchObject({ status: 404 });
    });

    it('tells the Mind about each rating of its own sketch, also when the user takes it back', async () => {
      const [sketch] = await insertSketches([image({ source: 'mind', sourceId: null, runId: null, status: 'ready', mediaKey: 'video:v1' })]);
      await rateSketch(sketch.id, { rating: 'bad', note: 'Too busy.' });
      await new Promise((resolve) => { setTimeout(resolve, 5); }); // The event id carries the time of the rating in milliseconds.
      await rateSketch(sketch.id, { rating: 'good' });
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      await rateSketch(sketch.id, { rating: null, note: '' });
      expect(spread.mind.mock.calls.map(([event]) => event.text)).toEqual([
        'Owner rated your sketch "Low tide": thumbs down. Feedback: Too busy.', 'Owner rated your sketch "Low tide": thumbs up. Feedback: Too busy.',
        'Owner took back the rating of your sketch "Low tide".',
      ]);
      expect(new Set(spread.mind.mock.calls.map(([event]) => event.id)).size).toBe(3);
      expect(spread.annotate).toHaveBeenCalledWith('video:v1', { rating: 'bad', note: 'Too busy.' }, { quiet: true });
      expect(spread.feedback).not.toHaveBeenCalled();
    });
  });
});
