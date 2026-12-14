import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  repository,
  actualRepository,
  mock,
  getUserTasks,
  getCosTasks,
  getTaskById,
  addTask,
  updateTask,
  mergePeerTasks,
  __resetTaskCache,
} from './cosTaskStore.testFixtures.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';


// Receiver side of CoS task federation (#1712). Runs the REAL cosTaskMerge
// against the in-memory file map so the read-merge-write round-trip + write-skip
// are covered end-to-end (the merge rules themselves are unit-tested in
// cosTaskMerge.test.js).
describe('cosTaskStore.mergePeerTasks', () => {
  const NOW = Date.parse('2026-06-25T12:00:00.000Z');
  const future = (ms) => new Date(NOW + ms).toISOString();

  it('adopts a remote-only task into the file and emits tasks:changed', async () => {
    await addTask({ description: 'local task', priority: 'LOW', id: 'task-local' }, 'user');
    mock.events = [];
    const remote = [{ id: 'task-remote', taskType: 'user', status: 'pending', priority: 'HIGH', description: 'peer task', metadata: {} }];
    const res = await mergePeerTasks('user', remote, { now: NOW });
    expect(res.changed).toBe(true);
    const after = await getUserTasks();
    expect(after.tasks.map(t => t.id).sort()).toEqual(['task-local', 'task-remote']);
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'peer-merged')).toBe(true);
  });

  // #16407: rows and peers from before it hold every scalar as a string with nulls
  // dropped; this version stores JSON types and nulls. A merge across the two forms
  // must read the same flags either way and settle after one pass.
  it.each([
    ['local typed, remote strings', { openPR: true, retryCount: 2, note: null }, { openPR: 'true', retryCount: '2' }],
    ['local strings, remote typed', { openPR: 'true', retryCount: '2' }, { openPR: true, retryCount: 2, note: null }],
  ])('merges a task whose metadata types differ by side (%s)', async (_label, localMeta, remoteMeta) => {
    const stamp = '2026-06-25T10:00:00.000Z';
    await addTask({ id: 'task-mixed', description: 'Line one\nLine two', priority: 'MEDIUM', status: 'pending',
      metadata: { ...localMeta, updatedAt: stamp } }, 'internal', { raw: true });
    const local = await getTaskById('task-mixed');
    const remote = [{ ...local, taskType: 'internal', metadata: { ...remoteMeta, updatedAt: stamp } }];
    await mergePeerTasks('internal', remote, { now: NOW });
    const merged = await getTaskById('task-mixed');
    expect(isTruthyMeta(merged.metadata.openPR)).toBe(true);
    expect(Number(merged.metadata.retryCount)).toBe(2);
    expect(merged.metadata.note ?? null).toBeNull();
    expect(merged.description).toBe(local.description);
    vi.mocked(repository.applyTaskListSave).mockClear();
    expect(await mergePeerTasks('internal', remote, { now: NOW })).toEqual({ changed: false });
    expect(repository.applyTaskListSave).not.toHaveBeenCalled();
  });

  // #16466: a description is stored as written, but a peer that has not synced since
  // (or one that stored the task before) still holds the collapsed first line plus the
  // body in metadata.prompt. Both sides must settle on the same winner at equal edit
  // stamps, whichever is local, and a second pass must change nothing.
  it('converges old-shape and new-shape copies of one task without flapping', async () => {
    const stamp = '2026-06-25T10:00:00.000Z';
    const body = 'Fix the login flow\n\nSteps:\n1. open page';
    const newShape = { id: 'task-shapes', taskType: 'user', status: 'pending', priority: 'MEDIUM', description: body, metadata: { updatedAt: stamp } };
    const oldShape = { ...newShape, description: 'Fix the login flow', metadata: { updatedAt: stamp, prompt: body } };
    const settle = async (local, remote) => {
      __resetTaskCache();
      actualRepository.__resetCosTaskRepository();
      await addTask({ ...local, status: 'pending' }, 'internal', { raw: true });
      await mergePeerTasks('internal', [{ ...remote, taskType: 'internal' }], { now: NOW });
      const first = await getTaskById('task-shapes');
      vi.mocked(repository.applyTaskListSave).mockClear();
      expect(await mergePeerTasks('internal', [{ ...remote, taskType: 'internal' }], { now: NOW })).toEqual({ changed: false });
      expect(repository.applyTaskListSave).not.toHaveBeenCalled();
      return first;
    };
    const aWins = await settle(newShape, oldShape);
    const bWins = await settle(oldShape, newShape);
    expect({ description: aWins.description, prompt: aWins.metadata.prompt, stamp: aWins.metadata.updatedAt })
      .toEqual({ description: bWins.description, prompt: bWins.metadata.prompt, stamp: bWins.metadata.updatedAt });
    expect(aWins.metadata.updatedAt).toBe(stamp);
  });

  it('is a no-op (no write, no event) when the peer payload changes nothing', async () => {
    await addTask({ description: 'same', priority: 'MEDIUM', id: 'task-same' }, 'user');
    mock.events = [];
    vi.mocked(repository.applyTaskListSave).mockClear();
    const remote = [{ ...(await getTaskById('task-same')), taskType: 'user' }];
    const res = await mergePeerTasks('user', remote, { now: NOW });
    expect(res).toEqual({ changed: false });
    expect(repository.applyTaskListSave).not.toHaveBeenCalled();
    expect(mock.events.some(e => e.name === 'tasks:changed')).toBe(false);
  });

  // A peer still on cosTasks schema 12 sends the retired spawn-budget proof. Nothing
  // here reads it, so it is dropped on receipt and the task dispatches normally.
  it('drops the retired proof metadata from a peer payload and keeps the selected copy\'s spawn count', async () => {
    const proof = { version: 1, epoch: '11111111-1111-4111-8111-111111111111', baseline: 0, history: [],
      dispatch: { agentId: 'agent-peer', startedAt: 'start', claimedBy: 'peer', claimedAt: 'claim', lastSpawnedAt: 'spawn', totalSpawnCount: 2 } };
    const remote = [
      { id: 'task-peer-new', taskType: 'user', status: 'pending', priority: 'MEDIUM', description: 'peer task',
        metadata: { totalSpawnCount: '2', lastSpawnedAt: 'spawn', spawnBudgetProof: proof, spawnBudgetReconciledHold: 'true' } },
      // A peer whose proof was dropped or never minted: a v12 receiver would hold this task.
      { id: 'task-peer-proofless', taskType: 'user', status: 'pending', priority: 'MEDIUM', description: 'legacy peer task',
        metadata: { totalSpawnCount: '1', lastSpawnedAt: 'spawn' } },
    ];
    expect((await mergePeerTasks('user', remote, { now: NOW })).changed).toBe(true);
    expect((await getTaskById('task-peer-new')).metadata).toEqual({ totalSpawnCount: '2', lastSpawnedAt: 'spawn' });
    expect((await getTaskById('task-peer-proofless')).metadata).toEqual({ totalSpawnCount: '1', lastSpawnedAt: 'spawn' });
    // The stripped keys are not a difference: the same payload settles in one pass.
    vi.mocked(repository.applyTaskListSave).mockClear();
    expect(await mergePeerTasks('user', remote, { now: NOW })).toEqual({ changed: false });
    expect(repository.applyTaskListSave).not.toHaveBeenCalled();
    // A local write still counts from the merged copy's spawn count.
    const dispatched = await updateTask('task-peer-new', { status: 'in_progress', metadata: { totalSpawnCount: 3 } }, 'user');
    expect(dispatched.metadata.totalSpawnCount).toBe(3);
  });

  // The spawn cap has to hold across installs too: content is last-writer-wins, and
  // a peer editing the copy it pulled before this install dispatched would
  // otherwise bring its older count back.
  it('does not refund charged spawns when a peer edits a copy that predates the dispatch', async () => {
    await addTask({ id: 'task-peer-stale', description: 'shared work', priority: 'MEDIUM' }, 'user');
    const stalePeerCopy = await getTaskById('task-peer-stale');
    for (const [count, at] of [[1, '2026-06-25T09:00:00.000Z'], [2, '2026-06-25T10:00:00.000Z']]) {
      const now = Date.parse(at);
      await updateTask('task-peer-stale', { status: 'in_progress', metadata: { totalSpawnCount: count, lastSpawnedAt: at } }, 'user', { now });
      await updateTask('task-peer-stale', { status: 'pending' }, 'user', { now });
    }
    const edited = { ...stalePeerCopy, taskType: 'user', description: 'shared work, clarified on the peer',
      metadata: { ...stalePeerCopy.metadata, updatedAt: future(-1000) } };
    await mergePeerTasks('user', [edited], { now: NOW });
    const merged = await getTaskById('task-peer-stale');
    expect(merged.description).toBe('shared work, clarified on the peer');
    expect(merged.metadata).toMatchObject({ totalSpawnCount: 2, lastSpawnedAt: '2026-06-25T10:00:00.000Z' });
    // An explicit reset on the peer, made after the dispatch both copies know, still lands.
    const reset = { ...merged, taskType: 'user', metadata: { ...merged.metadata, totalSpawnCount: undefined, updatedAt: future(1000) } };
    await mergePeerTasks('user', [reset], { now: NOW });
    expect((await getTaskById('task-peer-stale')).metadata.totalSpawnCount).toBeUndefined();
  });

  it("never clobbers the local peer's live claim with a remote pending copy", async () => {
    // Local task is claimed + in_progress (this instance is working it).
    await addTask({ description: 'claimed work', id: 'task-c', priority: 'HIGH' }, 'user');
    await updateTask('task-c', { status: 'in_progress', metadata: { claimedBy: 'instance-A', claimedAt: future(-1000), leaseExpiresAt: future(60_000) } }, 'user');
    // Peer still thinks it's pending + unclaimed.
    const remote = [{ id: 'task-c', taskType: 'user', status: 'pending', priority: 'HIGH', description: 'claimed work', metadata: {} }];
    await mergePeerTasks('user', remote, { now: NOW });
    const after = await getUserTasks();
    const merged = after.tasks.find(t => t.id === 'task-c');
    expect(merged.status).toBe('in_progress');
    expect(merged.metadata.claimedBy).toBe('instance-A');
  });

  it('creates the file when it does not exist yet and the peer has tasks', async () => {
    const remote = [{ id: 'sys-x', taskType: 'internal', status: 'pending', priority: 'MEDIUM', description: 'new', metadata: {} }];
    const res = await mergePeerTasks('internal', remote, { now: NOW });
    expect(res.changed).toBe(true);
    const after = await getCosTasks();
    expect(after.tasks.map(t => t.id)).toContain('sys-x');
  });

  it('adopts a metadata-less remote task through the real stored form without throwing', async () => {
    // A cross-version/forked peer may advertise a task with no `metadata` (the
    // wire schema marks it optional). storedForm does
    // Object.entries(metadata) — undefined would throw and fail the whole merge.
    const remote = [{ id: 'task-nometa', taskType: 'user', status: 'pending', priority: 'HIGH', description: 'no metadata here' }];
    const res = await mergePeerTasks('user', remote, { now: NOW });
    expect(res.changed).toBe(true);
    const after = await getUserTasks();
    const adopted = after.tasks.find(t => t.id === 'task-nometa');
    expect(adopted).toBeTruthy();
    expect(adopted.description).toBe('no metadata here');
  });

  describe('LI cross-peer execution verdict consume (#2779)', () => {
    const verdict = { appId: 'app-x', slug: 'add-metrics', scope: 'refactor', success: true, errorCategory: null, validationPassed: null };
    const handoff = (status, extraMeta = {}) => ([{
      id: 'task-handoff',
      taskType: 'internal',
      status,
      priority: 'HIGH',
      description: 'implement LI proposal',
      metadata: { liExecution: verdict, ...extraMeta }
    }]);

    beforeEach(() => { mock.liVerdicts = []; });

    it('derives recordProposalExecution when a terminal hand-off verdict is adopted', async () => {
      // Peer A holds the task in_progress (it filed + handed it off); peer B executed it
      // and its terminal state syncs back carrying the stamped verdict.
      await addTask({ description: 'implement LI proposal', id: 'task-handoff', priority: 'HIGH' }, 'internal');
      await updateTask('task-handoff', { status: 'in_progress' }, 'internal');
      const res = await mergePeerTasks('internal', handoff('completed'), { now: NOW });
      expect(res.changed).toBe(true);
      expect(mock.liVerdicts).toHaveLength(1);
      expect(mock.liVerdicts[0]).toMatchObject({ appId: 'app-x', slug: 'add-metrics', success: true });
    });

    it('re-offers the terminal verdict on EVERY sweep, including a no-op (durability replay, codex P2)', async () => {
      // The consumer owns durable, record-level idempotency, so mergePeerTasks re-offers every
      // terminal verdict each sweep — this catches a verdict a crash (or an old peer that stored
      // the terminal task before upgrading) left unconsumed, which a changed-only consume would
      // miss because the merge produces no change once the task is already terminal locally.
      await addTask({ description: 'implement LI proposal', id: 'task-handoff', priority: 'HIGH' }, 'internal');
      await updateTask('task-handoff', { status: 'completed', metadata: { liExecution: verdict } }, 'internal');
      mock.liVerdicts = [];
      const res = await mergePeerTasks('internal', handoff('completed'), { now: NOW });
      expect(res.changed).toBe(false); // already terminal locally → no file write
      expect(mock.liVerdicts).toHaveLength(1); // …but the verdict is still re-offered
      expect(mock.liVerdicts[0]).toMatchObject({ appId: 'app-x', slug: 'add-metrics' });
    });

    it('ignores a stale verdict on a NON-terminal synced task', async () => {
      // A verdict riding a pending/in_progress task (e.g. a failed attempt that will
      // retry) is not a settled execution — only a terminal adoption is consumed.
      const res = await mergePeerTasks('internal', handoff('in_progress'), { now: NOW });
      expect(res.changed).toBe(true); // task adopted
      expect(mock.liVerdicts).toHaveLength(0);
    });

    it('does not consume a terminal task that carries no verdict', async () => {
      const remote = [{ id: 'plain-done', taskType: 'internal', status: 'completed', priority: 'LOW', description: 'unrelated', metadata: {} }];
      const res = await mergePeerTasks('internal', remote, { now: NOW });
      expect(res.changed).toBe(true);
      expect(mock.liVerdicts).toHaveLength(0);
    });
  });
});
