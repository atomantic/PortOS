/** Exercise nightly unique claims and revision history in disposable PostgreSQL. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { claimNightlyDraft, decideDraft, listDrafts, markExpiredDrafts, queueDraft, readDraft, settleDraft, updateRunningPrompt } from './ideaWorkbenchStore.js';

const identity = vi.hoisted(() => ({ id: 'fixture-instance' }));
vi.mock('../instanceIdentity.js', () => ({ getInstanceId: async () => identity.id, UNKNOWN_INSTANCE_ID: 'unknown' }));

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('ideaWorkbenchStore', health.connected, 'disposable PostgreSQL unavailable');
const source = () => ({ id: randomUUID(), title: 'The room', oneLiner: 'Only the clocks disagree.', notes: 'Keep the camera still.' });
const config = { providerId: 'test', model: 'test-model', kind: 'story', direction: 'Write a short first draft.' };

describe.runIf(runDb)('machine-local draft workbench', () => {
  beforeEach(async () => {
    identity.id = 'fixture-instance';
    await ensureSchema();
    await query('DELETE FROM brain_idea_drafts');
  });
  afterAll(() => close());

  it('retains exact source, only claims one draft per day and revises without overwriting', async () => {
    const idea = source();
    const draft = await queueDraft(idea, config);
    await expect(queueDraft(idea, config)).rejects.toMatchObject({ status: 409 });
    const queued = await queueDraft(source(), config);
    const claims = await Promise.all([claimNightlyDraft('2026-01-05'), claimNightlyDraft('2026-01-05')]);
    const [claimed] = claims.filter(Boolean);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claimed.id).toBe(draft.id);
    expect(claimed.request.idea.oneLiner).toBe(idea.oneLiner);
    expect(await updateRunningPrompt(draft.id, 'exact prompt')).toBe(true);
    await settleDraft(draft.id, 'ready', 'first output');
    expect(await claimNightlyDraft('2026-01-05')).toBeNull();
    expect((await listDrafts(10, ['ready'])).map(row => row.id)).toEqual([draft.id]);
    const revision = await decideDraft(draft.id, { action: 'revise', feedback: 'Make it quieter.' });
    expect(revision).toMatchObject({ version: 2, parent_id: draft.id, status: 'queued', feedback: 'Make it quieter.' });
    expect(await readDraft(draft.id)).toMatchObject({ output: 'first output', sent_prompt: 'exact prompt', status: 'superseded' });
    expect((await claimNightlyDraft('2026-01-06')).id).toBe(queued.id);
    await settleDraft(queued.id, 'ready', 'another output');
    expect(await decideDraft(queued.id, { action: 'keep' })).toMatchObject({ status: 'kept' });
    expect(await decideDraft(revision.id, { action: 'park' })).toMatchObject({ status: 'parked' });
    expect(await claimNightlyDraft('2026-01-07')).toBeNull();
  });

  it('does not dispatch or expose work from a different instance', async () => {
    const draft = await queueDraft(source(), config);
    identity.id = 'other-instance';
    expect(await claimNightlyDraft('2026-01-04')).toBeNull();
    await expect(readDraft(draft.id)).rejects.toMatchObject({ status: 404 });
    expect(await listDrafts()).toEqual([]);
  });

  it('never automatically replays an interrupted attempt', async () => {
    const draft = await queueDraft(source(), config);
    await claimNightlyDraft('2026-01-04');
    expect(await markExpiredDrafts('2026-01-05')).toBe(1);
    expect(await readDraft(draft.id)).toMatchObject({ status: 'failed', failure_reason: 'The draft did not finish before its night window ended.' });
    expect(await claimNightlyDraft('2026-01-05')).toBeNull();
  });

  it('stores the failure reason with a failed settle and clears it on a later ready settle', async () => {
    const failed = await queueDraft(source(), config);
    await claimNightlyDraft('2026-02-01');
    await settleDraft(failed.id, 'failed', null, 'Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit.');
    expect(await readDraft(failed.id)).toMatchObject({ status: 'failed', output: null, failure_reason: expect.stringContaining('over the 16000-token Workbench limit') });
    const ok = await queueDraft(source(), config);
    await claimNightlyDraft('2026-02-02');
    await settleDraft(ok.id, 'ready', 'a draft');
    expect((await readDraft(ok.id)).failure_reason).toBeNull();
  });
});
