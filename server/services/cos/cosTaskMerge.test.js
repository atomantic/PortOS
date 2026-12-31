import { describe, it, expect } from 'vitest';
import { mergeTaskClaims, mergeTaskLists } from './cosTaskMerge.js';
import { LEASE_DURATION_MS } from './cosTaskClaim.js';

const NOW = Date.parse('2026-06-25T12:00:00.000Z');
const future = (ms) => new Date(NOW + ms).toISOString();
const past = (ms) => new Date(NOW - ms).toISOString();

// Minimal parsed-task factory (taskParser shape).
function task(id, status = 'pending', overrides = {}) {
  return {
    id,
    status,
    priority: overrides.priority || 'MEDIUM',
    priorityValue: 2,
    description: overrides.description || `desc ${id}`,
    metadata: overrides.metadata || {},
    ...overrides,
  };
}

// A live claim by `owner` (lease in the future).
const liveClaim = (owner, leaseMs = LEASE_DURATION_MS) => ({
  claimedBy: owner,
  claimedAt: past(1000),
  leaseExpiresAt: future(leaseMs),
});

describe('mergeTaskLists', () => {
  it('unions: keeps local-only and adopts remote-only tasks', () => {
    const local = [task('task-a')];
    const remote = [task('task-b')];
    const merged = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.map((t) => t.id).sort()).toEqual(['task-a', 'task-b']);
  });

  it('de-duplicates ids within each list — never emits a task id twice', () => {
    // A hand-corrupted file (or any producer that leaks a duplicate id) must not
    // round-trip into two task lines: the local loop skips an already-seen id and
    // the remote-only loop records adopted ids so a repeated remote id is dropped.
    const local = [task('dup-local'), task('dup-local', 'completed')];
    const remote = [task('dup-remote'), task('dup-remote', 'in_progress')];
    const merged = mergeTaskLists(local, remote, { now: NOW });
    const ids = merged.map((t) => t.id);
    expect(ids.filter((id) => id === 'dup-local')).toHaveLength(1);
    expect(ids.filter((id) => id === 'dup-remote')).toHaveLength(1);
    // First occurrence wins for the local duplicate (status stays 'pending').
    expect(merged.find((t) => t.id === 'dup-local').status).toBe('pending');
  });

  it('adopts a remote-only task and re-derives priorityValue from its priority', () => {
    const remote = [task('task-x', 'pending', { priority: 'CRITICAL', priorityValue: 999 })];
    const [merged] = mergeTaskLists([], remote, { now: NOW });
    expect(merged.id).toBe('task-x');
    expect(merged.priorityValue).toBe(4); // CRITICAL
  });

  it('higher lifecycle status wins for a shared task with no live claims', () => {
    const local = [task('task-1', 'in_progress')];
    const remote = [task('task-1', 'completed')];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.status).toBe('completed');
  });

  it('keeps the higher local status over a lower remote status', () => {
    const local = [task('task-1', 'completed')];
    const remote = [task('task-1', 'pending')];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.status).toBe('completed');
  });

  it("propagates a remote peer's live claim onto a locally-unclaimed task (gates cross-machine spawn)", () => {
    const local = [task('task-1', 'pending')];
    const remote = [task('task-1', 'in_progress', { metadata: liveClaim('instance-B') })];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.status).toBe('in_progress');
    expect(merged.metadata.claimedBy).toBe('instance-B');
    expect(merged.metadata.leaseExpiresAt).toBe(remote[0].metadata.leaseExpiresAt);
  });

  it("never clobbers the local peer's own live claim with a remote pending copy", () => {
    const local = [task('task-1', 'in_progress', { metadata: liveClaim('instance-A') })];
    const remote = [task('task-1', 'pending')]; // peer hasn't seen the claim yet
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.status).toBe('in_progress');
    expect(merged.metadata.claimedBy).toBe('instance-A');
  });

  it('both-claimed race converges to the later-lease owner', () => {
    const local = [task('task-1', 'in_progress', { metadata: liveClaim('instance-A', LEASE_DURATION_MS) })];
    const remote = [task('task-1', 'in_progress', { metadata: liveClaim('instance-B', LEASE_DURATION_MS * 2) })];
    // Run BOTH directions — the winner must be identical regardless of initiator.
    const [fromA] = mergeTaskLists(local, remote, { now: NOW });
    const [fromB] = mergeTaskLists(remote, local, { now: NOW });
    expect(fromA.metadata.claimedBy).toBe('instance-B');
    expect(fromB.metadata.claimedBy).toBe('instance-B');
  });

  it('both-claimed equal-lease race breaks the tie deterministically by smaller claimedBy', () => {
    const lease = future(LEASE_DURATION_MS);
    const a = { claimedBy: 'instance-A', claimedAt: past(1000), leaseExpiresAt: lease };
    const b = { claimedBy: 'instance-B', claimedAt: past(1000), leaseExpiresAt: lease };
    const local = [task('task-1', 'in_progress', { metadata: a })];
    const remote = [task('task-1', 'in_progress', { metadata: b })];
    const [fromA] = mergeTaskLists(local, remote, { now: NOW });
    const [fromB] = mergeTaskLists(remote, local, { now: NOW });
    expect(fromA.metadata.claimedBy).toBe('instance-A');
    expect(fromB.metadata.claimedBy).toBe('instance-A');
  });

  it('drops claim metadata when the merged status is terminal', () => {
    // Remote completed (claim already released); local still in_progress with a
    // stale live claim. Completed wins, and a terminal task carries no claim.
    const local = [task('task-1', 'in_progress', { metadata: liveClaim('instance-A') })];
    const remote = [task('task-1', 'completed')];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.status).toBe('completed');
    expect(merged.metadata.claimedBy).toBeUndefined();
    expect(merged.metadata.leaseExpiresAt).toBeUndefined();
  });

  it('treats an expired remote lease as not-claimed (re-claimable)', () => {
    const expired = { claimedBy: 'instance-B', claimedAt: past(LEASE_DURATION_MS * 2), leaseExpiresAt: past(1000) };
    const local = [task('task-1', 'pending')];
    const remote = [task('task-1', 'pending', { metadata: expired })];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    // No live lease either side → no live claim applied.
    expect(merged.metadata.claimedBy).toBeUndefined();
  });

  it('preserves non-claim metadata of the winning content side', () => {
    const local = [task('task-1', 'pending', { metadata: { context: 'local ctx' } })];
    const remote = [task('task-1', 'in_progress', { metadata: { context: 'remote ctx', ...liveClaim('instance-B') } })];
    const [merged] = mergeTaskLists(local, remote, { now: NOW });
    expect(merged.metadata.context).toBe('remote ctx');
    expect(merged.metadata.claimedBy).toBe('instance-B');
  });

  it('does not mutate the input arrays/objects', () => {
    const localMeta = { context: 'x' };
    const local = [task('task-1', 'pending', { metadata: localMeta })];
    const remote = [task('task-1', 'in_progress', { metadata: liveClaim('instance-B') })];
    mergeTaskLists(local, remote, { now: NOW });
    expect(localMeta).toEqual({ context: 'x' });
    expect(local[0].status).toBe('pending');
  });

  it('converges on a same-status content edit (priority differs) regardless of initiator', () => {
    // User reprioritized a still-pending task MEDIUM→HIGH on one machine. "Keep
    // local" would leave the two machines permanently divergent; the deterministic
    // same-status tiebreak must pick the SAME record from both directions.
    const a = [task('task-1', 'pending', { priority: 'HIGH', priorityValue: 3 })];
    const b = [task('task-1', 'pending', { priority: 'MEDIUM', priorityValue: 2 })];
    const [fromA] = mergeTaskLists(a, b, { now: NOW });
    const [fromB] = mergeTaskLists(b, a, { now: NOW });
    expect(fromA.priority).toBe(fromB.priority);
    expect(fromA.priority).toBe('HIGH'); // higher priority wins the deterministic tiebreak
  });

  it('converges on a same-status, same-priority description edit', () => {
    const a = [task('task-1', 'pending', { description: 'zzz later text' })];
    const b = [task('task-1', 'pending', { description: 'aaa earlier text' })];
    const [fromA] = mergeTaskLists(a, b, { now: NOW });
    const [fromB] = mergeTaskLists(b, a, { now: NOW });
    expect(fromA.description).toBe(fromB.description);
  });

  it('converges on a same-status metadata-only edit (e.g. app/context changed)', () => {
    const a = [task('task-1', 'pending', { metadata: { app: 'BookLoom', context: 'ctx-A' } })];
    const b = [task('task-1', 'pending', { metadata: { app: 'PortOS', context: 'ctx-B' } })];
    const [fromA] = mergeTaskLists(a, b, { now: NOW });
    const [fromB] = mergeTaskLists(b, a, { now: NOW });
    expect(fromA.metadata.app).toBe(fromB.metadata.app);
    expect(fromA.metadata.context).toBe(fromB.metadata.context);
  });

  // #4153 — the prompt/note split adds a metadata key; `contentSignature` walks
  // every non-claim key, so it must converge with no special case, and a peer
  // still holding the payload under `context` must not lose it.
  it('converges on a same-status metadata.prompt edit', () => {
    const a = [task('task-1', 'pending', { metadata: { prompt: 'body-A\nmore' } })];
    const b = [task('task-1', 'pending', { metadata: { prompt: 'body-B\nmore' } })];
    const [fromA] = mergeTaskLists(a, b, { now: NOW });
    const [fromB] = mergeTaskLists(b, a, { now: NOW });
    expect(fromA.metadata.prompt).toBe(fromB.metadata.prompt);
  });

  it('keeps the freshest side whole when one peer is split and the other is legacy', () => {
    const split = task('task-1', 'pending', { metadata: { prompt: 'body\nmore', updatedAt: future(5000) } });
    const legacy = task('task-1', 'pending', { metadata: { context: 'body\nmore', updatedAt: past(5000) } });
    const [fromSplit] = mergeTaskLists([split], [legacy], { now: NOW });
    const [fromLegacy] = mergeTaskLists([legacy], [split], { now: NOW });
    expect(fromSplit.metadata.prompt).toBe('body\nmore');
    expect(fromSplit.metadata.context).toBeUndefined();
    expect(fromLegacy.metadata.prompt).toBe('body\nmore');
  });

  it('newest-edit-wins: larger updatedAt wins a same-status tie, regardless of initiator', () => {
    // Same pending status; the fresher edit (larger updatedAt) is authoritative
    // even though it carries the LOWER priority — the #1714 upgrade over the
    // pure-deterministic tiebreak, which would have preferred the stale HIGH.
    const fresh = task('task-1', 'pending', { priority: 'LOW', priorityValue: 1, metadata: { updatedAt: future(5000) } });
    const stale = task('task-1', 'pending', { priority: 'HIGH', priorityValue: 3, metadata: { updatedAt: past(5000) } });
    const [fromFresh] = mergeTaskLists([fresh], [stale], { now: NOW });
    const [fromStale] = mergeTaskLists([stale], [fresh], { now: NOW });
    expect(fromFresh.priority).toBe('LOW');
    expect(fromStale.priority).toBe('LOW');
    expect(fromFresh.metadata.updatedAt).toBe(fresh.metadata.updatedAt);
  });

  it('treats an absent updatedAt as oldest, so a stamped edit beats an un-stamped (legacy) copy', () => {
    const stamped = task('task-1', 'pending', { description: 'edited on a new peer', metadata: { updatedAt: past(1000) } });
    const legacy = task('task-1', 'pending', { description: 'untouched on an old peer' });
    const [fromStamped] = mergeTaskLists([stamped], [legacy], { now: NOW });
    const [fromLegacy] = mergeTaskLists([legacy], [stamped], { now: NOW });
    expect(fromStamped.description).toBe('edited on a new peer');
    expect(fromLegacy.description).toBe('edited on a new peer');
  });

  it('falls back to the deterministic comparator when both stamps tie (or are absent)', () => {
    // Equal updatedAt on both sides → newest-wins can't decide → priority breaks it.
    const sameStamp = future(0);
    const a = [task('task-1', 'pending', { priority: 'HIGH', priorityValue: 3, metadata: { updatedAt: sameStamp } })];
    const b = [task('task-1', 'pending', { priority: 'MEDIUM', priorityValue: 2, metadata: { updatedAt: sameStamp } })];
    const [fromA] = mergeTaskLists(a, b, { now: NOW });
    const [fromB] = mergeTaskLists(b, a, { now: NOW });
    expect(fromA.priority).toBe('HIGH');
    expect(fromB.priority).toBe('HIGH');
  });

  it('does not let updatedAt override a lifecycle status advance (rank still wins first)', () => {
    // A stale-stamped completed task still beats a freshly-stamped in_progress one:
    // status rank is checked before updatedAt, so completion always converges.
    const completedStale = task('task-1', 'completed', { metadata: { updatedAt: past(10_000) } });
    const inProgressFresh = task('task-1', 'in_progress', { metadata: { updatedAt: future(10_000), ...liveClaim('instance-A') } });
    const [merged] = mergeTaskLists([inProgressFresh], [completedStale], { now: NOW });
    expect(merged.status).toBe('completed');
    expect(merged.metadata.claimedBy).toBeUndefined(); // terminal → claim dropped
  });

  it('treats metadata with different key order as identical (no spurious winner flip)', () => {
    const a = [task('task-1', 'pending', { metadata: { app: 'X', context: 'Y' } })];
    const b = [task('task-1', 'pending', { metadata: { context: 'Y', app: 'X' } })];
    const [merged] = mergeTaskLists(a, b, { now: NOW });
    // Same logical content → keeps local, no churn.
    expect(merged.metadata).toEqual({ app: 'X', context: 'Y' });
  });

  it('adopts a remote-only task whose metadata is absent without crashing (cross-version peer)', () => {
    // The wire schema marks metadata optional, so a forked/older peer may omit it.
    const remote = [{ id: 'task-x', taskType: 'user', status: 'pending', priority: 'LOW', description: 'd' }];
    const [merged] = mergeTaskLists([], remote, { now: NOW });
    expect(merged.metadata).toEqual({}); // defaulted, not undefined
    // And it must round-trip through generateTasksMarkdown without throwing.
    expect(() => JSON.stringify(merged)).not.toThrow();
  });

  it('tolerates non-array / malformed inputs', () => {
    expect(mergeTaskLists(null, null, { now: NOW })).toEqual([]);
    expect(mergeTaskLists([task('a')], undefined, { now: NOW }).map((t) => t.id)).toEqual(['a']);
    // Entries missing an id are skipped, not adopted.
    expect(mergeTaskLists([{ status: 'pending' }], [], { now: NOW })).toEqual([]);
  });

  describe('challenged status merge (#2441)', () => {
    // Challenge lifecycle is timestamp-driven, not rank-driven: every challenge
    // write bumps `updatedAt`, so the merge resolves a challenged-vs-other pairing
    // by recency (see pickContentBase). `stamped` builds a task with a set stamp.
    const stamped = (id, status, updatedAt, extra = {}) =>
      task(id, status, { metadata: { updatedAt, ...extra } });

    it('a fresh challenge propagates over an older in_progress on the peer', () => {
      const local = [stamped('task-c', 'challenged', future(1000))];
      const remote = [stamped('task-c', 'in_progress', past(1000))];
      // Symmetric: whichever side initiates the sweep, the newer challenge wins.
      expect(mergeTaskLists(local, remote, { now: NOW })[0].status).toBe('challenged');
      expect(mergeTaskLists(remote, local, { now: NOW })[0].status).toBe('challenged');
    });

    it('an UPHELD resolution (challenged→pending) converges — the newer pending beats a stale challenged', () => {
      // The overturn happens AFTER the challenge, so the resolved pending record's
      // updatedAt is newer. A pure status-rank merge would let rank-3 `challenged`
      // permanently revert rank-1 `pending`; the timestamp path fixes that.
      const resolved = [stamped('task-c', 'pending', future(1000), { challengeResolution: { outcome: 'upheld' } })];
      const stale = [stamped('task-c', 'challenged', past(1000))];
      expect(mergeTaskLists(resolved, stale, { now: NOW })[0].status).toBe('pending');
      expect(mergeTaskLists(stale, resolved, { now: NOW })[0].status).toBe('pending');
    });

    it('an ESCALATED resolution (challenged→blocked) converges', () => {
      const resolved = [stamped('task-c', 'blocked', future(1000), { challengeResolution: { outcome: 'escalated' } })];
      const stale = [stamped('task-c', 'challenged', past(1000))];
      expect(mergeTaskLists(resolved, stale, { now: NOW })[0].status).toBe('blocked');
      expect(mergeTaskLists(stale, resolved, { now: NOW })[0].status).toBe('blocked');
    });

    it('a completed task is NEVER un-completed by a newer challenge (monotonic completion)', () => {
      // Cross-peer: B completes at t=100, A challenges at t=200 before B's
      // completion propagates. `completed` must win despite the newer challenge.
      const completed = [stamped('task-c', 'completed', past(1000))];
      const newerChallenge = [stamped('task-c', 'challenged', future(1000))];
      expect(mergeTaskLists(completed, newerChallenge, { now: NOW })[0].status).toBe('completed');
      expect(mergeTaskLists(newerChallenge, completed, { now: NOW })[0].status).toBe('completed');
    });

    it('on equal/absent stamps, prefers the resolved (non-challenged) side deterministically', () => {
      const challenged = [task('task-c', 'challenged')];
      const blocked = [task('task-c', 'blocked')];
      expect(mergeTaskLists(challenged, blocked, { now: NOW })[0].status).toBe('blocked');
      expect(mergeTaskLists(blocked, challenged, { now: NOW })[0].status).toBe('blocked');
    });

    it('keeps a live claim on a challenged (non-terminal) task, mirroring in_progress', () => {
      const local = [task('task-c', 'challenged', { metadata: { ...liveClaim('peer-A') } })];
      const remote = [task('task-c', 'challenged')];
      const merged = mergeTaskLists(local, remote, { now: NOW })[0];
      expect(merged.metadata.claimedBy).toBe('peer-A');
    });
  });

  describe('in_progress → pending requeue merge (#3376)', () => {
    // The requeue is identified CAUSALLY, not by recency: `lastRequeuedAt` (stamped
    // by cosTaskStore on in_progress → pending) must postdate the `lastSpawnedAt`
    // the other side is reporting. `requeued`/`running` build that pair.
    const stamped = (id, status, updatedAt, extra = {}) =>
      task(id, status, { metadata: { updatedAt, ...extra } });
    const requeued = (updatedAt, requeuedAt, extra = {}) =>
      stamped('task-r', 'pending', updatedAt, { lastRequeuedAt: requeuedAt, ...extra });
    const running = (updatedAt, spawnedAt, extra = {}) =>
      stamped('task-r', 'in_progress', updatedAt, { lastSpawnedAt: spawnedAt, ...extra });

    it('a requeue that postdates the peer\'s spawn survives its stale in_progress snapshot, keeping the resume pointer', () => {
      // The orphan sweep (handleOrphanedTask) / retry-hold release (releaseRetryHold)
      // move in_progress → pending and stamp the resume pointer they just resolved.
      // A pure status-rank merge would let rank-2 `in_progress` revert rank-1
      // `pending` and discard that metadata.
      const local = [requeued(future(1000), future(900), {
        existingBranch: 'cos/task-x/agent-y',
        resumeWorktreePath: '/data/cos/worktrees/task-x',
      })];
      const stale = [running(past(1000), past(1000))];
      for (const merged of [
        mergeTaskLists(local, stale, { now: NOW })[0],
        mergeTaskLists(stale, local, { now: NOW })[0],
      ]) {
        expect(merged.status).toBe('pending');
        expect(merged.metadata.existingBranch).toBe('cos/task-x/agent-y');
        expect(merged.metadata.resumeWorktreePath).toBe('/data/cos/worktrees/task-x');
      }
    });

    it('a NEWER edit on a stale pending copy does NOT revert a running task', () => {
      // The hole a pure recency rule would open: peer B edits its stale `pending`
      // copy (priority/description), which bumps `updatedAt` past the running
      // peer's — but no requeue happened, so `in_progress` must stand. Reverting
      // here would strip the live lease and invite a second agent onto the task.
      const edited = [stamped('task-r', 'pending', future(1000), { priority: 'HIGH' })];
      const live = [running(past(1000), past(1000), { ...liveClaim('peer-A') })];
      for (const merged of [
        mergeTaskLists(edited, live, { now: NOW })[0],
        mergeTaskLists(live, edited, { now: NOW })[0],
      ]) {
        expect(merged.status).toBe('in_progress');
        expect(merged.metadata.claimedBy).toBe('peer-A');
      }
    });

    it('a requeue stamp from a PREVIOUS cycle does not beat a later spawn', () => {
      // Requeued, then re-spawned. A peer still holding the pre-spawn `pending`
      // copy carries the old `lastRequeuedAt`; it predates this spawn, so the
      // running record wins. (cosTaskStore also clears the stamp on spawn.)
      const old = [requeued(future(1000), past(2000))];
      const respawned = [running(past(1000), past(500))];
      expect(mergeTaskLists(old, respawned, { now: NOW })[0].status).toBe('in_progress');
      expect(mergeTaskLists(respawned, old, { now: NOW })[0].status).toBe('in_progress');
    });

    it('a genuinely newer in_progress (a peer that just spawned) still wins over an older pending', () => {
      const spawned = [running(future(1000), future(1000))];
      const older = [stamped('task-r', 'pending', past(1000))];
      expect(mergeTaskLists(older, spawned, { now: NOW })[0].status).toBe('in_progress');
      expect(mergeTaskLists(spawned, older, { now: NOW })[0].status).toBe('in_progress');
    });

    it('completed still wins outright over a newer pending or in_progress', () => {
      const completed = [stamped('task-r', 'completed', past(1000))];
      for (const newer of [
        [requeued(future(1000), future(1000))],
        [running(future(1000), future(1000))],
      ]) {
        expect(mergeTaskLists(completed, newer, { now: NOW })[0].status).toBe('completed');
        expect(mergeTaskLists(newer, completed, { now: NOW })[0].status).toBe('completed');
      }
    });

    it('does NOT re-impose the retired run\'s lease on the adopted requeue', () => {
      // The requeue write releases the claim (#1563) so the retry is freely
      // claimable; rule 3 would otherwise re-attach the peer's pre-release lease
      // and block that retry for a full lease window.
      const local = [requeued(future(1000), future(900))];
      const stale = [running(past(1000), past(1000), { ...liveClaim('peer-A') })];
      for (const merged of [
        mergeTaskLists(local, stale, { now: NOW })[0],
        mergeTaskLists(stale, local, { now: NOW })[0],
      ]) {
        expect(merged.status).toBe('pending');
        expect(merged.metadata.claimedBy).toBeUndefined();
        expect(merged.metadata.leaseExpiresAt).toBeUndefined();
      }
    });

    it('keeps a live claim the winning pending side holds (dispatch claims before it flips to in_progress)', () => {
      // agentLifecycle takes the lease first and only then writes in_progress, so
      // `pending` + live claim is a real in-flight shape the peer must keep seeing.
      const local = [requeued(future(1000), future(900), { ...liveClaim('peer-B') })];
      const stale = [running(past(1000), past(1000), { ...liveClaim('peer-A') })];
      for (const merged of [
        mergeTaskLists(local, stale, { now: NOW })[0],
        mergeTaskLists(stale, local, { now: NOW })[0],
      ]) {
        expect(merged.status).toBe('pending');
        expect(merged.metadata.claimedBy).toBe('peer-B');
      }
    });

    it('an un-stamped peer keeps today\'s rank behavior (in_progress wins)', () => {
      // A peer too old to stamp `lastRequeuedAt` — or a spawn too old to stamp
      // `lastSpawnedAt` — can't establish the ordering, so nothing changes for it.
      const inProgress = [task('task-r', 'in_progress')];
      const pending = [task('task-r', 'pending')];
      expect(mergeTaskLists(inProgress, pending, { now: NOW })[0].status).toBe('in_progress');
      expect(mergeTaskLists(pending, inProgress, { now: NOW })[0].status).toBe('in_progress');
      // Requeue stamped, but the peer's spawn is not — still no ordering.
      const halfStamped = [requeued(future(1000), future(900))];
      const unstampedSpawn = [stamped('task-r', 'in_progress', past(1000))];
      expect(mergeTaskLists(halfStamped, unstampedSpawn, { now: NOW })[0].status).toBe('in_progress');
      expect(mergeTaskLists(unstampedSpawn, halfStamped, { now: NOW })[0].status).toBe('in_progress');
    });

    it('two live claims with the same owner and expiry converge on one claimedAt', () => {
      // Same claim seen from both sides with a differing `claimedAt` (a re-claim of
      // a task this instance already held) — the deterministic lease tiebreak must
      // cover that field too, or each peer keeps its own copy forever.
      const withClaimedAt = (claimedAt) => [task('task-r', 'in_progress', {
        metadata: { ...liveClaim('peer-A'), claimedAt },
      })];
      const early = withClaimedAt(past(2000));
      const late = withClaimedAt(past(500));
      expect(mergeTaskLists(early, late, { now: NOW })[0].metadata.claimedAt)
        .toBe(mergeTaskLists(late, early, { now: NOW })[0].metadata.claimedAt);
    });
  });

  // The spawn count bounds provider spend. Content is last-writer-wins, so without
  // this rule an edit made on a copy that predates a dispatch would carry its
  // older count back and hand the task spawns the cap had already charged.
  describe('spawn accounting follows the later dispatch (#16807)', () => {
    const copy = (updatedAt, metadata, overrides = {}) =>
      task('task-s', overrides.status || 'pending', { ...overrides, metadata: { updatedAt, ...metadata } });
    const bothWays = (a, b) => [mergeTaskLists([a], [b], { now: NOW })[0], mergeTaskLists([b], [a], { now: NOW })[0]];

    it('keeps the charged count when a newer edit lands on a copy that predates the dispatch', () => {
      const dispatched = copy(past(5000), { totalSpawnCount: 4, lastSpawnedAt: past(6000) });
      const staleEdit = copy(past(1000), { totalSpawnCount: 1, lastSpawnedAt: past(60_000) }, { description: 'edited on the peer' });
      for (const merged of bothWays(dispatched, staleEdit)) {
        expect(merged.description).toBe('edited on the peer');
        expect(merged.metadata).toMatchObject({ totalSpawnCount: 4, lastSpawnedAt: past(6000), updatedAt: past(1000) });
      }
    });

    it('keeps the charged count against an edited copy that was never dispatched', () => {
      const dispatched = copy(past(5000), { totalSpawnCount: 2, lastSpawnedAt: past(6000) });
      const neverDispatched = copy(past(1000), {}, { priority: 'HIGH' });
      for (const merged of bothWays(dispatched, neverDispatched)) {
        expect(merged.priority).toBe('HIGH');
        expect(merged.metadata).toMatchObject({ totalSpawnCount: 2, lastSpawnedAt: past(6000) });
      }
    });

    it('propagates an explicit reset made after the dispatch both copies last saw', () => {
      const charged = copy(past(5000), { totalSpawnCount: 4, lastSpawnedAt: past(6000) });
      const reset = copy(past(1000), { lastSpawnedAt: past(6000) });
      for (const merged of bothWays(charged, reset)) {
        expect(merged.metadata.totalSpawnCount).toBeUndefined();
        expect(merged.metadata.lastSpawnedAt).toBe(past(6000));
      }
    });

    it('takes the later dispatch\'s lower count when it followed a reset the other copy never saw', () => {
      const redispatched = copy(past(5000), { totalSpawnCount: 1, lastSpawnedAt: past(2000) });
      const staleEdit = copy(past(1000), { totalSpawnCount: 4, lastSpawnedAt: past(60_000) }, { description: 'edited on the peer' });
      for (const merged of bothWays(redispatched, staleEdit)) {
        expect(merged.description).toBe('edited on the peer');
        expect(merged.metadata).toMatchObject({ totalSpawnCount: 1, lastSpawnedAt: past(2000) });
      }
    });

    it('settles: merging the result against either copy again changes nothing', () => {
      const dispatched = copy(past(5000), { totalSpawnCount: 4, lastSpawnedAt: past(6000) });
      const staleEdit = copy(past(1000), { totalSpawnCount: 1, lastSpawnedAt: past(60_000) }, { description: 'edited on the peer' });
      const [merged] = bothWays(dispatched, staleEdit);
      for (const other of [dispatched, staleEdit]) expect(bothWays(merged, other)).toEqual([merged, merged]);
    });

    // Three installs can meet in any order: one still holds the charged count, one
    // reset it, and one edited a copy from before the dispatch. Whichever two merge
    // first, the reset stands and the edit's content wins.
    it('reaches the same accounting whichever copies meet first', () => {
      const charged = copy(past(5000), { totalSpawnCount: 5, lastSpawnedAt: past(6000) });
      const reset = copy(past(3000), { lastSpawnedAt: past(6000) });
      const staleEdit = copy(past(1000), { totalSpawnCount: '1', lastSpawnedAt: past(60_000) }, { description: 'edited on the peer' });
      const orders = [[charged, reset, staleEdit], [charged, staleEdit, reset], [reset, charged, staleEdit],
        [reset, staleEdit, charged], [staleEdit, charged, reset], [staleEdit, reset, charged]];
      for (const [first, ...rest] of orders) {
        const settled = rest.reduce((held, next) => mergeTaskLists([held], [next], { now: NOW })[0], first);
        expect(settled.description).toBe('edited on the peer');
        expect(settled.metadata.totalSpawnCount).toBeUndefined();
        expect(settled.metadata.lastSpawnedAt).toBe(past(6000));
      }
    });
  });

  describe('cross-peer investigation fingerprint dedup (#2628)', () => {
    // An investigation task carries a durable fingerprint marker (#2615). Two
    // federated peers can each mint one for the SAME failure cause before syncing;
    // rule 1 unions them by id so both survive. `inv` builds one.
    const inv = (id, status, fp, overrides = {}) =>
      task(id, status, {
        metadata: {
          isInvestigation: true,
          investigationFingerprint: fp,
          ...(overrides.affectedTasks ? { affectedTasks: overrides.affectedTasks } : {}),
          ...(overrides.metadata || {}),
        },
        ...(overrides.priority ? { priority: overrides.priority } : {}),
        ...(overrides.description ? { description: overrides.description } : {}),
      });

    it('collapses two same-fingerprint OPEN investigations from two peers to one active row', () => {
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })];
      const remote = [inv('sys-b', 'pending', 'fp-1', { affectedTasks: ['task-2'] })];

      // Symmetric: same survivor regardless of which side initiates the sweep.
      for (const merged of [
        mergeTaskLists(local, remote, { now: NOW }),
        mergeTaskLists(remote, local, { now: NOW }),
      ]) {
        const byId = Object.fromEntries(merged.map((t) => [t.id, t]));
        // Older/lower id survives as the single OPEN row.
        expect(byId['sys-a'].status).toBe('pending');
        // Loser flipped to a terminal status — NOT deleted (LWW never propagates a
        // delete), and marked so the collapse is auditable + idempotent.
        expect(byId['sys-b'].status).toBe('completed');
        expect(byId['sys-b'].metadata.supersededBy).toBe('sys-a');
        // affectedTasks unioned (deduped, sorted) onto the survivor.
        expect(byId['sys-a'].metadata.affectedTasks).toEqual(['task-1', 'task-2']);
        // Exactly one non-terminal investigation remains for this fingerprint.
        const open = merged.filter(
          (t) => t.metadata?.investigationFingerprint === 'fp-1' && t.status !== 'completed'
        );
        expect(open).toHaveLength(1);
      }
    });

    it('unions affectedTasks by id (no duplicates)', () => {
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1', 'task-2'] })];
      const remote = [inv('sys-b', 'pending', 'fp-1', { affectedTasks: ['task-2', 'task-3'] })];
      const merged = mergeTaskLists(local, remote, { now: NOW });
      const survivor = merged.find((t) => t.id === 'sys-a');
      expect(survivor.metadata.affectedTasks).toEqual(['task-1', 'task-2', 'task-3']);
    });

    it('never orphans an in-flight investigation: an in_progress loser survives over a lower idle id', () => {
      // The lower id (sys-a) is idle; the higher id (sys-b) is in_progress —
      // an agent is actively investigating it. The in-flight copy must survive so
      // its execution is not orphaned, even though its id sorts later. Symmetric:
      // both peers converge on the same survivor regardless of who sweeps.
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })];
      const remote = [
        inv('sys-b', 'in_progress', 'fp-1', { affectedTasks: ['task-2'], metadata: liveClaim('instance-B') }),
      ];
      for (const merged of [
        mergeTaskLists(local, remote, { now: NOW }),
        mergeTaskLists(remote, local, { now: NOW }),
      ]) {
        const byId = Object.fromEntries(merged.map((t) => [t.id, t]));
        expect(byId['sys-b'].status).toBe('in_progress');
        expect(byId['sys-b'].metadata.claimedBy).toBe('instance-B');
        expect(byId['sys-b'].metadata.affectedTasks).toEqual(['task-1', 'task-2']);
        expect(byId['sys-a'].status).toBe('completed');
        expect(byId['sys-a'].metadata.supersededBy).toBe('sys-b');
      }
    });

    it('keeps an in_progress survivor even when its lease timestamp looks expired (stale-lease-proof)', () => {
      // The no-orphan guard keys on the in_progress STATUS, not lease liveness: a
      // peer whose view of sys-b's lease has gone stale (agent still running, but
      // the renewal hasn't replicated) must NOT flip the running copy to completed
      // just because the lower-id sys-a sorts first. Status survives that staleness.
      const expiredLease = { claimedBy: 'instance-B', claimedAt: past(LEASE_DURATION_MS * 2), leaseExpiresAt: past(1000) };
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })];
      const remote = [inv('sys-b', 'in_progress', 'fp-1', { affectedTasks: ['task-2'], metadata: expiredLease })];
      for (const merged of [
        mergeTaskLists(local, remote, { now: NOW }),
        mergeTaskLists(remote, local, { now: NOW }),
      ]) {
        const byId = Object.fromEntries(merged.map((t) => [t.id, t]));
        expect(byId['sys-b'].status).toBe('in_progress'); // running copy survives
        expect(byId['sys-a'].status).toBe('completed');
        expect(byId['sys-a'].metadata.supersededBy).toBe('sys-b');
      }
    });

    it('does NOT collapse when both copies are in_progress (two in-flight agents)', () => {
      // Sub-second claim race: both peers spawned. Killing either orphans a running
      // agent, so the collapse is skipped this sweep — the group self-heals as each
      // investigation completes (turns terminal) and drops out of the open set.
      // Symmetric, and both live claims survive untouched.
      const local = [inv('sys-a', 'in_progress', 'fp-1', { metadata: liveClaim('instance-A') })];
      const remote = [inv('sys-b', 'in_progress', 'fp-1', { metadata: liveClaim('instance-B') })];
      for (const merged of [
        mergeTaskLists(local, remote, { now: NOW }),
        mergeTaskLists(remote, local, { now: NOW }),
      ]) {
        const open = merged.filter((t) => t.status === 'in_progress');
        expect(open.map((t) => t.id).sort()).toEqual(['sys-a', 'sys-b']);
        expect(open.every((t) => t.metadata.claimedBy)).toBe(true); // claims untouched
        expect(open.every((t) => t.metadata.supersededBy === undefined)).toBe(true);
      }
    });

    it('collapses two blocked same-fingerprint copies (blocked is an OPEN investigation status)', () => {
      // agentErrorAnalysis treats `blocked` as an open investigation, so two blocked
      // copies for one cause are the same pile-up — they must collapse, not escape.
      const local = [inv('sys-a', 'blocked', 'fp-1', { affectedTasks: ['task-1'] })];
      const remote = [inv('sys-b', 'blocked', 'fp-1', { affectedTasks: ['task-2'] })];
      for (const merged of [
        mergeTaskLists(local, remote, { now: NOW }),
        mergeTaskLists(remote, local, { now: NOW }),
      ]) {
        const byId = Object.fromEntries(merged.map((t) => [t.id, t]));
        expect(byId['sys-a'].status).toBe('blocked'); // lower id survives, still blocked
        expect(byId['sys-b'].status).toBe('completed'); // loser superseded
        expect(byId['sys-b'].metadata.supersededBy).toBe('sys-a');
        expect(byId['sys-a'].metadata.affectedTasks).toEqual(['task-1', 'task-2']);
      }
    });

    it('collapses a blocked + pending same-fingerprint pair', () => {
      const local = [inv('sys-a', 'blocked', 'fp-1')];
      const remote = [inv('sys-b', 'pending', 'fp-1')];
      const merged = mergeTaskLists(local, remote, { now: NOW });
      const open = merged.filter((t) => t.metadata?.investigationFingerprint === 'fp-1' && t.status !== 'completed');
      expect(open).toHaveLength(1);
    });

    it('surfaces peer-contributed affected tasks in the survivor DESCRIPTION (not just metadata)', () => {
      // The investigation agent/user reads the body; the local path appends an
      // "Also blocks" line per new id. The federation collapse mirrors that so the
      // survivor names every blocked task, deterministically and idempotently.
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })]; // default body `desc sys-a`
      const remote = [inv('sys-b', 'pending', 'fp-1', { affectedTasks: ['task-2'] })];
      const once = mergeTaskLists(local, remote, { now: NOW });
      const survivor = once.find((t) => t.id === 'sys-a');
      expect(survivor.description).toContain('Also blocks task `task-2`');
      // task-1 is the survivor's own id — not re-appended as a peer contribution
      // unless it was already absent from the body; the default body doesn't mention
      // it, so it IS appended once. Re-merging must NOT append it (or task-2) again.
      const twice = mergeTaskLists(once, [], { now: NOW });
      const survivor2 = twice.find((t) => t.id === 'sys-a');
      expect(survivor2.description).toBe(survivor.description); // idempotent
      const occurrences = (survivor2.description.match(/Also blocks task `task-2`/g) || []).length;
      expect(occurrences).toBe(1);
    });

    it('does not append a description line already present in the body', () => {
      // The survivor's body already mentions task-2 — the collapse must not duplicate it.
      const local = [inv('sys-a', 'pending', 'fp-1', {
        affectedTasks: ['task-1'],
        description: 'Investigate failure. Original task `task-2` is affected.',
      })];
      const remote = [inv('sys-b', 'pending', 'fp-1', { affectedTasks: ['task-2'] })];
      const merged = mergeTaskLists(local, remote, { now: NOW });
      const survivor = merged.find((t) => t.id === 'sys-a');
      const occurrences = (survivor.description.match(/`task-2`/g) || []).length;
      expect(occurrences).toBe(1); // already present — not re-appended
    });

    it('does not collapse a single open investigation (no duplicate)', () => {
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })];
      const merged = mergeTaskLists(local, [], { now: NOW });
      expect(merged).toHaveLength(1);
      expect(merged[0].status).toBe('pending');
      expect(merged[0].metadata.supersededBy).toBeUndefined();
    });

    it('does not collapse investigations with DIFFERENT fingerprints', () => {
      const local = [inv('sys-a', 'pending', 'fp-1')];
      const remote = [inv('sys-b', 'pending', 'fp-2')];
      const merged = mergeTaskLists(local, remote, { now: NOW });
      expect(merged.every((t) => t.status === 'pending')).toBe(true);
    });

    it('ignores non-investigation tasks (no fingerprint) entirely', () => {
      const local = [task('task-a', 'pending'), task('task-b', 'pending')];
      const merged = mergeTaskLists(local, [], { now: NOW });
      expect(merged.every((t) => t.status === 'pending')).toBe(true);
      expect(merged.every((t) => t.metadata.supersededBy === undefined)).toBe(true);
    });

    it('is idempotent — re-merging the collapsed result changes nothing', () => {
      const local = [inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] })];
      const remote = [inv('sys-b', 'pending', 'fp-1', { affectedTasks: ['task-2'] })];
      const once = mergeTaskLists(local, remote, { now: NOW });
      const twice = mergeTaskLists(once, [], { now: NOW });
      expect(twice).toEqual(once);
    });

    it('re-folds affectedTasks onto the survivor after a partial per-id revert', () => {
      // Mid-propagation, a peer can hold the survivor with a stale (partial)
      // affectedTasks while a terminal `supersededBy` sibling records the collapse.
      // The pass must re-fold the full union rather than leave the survivor partial.
      const partialSurvivor = inv('sys-a', 'pending', 'fp-1', { affectedTasks: ['task-1'] });
      const supersededSibling = inv('sys-b', 'completed', 'fp-1', {
        affectedTasks: ['task-2'],
        metadata: { supersededBy: 'sys-a' },
      });
      const merged = mergeTaskLists([partialSurvivor, supersededSibling], [], { now: NOW });
      const survivor = merged.find((t) => t.id === 'sys-a');
      expect(survivor.metadata.affectedTasks).toEqual(['task-1', 'task-2']);
    });
  });
});

describe('mergeTaskClaims (#25249)', () => {
  const claims = (local, remote) => mergeTaskClaims([local], [remote], { now: NOW })[0];
  const peerContent = { description: 'peer wording', priority: 'HIGH', approvalRequired: false, autoApproved: true };

  it('ignores remote-only tasks and leaves local-only ones as they are', () => {
    const local = task('task-a');
    expect(mergeTaskClaims([local], [task('task-b')], { now: NOW })).toEqual([local]);
  });

  it('takes the peer\'s claim and spawn accounting, never its status or content', () => {
    const local = task('t', 'pending', { approvalRequired: true, autoApproved: false, metadata: { app: 'example' } });
    const merged = claims(local, task('t', 'in_progress', {
      ...peerContent, metadata: { ...liveClaim('peer'), totalSpawnCount: 2, lastSpawnedAt: past(1000), updatedAt: future(1000), prompt: 'peer prompt' },
    }));
    expect(merged).toEqual({ ...local, metadata: { app: 'example', ...liveClaim('peer'), totalSpawnCount: 2, lastSpawnedAt: past(1000) } });
  });

  it.each(['completed', 'blocked'])('takes a %s status without the peer\'s reason, drops the claim and settles in one pass', (status) => {
    const local = task('t', 'in_progress', { metadata: liveClaim('self') });
    const remote = task('t', status, { ...peerContent, metadata: { updatedAt: future(1000), blockedReason: 'peer reason' } });
    const merged = claims(local, remote);
    expect(merged).toEqual({ ...local, status, metadata: status === 'completed' ? { completedAt: new Date(NOW).toISOString() } : {} });
    expect(mergeTaskClaims([merged], [remote], { now: NOW + 60_000 })).toEqual([merged]);
  });

  it('never reopens a completed task or takes a running one off this install', () => {
    expect(claims(task('t', 'completed'), task('t', 'pending', { metadata: { updatedAt: future(1000) } })).status).toBe('completed');
    const running = task('t', 'in_progress', { metadata: { ...liveClaim('self'), lastSpawnedAt: past(1000), totalSpawnCount: 1 } });
    const requeued = task('t', 'pending', { metadata: { lastRequeuedAt: past(10), lastSpawnedAt: past(1000), totalSpawnCount: 1 } });
    expect(claims(running, requeued)).toEqual(running);
    // The other way round, a lease from before our own requeue belongs to the retired run.
    expect(claims(requeued, { ...running, metadata: { ...running.metadata, ...liveClaim('peer') } })).toEqual(requeued);
  });
});

describe('contribution authority federation', () => {
  it('retains server pins across a later content edit from an older peer', () => {
    const pin = { assignedBranch: 'cos/contribution' };
    const original = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'upstream', contributionExecution: pin, updatedAt: past(2000) } });
    const olderPeer = task('task-contribution', 'pending', { description: 'updated', metadata: { app: 'fork', updatedAt: past(1000) } });
    for (const [a, b] of [[original, olderPeer], [olderPeer, original]]) {
      expect(mergeTaskLists([a], [b], { now: NOW })[0]).toMatchObject({
        description: 'updated', metadata: { contributionModeAtQueue: 'upstream', contributionExecution: pin },
      });
    }
  });

  it('fails closed when peer pins or app identities disagree, without importing claims-only authority', () => {
    const a = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'upstream' } });
    const b = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'origin' } });
    for (const pair of [[a, b], [b, a]]) expect(mergeTaskLists([pair[0]], [pair[1]], { now: NOW })[0].metadata.contributionAuthorityConflict).toBe(true);
    const unpinned = task('task-contribution', 'pending', { metadata: { app: 'fork' } });
    expect(mergeTaskClaims([unpinned], [a], { now: NOW })[0].metadata).toMatchObject({ contributionAuthorityConflict: true });
    expect(mergeTaskClaims([unpinned], [a], { now: NOW })[0].metadata.contributionModeAtQueue).toBeUndefined();
  });
});

describe('claims-only contribution authority compatibility', () => {
  it('retains local origin queue mode across an older peer omission', () => {
    const local = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'origin' } });
    const older = task('task-contribution', 'pending', { metadata: { app: 'fork' } });
    expect(mergeTaskClaims([local], [older], { now: NOW })[0]).toEqual(local);
  });
  it('retains local execution pin across pre-launch peer snapshots', () => {
    const metadata = { app: 'fork', contributionModeAtQueue: 'upstream', contributionTargetAtQueue: { originId: 1, upstreamId: 2 } };
    const local = task('task-contribution', 'in_progress', { metadata: {
      ...metadata, contributionExecution: { assignedBranch: 'cos/contribution' },
    } });
    const older = task('task-contribution', 'pending', { metadata });
    expect(mergeTaskClaims([local], [older], { now: NOW })[0]).toEqual(local);
  });
  it('rejects both actual contradictory and remote-only pins without importing authority', () => {
    const local = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'origin' } });
    const contradictory = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'upstream' } });
    expect(mergeTaskClaims([local], [contradictory], { now: NOW })[0].metadata).toMatchObject({
      contributionModeAtQueue: 'origin', contributionAuthorityConflict: true,
    });
    const remoteOnly = task('task-contribution', 'pending', { metadata: { app: 'fork', contributionModeAtQueue: 'origin', contributionExecution: { assignedBranch: 'cos/foreign' } } });
    const result = mergeTaskClaims([local], [remoteOnly], { now: NOW })[0];
    expect(result.metadata.contributionAuthorityConflict).toBe(true);
    expect(result.metadata.contributionExecution).toBeUndefined();
  });
});
