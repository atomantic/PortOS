import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Counts archived metadata.json reads through the shared reader while both
// Learning tab endpoints run against a real temp archive.
const fixture = vi.hoisted(() => ({ state: { agents: {} }, index: new Map(), root: '', reads: new Map(), readHook: null }));
vi.mock('./cosState.js', () => ({
  AGENTS_DIR: fixture.root,
  loadState: async () => fixture.state,
  saveState: async () => {},
  withStateLock: async (fn) => fn(),
}));
vi.mock('./cosAgentIndex.js', async () => {
  const actual = await vi.importActual('./cosAgentIndex.js');
  return {
    ...actual,
    loadAgentIndex: async () => fixture.index,
    getAgentDir: (agentId, date) => join(fixture.root, date, agentId),
  };
});
const ledgerRoot = await vi.hoisted(async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: tmp } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return mk(joinPath(tmp(), 'portos-archive-scan-ledger-'));
});
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  const { makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  const proxied = makePathsProxy(actual, { dataRoot: ledgerRoot });
  return {
    ...proxied,
    tryReadFileStrict: async (path, ...rest) => {
      if (path.endsWith('metadata.json')) fixture.reads.set(path, (fixture.reads.get(path) || 0) + 1);
      const result = await actual.tryReadFileStrict(path, ...rest);
      if (path.endsWith('metadata.json') && fixture.readHook) await fixture.readHook(path);
      return result;
    },
  };
});

const { getReviewerVerdictStats } = await import('../reviewerVerdicts.js');
const {
  archivedRecordCacheEpoch,
  archivedRecordInvalidationsSince,
  invalidateArchivedRecord,
} = await import('./cosAgentIndex.js');
const { scanArchivedAgents } = await import('./cosArchivedAgentScan.js');

fixture.root = mkdtempSync(join(tmpdir(), 'portos-archive-scan-'));
afterAll(() => {
  rmSync(fixture.root, { recursive: true, force: true });
  rmSync(ledgerRoot, { recursive: true, force: true });
});

function archive(agentId, record) {
  const dir = join(fixture.root, '2026-10-01', agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metadata.json'), JSON.stringify(record));
  fixture.index.set(agentId, '2026-10-01');
}
const readArchiveStats = () => Promise.all([scanArchivedAgents(), getReviewerVerdictStats()]);
const userRun = (id, success) => ({ id, status: 'completed', completedAt: '2026-10-01T10:00:00Z', metadata: { taskType: 'user' }, result: { success } });
const succeededRuns = ({ byId }) => [...byId].filter(([, entry]) => entry.userRun?.succeeded).map(([id]) => id);
const takeReads = () => { const counts = Object.fromEntries([...fixture.reads].map(([p, n]) => [p.split(/[\\/]/).at(-2), n])); fixture.reads.clear(); return counts; };
const verdict = { reviewer: 'codex', verdict: 'clean', round: 1, changedLines: 10, recordedAt: '2026-10-01T09:00:00Z' };

beforeEach(() => {
  fixture.index = new Map();
  fixture.reads.clear();
  fixture.readHook = null;
  invalidateArchivedRecord();
});

describe('archived record reads (#16593)', () => {
  it('counts no user run for one waiting for GitHub CI', async () => {
    archive('agent-waiting', { ...userRun('agent-waiting', false), result: { success: false, awaitingGithubCi: true } });
    archive('agent-failed', userRun('agent-failed', false));

    const { byId } = await scanArchivedAgents();
    expect(byId.get('agent-waiting').userRun).toBeUndefined();
    expect(byId.get('agent-failed').userRun.succeeded).toBe(false);
  });

  it('reads each archived record once per change, shared by run and verdict stats', async () => {
    archive('agent-user', userRun('agent-user', true));
    archive('agent-reviewed', { id: 'agent-reviewed', metadata: { reviewVerdicts: [verdict] } });
    archive('agent-plain', { id: 'agent-plain', metadata: {} });

    const [scan, verdicts] = await readArchiveStats();
    expect(succeededRuns(scan)).toEqual(['agent-user']);
    expect(verdicts).toMatchObject({ reports: 1, unreadableRuns: 0 });
    expect(takeReads()).toEqual({ 'agent-user': 1, 'agent-reviewed': 1, 'agent-plain': 1 });

    await readArchiveStats();
    expect(takeReads()).toEqual({});

    // A write to an archived record invalidates only that entry, so untouched records stay cached.
    archive('agent-plain', userRun('agent-plain', true));
    invalidateArchivedRecord('agent-plain');
    const [after] = await readArchiveStats();
    expect(succeededRuns(after).sort()).toEqual(['agent-plain', 'agent-user']);
    expect(takeReads()).toEqual({ 'agent-plain': 1 });

    // A newly archived record is read without re-reading the rest.
    archive('agent-new', { id: 'agent-new', metadata: { reviewVerdicts: [verdict] } });
    const [, newVerdicts] = await readArchiveStats();
    expect(newVerdicts.reports).toBe(2);
    expect(takeReads()).toEqual({ 'agent-new': 1 });

    // An unscoped invalidation (file restore) clears the whole cache and re-reads all entries.
    invalidateArchivedRecord();
    await readArchiveStats();
    expect(takeReads()).toEqual({ 'agent-user': 1, 'agent-reviewed': 1, 'agent-plain': 1, 'agent-new': 1 });
  });

  it('does not retain stale bytes when an agent is invalidated mid-scan', async () => {
    archive('agent-rated', { id: 'agent-rated', metadata: {} });
    archive('agent-plain', userRun('agent-plain', true));

    let releaseRead;
    let enteredRead;
    const readPaused = new Promise(resolve => { enteredRead = resolve; });
    fixture.readHook = async (path) => {
      if (!path.includes('agent-plain')) return;
      fixture.readHook = null;
      enteredRead();
      await new Promise(resolve => { releaseRead = resolve; });
    };

    const firstScan = scanArchivedAgents();
    await readPaused;

    // Rewrite and invalidate agent-plain while the first scan is paused mid-pass.
    archive('agent-plain', userRun('agent-plain', false));
    invalidateArchivedRecord('agent-plain');
    releaseRead();
    await firstScan;
    expect(takeReads()).toEqual({ 'agent-rated': 1, 'agent-plain': 1 });

    // Next scan re-reads only agent-plain and observes the updated record.
    const second = await scanArchivedAgents();
    expect(takeReads()).toEqual({ 'agent-plain': 1 });
    expect(second.byId.get('agent-plain')?.userRun?.succeeded).toBe(false);
  });

  it('discards the cache when a full invalidation occurs mid-scan', async () => {
    archive('agent-rated', { id: 'agent-rated', metadata: {} });
    archive('agent-plain', { id: 'agent-plain', metadata: {} });

    let releaseRead;
    let enteredRead;
    const readPaused = new Promise(resolve => { enteredRead = resolve; });
    fixture.readHook = async (path) => {
      if (!path.includes('agent-plain')) return;
      fixture.readHook = null;
      enteredRead();
      await new Promise(resolve => { releaseRead = resolve; });
    };

    const firstScan = scanArchivedAgents();
    await readPaused;
    invalidateArchivedRecord();
    releaseRead();
    await firstScan;
    expect(takeReads()).toEqual({ 'agent-rated': 1, 'agent-plain': 1 });

    await scanArchivedAgents();
    expect(takeReads()).toEqual({ 'agent-rated': 1, 'agent-plain': 1 });
  });

  it('retains only the fields the stats use, not whole archived metadata', async () => {
    archive('agent-rated', { ...userRun('agent-rated', true), summary: 'x'.repeat(4096), metadata: { taskDescription: 'Fix the example bug', taskType: 'user', output: 'y'.repeat(4096), reviewVerdicts: [verdict] } });
    const { byId } = await scanArchivedAgents();
    expect(byId.get('agent-rated')).toEqual({
      date: '2026-10-01',
      verdicts: [verdict],
      userRun: { id: 'agent-rated', completedAt: '2026-10-01T10:00:00Z', succeeded: true },
    });
  });

  it('keeps an unreadable record distinct from an empty archive and retries it', async () => {
    const dir = join(fixture.root, '2026-10-01', 'agent-broken');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metadata.json'), '{not json');
    fixture.index.set('agent-broken', '2026-10-01');

    const [scan, verdicts] = await readArchiveStats();
    expect(scan.unreadable).toBe(1);
    expect(verdicts.unreadableRuns).toBe(1);
    expect(takeReads()).toEqual({ 'agent-broken': 1 });

    expect((await getReviewerVerdictStats()).unreadableRuns).toBe(1);
    expect(takeReads()).toEqual({ 'agent-broken': 1 });
  });
});

describe('archivedRecordInvalidationsSince (#21932)', () => {
  it('returns targeted ids since an epoch and deduplicates repeats', () => {
    const start = archivedRecordCacheEpoch();
    expect(archivedRecordInvalidationsSince(start)).toEqual({ reset: false, ids: [] });

    invalidateArchivedRecord('agent-a');
    invalidateArchivedRecord('agent-b');
    invalidateArchivedRecord('agent-a');
    expect(archivedRecordInvalidationsSince(start)).toEqual({ reset: false, ids: ['agent-a', 'agent-b'] });
    expect(archivedRecordInvalidationsSince(start + 1)).toEqual({ reset: false, ids: ['agent-b', 'agent-a'] });
    expect(archivedRecordInvalidationsSince(archivedRecordCacheEpoch())).toEqual({ reset: false, ids: [] });
  });

  it('signals a full reset on unscoped invalidation or out-of-range epochs', () => {
    const before = archivedRecordCacheEpoch();
    invalidateArchivedRecord('agent-a');
    invalidateArchivedRecord();
    const after = archivedRecordCacheEpoch();

    expect(archivedRecordInvalidationsSince(before)).toEqual({ reset: true, ids: [] });
    expect(archivedRecordInvalidationsSince(before + 1)).toEqual({ reset: true, ids: [] });
    expect(archivedRecordInvalidationsSince(after)).toEqual({ reset: false, ids: [] });
    expect(archivedRecordInvalidationsSince(-1)).toEqual({ reset: true, ids: [] });
    expect(archivedRecordInvalidationsSince(after + 1)).toEqual({ reset: true, ids: [] });
  });

  it('signals a full reset when more than 256 targeted invalidations occur', () => {
    const start = archivedRecordCacheEpoch();
    for (let i = 1; i <= 256; i++) invalidateArchivedRecord(`agent-${i}`);
    const atLimit = archivedRecordInvalidationsSince(start);
    expect(atLimit.reset).toBe(false);
    expect(atLimit.ids).toHaveLength(256);

    // The 257th invalidation evicts epoch start + 1; callers at `start` must reset,
    // while callers at `start + 1` still have complete history.
    invalidateArchivedRecord('agent-257');
    expect(archivedRecordInvalidationsSince(start)).toEqual({ reset: true, ids: [] });
    const afterFirstEviction = archivedRecordInvalidationsSince(start + 1);
    expect(afterFirstEviction.reset).toBe(false);
    expect(afterFirstEviction.ids).toHaveLength(256);
    expect(afterFirstEviction.ids[0]).toBe('agent-2');
    expect(afterFirstEviction.ids.at(-1)).toBe('agent-257');
  });
});
