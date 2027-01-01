import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const userZone = vi.hoisted(() => ({ value: 'UTC' }));
const { usage, addDatedUsageBatch } = vi.hoisted(() => {
  const usage = { grokRepairIds: [], reconciledRuns: {} };
  return {
    usage,
    addDatedUsageBatch: vi.fn(async (rows) => rows),
  };
});

vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('codex-speed-repair-'),
}));
vi.mock('./usage/usage.js', async (importOriginal) => ({
  ...await importOriginal(),
  loadUsage: vi.fn(async () => usage),
  addDatedUsageBatch,
}));
vi.mock('./userTimezone.js', async (importOriginal) => ({ ...(await importOriginal()), getUserTimezone: vi.fn(async () => userZone.value) }));
vi.mock('./codexUsageSources.js', async () => {
  const actual = await vi.importActual('./codexUsageSources.js');
  return { ...actual, readCodexAccountingSources: vi.fn() };
});

const { readCodexAccountingSources, codexSessionClaimKey } = await import('./codexUsageSources.js');
const { applyCodexSpeedRepair } = await import('./codexSpeedRepair.js');

const sessionId = 'hashed-session';
const priorityRollout = [
  { type: 'session_meta', payload: { id: 'raw-session', cwd: '/example/workspace', model: 'gpt-5.3-codex' } },
  { timestamp: '2026-07-01T10:00:00.000Z', payload: { type: 'thread_settings_applied', service_tier: 'priority' } },
  { timestamp: '2026-07-01T10:01:00.000Z', payload: { type: 'token_count', info: { total_token_usage: {
    input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, total_tokens: 1100,
  } } } },
];

function inventory(sessions, issues = {}) {
  return { sessions, coverage: { issues } };
}

afterAll(cleanupTempDataRoots);

beforeEach(() => {
  userZone.value = 'UTC';
  usage.grokRepairIds = [];
  usage.reconciledRuns = {};
  addDatedUsageBatch.mockClear();
  readCodexAccountingSources.mockReset();
  cleanupTempDataRoots();
});

describe('applyCodexSpeedRepair', () => {
  it('adds the covered fast subset a legacy high-water never stored, and not the base tokens', async () => {
    readCodexAccountingSources.mockResolvedValue(inventory([{
      id: sessionId,
      paths: [],
      loadRecords: async () => priorityRollout,
    }]));
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 1000, tokensOut: 100, cacheReadTokens: 0, cacheWriteTokens: 0,
      }]] },
    };
    const result = await applyCodexSpeedRepair();
    expect(result).toMatchObject({ added: 1, sessions: 1, backedUp: true, note: null });
    expect(addDatedUsageBatch).toHaveBeenCalledTimes(1);
    const [addition] = addDatedUsageBatch.mock.calls[0][0];
    expect(addition.repairId).toBe(`codex-speed:v1:${sessionId}:2026-07-01`);
    expect(addition.day).toBe('2026-07-01');
    expect(addition.record).toMatchObject({
      providerId: 'codex', messages: 0, fastTokensIn: 1000, fastTokensOut: 100, source: 'measured', model: 'gpt-5.3-codex',
    });
    expect(addition.record.tokensIn).toBeUndefined();

    usage.grokRepairIds = [addition.repairId];
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 1000, tokensOut: 100, fastTokensIn: 1000, fastTokensOut: 100,
      }]] },
    };
    addDatedUsageBatch.mockClear();
    const again = await applyCodexSpeedRepair();
    expect(again).toMatchObject({ added: 0, sessions: 0, backedUp: false });
    expect(addDatedUsageBatch).not.toHaveBeenCalled();
  });

  it('dates a covered premium on each snapshot day', async () => {
    const rollout = [
      { type: 'session_meta', payload: { id: 'raw-session', cwd: '/example/workspace', model: 'gpt-5.3-codex' } },
      { timestamp: '2026-07-01T23:00:00.000Z', payload: { type: 'thread_settings_applied', service_tier: 'priority' } },
      { timestamp: '2026-07-01T23:30:00.000Z', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110,
      } } } },
      { timestamp: '2026-07-02T01:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: 300, cached_input_tokens: 0, output_tokens: 40, total_tokens: 340,
      } } } },
    ];
    readCodexAccountingSources.mockResolvedValue(inventory([{
      id: sessionId, paths: [], loadRecords: async () => rollout,
    }]));
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 300, tokensOut: 40, cacheReadTokens: 0, cacheWriteTokens: 0,
      }]] },
    };
    const result = await applyCodexSpeedRepair();
    expect(result).toMatchObject({ added: 2, sessions: 1, backedUp: true });
    const rows = addDatedUsageBatch.mock.calls[0][0];
    expect(rows.map((row) => [row.day, row.repairId, row.record.fastTokensIn, row.record.fastTokensOut])).toEqual([
      ['2026-07-01', `codex-speed:v1:${sessionId}:2026-07-01`, 100, 10],
      ['2026-07-02', `codex-speed:v1:${sessionId}:2026-07-02`, 200, 30],
    ]);
  });

  it('files each part of a UTC day under its local day, and never repairs that day again in another timezone', async () => {
    const count = (timestamp, input) => ({ timestamp, payload: { type: 'token_count', info: { total_token_usage: {
      input_tokens: input, cached_input_tokens: 0, output_tokens: 0, total_tokens: input,
    } } } });
    readCodexAccountingSources.mockResolvedValue(inventory([{ id: sessionId, paths: [], loadRecords: async () => [
      { type: 'session_meta', payload: { id: 'raw-session', cwd: '/example/workspace', model: 'gpt-5.3-codex' } },
      { timestamp: '2026-07-02T01:00:00.000Z', payload: { type: 'thread_settings_applied', service_tier: 'priority' } },
      count('2026-07-02T02:00:00.000Z', 100), count('2026-07-02T20:00:00.000Z', 300),
    ] }]));
    usage.reconciledRuns = { run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
      messages: 1, tokensIn: 300, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    }]] } };
    userZone.value = 'America/Los_Angeles';
    expect(await applyCodexSpeedRepair()).toMatchObject({ added: 2, sessions: 1 });
    const rows = addDatedUsageBatch.mock.calls[0][0];
    expect(rows.map((row) => [row.day, row.record.fastTokensIn])).toEqual([['2026-07-01', 100], ['2026-07-02', 200]]);
    expect(new Set(rows.map((row) => row.repairId)).size).toBe(2);

    usage.grokRepairIds = rows.map((row) => row.repairId);
    for (const zone of ['America/Los_Angeles', 'UTC', 'Australia/Sydney']) {
      userZone.value = zone;
      expect(await applyCodexSpeedRepair()).toMatchObject({ added: 0 });
    }
    // An id from before days were split by timezone covers the whole UTC day.
    usage.grokRepairIds = [`codex-speed:v1:${sessionId}:2026-07-02`];
    userZone.value = 'America/Los_Angeles';
    expect(await applyCodexSpeedRepair()).toMatchObject({ added: 0 });
  });

  it('does not bill fast usage a reconcile already stored on the high-water', async () => {
    const rollout = [
      { type: 'session_meta', payload: { id: 'raw-session', cwd: '/example/workspace', model: 'gpt-5.3-codex' } },
      { timestamp: '2026-07-01T23:00:00.000Z', payload: { type: 'thread_settings_applied', service_tier: 'priority' } },
      { timestamp: '2026-07-01T23:30:00.000Z', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, total_tokens: 110,
      } } } },
      { timestamp: '2026-07-02T01:00:00.000Z', payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: 300, cached_input_tokens: 0, output_tokens: 40, total_tokens: 340,
      } } } },
    ];
    readCodexAccountingSources.mockResolvedValue(inventory([{
      id: sessionId, paths: [], loadRecords: async () => rollout,
    }]));
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 300, tokensOut: 40, cacheReadTokens: 0, cacheWriteTokens: 0,
        fastTokensIn: 200, fastTokensOut: 30,
      }]] },
    };
    const partial = await applyCodexSpeedRepair();
    expect(partial).toMatchObject({ added: 1, sessions: 1 });
    expect(addDatedUsageBatch.mock.calls[0][0].map((row) => [row.day, row.record.fastTokensIn, row.record.fastTokensOut])).toEqual([
      ['2026-07-01', 100, 10],
    ]);

    usage.grokRepairIds = [];
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 300, tokensOut: 40, cacheReadTokens: 0, cacheWriteTokens: 0,
        fastTokensIn: 300, fastTokensOut: 40,
      }]] },
    };
    addDatedUsageBatch.mockClear();
    const paid = await applyCodexSpeedRepair();
    expect(paid).toMatchObject({ added: 0, sessions: 0, backedUp: false });
    expect(addDatedUsageBatch).not.toHaveBeenCalled();
  });

  it('skips a session whose base tokens are not in the ledger', async () => {
    readCodexAccountingSources.mockResolvedValue(inventory([{
      id: sessionId, paths: [], loadRecords: async () => priorityRollout,
    }]));
    const result = await applyCodexSpeedRepair();
    expect(result).toMatchObject({ added: 0, sessions: 0, backedUp: false, backupDir: null });
    expect(addDatedUsageBatch).not.toHaveBeenCalled();
  });

  it('notes a partial archive without marking unread sessions done', async () => {
    readCodexAccountingSources.mockResolvedValue(inventory([], { indexing_pending: 1 }));
    const result = await applyCodexSpeedRepair();
    expect(result).toMatchObject({ added: 0, backedUp: false });
    expect(result.note).toMatch(/part of the session archive/);
    expect(readCodexAccountingSources).toHaveBeenCalledTimes(20);
    expect(addDatedUsageBatch).not.toHaveBeenCalled();
  });

  it('prefers an enabled CLI provider over a TUI', async () => {
    readCodexAccountingSources.mockResolvedValue(inventory([{
      id: sessionId, paths: [], loadRecords: async () => priorityRollout,
    }]));
    usage.reconciledRuns = {
      run: { codexHighWater: [[codexSessionClaimKey(sessionId), {
        messages: 1, tokensIn: 1000, tokensOut: 100, cacheReadTokens: 0, cacheWriteTokens: 0,
      }]] },
    };
    await applyCodexSpeedRepair({
      providers: [
        { id: 'codex-tui', type: 'tui', command: 'codex', enabled: true },
        { id: 'codex-cli', type: 'cli', command: 'codex', enabled: true },
      ],
    });
    expect(addDatedUsageBatch.mock.calls[0][0][0].record.providerId).toBe('codex-cli');
  });
});
