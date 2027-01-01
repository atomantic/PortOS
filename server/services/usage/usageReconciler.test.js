import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { lstat, mkdtemp, mkdir, utimes, writeFile, rm } from 'node:fs/promises';
import { constants as zstdConstants, createZstdDecompress, zstdCompressSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup: cleanupDataRoot } = mockPathsDataRoot({ prefix: 'portos-usage-reconciler-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
const archiveStats = vi.hoisted(() => ({ path: null, timestamp: 0, opens: 0 }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original();
  const withFixtureTimestamps = (stat) => Object.assign(stat, { mtimeMs: archiveStats.timestamp, ctimeMs: archiveStats.timestamp });
  return {
    ...fs,
    lstat: async (path, ...args) => {
      const stat = await fs.lstat(path, ...args);
      return path === archiveStats.path ? withFixtureTimestamps(stat) : stat;
    },
    open: async (path, ...args) => {
      const handle = await fs.open(path, ...args);
      if (path === archiveStats.path) {
        archiveStats.opens++;
        const stat = handle.stat.bind(handle);
        handle.stat = async (...args) => withFixtureTimestamps(await stat(...args));
      }
      return handle;
    },
  };
});
const inventoryStore = vi.hoisted(() => ({ reads: [] }));
vi.mock('../codexInventoryCache.js', async (original) => {
  const actual = await original();
  return { ...actual, readInventorySource: (...args) => {
    const planned = inventoryStore.reads.shift();
    return planned === undefined ? actual.readInventorySource(...args) : planned;
  } };
});
afterAll(cleanupDataRoot);

vi.mock('./usage.js', () => ({
  addDatedUsageBatch: vi.fn(async rows => rows),
  backupUsageRepairLedger: vi.fn(),
  loadUsage: vi.fn(),
  getRecentCodexUsageClaims: vi.fn().mockResolvedValue([]),
  markUsageRunReconciled: vi.fn().mockResolvedValue(undefined),
  recordRunUsage: vi.fn().mockResolvedValue(undefined)
}));

const { addDatedUsageBatch, loadUsage, getRecentCodexUsageClaims, markUsageRunReconciled, recordRunUsage } = await import('./usage.js');
const {
  transcriptFamily,
  isOpencodeRun,
  readMeasuredUsage,
  recordsFromMeasured,
  reconcileRunUsage,
  recordCompletedRunUsage,
  resolveFamilyProvider,
  snapshotUsageClaims,
  CLAIM_RETENTION_MS,
  __resetUsageClaims
} = await import('./usageReconciler.js');

// Fake HOME per test so the parsers read fixtures, never the developer's real
// ~/.claude or ~/.codex (which hold private session data — see AGENTS.md).
let home;
const WORKSPACE = '/work/example-repo';
// claudeProjectSlug(WORKSPACE) — the CLI names its project dir after the cwd.
const PROJECT_SLUG = '-work-example-repo';

const claudeAssistant = ({ id, timestamp, input = 10, cacheWrite = 100, cacheRead = 1000, output = 50, model = 'claude-opus-5' }) =>
  JSON.stringify({
    type: 'assistant',
    uuid: `uuid-${id}`,
    sessionId: 'sess-1',
    cwd: WORKSPACE,
    timestamp,
    message: {
      id,
      model,
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: cacheWrite,
        cache_read_input_tokens: cacheRead,
        output_tokens: output
      }
    }
  });

const writeClaudeSession = async (file, lines, slug = PROJECT_SLUG) => {
  const dir = join(home, '.claude', 'projects', slug);
  await mkdir(dir, { recursive: true });
  await mkdir(dirname(join(dir, file)), { recursive: true });
  await writeFile(join(dir, file), lines.join('\n'));
};

const codexRollout = ({ cwd = WORKSPACE, timestamp, input, cached, output }) => [
  JSON.stringify({
    timestamp,
    type: 'session_meta',
    payload: { id: 'rollout-1', cwd, cli_version: '0.0.0', model: 'gpt-5.3-codex' }
  }),
  JSON.stringify({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
          total_tokens: input + output
        }
      }
    }
  })
].join('\n');

const writeCodexRollout = async (dateParts, file, text) => {
  const dir = join(home, '.codex', 'sessions', ...dateParts);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), text);
};

const KIMI_MODEL = 'kimi-for-coding';

const kimiUsageRecordLine = ({ agentId = 'main', model = KIMI_MODEL, timeMs, inputOther = 200, output = 40, inputCacheRead = 0, inputCacheCreation = 0 }) => JSON.stringify({
  type: 'usage.record',
  agentId,
  model,
  usage: { inputOther, output, inputCacheRead, inputCacheCreation },
  usageScope: 'turn',
  time: timeMs
});

/**
 * `~/.kimi-code/session_index.jsonl` (global) plus one session directory with
 * an `agents/<agentId>/wire.jsonl` per entry in `agents`.
 */
const writeKimiSession = async ({ sessionId = 'session-aaaa', cwd = WORKSPACE, agents = { main: [] } }) => {
  const sessionDir = join(home, '.kimi-code', 'sessions', 'wd_example_aaaa111111', `session_${sessionId}`);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    join(home, '.kimi-code', 'session_index.jsonl'),
    `${JSON.stringify({ sessionId, sessionDir, workDir: cwd })}\n`,
    { flag: 'a' }
  );
  for (const [agentId, lines] of Object.entries(agents)) {
    const agentDir = join(sessionDir, 'agents', agentId);
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'wire.jsonl'), lines.join('\n'));
  }
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'portos-usage-'));
  vi.clearAllMocks();
  // The claim ledger is module-level, so a stale claim from a prior test would
  // make a later read skip messages it should count.
  __resetUsageClaims();
});

afterEach(async () => {
  archiveStats.path = null;
  await rm(home, { recursive: true, force: true });
});

describe('transcriptFamily', () => {
  it('maps every claude-flavored provider id to the claude family', () => {
    for (const providerId of ['claude-code', 'claude-code-tui', 'claude-code-tui-bedrock']) {
      expect(transcriptFamily({ providerId })).toBe('claude');
    }
  });

  it('maps codex provider ids to the codex family', () => {
    expect(transcriptFamily({ providerId: 'codex' })).toBe('codex');
    expect(transcriptFamily({ providerId: 'codex-tui' })).toBe('codex');
  });

  it('resolves from the launch command when the id is uninformative', () => {
    expect(transcriptFamily({ providerId: 'custom', command: '/usr/local/bin/claude' })).toBe('claude');
  });

  it('maps grok and antigravity provider ids to their own families', () => {
    expect(transcriptFamily({ providerId: 'grok-cli' })).toBe('grok');
    expect(transcriptFamily({ providerId: 'grok-tui' })).toBe('grok');
    expect(transcriptFamily({ providerId: 'antigravity-cli' })).toBe('agy');
    expect(transcriptFamily({ providerId: 'custom', command: '/usr/local/bin/agy' })).toBe('agy');
  });

  it('maps kimi provider ids to the kimi family', () => {
    expect(transcriptFamily({ providerId: 'kimi-cli' })).toBe('kimi');
    expect(transcriptFamily({ providerId: 'custom', command: '/usr/local/bin/kimi' })).toBe('kimi');
  });

  it('returns null for providers that write no transcript', () => {
    // `legacy` would match the `agy` binary name without word boundaries.
    // `cursor` writes no transcript at all (confirmed absent, #6045).
    for (const providerId of ['ollama', 'lmstudio', 'cursor', 'legacy', '', null]) {
      expect(transcriptFamily({ providerId })).toBeNull();
    }
  });

  it('returns null for opencode providers — their stream is reconciled separately, not via a transcript store', () => {
    for (const run of [
      { providerId: 'opencode-zen-cli' },
      { providerId: 'opencode-zen-tui' },
      { providerId: 'custom', command: '/usr/local/bin/opencode' }
    ]) {
      expect(transcriptFamily(run)).toBeNull();
      expect(isOpencodeRun(run)).toBe(true);
    }
    expect(isOpencodeRun({ providerId: 'claude-code' })).toBe(false);
    expect(isOpencodeRun({})).toBe(false);
  });
});

describe('readMeasuredUsage', () => {
  it('sums every session in the run window from the cwd-slug project directory', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeClaudeSession('b.jsonl', [
      claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', output: 25, cacheRead: 500 })
    ]);

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'claude',
      home
    });

    expect(result).toMatchObject({
      source: 'measured',
      sessions: 2,
      tokensOut: 75,
      cacheReadTokens: 1500,
      cacheWriteTokens: 200,
      model: 'claude-opus-5'
    });
  });

  it('bills subagent sidechain transcripts nested under the session directory', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'parent', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeClaudeSession('sess-1/subagents/agent-1.jsonl', [
      claudeAssistant({ id: 'child', timestamp: '2026-07-01T10:06:00.000Z', output: 400 })
    ]);

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'claude',
      home
    });

    expect(result).toMatchObject({ sessions: 2, tokensOut: 450 });
  });

  it('excludes sessions outside the run window', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'yesterday', timestamp: '2026-06-30T10:00:00.000Z' }),
      claudeAssistant({ id: 'inRun', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'claude',
      home
    });

    expect(result.messages).toBe(1);
    expect(result.tokensOut).toBe(50);
  });

  it('returns null when another repo owns the only sessions', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ], '-work-some-other-repo');

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'claude',
      home
    });
    expect(result).toBeNull();
  });

  it('returns null when the home directory has no transcripts at all', async () => {
    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'claude',
      home
    });
    expect(result).toBeNull();
  });

  it('matches a codex rollout by its session_meta cwd', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', codexRollout({
      timestamp: '2026-07-01T10:05:00.000Z', input: 3000, cached: 2400, output: 250
    }));

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'codex',
      home
    });

    expect(result).toMatchObject({ sessions: 1, tokensIn: 600, cacheReadTokens: 2400, tokensOut: 250 });
  });

  it('falls back to Codex for an unknown family that names an Object property', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', codexRollout({
      timestamp: '2026-07-01T10:05:00.000Z', input: 3000, cached: 2400, output: 250
    }));

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'constructor',
      home
    });

    expect(result).toMatchObject({
      family: 'constructor', source: 'measured', sessions: 1,
      tokensIn: 600, cacheReadTokens: 2400, tokensOut: 250
    });
  });

  it('skips a codex rollout from a different cwd', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', codexRollout({
      cwd: '/work/other', timestamp: '2026-07-01T10:05:00.000Z', input: 3000, cached: 2400, output: 250
    }));

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'codex',
      home
    });
    expect(result).toBeNull();
  });

  it('accepts a CLI invoked in a subdirectory of the workspace', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', codexRollout({
      cwd: `${WORKSPACE}/server`, timestamp: '2026-07-01T10:05:00.000Z', input: 1000, cached: 0, output: 40
    }));

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'codex',
      home
    });
    expect(result?.tokensOut).toBe(40);
  });

  it('finds a kimi session by session_index.jsonl and sums its usage.record lines', async () => {
    const timeMs = Date.parse('2026-07-01T10:05:00.000Z');
    await writeKimiSession({
      agents: { main: [kimiUsageRecordLine({ timeMs, inputOther: 200, output: 40, inputCacheRead: 50 })] }
    });

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'kimi',
      home
    });

    expect(result).toMatchObject({
      source: 'measured',
      sessions: 1,
      tokensIn: 200,
      tokensOut: 40,
      cacheReadTokens: 50,
      model: KIMI_MODEL
    });
  });

  it('sums a subagent wire.jsonl separately from the main agent', async () => {
    const timeMs = Date.parse('2026-07-01T10:05:00.000Z');
    await writeKimiSession({
      agents: {
        main: [kimiUsageRecordLine({ agentId: 'main', timeMs, output: 40 })],
        'subagent-1': [kimiUsageRecordLine({ agentId: 'subagent-1', timeMs, output: 15 })]
      }
    });

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'kimi',
      home
    });
    expect(result?.tokensOut).toBe(55);
    expect(result?.sessions).toBe(2);
  });

  it('ignores a kimi session from a different workDir', async () => {
    const timeMs = Date.parse('2026-07-01T10:05:00.000Z');
    await writeKimiSession({
      cwd: '/work/other-repo',
      agents: { main: [kimiUsageRecordLine({ timeMs })] }
    });

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'kimi',
      home
    });
    expect(result).toBeNull();
  });

  it('bills nothing for a kimi session interrupted before any call completed', async () => {
    // A session that failed/aborted before streaming a response (e.g. a quota
    // error) writes no `usage.record` line at all — correctly zero, since
    // nothing was actually billed by the provider.
    await writeKimiSession({
      agents: { main: [JSON.stringify({ type: 'turn.ended', agentId: 'main', reason: 'failed', time: Date.parse('2026-07-01T10:05:00.000Z') })] }
    });

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z',
      family: 'kimi',
      home
    });
    expect(result).toBeNull();
  });
});

describe('reconcileRunUsage', () => {
  const run = {
    providerId: 'claude-code-tui',
    model: 'claude-opus-5',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };

  it('returns measured counts that match the transcript sums EXACTLY', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', input: 10, cacheWrite: 100, cacheRead: 1000, output: 50 }),
      claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', input: 5, cacheWrite: 20, cacheRead: 500, output: 25 })
    ]);

    // The estimate is deliberately nothing like the truth — a measured result
    // must not blend it in.
    const result = await reconcileRunUsage(run, { tokensIn: 30, tokensOut: 9999 }, { home });

    // One model in the transcript → one record, carrying PortOS's model id.
    // `role` marks it as the run's OWN provider rather than a nested CLI's.
    expect(result).toEqual([{
      providerId: 'claude-code-tui',
      role: 'parent',
      model: 'claude-opus-5',
      messages: 2,
      tokensIn: 15,
      tokensOut: 75,
      cacheReadTokens: 1500,
      cacheWriteTokens: 120,
      source: 'measured'
    }]);
  });

  // A session that switched models must be split, or the whole run prices at
  // whichever model happened to run most — e.g. Haiku tokens billed at Opus.
  it('splits a model switch into one record per model', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'claude-opus-5', output: 50, cacheRead: 1000, cacheWrite: 100, input: 10 }),
      claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', model: 'claude-haiku-4-5', output: 25, cacheRead: 500, cacheWrite: 20, input: 5 })
    ]);

    const result = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);

    const byModel = Object.fromEntries(result.map((r) => [r.model, r]));
    expect(byModel['claude-opus-5']).toMatchObject({ tokensOut: 50, cacheReadTokens: 1000, cacheWriteTokens: 100, source: 'measured' });
    expect(byModel['claude-haiku-4-5']).toMatchObject({ tokensOut: 25, cacheReadTokens: 500, cacheWriteTokens: 20, source: 'measured' });
    // With >1 model the transcript's own ids win — PortOS recorded only the
    // launch-time model, which would misattribute the other one's tokens.
    expect(byModel['claude-haiku-4-5'].model).toBe('claude-haiku-4-5');
    // Split records must still sum to the session totals — no tokens lost.
    expect(result.reduce((s, r) => s + r.tokensOut, 0)).toBe(75);
    expect(result.reduce((s, r) => s + r.cacheReadTokens, 0)).toBe(1500);
  });

  it('falls back to the estimate when no transcript matches', async () => {
    const result = await reconcileRunUsage(run, { tokensIn: 30, tokensOut: 400 }, { home });
    expect(result).toMatchObject({
      tokensIn: 30,
      tokensOut: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      source: 'estimate'
    });
  });

  it('falls back to the estimate for a provider that writes no transcript', async () => {
    const result = await reconcileRunUsage(
      { ...run, providerId: 'ollama', model: 'llama3' },
      { tokensIn: 12, tokensOut: 340 },
      { home }
    );
    expect(result).toMatchObject({ providerId: 'ollama', tokensOut: 340, source: 'estimate' });
  });

  it('bills the counts the provider reported on the run record instead of the estimate', async () => {
    const result = await reconcileRunUsage(
      {
        ...run, providerId: 'ollama', model: 'llama3',
        reportedUsage: { tokensIn: 26, tokensOut: 103, cacheReadTokens: 6, cacheWriteTokens: 0, longTokensIn: 26, source: 'measured' },
      },
      { tokensIn: 12, tokensOut: 340 },
      { home }
    );
    expect(result).toMatchObject({
      providerId: 'ollama', role: 'parent', messages: 1,
      tokensIn: 26, tokensOut: 103, cacheReadTokens: 6, cacheWriteTokens: 0, longTokensIn: 26, source: 'measured'
    });
  });

  it.each([
    ['with provider-reported counts', { reportedUsage: { tokensIn: 7, tokensOut: 3 } }, { tokensIn: 7, tokensOut: 3, cacheReadTokens: 0, source: 'measured' }],
    ['with no counts from the provider', {}, { tokensIn: 1, tokensOut: 1, cacheReadTokens: 0, source: 'estimate' }],
  ])('reads no CLI transcript for a self-contained run %s', async (_label, stamp, billed) => {
    // An API record whose id names a CLI family, with a CLI provider of another
    // family configured: the sessions in this workspace and window belong to
    // some other run and must stay unclaimed, counts or no counts.
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', input: 10, cacheWrite: 100, cacheRead: 1000, output: 50 })
    ]);
    const providers = [{ id: 'claude-code', type: 'cli', enabled: true, command: 'claude' }];
    const selfContained = { ...run, selfContainedUsage: true, ...stamp };
    const asOwnFamily = await reconcileRunUsage(selfContained, { tokensIn: 1, tokensOut: 1 }, { home, providers });
    expect(asOwnFamily).toMatchObject(billed);
    const asSibling = await reconcileRunUsage({ ...selfContained, providerId: 'example-api' }, { tokensIn: 1, tokensOut: 1 }, { home, providers });
    expect(asSibling).toMatchObject({ ...billed, providerId: 'example-api', role: 'parent' });
    // The session is still there for the run it does belong to.
    const owner = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(owner).toEqual([expect.objectContaining({ tokensOut: 50, cacheReadTokens: 1000 })]);
  });

  it('ignores a malformed reported-usage stamp and keeps the estimate', async () => {
    const result = await reconcileRunUsage(
      { ...run, providerId: 'ollama', reportedUsage: { tokensIn: 'many', tokensOut: -4, cacheReadTokens: Number.NaN } },
      { tokensIn: 12, tokensOut: 340 },
      { home }
    );
    expect(result).toMatchObject({ tokensIn: 12, tokensOut: 340, source: 'estimate' });
  });

  it('clamps a negative estimate to zero', async () => {
    const result = await reconcileRunUsage(run, { tokensIn: -5, tokensOut: -1 }, { home });
    expect(result).toMatchObject({ tokensIn: 0, tokensOut: 0 });
  });

  it('keeps PortOS\'s recorded model id over the transcript\'s', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'claude-opus-5' })
    ]);
    // A Bedrock-prefixed id is what the pricing table needs to resolve.
    const bedrock = { ...run, model: 'global.anthropic.claude-opus-5[1m]' };
    const result = await reconcileRunUsage(bedrock, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(result).toHaveLength(1);
    expect(result[0].model).toBe('global.anthropic.claude-opus-5[1m]');
    expect(result[0].source).toBe('measured');
  });
});

describe('recordCompletedRunUsage', () => {
  it('restores the exact observed Codex boundary after restart, not growth before commit', async () => {
    const first = {
      providerId: 'codex-tui', model: 'gpt-5.3-codex', workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z'
    };
    const next = { ...first, startTime: '2026-07-01T10:10:20.000Z', endTime: '2026-07-01T10:10:50.000Z' };
    const old = codexRollout({ timestamp: '2026-07-01T10:09:50.000Z', input: 10000, cached: 9000, output: 100 });
    await writeCodexRollout(['2026', '07', '01'], 'rollout-example.jsonl', old);
    await recordCompletedRunUsage(first, '', { home, providers: [] });
    const claims = recordRunUsage.mock.calls.at(-1)[1].codexHighWater;
    expect(claims).toHaveLength(1);
    expect(claims[0][1]).toMatchObject({ tokensOut: 100 });
    __resetUsageClaims();
    getRecentCodexUsageClaims.mockResolvedValueOnce(claims);
    await recordCompletedRunUsage(next, '', { home, providers: [] });
    expect(recordRunUsage.mock.calls.at(-1)[0]).toMatchObject({ tokensIn: 0, tokensOut: 0 });

    // New growth may arrive while the first completion scans siblings/saves,
    // BEFORE its ledger timestamp. Its exact saved counters must not grow too.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-example.jsonl', old + '\n' + codexRollout({
      timestamp: '2026-07-01T10:10:03.000Z', input: 12000, cached: 10500, output: 150
    }));
    await readMeasuredUsage({ ...next, family: 'codex', home });
    expect(claims[0][1].tokensOut).toBe(100);
    __resetUsageClaims();
    getRecentCodexUsageClaims.mockResolvedValueOnce(claims);
    await recordCompletedRunUsage(next, '', { home, providers: [] });
    expect(recordRunUsage.mock.calls.at(-1)[0]).toEqual([expect.objectContaining({
      model: 'gpt-5.3-codex', tokensIn: 500, cacheReadTokens: 1500, tokensOut: 50, source: 'measured'
    })]);
  });

  it('bills a self-contained run once, without scanning for nested sessions or queueing behind its workspace', async () => {
    // A CLI session sits in this workspace and window, and a CLI provider of its
    // family is configured: a run that could have launched it would bill it as
    // a sibling. One HTTP request cannot have.
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', input: 10, cacheWrite: 100, cacheRead: 1000, output: 50 })
    ]);
    const run = {
      id: 'run-self-reported', providerId: 'example-api', model: 'example-model', workspacePath: WORKSPACE, promptLength: 400,
      startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z',
      selfContainedUsage: true,
      reportedUsage: { tokensIn: 34, tokensOut: 9, cacheReadTokens: 6, cacheWriteTokens: 0, source: 'measured' }
    };
    recordRunUsage.mockClear();
    getRecentCodexUsageClaims.mockClear();
    // An earlier completion in the same workspace that never finishes its own
    // accounting must not hold this one up.
    let releaseEarlier;
    recordRunUsage.mockImplementationOnce(() => new Promise((resolve) => { releaseEarlier = resolve; }));
    const earlier = recordCompletedRunUsage({ ...run, id: 'run-earlier', providerId: 'ollama', selfContainedUsage: false, reportedUsage: undefined }, 'x', { home, providers: [] });
    await vi.waitFor(() => expect(releaseEarlier).toBeTypeOf('function'));

    await recordCompletedRunUsage(run, 'an answer', { home, providers: [{ id: 'claude-code', type: 'cli', enabled: true, command: 'claude' }] });

    expect(recordRunUsage).toHaveBeenCalledTimes(2);
    expect(recordRunUsage.mock.calls[1]).toEqual([
      expect.objectContaining({ providerId: 'example-api', role: 'parent', messages: 1, tokensIn: 34, tokensOut: 9, cacheReadTokens: 6, source: 'measured' }),
      { reconciledRunId: 'run-self-reported', siblings: true, codexHighWater: [] },
    ]);
    releaseEarlier();
    await earlier;
    expect(getRecentCodexUsageClaims).toHaveBeenCalledTimes(1);
  });

  it('does not claim a transcript that was unavailable to an estimate-only completion', async () => {
    const run = {
      providerId: 'codex-tui', workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z'
    };
    await recordCompletedRunUsage(run, '', { home, providers: [] });
    expect(recordRunUsage.mock.calls.at(-1)[1].codexHighWater).toEqual([]);
    __resetUsageClaims();
    await writeCodexRollout(['2026', '07', '01'], 'rollout-recovered.jsonl', codexRollout({
      timestamp: '2026-07-01T10:09:50.000Z', input: 100, cached: 20, output: 10
    }));
    await recordCompletedRunUsage({ ...run, startTime: '2026-07-01T10:10:20.000Z', endTime: '2026-07-01T10:11:00.000Z' }, '', { home, providers: [] });
    expect(recordRunUsage.mock.calls.at(-1)[0]).toEqual([expect.objectContaining({ source: 'measured', tokensOut: 10 })]);
  });

  it('persists measured counts for a run with a transcript', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);

    await recordCompletedRunUsage({
      providerId: 'claude-code',
      model: 'claude-opus-5',
      workspacePath: WORKSPACE,
      promptLength: 80,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    }, 'some captured output', { home });

    expect(recordRunUsage).toHaveBeenCalledTimes(1);
    // One model → an array of one (recordRunUsage accepts either shape).
    expect(recordRunUsage.mock.calls[0][0]).toEqual([
      expect.objectContaining({ source: 'measured', tokensOut: 50, cacheReadTokens: 1000 })
    ]);
  });

  it('durably marks a completed run so a later backfill skips it', async () => {
    const run = {
      providerId: 'ollama',
      model: 'llama3',
      workspacePath: WORKSPACE,
      promptLength: 40,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    };
    await recordCompletedRunUsage({ ...run, id: 'run-example-live' }, 'captured output', { home, providers: [] });
    // With a provider list the nested-session pass ran too, so a backfill must
    // not bill those sessions a second time.
    await recordCompletedRunUsage({ ...run, id: 'run-example-scanned' }, 'captured output', {
      home,
      providers: [{ id: 'grok-cli', type: 'cli', command: 'grok', enabled: true }]
    });

    // The marker travels with the counts, so both commit in one usage.json write.
    expect(recordRunUsage).toHaveBeenCalledWith(expect.anything(), { reconciledRunId: 'run-example-live', siblings: false, codexHighWater: [] });
    expect(recordRunUsage).toHaveBeenCalledWith(expect.anything(), { reconciledRunId: 'run-example-scanned', siblings: true, codexHighWater: [] });
    expect(markUsageRunReconciled).not.toHaveBeenCalled();
  });

  it('records the estimate when no transcript exists rather than recording nothing', async () => {
    await recordCompletedRunUsage({
      providerId: 'ollama',
      model: 'llama3',
      workspacePath: WORKSPACE,
      promptLength: 400,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    }, 'x'.repeat(4000));

    expect(recordRunUsage).toHaveBeenCalledTimes(1);
    const record = recordRunUsage.mock.calls[0][0];
    expect(record.source).toBe('estimate');
    expect(record.tokensOut).toBeGreaterThan(0);
    expect(record.tokensIn).toBeGreaterThan(0);
  });

  it('does not reject when the synchronous estimate prefix throws (#12978)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // A getter that throws stands in for any malformed metadata the prefix touches.
      const metadata = { providerId: 'claude-code', get promptLength() { throw new Error('bad metadata'); } };
      await expect(recordCompletedRunUsage(metadata, 'out')).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Failed to record usage: bad metadata'));
    } finally {
      error.mockRestore();
    }
  });

  it('skips a run with no providerId instead of creating an unknown bucket', async () => {
    await recordCompletedRunUsage({ workspacePath: WORKSPACE, promptLength: 10 }, 'out');
    expect(recordRunUsage).not.toHaveBeenCalled();
  });

  it('swallows a persistence failure so usage accounting never fails the run', async () => {
    recordRunUsage.mockRejectedValueOnce(new Error('disk full'));
    await expect(recordCompletedRunUsage({
      providerId: 'claude-code',
      model: 'claude-opus-5',
      workspacePath: WORKSPACE,
      promptLength: 10,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    }, 'out')).resolves.toBeUndefined();
  });

  // OpenCode writes no transcript store, so its output tokens come from the
  // run's own captured event stream (#7408). Input stays a chars estimate, so
  // a stream-upgraded run is `mixed`.
  it('bills measured stream output tokens for an opencode run', async () => {
    const stream = [
      JSON.stringify({ type: 'text', part: { type: 'text', text: 'done', tokens: { output: 42 } } }),
      JSON.stringify({ type: 'text', part: { type: 'text', text: 'more', tokens: { output: 8 } } })
    ].join('\n');
    await recordCompletedRunUsage({
      providerId: 'opencode-zen-cli',
      model: 'opencode/big-pickle',
      workspacePath: WORKSPACE,
      promptLength: 400,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    }, stream, { home, providers: [] });

    expect(recordRunUsage).toHaveBeenCalledTimes(1);
    const record = recordRunUsage.mock.calls[0][0];
    expect(record).toMatchObject({ source: 'mixed', tokensOut: 50 });
    expect(record.tokensIn).toBeGreaterThan(0);
    // Only the input is estimated; the stream measured the output.
    expect(record.estimated).toEqual({ tokensIn: record.tokensIn });
  });

  it('falls back to the chars estimate when an opencode stream carries no usage frames', async () => {
    await recordCompletedRunUsage({
      providerId: 'opencode-zen-cli',
      model: 'opencode/big-pickle',
      workspacePath: WORKSPACE,
      promptLength: 400,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    }, 'plain stdout with no event envelope', { home, providers: [] });

    expect(recordRunUsage).toHaveBeenCalledTimes(1);
    const record = recordRunUsage.mock.calls[0][0];
    expect(record.source).toBe('estimate');
    expect(record.tokensOut).toBeGreaterThan(0);
  });

  it('honors an explicit estimate source on the parent fallback record', async () => {
    const run = {
      providerId: 'opencode-zen-cli',
      model: 'opencode/big-pickle',
      workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00.000Z',
      endTime: '2026-07-01T10:10:00.000Z'
    };
    const record = await reconcileRunUsage(run, { tokensIn: 5, tokensOut: 7 }, { home, estimateSource: 'mixed' });
    expect(record.source).toBe('mixed');
    const fallback = await reconcileRunUsage(run, { tokensIn: 5, tokensOut: 7 }, { home });
    expect(fallback.source).toBe('estimate');
  });
});



describe('overlapping runs must not double-bill one transcript', () => {
  // PortOS runs are NOT serialized per cwd (the runner allows several
  // concurrent), and WINDOW_SLACK_MS widens each window by a minute — measured
  // against real run history, 39 same-cwd run pairs genuinely overlap and 144 do
  // once slack is applied. Without a claim, each overlapping run folds the whole
  // overlap and the reported cost doubles.
  const runA = {
    providerId: 'claude-code-tui',
    model: 'claude-opus-5',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };
  const runB = { ...runA, startTime: '2026-07-01T10:02:00.000Z', endTime: '2026-07-01T10:12:00.000Z' };

  it('bills each message exactly once across two overlapping runs', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', output: 50, cacheRead: 1000, cacheWrite: 100, input: 10 }),
      claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', output: 25, cacheRead: 500, cacheWrite: 20, input: 5 })
    ]);

    const first = await readMeasuredUsage({ ...runA, family: 'claude', home });
    const second = await readMeasuredUsage({ ...runB, family: 'claude', home });

    // The first run takes both messages; the second finds them already claimed
    // and reports nothing rather than re-billing them.
    expect(first.tokensOut).toBe(75);
    expect(first.cacheReadTokens).toBe(1500);
    expect(second).toBeNull();

    // The union across both runs equals the transcript, not double it.
    const billedOut = (first?.tokensOut || 0) + (second?.tokensOut || 0);
    expect(billedOut).toBe(75);
  });

  it('lets a second run claim only the messages the first did not', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'early', timestamp: '2026-07-01T10:05:00.000Z', output: 50, cacheRead: 0, cacheWrite: 0, input: 0 }),
      claudeAssistant({ id: 'late', timestamp: '2026-07-01T10:11:00.000Z', output: 25, cacheRead: 0, cacheWrite: 0, input: 0 })
    ]);

    // runA's window ends at 10:10 (+60s slack → 10:11), so it takes both.
    // Narrow runA so only `early` is in range, leaving `late` for runB.
    const narrowA = { ...runA, endTime: '2026-07-01T10:06:00.000Z' };
    const first = await readMeasuredUsage({ ...narrowA, family: 'claude', home });
    const second = await readMeasuredUsage({ ...runB, family: 'claude', home });

    expect(first.tokensOut).toBe(50);
    expect(second.tokensOut).toBe(25);
    // Together they account for the session exactly once.
    expect(first.tokensOut + second.tokensOut).toBe(75);
  });

  it('does not double-bill a codex rollout read by two overlapping runs', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', codexRollout({
      timestamp: '2026-07-01T10:05:00.000Z', input: 3000, cached: 2400, output: 250
    }));

    const first = await readMeasuredUsage({ ...runA, family: 'codex', home });
    const second = await readMeasuredUsage({ ...runB, family: 'codex', home });

    expect(first.tokensOut).toBe(250);
    expect(second).toBeNull();
  });
});

describe('claim ledger — concurrency and cumulative rollouts', () => {
  const runA = {
    providerId: 'claude-code-tui',
    model: 'claude-opus-5',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };
  const runB = { ...runA, startTime: '2026-07-01T10:02:00.000Z', endTime: '2026-07-01T10:12:00.000Z' };

  // The reads interleave at every `await` (one per transcript file), so a ledger
  // that only claims AFTER the whole read finishes lets both runs bill the same
  // messages. Reserving per file closes that window.
  it('bills each message once when two overlapping reads run CONCURRENTLY', async () => {
    // Several files, so each read awaits more than once and truly interleaves.
    await writeClaudeSession('a.jsonl', [claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', output: 50, cacheRead: 0, cacheWrite: 0, input: 0 })]);
    await writeClaudeSession('b.jsonl', [claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', output: 25, cacheRead: 0, cacheWrite: 0, input: 0 })]);
    await writeClaudeSession('c.jsonl', [claudeAssistant({ id: 'm3', timestamp: '2026-07-01T10:07:00.000Z', output: 10, cacheRead: 0, cacheWrite: 0, input: 0 })]);

    const [first, second] = await Promise.all([
      readMeasuredUsage({ ...runA, family: 'claude', home }),
      readMeasuredUsage({ ...runB, family: 'claude', home })
    ]);

    const billed = (first?.tokensOut || 0) + (second?.tokensOut || 0);
    expect(billed).toBe(85); // the transcript total, NOT 170
  });

  // A Codex rollout bills as a cumulative delta. If it GROWS between two runs,
  // a per-snapshot claim doesn't help: the later snapshot has a different key and
  // its delta re-includes the first run's tokens.
  it('bills only the new part of a rollout that grew between two runs', async () => {
    const rollout = (entries) => [
      JSON.stringify({ timestamp: '2026-07-01T10:00:00.000Z', type: 'session_meta', payload: { id: 'rollout-1', cwd: WORKSPACE, model: 'gpt-5.3-codex' } }),
      ...entries
    ].join('\n');
    const snap = (timestamp, input, cached, output) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } }
    });

    // First run sees cumulative output 100.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      snap('2026-07-01T10:05:00.000Z', 1000, 0, 100)
    ]));
    const first = await readMeasuredUsage({ ...runA, family: 'codex', home });
    expect(first.tokensOut).toBe(100);

    // The rollout grows to cumulative 250 before the second (overlapping) run.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      snap('2026-07-01T10:05:00.000Z', 1000, 0, 100),
      snap('2026-07-01T10:11:00.000Z', 3000, 0, 250)
    ]));
    const second = await readMeasuredUsage({ ...runB, family: 'codex', home });

    // Only the 150 that is genuinely new — not the full 250.
    expect(second.tokensOut).toBe(150);
    expect(first.tokensOut + second.tokensOut).toBe(250);
  });

  it('releases its reservations when nothing was attributable', async () => {
    // Another repo's session: reserved during the read, then released because
    // this run folded nothing — so a run that DOES own it can still bill it.
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ], '-work-some-other-repo');

    // This run's own project dir is empty, so it folds nothing and returns null.
    const miss = await readMeasuredUsage({ ...runA, family: 'claude', home });
    expect(miss).toBeNull();

    // The repo that actually owns that session still bills it — proving the
    // failed read released whatever it had reserved instead of stranding it.
    const real = await readMeasuredUsage({
      workspacePath: '/work/some-other-repo',
      startTime: runA.startTime, endTime: runA.endTime, family: 'claude', home
    });
    expect(real?.tokensOut).toBe(50);

    // …and a SECOND read by the true owner is now correctly blocked (claimed).
    expect(await readMeasuredUsage({
      workspacePath: '/work/some-other-repo',
      startTime: runA.startTime, endTime: runA.endTime, family: 'claude', home
    })).toBeNull();
  });
});

// The ledger used to grow by one key per billed message for the life of the
// process (#12605). A claim only matters while a run still to be reconciled can
// see its message, so claims past the retention bound are dropped.
describe('claim ledger retention', () => {
  const HOUR = 60 * 60 * 1000;
  const run = {
    providerId: 'claude-code-tui',
    model: 'claude-opus-5',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };
  const overlapping = { ...run, startTime: '2026-07-01T10:02:00.000Z', endTime: '2026-07-01T10:12:00.000Z' };

  afterEach(() => {
    vi.useRealTimers();
  });

  // Every completed run prunes the ledger; one with no transcript adds nothing.
  const completeUnrelatedRunAt = async (nowMs) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(nowMs);
    await recordCompletedRunUsage({
      providerId: 'ollama',
      model: 'llama3',
      workspacePath: '/work/unrelated-repo',
      promptLength: 1,
      startTime: new Date(nowMs - 60_000).toISOString(),
      endTime: new Date(nowMs).toISOString()
    }, 'x', { home, providers: [] });
    vi.useRealTimers();
  };

  it('stays bounded across many sequential completed runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const days = 12;
    const sizes = [];
    for (let day = 0; day < days; day += 1) {
      const start = Date.parse('2026-07-01T10:00:00.000Z') + day * 24 * HOUR;
      await writeClaudeSession(`day-${day}.jsonl`, [
        claudeAssistant({ id: `m-${day}`, timestamp: new Date(start + 5 * 60_000).toISOString() })
      ]);
      vi.setSystemTime(start + 11 * 60_000);
      await recordCompletedRunUsage({
        providerId: 'claude-code-tui',
        model: 'claude-opus-5',
        workspacePath: WORKSPACE,
        promptLength: 10,
        startTime: new Date(start).toISOString(),
        endTime: new Date(start + 10 * 60_000).toISOString()
      }, 'out', { home, providers: [] });
      sizes.push(snapshotUsageClaims().claimedMessages.length);
    }

    // Every run billed its own message…
    expect(recordRunUsage).toHaveBeenCalledTimes(days);
    for (const [records] of recordRunUsage.mock.calls) {
      expect(records).toEqual([expect.objectContaining({ source: 'measured', tokensOut: 50 })]);
    }
    // …but the ledger holds only the runs inside the retention bound.
    const retainedRuns = Math.ceil(CLAIM_RETENTION_MS / (24 * HOUR)) + 1;
    expect(Math.max(...sizes)).toBeLessThanOrEqual(retainedRuns);
    expect(sizes.at(-1)).toBeLessThanOrEqual(retainedRuns);
  });

  it('drops a claim older than the retention bound after a completed run', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(run.endTime) + CLAIM_RETENTION_MS + 2 * HOUR);

    await recordCompletedRunUsage({ ...run, promptLength: 10 }, 'out', { home, providers: [] });

    expect(recordRunUsage.mock.calls[0][0]).toEqual([expect.objectContaining({ tokensOut: 50 })]);
    expect(snapshotUsageClaims().claimedMessages).toEqual([]);
  });

  it('keeps a claim inside the retention bound, so an overlapping run still bills once', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', output: 50 }),
      claudeAssistant({ id: 'm2', timestamp: '2026-07-01T10:06:00.000Z', output: 25 })
    ]);

    const first = await readMeasuredUsage({ ...run, family: 'claude', home });
    // A prune between the two reads — the second run is still pending.
    await completeUnrelatedRunAt(Date.parse(overlapping.endTime) + CLAIM_RETENTION_MS - HOUR);
    const second = await readMeasuredUsage({ ...overlapping, family: 'claude', home });

    expect(first.tokensOut).toBe(75);
    expect(second).toBeNull();
  });

  it('keeps a killed grok session claimed until the session itself ages out', async () => {
    const sessionDir = join(home, '.grok', 'sessions', encodeURIComponent(WORKSPACE), 'session-aaaa');
    await mkdir(sessionDir, { recursive: true });
    const lastActive = Date.parse('2026-07-03T10:00:00.000Z');
    await writeFile(join(sessionDir, 'summary.json'), JSON.stringify({
      created_at: '2026-07-01T10:05:00.000Z',
      last_active_at: new Date(lastActive).toISOString(),
      current_model_id: 'example-grok-model'
    }));
    await writeFile(join(sessionDir, 'chat_history.jsonl'), [
      JSON.stringify({ type: 'user', content: [{ type: 'text', text: 'a'.repeat(400) }] }),
      JSON.stringify({ type: 'assistant', content: 'b'.repeat(200), model_id: 'example-grok-model' })
    ].join('\n'));

    const first = await readMeasuredUsage({ ...run, family: 'grok', home });
    expect(first?.tokensOut).toBeGreaterThan(0);

    // Long past the claiming run's window, but the session stayed active
    // later, so a run overlapping its tail must still find it claimed.
    await completeUnrelatedRunAt(lastActive + HOUR);
    expect(await readMeasuredUsage({
      ...run, startTime: '2026-07-03T09:00:00.000Z', endTime: '2026-07-03T09:30:00.000Z', family: 'grok', home
    })).toBeNull();

    await completeUnrelatedRunAt(lastActive + CLAIM_RETENTION_MS + 2 * HOUR);
    expect(snapshotUsageClaims().claimedMessages).toEqual([]);
  });
});

describe('model attribution when the transcript disagrees', () => {
  const run = {
    providerId: 'claude-code-tui-bedrock',
    model: 'global.anthropic.claude-opus-5[1m]',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };

  it('keeps the recorded Bedrock id when it resolves to the same model', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'claude-opus-5' })
    ]);
    const [record] = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    // The Bedrock prefix/suffix carries provider shape the transcript strips.
    expect(record.model).toBe('global.anthropic.claude-opus-5[1m]');
  });

  // A run launched as Opus that actually fell back to a local model must NOT be
  // billed at Opus rates.
  it('prefers the transcript when the run fell back to a local model', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'qwen3.6:35b' })
    ]);
    const [record] = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.model).toBe('qwen3.6:35b');
  });

  it('prefers the transcript when it names a different hosted model', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'claude-haiku-4-5' })
    ]);
    const [record] = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.model).toBe('claude-haiku-4-5');
  });

  it('falls back to the recorded model for a model-less transcript bucket', async () => {
    const noModel = JSON.parse(claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' }));
    delete noModel.message.model;
    await writeClaudeSession('a.jsonl', [JSON.stringify(noModel)]);
    const [record] = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.model).toBe('global.anthropic.claude-opus-5[1m]');
    expect(record.tokensOut).toBe(50);
  });
});

describe('Codex high-water mark tracks totals, not timestamps', () => {
  const runA = {
    providerId: 'codex-tui', model: 'gpt-5.3-codex', workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z'
  };
  const runB = { ...runA, startTime: '2026-07-01T10:02:00.000Z', endTime: '2026-07-01T10:12:00.000Z' };

  const rollout = (snaps) => [
    JSON.stringify({ timestamp: '2026-07-01T10:00:00.000Z', type: 'session_meta', payload: { id: 'rollout-1', cwd: WORKSPACE, model: 'gpt-5.3-codex' } }),
    ...snaps.map(([timestamp, input, cached, output]) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } }
    }))
  ].join('\n');

  // Regression: a timestamp-based boundary either re-billed snapshots sharing a
  // millisecond or, when excluding the whole millisecond, dropped the later
  // one's tokens outright. Totals are exact regardless of stamping.
  it('does not lose a delta when two snapshots share an epoch millisecond', async () => {
    const SAME_MS = '2026-07-01T10:05:00.000Z';
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([[SAME_MS, 1000, 0, 100]]));
    const first = await readMeasuredUsage({ ...runA, family: 'codex', home });
    expect(first.tokensOut).toBe(100);

    // The rollout grows, and the new snapshot carries the SAME timestamp.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      [SAME_MS, 1000, 0, 100],
      [SAME_MS, 3000, 0, 250]
    ]));
    const second = await readMeasuredUsage({ ...runB, family: 'codex', home });

    // The additional 150 must still be billed — not dropped, not doubled.
    expect(second?.tokensOut).toBe(150);
    expect(first.tokensOut + second.tokensOut).toBe(250);
  });

  it('reports nothing when an unchanged rollout is re-read', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100]
    ]));
    const first = await readMeasuredUsage({ ...runA, family: 'codex', home });
    expect(first.tokensOut).toBe(100);
    expect(await readMeasuredUsage({ ...runB, family: 'codex', home })).toBeNull();
  });

  it('nets the per-model bucket too, so records never re-charge the billed part', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100]
    ]));
    await readMeasuredUsage({ ...runA, family: 'codex', home });

    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100],
      ['2026-07-01T10:11:00.000Z', 3000, 0, 250]
    ]));
    const second = await readMeasuredUsage({ ...runB, family: 'codex', home });
    // The model bucket must equal the NET, matching the aggregate.
    expect(second.byModel['gpt-5.3-codex'].tokensOut).toBe(second.tokensOut);
    expect(second.byModel['gpt-5.3-codex'].tokensOut).toBe(150);
  });
});

describe('attributedModel with unrecognized ids', () => {
  const run = {
    providerId: 'claude-code-tui', workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z'
  };

  // Two unknown ids both resolve to rateModel null. Treating null === null as
  // "same family" kept the launch id for a real substitution.
  it('defers to the transcript when neither id resolves to a known family', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z', model: 'totally-other-beta' })
    ]);
    const [record] = await reconcileRunUsage(
      { ...run, model: 'some-preview-alpha' }, { tokensIn: 1, tokensOut: 1 }, { home }
    );
    expect(record.model).toBe('totally-other-beta');
  });
});

describe('model-less bucket attribution (deliberate single-bucket choice)', () => {
  const run = {
    providerId: 'claude-code-tui-bedrock',
    model: 'global.anthropic.claude-opus-5[1m]',
    workspacePath: WORKSPACE,
    startTime: '2026-07-01T10:00:00.000Z',
    endTime: '2026-07-01T10:10:00.000Z'
  };
  const unnamed = (id, timestamp, output) => {
    const line = JSON.parse(claudeAssistant({ id, timestamp, output, cacheRead: 0, cacheWrite: 0, input: 1 }));
    delete line.message.model;
    return JSON.stringify(line);
  };

  // With SEVERAL buckets the unnamed one can't be pinned to the recorded model
  // (a named bucket already holds it), so it prices at the provider default.
  it('leaves the unnamed bucket unattributed when another bucket is named', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'named', timestamp: '2026-07-01T10:05:00.000Z', model: 'claude-opus-5', output: 100, cacheRead: 0, cacheWrite: 0, input: 1 }),
      unnamed('anon', '2026-07-01T10:06:00.000Z', 500)
    ]);

    const records = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    const models = records.map((r) => r.model);
    expect(models).toContain('claude-opus-5');
    expect(models).toContain(null);
    // Critically: nothing is dropped — the unnamed message's tokens are recorded.
    expect(records.reduce((s, r) => s + r.tokensOut, 0)).toBe(600);
  });

  // With ONE bucket, PortOS's launch-time model is better evidence than the
  // provider default (which for a Bedrock Opus run is Sonnet — $3/$15 vs $5/$25,
  // understating the cost this feature exists to measure).
  it('uses the recorded model when the unnamed bucket is the only one', async () => {
    await writeClaudeSession('a.jsonl', [unnamed('anon', '2026-07-01T10:05:00.000Z', 500)]);
    const records = await reconcileRunUsage(run, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(records).toHaveLength(1);
    expect(records[0].model).toBe('global.anthropic.claude-opus-5[1m]');
    expect(records[0].tokensOut).toBe(500);
  });
});

describe('Codex watermark is in absolute rollout units', () => {
  const rollout = (snaps) => [
    JSON.stringify({ timestamp: '2026-07-01T10:00:00.000Z', type: 'session_meta', payload: { id: 'rollout-1', cwd: WORKSPACE, model: 'gpt-5.3-codex' } }),
    ...snaps.map(([timestamp, input, cached, output]) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } }
    }))
  ].join('\n');
  const read = (startTime, endTime) => readMeasuredUsage({
    workspacePath: WORKSPACE, startTime, endTime, family: 'codex', home
  });

  // Regression: storing "tokens we billed" and subtracting it from a WINDOWED
  // parse double-subtracts, because the window already excludes the earlier
  // snapshot as its baseline. Measured: the later run billed 50, not 150.
  it('bills the full new delta when the later run starts after the billed snapshot', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100]
    ]));
    const first = await read('2026-07-01T10:00:00.000Z', '2026-07-01T10:06:00.000Z');
    expect(first.tokensOut).toBe(100);

    // Grows to cumulative 250; the second run's window starts AFTER 10:05, so a
    // windowed parse alone would already report 150.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100],
      ['2026-07-01T10:20:00.000Z', 3000, 0, 250]
    ]));
    const second = await read('2026-07-01T10:15:00.000Z', '2026-07-01T10:25:00.000Z');

    expect(second?.tokensOut).toBe(150);
    expect(first.tokensOut + second.tokensOut).toBe(250);
    // The per-model bucket must equal the netted aggregate, or records re-charge.
    expect(second.byModel['gpt-5.3-codex'].tokensOut).toBe(second.tokensOut);
  });

  it('does not re-bill a rollout that was truncated or rewritten smaller', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 1000, 0, 100]
    ]));
    expect((await read('2026-07-01T10:00:00.000Z', '2026-07-01T10:10:00.000Z')).tokensOut).toBe(100);

    // Rewritten with LOWER cumulative totals — the mark must not move backwards.
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T10:05:00.000Z', 500, 0, 40]
    ]));
    expect(await read('2026-07-01T10:00:00.000Z', '2026-07-01T10:30:00.000Z')).toBeNull();
  });

  it('ignores a rollout whose activity falls entirely outside the run window', async () => {
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout([
      ['2026-07-01T02:00:00.000Z', 1000, 0, 100]
    ]));
    // The absolute read sees tokens, but none of them are in this run's window.
    expect(await read('2026-07-01T10:00:00.000Z', '2026-07-01T10:10:00.000Z')).toBeNull();
  });
});

describe('Codex attribution across every window ordering', () => {
  // One rollout, two snapshots: cumulative out 100 at 10:05, 250 at 10:20.
  const GROWN = [
    ['2026-07-01T10:05:00.000Z', 1000, 0, 100],
    ['2026-07-01T10:20:00.000Z', 3000, 0, 250]
  ];
  const rollout = (snaps) => [
    JSON.stringify({ timestamp: '2026-07-01T10:00:00.000Z', type: 'session_meta', payload: { id: 'rollout-1', cwd: WORKSPACE, model: 'gpt-5.3-codex' } }),
    ...snaps.map(([timestamp, input, cached, output]) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output } } }
    }))
  ].join('\n');
  const write = (snaps) => writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', rollout(snaps));
  const read = (startTime, endTime) => readMeasuredUsage({
    workspacePath: WORKSPACE, startTime, endTime, family: 'codex', home
  });
  const EARLY = ['2026-07-01T10:00:00.000Z', '2026-07-01T10:10:00.000Z'];
  const LATE = ['2026-07-01T10:15:00.000Z', '2026-07-01T10:25:00.000Z'];

  // Regression: reading the file UNWINDOWED let an early run bill growth
  // generated after its own window and advance the watermark past it, so the run
  // that actually produced those tokens got nothing (measured: 250 / 0).
  it('does not let an early run claim growth from after its window', async () => {
    await write(GROWN); // already grown before the early run reads it
    const early = await read(...EARLY);
    const late = await read(...LATE);

    expect(early?.tokensOut).toBe(100);
    expect(late?.tokensOut).toBe(150);
    expect((early?.tokensOut || 0) + (late?.tokensOut || 0)).toBe(250);
  });

  it('bills the whole rollout once when the later run reads first', async () => {
    await write(GROWN);
    const late = await read(...LATE);
    const early = await read(...EARLY);

    // The late run's window end covers both snapshots, so it takes all 250;
    // the early run then finds nothing unbilled. Total is still exactly 250.
    expect(late?.tokensOut).toBe(250);
    expect(early).toBeNull();
  });

  it('never double-bills two overlapping windows', async () => {
    await write(GROWN);
    const a = await read('2026-07-01T10:00:00.000Z', '2026-07-01T10:22:00.000Z');
    const b = await read('2026-07-01T10:10:00.000Z', '2026-07-01T10:25:00.000Z');
    expect((a?.tokensOut || 0) + (b?.tokensOut || 0)).toBe(250);
  });

  it('splits correctly when the rollout grows between the two reads', async () => {
    await write([GROWN[0]]);
    const early = await read(...EARLY);
    await write(GROWN);
    const late = await read(...LATE);

    expect(early?.tokensOut).toBe(100);
    expect(late?.tokensOut).toBe(150);
  });
});

describe('assistant lines carrying no identifier', () => {
  // A line with usage but neither `message.id` nor `uuid` had no key, so it was
  // invisible to the cross-run claim ledger and two overlapping runs each billed
  // it (measured: 100 billed for 50 reported).
  const keyless = (timestamp, output) => JSON.stringify({
    type: 'assistant',
    cwd: WORKSPACE,
    timestamp,
    message: {
      model: 'claude-opus-5',
      usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  });

  it('bills an unidentified line exactly once across two overlapping runs', async () => {
    await writeClaudeSession('a.jsonl', [keyless('2026-07-01T10:05:00.000Z', 50)]);

    const first = await readMeasuredUsage({
      workspacePath: WORKSPACE, startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z', family: 'claude', home
    });
    const second = await readMeasuredUsage({
      workspacePath: WORKSPACE, startTime: '2026-07-01T10:02:00.000Z', endTime: '2026-07-01T10:12:00.000Z', family: 'claude', home
    });

    expect(first?.tokensOut).toBe(50);
    expect(second).toBeNull();
    expect((first?.tokensOut || 0) + (second?.tokensOut || 0)).toBe(50);
  });

  it('still counts several distinct unidentified lines separately', async () => {
    // Positional keys must not collapse two different keyless lines into one.
    await writeClaudeSession('a.jsonl', [
      keyless('2026-07-01T10:05:00.000Z', 50),
      keyless('2026-07-01T10:06:00.000Z', 25)
    ]);

    const result = await readMeasuredUsage({
      workspacePath: WORKSPACE, startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:10:00.000Z', family: 'claude', home
    });
    expect(result.tokensOut).toBe(75);
    expect(result.messages).toBe(2);
  });
});

describe('keyless-line claims survive the file changing shape', () => {
  const keyless = (output, ts) => JSON.stringify({
    type: 'assistant',
    cwd: WORKSPACE,
    timestamp: ts,
    message: {
      model: 'claude-opus-5',
      usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  });
  const read = (startTime, endTime) => readMeasuredUsage({
    workspacePath: WORKSPACE, startTime, endTime, family: 'claude', home
  });
  const A = ['2026-07-01T10:00:00.000Z', '2026-07-01T10:10:00.000Z'];
  const B = ['2026-07-01T10:02:00.000Z', '2026-07-01T10:12:00.000Z'];

  // Regression: a POSITIONAL fallback key shifts when anything is prepended, so
  // the shifted key read as unclaimed and the line was billed twice (measured:
  // 100 billed for 70 reported). A content-derived key is stable.
  it('does not re-bill a keyless line after a line is prepended', async () => {
    await writeClaudeSession('a.jsonl', [keyless(50, '2026-07-01T10:05:00.000Z')]);
    const first = await read(...A);

    // A new line lands BEFORE the existing one, shifting its index.
    await writeClaudeSession('a.jsonl', [
      keyless(20, '2026-07-01T10:04:00.000Z'),
      keyless(50, '2026-07-01T10:05:00.000Z')
    ]);
    const second = await read(...B);

    expect((first?.tokensOut || 0) + (second?.tokensOut || 0)).toBe(70);
  });

  it('does not re-bill after the file is reordered', async () => {
    await writeClaudeSession('a.jsonl', [
      keyless(50, '2026-07-01T10:05:00.000Z'),
      keyless(30, '2026-07-01T10:06:00.000Z')
    ]);
    const first = await read(...A);

    await writeClaudeSession('a.jsonl', [
      keyless(30, '2026-07-01T10:06:00.000Z'),
      keyless(50, '2026-07-01T10:05:00.000Z')
    ]);
    const second = await read(...B);

    expect((first?.tokensOut || 0) + (second?.tokensOut || 0)).toBe(80);
  });

  // The content key must not collapse two genuinely distinct lines that happen
  // to carry identical content.
  it('counts two identical keyless lines separately, once each', async () => {
    await writeClaudeSession('a.jsonl', [
      keyless(50, '2026-07-01T10:05:00.000Z'),
      keyless(50, '2026-07-01T10:05:00.000Z')
    ]);
    const first = await read(...A);
    expect(first.tokensOut).toBe(100);

    // …and an overlapping run re-bills neither.
    const second = await read(...B);
    expect((first?.tokensOut || 0) + (second?.tokensOut || 0)).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Nested reviewer CLIs — grok and Antigravity (#5831)
//
// A CoS task that ships a PR with `--review-with grok,antigravity` bash-launches
// those CLIs as CHILDREN of the parent agent. They leave a session on disk but
// never become a PortOS run, so the parent's chars/4 estimate is the only thing
// that ever gets recorded — and it can't see them.
// ---------------------------------------------------------------------------

const GROK_MODEL = 'example-grok-model';
const GROK_PROVIDER = { id: 'grok-cli', type: 'cli', command: 'grok', enabled: true, defaultModel: GROK_MODEL };
const AGY_PROVIDER = { id: 'antigravity-cli', type: 'cli', command: 'agy', enabled: true, defaultModel: 'example-agy-model' };
const CLAUDE_PROVIDER = { id: 'claude-code', type: 'cli', command: 'claude', enabled: true, defaultModel: 'claude-opus-5' };
const KIMI_PROVIDER = { id: 'kimi-cli', type: 'cli', command: 'kimi', enabled: true, defaultModel: KIMI_MODEL };

const grokTurnLine = ({ promptId = 'prompt-1', ms, input = 15_000, cachedRead = 11_000, output = 1_800 }) => JSON.stringify({
  timestamp: Math.round(ms / 1000),
  method: '_x.ai/session/update',
  params: {
    sessionId: 'session-aaaa',
    update: {
      sessionUpdate: 'turn_completed',
      prompt_id: promptId,
      usage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
        cachedReadTokens: cachedRead,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        modelUsage: { [GROK_MODEL]: { inputTokens: input, outputTokens: output } }
      }
    },
    _meta: { eventId: 'evt-1', agentTimestampMs: ms }
  }
});

const writeGrokSession = async ({ sessionId = 'session-aaaa', cwd = WORKSPACE, updates = null, chat = null, summary = null }) => {
  const dir = join(home, '.grok', 'sessions', encodeURIComponent(cwd), sessionId);
  await mkdir(dir, { recursive: true });
  if (updates) await writeFile(join(dir, 'updates.jsonl'), updates.join('\n'));
  if (chat) await writeFile(join(dir, 'chat_history.jsonl'), chat.join('\n'));
  if (summary) await writeFile(join(dir, 'summary.json'), JSON.stringify(summary));
};

const writeAgySession = async ({ conversationId = 'conv-aaaa', workspace = WORKSPACE, steps = [] }) => {
  const root = join(home, '.gemini', 'antigravity-cli');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'history.jsonl'), [
    JSON.stringify({ display: '/status', timestamp: 1_800_000_000_000, type: 'slash_command', workspace }),
    JSON.stringify({ display: 'review this', timestamp: 1_800_000_000_000, workspace, conversationId })
  ].join('\n'));
  const brain = join(root, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(brain, { recursive: true });
  await writeFile(join(brain, 'transcript.jsonl'), steps.join('\n'));
};

const agyStepLine = ({ index, type, createdAt, content }) => JSON.stringify({
  step_index: index,
  source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
  type,
  status: 'DONE',
  created_at: createdAt,
  content
});

const RUN_WINDOW = { startTime: '2026-07-01T10:00:00.000Z', endTime: '2026-07-01T10:30:00.000Z' };
const IN_WINDOW_MS = Date.parse('2026-07-01T10:10:00.000Z');
const grokRun = { providerId: 'grok-cli', model: GROK_MODEL, workspacePath: WORKSPACE, ...RUN_WINDOW };
const claudeRun = { providerId: 'claude-code', model: 'claude-opus-5', workspacePath: WORKSPACE, ...RUN_WINDOW };

describe('transcripts last written before the run window are not read (#17368)', () => {
  const OLD = new Date('2020-01-01T00:00:00Z');
  const FRESH = new Date('2026-07-01T10:20:00Z');
  const base = { workspacePath: WORKSPACE, ...RUN_WINDOW };
  const age = (path, when) => utimes(path, when, when);

  it('skips a stale claude transcript, bills a fresh one, and reads both when startTime is missing', async () => {
    await writeClaudeSession('stale.jsonl', [claudeAssistant({ id: 'old', timestamp: '2026-07-01T10:05:00.000Z' })]);
    await writeClaudeSession('fresh.jsonl', [claudeAssistant({ id: 'new', timestamp: '2026-07-01T10:06:00.000Z' })]);
    const dir = join(home, '.claude', 'projects', PROJECT_SLUG);
    await age(join(dir, 'stale.jsonl'), OLD);
    await age(join(dir, 'fresh.jsonl'), FRESH);

    const windowed = await readMeasuredUsage({ ...base, family: 'claude', home });
    expect(windowed).toMatchObject({ sessions: 1, messages: 1, tokensOut: 50 });

    __resetUsageClaims();
    const unbounded = await readMeasuredUsage({ ...base, startTime: null, family: 'claude', home });
    expect(unbounded).toMatchObject({ sessions: 2, messages: 2 });
  });

  it('skips a stale grok session', async () => {
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const file = join(home, '.grok', 'sessions', encodeURIComponent(WORKSPACE), 'session-aaaa', 'updates.jsonl');
    await age(file, OLD);
    expect(await readMeasuredUsage({ ...base, family: 'grok', home })).toBeNull();
    await age(file, FRESH);
    expect(await readMeasuredUsage({ ...base, family: 'grok', home })).toMatchObject({ source: 'measured' });
  });

  it('skips a stale kimi wire log', async () => {
    await writeKimiSession({ agents: { main: [kimiUsageRecordLine({ timeMs: IN_WINDOW_MS })] } });
    const file = join(home, '.kimi-code', 'sessions', 'wd_example_aaaa111111', 'session_session-aaaa', 'agents', 'main', 'wire.jsonl');
    await age(file, OLD);
    expect(await readMeasuredUsage({ ...base, family: 'kimi', home })).toBeNull();
    await age(file, FRESH);
    expect(await readMeasuredUsage({ ...base, family: 'kimi', home })).toMatchObject({ source: 'measured' });
  });

  it('skips a stale Antigravity transcript', async () => {
    await writeAgySession({
      steps: [agyStepLine({ index: 0, type: 'USER_INPUT', createdAt: '2026-07-01T10:10:00.000Z', content: 'x'.repeat(400) })]
    });
    const file = join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-aaaa', '.system_generated', 'logs', 'transcript.jsonl');
    await age(file, OLD);
    expect(await readMeasuredUsage({ ...base, family: 'agy', home })).toBeNull();
    await age(file, FRESH);
    expect(await readMeasuredUsage({ ...base, family: 'agy', home })).not.toBeNull();
  });
});

describe('workspace-less Antigravity transcripts (#22882)', () => {
  const agy = { workspacePath: WORKSPACE, ...RUN_WINDOW, family: 'agy' };
  const writeUnlogged = async (conversationId, content) => {
    const dir = join(home, '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'transcript.jsonl'), agyStepLine({ index: 0, type: 'USER_INPUT', createdAt: '2026-07-01T10:10:00.000Z', content }));
  };

  it('never parses a transcript that does not name the workspace, and bills one that does', async () => {
    await writeUnlogged('conv-unrelated', 'unrelated-transcript-marker');
    await writeUnlogged('conv-matching', `read ${WORKSPACE}/README.md`);
    const parse = vi.spyOn(JSON, 'parse');
    const measured = await readMeasuredUsage({ ...agy, home });
    const parsedTexts = parse.mock.calls.map(([text]) => String(text));
    parse.mockRestore();
    expect(measured).toMatchObject({ sessions: 1, source: 'estimate' });
    expect(parsedTexts.some((text) => text.includes('unrelated-transcript-marker'))).toBe(false);
  });

  it('bills overlapping reads of one transcript once', async () => {
    await writeUnlogged('conv-matching', `read ${WORKSPACE}/README.md`);
    const results = await Promise.all([readMeasuredUsage({ ...agy, home }), readMeasuredUsage({ ...agy, home })]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('a run that folds measured and estimated sessions', () => {
  it('names the estimated part of each mixed record', async () => {
    await writeAgySession({ steps: [JSON.stringify({
      step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-07-01T10:05:00Z', content: 'ok', input_tokens: 100_000, output_tokens: 10
    })] });
    const dir = join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-bbbb', '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'transcript.jsonl'), agyStepLine({
      index: 0, type: 'USER_INPUT', createdAt: '2026-07-01T10:10:00Z', content: WORKSPACE.padEnd(20_000, 'x')
    }));

    const measured = await readMeasuredUsage({ workspacePath: WORKSPACE, ...RUN_WINDOW, family: 'agy', home });
    const [record] = recordsFromMeasured('antigravity-cli', 'example-agy-model', measured, 'parent');

    expect(record).toMatchObject({ source: 'mixed', tokensIn: 105_000, estimated: { tokensIn: 5000 } });
    for (const [field, count] of Object.entries(record.estimated)) expect(count).toBeLessThanOrEqual(record[field]);
  });
});

describe('resolveFamilyProvider', () => {
  it('prefers a cli record over a tui one and never an api one', () => {
    const providers = [
      { id: 'grok', type: 'api', enabled: true, defaultModel: 'grok-4' },
      { id: 'grok-tui', type: 'tui', command: 'grok', enabled: true, defaultModel: GROK_MODEL },
      GROK_PROVIDER
    ];
    expect(resolveFamilyProvider(providers, 'grok')?.id).toBe('grok-cli');
  });

  it('falls back to a tui record when no cli one is configured', () => {
    const providers = [{ id: 'grok-tui', type: 'tui', command: 'grok', enabled: true, defaultModel: GROK_MODEL }];
    expect(resolveFamilyProvider(providers, 'grok')?.id).toBe('grok-tui');
  });

  it('breaks a tie with the model the transcript actually names', () => {
    const providers = [
      { id: 'grok-light', type: 'cli', command: 'grok', enabled: true, defaultModel: 'other-grok-model' },
      GROK_PROVIDER
    ];
    const measured = { model: GROK_MODEL, byModel: { [GROK_MODEL]: {} } };
    expect(resolveFamilyProvider(providers, 'grok', measured)?.id).toBe('grok-cli');
  });

  it('returns null when the family has no enabled provider', () => {
    expect(resolveFamilyProvider([{ ...GROK_PROVIDER, enabled: false }], 'grok')).toBeNull();
    expect(resolveFamilyProvider([CLAUDE_PROVIDER], 'grok')).toBeNull();
  });

  it('resolves a kimi provider by command, even though it has no subscription-quota family', () => {
    // `lib/provider/providerFamilies.js` deliberately has no `kimi` entry (no plan to
    // meter) — this must not make it unresolvable as a sibling-billing target.
    expect(resolveFamilyProvider([KIMI_PROVIDER], 'kimi')?.id).toBe('kimi-cli');
    expect(resolveFamilyProvider([{ ...KIMI_PROVIDER, enabled: false }], 'kimi')).toBeNull();
    expect(resolveFamilyProvider([CLAUDE_PROVIDER], 'kimi')).toBeNull();
  });
});

describe('grok sessions', () => {
  it('measures a first-class grok run from its completed turns', async () => {
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const [record] = await reconcileRunUsage(grokRun, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.source).toBe('measured');
    expect(record.providerId).toBe('grok-cli');
    expect(record.tokensIn).toBe(4_000);
    expect(record.cacheReadTokens).toBe(11_000);
    expect(record.tokensOut).toBe(1_800);
    expect(record.model).toBe(GROK_MODEL);
  });

  it('ignores a flat prompt_history.jsonl file sitting beside the session-id directories', async () => {
    // Grok drops this file directly in the cwd-keyed folder, as a SIBLING of
    // the per-session-id directories it also writes there (#6218) — treating
    // every entry as a session id previously crashed the ENTRIES loop with
    // ENOTDIR trying to read `<file>/summary.json`.
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    await writeFile(
      join(home, '.grok', 'sessions', encodeURIComponent(WORKSPACE), 'prompt_history.jsonl'),
      'not a session directory'
    );
    const [record] = await reconcileRunUsage(grokRun, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.source).toBe('measured');
    expect(record.tokensOut).toBe(1_800);
  });

  it('estimates from chat history when the run died before any turn completed', async () => {
    await writeGrokSession({
      summary: {
        info: { id: 'session-aaaa', cwd: WORKSPACE },
        created_at: '2026-07-01T10:05:00.000Z',
        last_active_at: '2026-07-01T10:20:00.000Z',
        current_model_id: GROK_MODEL
      },
      chat: [
        JSON.stringify({ type: 'user', content: [{ type: 'text', text: 'a'.repeat(400) }] }),
        JSON.stringify({ type: 'assistant', content: 'b'.repeat(200), model_id: GROK_MODEL })
      ]
    });
    const [record] = await reconcileRunUsage(grokRun, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.source).toBe('estimate');
    expect(record.tokensIn).toBe(100);
    expect(record.tokensOut).toBe(50);
    expect(record.model).toBe(GROK_MODEL);
  });

  it('does not stack a chat-history estimate on a session that already recorded a turn', async () => {
    await writeGrokSession({
      updates: [grokTurnLine({ ms: IN_WINDOW_MS, input: 1_000, cachedRead: 0, output: 10 })],
      summary: { info: { id: 'session-aaaa', cwd: WORKSPACE }, created_at: '2026-07-01T10:05:00.000Z' },
      chat: [JSON.stringify({ type: 'user', content: 'x'.repeat(4_000) })]
    });
    const [record] = await reconcileRunUsage(grokRun, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.source).toBe('measured');
    expect(record.tokensIn).toBe(1_000);
  });

  it('ignores a session from another workspace', async () => {
    await writeGrokSession({ cwd: '/tmp/other-workspace', updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const record = await reconcileRunUsage(grokRun, { tokensIn: 7, tokensOut: 9 }, { home });
    expect(record.source).toBe('estimate');
    expect(record.tokensIn).toBe(7);
  });
});

describe('kimi sessions', () => {
  const kimiRun = { providerId: 'kimi-cli', model: KIMI_MODEL, workspacePath: WORKSPACE, ...RUN_WINDOW };

  it('measures a first-class kimi run from its usage.record lines', async () => {
    await writeKimiSession({ agents: { main: [kimiUsageRecordLine({ timeMs: IN_WINDOW_MS, inputOther: 500, output: 120, inputCacheRead: 80 })] } });
    const [record] = await reconcileRunUsage(kimiRun, { tokensIn: 1, tokensOut: 1 }, { home });
    expect(record.source).toBe('measured');
    expect(record.providerId).toBe('kimi-cli');
    expect(record.tokensIn).toBe(500);
    expect(record.cacheReadTokens).toBe(80);
    expect(record.tokensOut).toBe(120);
    expect(record.model).toBe(KIMI_MODEL);
  });

  it('reports no measured usage for a session that never completed a call', async () => {
    await writeKimiSession({ agents: { main: [] } });
    const record = await reconcileRunUsage(kimiRun, { tokensIn: 3, tokensOut: 4 }, { home });
    expect(record.source).toBe('estimate');
    expect(record.tokensIn).toBe(3);
  });

  it('ignores a session from another workspace', async () => {
    await writeKimiSession({ cwd: '/tmp/other-workspace', agents: { main: [kimiUsageRecordLine({ timeMs: IN_WINDOW_MS })] } });
    const record = await reconcileRunUsage(kimiRun, { tokensIn: 7, tokensOut: 9 }, { home });
    expect(record.source).toBe('estimate');
    expect(record.tokensIn).toBe(7);
  });
});

describe('nested sibling-family attribution', () => {
  it('bills a nested grok review to grok, not to the Claude parent', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });

    const records = await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, {
      home,
      providers: [CLAUDE_PROVIDER, GROK_PROVIDER]
    });
    const byProvider = Object.fromEntries(records.map((record) => [record.providerId, record]));
    expect(Object.keys(byProvider).sort()).toEqual(['claude-code', 'grok-cli']);
    // The nested grok tokens must not appear anywhere on the Claude row.
    expect(byProvider['claude-code'].tokensOut).toBe(50);
    expect(byProvider['claude-code'].cacheReadTokens).toBe(1000);
    expect(byProvider['grok-cli'].tokensOut).toBe(1_800);
    expect(byProvider['grok-cli'].cacheReadTokens).toBe(11_000);
    expect(byProvider['grok-cli'].source).toBe('measured');
  });

  it('bills a nested kimi review to kimi, not to the Claude parent (#6045)', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeKimiSession({ agents: { main: [kimiUsageRecordLine({ timeMs: IN_WINDOW_MS, inputOther: 300, output: 90 })] } });

    const records = await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, {
      home,
      providers: [CLAUDE_PROVIDER, KIMI_PROVIDER]
    });
    const byProvider = Object.fromEntries(records.map((record) => [record.providerId, record]));
    expect(Object.keys(byProvider).sort()).toEqual(['claude-code', 'kimi-cli']);
    expect(byProvider['claude-code'].tokensOut).toBe(50);
    expect(byProvider['kimi-cli'].tokensIn).toBe(300);
    expect(byProvider['kimi-cli'].tokensOut).toBe(90);
    expect(byProvider['kimi-cli'].source).toBe('measured');
  });

  it('bills a nested Antigravity review as an estimate on the agy provider', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeAgySession({
      steps: [
        agyStepLine({ index: 0, type: 'USER_INPUT', createdAt: '2026-07-01T10:05:00Z', content: 'u'.repeat(400) }),
        agyStepLine({ index: 1, type: 'PLANNER_RESPONSE', createdAt: '2026-07-01T10:06:00Z', content: 'p'.repeat(200) })
      ]
    });

    const records = await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, {
      home,
      providers: [CLAUDE_PROVIDER, AGY_PROVIDER]
    });
    const agy = records.find((record) => record.providerId === 'antigravity-cli');
    // Antigravity writes no token counts at all — this row is honest chars/4 of
    // the real transcript and must never claim to be measured.
    expect(agy.source).toBe('estimate');
    expect(agy.tokensIn).toBe(100);
    expect(agy.tokensOut).toBe(50);
    // The planner call replays the 400-char user turn: 100 tokens of cache read.
    expect(agy.cacheReadTokens).toBe(100);
    // The transcript names no model, so the provider's own default is used.
    expect(agy.model).toBe('example-agy-model');
  });

  it('skips a family with no enabled provider instead of opening an unknown bucket', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });

    const records = await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, {
      home,
      providers: [CLAUDE_PROVIDER]
    });
    for (const record of [records].flat()) expect(record.providerId).toBe('claude-code');
  });

  it('leaves a skipped family claimable by a later, configured run', async () => {
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    // First run: grok is not configured, so the session is skipped — and its
    // turns must NOT be claimed, or they would be unbillable forever.
    await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, { home, providers: [CLAUDE_PROVIDER] });
    const records = await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, {
      home,
      providers: [CLAUDE_PROVIDER, GROK_PROVIDER]
    });
    expect(records.find((record) => record.providerId === 'grok-cli').tokensOut).toBe(1_800);
  });

  it('bills a nested session once across two overlapping runs in one cwd', async () => {
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const providers = [CLAUDE_PROVIDER, GROK_PROVIDER];
    const first = [await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, { home, providers })].flat();
    const second = [await reconcileRunUsage(
      { ...claudeRun, startTime: '2026-07-01T10:05:00.000Z', endTime: '2026-07-01T10:35:00.000Z' },
      { tokensIn: 1, tokensOut: 1 },
      { home, providers }
    )].flat();
    expect(first.find((record) => record.providerId === 'grok-cli').tokensOut).toBe(1_800);
    expect(second.find((record) => record.providerId === 'grok-cli')).toBeUndefined();
  });

  it('reconciles the parent family only when no provider list is supplied', async () => {
    await writeClaudeSession('a.jsonl', [
      claudeAssistant({ id: 'm1', timestamp: '2026-07-01T10:05:00.000Z' })
    ]);
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const records = [await reconcileRunUsage(claudeRun, { tokensIn: 1, tokensOut: 1 }, { home })].flat();
    expect(records).toHaveLength(1);
    expect(records[0].providerId).toBe('claude-code');
  });

  it('finds a nested session under a parent whose own provider writes no transcript', async () => {
    await writeGrokSession({ updates: [grokTurnLine({ ms: IN_WINDOW_MS })] });
    const records = [await reconcileRunUsage(
      { providerId: 'ollama-local', model: 'qwen3.6:35b', workspacePath: WORKSPACE, ...RUN_WINDOW },
      { tokensIn: 3, tokensOut: 4 },
      { home, providers: [GROK_PROVIDER] }
    )].flat();
    // The parent keeps its estimate; the nested grok review gets its own row.
    expect(records.find((record) => record.providerId === 'ollama-local').source).toBe('estimate');
    expect(records.find((record) => record.providerId === 'grok-cli').tokensOut).toBe(1_800);
  });
});

describe('Codex source inventory accounting', () => {
  async function sameSizeArchive() {
    const text = output => {
      const [meta, count] = codexRollout({ timestamp: '2026-07-01T10:01:00Z', input: 100, cached: 20, output }).split('\n');
      const tier = JSON.stringify({ timestamp: '2026-07-01T10:00:59Z', type: 'event_msg',
        payload: { type: 'thread_settings_applied', service_tier: 'priority' } });
      return [meta, tier, count].join('\n');
    };
    // Fast negative compression level stores this tiny fixture in a literal
    // block, keeping the extent constant even when token digits change.
    const encode = output => zstdCompressSync(text(output), { params: { [zstdConstants.ZSTD_c_compressionLevel]: -100 } });
    const before = encode(50);
    const after = encode(60);
    expect(before.length).toBe(after.length);
    expect(before.equals(after)).toBe(false);
    const path = join(home, '.codex', 'archived_sessions', 'same-size.jsonl.zst');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, before);
    Object.assign(archiveStats, { path, timestamp: Date.parse('2026-07-02T00:00:00Z'), opens: 0 });
    const metadata = async () => {
      const { dev, ino, size, mtimeMs, ctimeMs } = await lstat(path);
      return [dev, ino, size, mtimeMs, ctimeMs];
    };
    const original = await metadata();
    return { path, before, after, text, rewrite: async (bytes = after) => {
      await writeFile(path, bytes);
      expect(await metadata()).toEqual(original);
    } };
  }

  it('records current compressed counts and advances the live boundary after a same-metadata rewrite', async () => {
    const { readCodexAccountingSources } = await import('../codexUsageSources.js');
    const fixture = await sameSizeArchive();
    const run = { providerId: 'codex-tui', model: 'gpt-5.3-codex', workspacePath: WORKSPACE,
      startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:02:00Z' };
    const original = await readCodexAccountingSources({ home });
    expect(original.coverage.complete).toBe(true);
    await recordCompletedRunUsage(run, '', { home, providers: [] });
    const claims = recordRunUsage.mock.calls.at(-1)[1].codexHighWater;
    expect(claims).toHaveLength(1);
    expect(claims[0][1].tokensOut).toBe(50);

    await fixture.rewrite();
    await recordCompletedRunUsage(run, '', { home, providers: [] });
    expect(recordRunUsage.mock.calls.at(-1)[0]).toEqual([expect.objectContaining({ source: 'measured', tokensOut: 10 })]);
    const updated = recordRunUsage.mock.calls.at(-1)[1].codexHighWater;
    expect(updated).toEqual([[claims[0][0], expect.objectContaining({ tokensOut: 60 })]]);
    expect((await readCodexAccountingSources({ home })).revision).not.toBe(original.revision);
  });

  it('uses current archive counts for speed repair and holds a possibly conflicting unread copy', async () => {
    const { readCodexAccountingSources, codexSessionClaimKey } = await import('../codexUsageSources.js');
    const { applyCodexSpeedRepair } = await import('../codexSpeedRepair.js');
    const fixture = await sameSizeArchive();
    const original = await readCodexAccountingSources({ home });
    const [session] = original.sessions;
    loadUsage.mockResolvedValue({
      reconciledRuns: { run: { codexHighWater: [[codexSessionClaimKey(session.id), {
        tokensIn: 80, cacheReadTokens: 20, tokensOut: 60,
      }]] } },
    });
    await writeCodexRollout([], 'alias.jsonl', fixture.text(50));
    await fixture.rewrite(Buffer.alloc(fixture.before.length));
    const held = await applyCodexSpeedRepair({ home });
    expect(held).toMatchObject({ added: 0, backedUp: false, note: expect.stringContaining('could not be verified') });
    expect(addDatedUsageBatch).not.toHaveBeenCalled();

    await rm(join(home, '.codex', 'sessions', 'alias.jsonl'));
    await fixture.rewrite();
    expect(await applyCodexSpeedRepair({ home })).toMatchObject({ added: 1, sessions: 1, backedUp: true });
    expect(addDatedUsageBatch).toHaveBeenCalledWith([expect.objectContaining({ record: expect.objectContaining({ fastTokensOut: 60 }) })]);
  });

  it('charges a coarse cache hit to the byte budgets and keeps precise cache hits free of source reads', async () => {
    const { readCodexAccountingSources } = await import('../codexUsageSources.js');
    const { before } = await sameSizeArchive();
    const decompress = vi.fn(() => createZstdDecompress());
    const read = limits => readCodexAccountingSources({ home, decompress, limits });
    const cold = await read();
    expect(cold.coverage.complete).toBe(true);
    expect((await read({ coldBytes: before.length })).coverage).toMatchObject({ complete: true, filesCached: 1, decodedBytes: 0 });
    expect(decompress).toHaveBeenCalledTimes(1);
    expect((await read({ coldBytes: before.length - 1 })).coverage).toMatchObject({ complete: false, issues: { indexing_pending: 1 } });
    expect((await read({ decodedBytes: before.length - 1 })).coverage).toMatchObject({ complete: false, issues: { decoded_byte_limit: 1 } });

    archiveStats.timestamp += 0.5;
    expect((await read()).coverage).toMatchObject({ complete: true, filesCached: 0 });
    const opens = archiveStats.opens;
    expect((await read({ coldBytes: 1 })).coverage).toMatchObject({ complete: true, filesCached: 1, decodedBytes: 0 });
    expect(archiveStats.opens).toBe(opens);
  });

  it('rejects a same-metadata rewrite between hashing and decoding', async () => {
    const { readCodexAccountingSources } = await import('../codexUsageSources.js');
    const { path, after } = await sameSizeArchive();
    const inventory = await readCodexAccountingSources({ home, decompress: () => {
      writeFileSync(path, after);
      return createZstdDecompress();
    } });
    expect(inventory.coverage).toMatchObject({ complete: false, issues: { source_changed: 1 } });
    expect(inventory.sessions).toEqual([]);
    const recovered = await readCodexAccountingSources({ home });
    expect(recovered.coverage).toMatchObject({ complete: true, filesCached: 0 });
  });

  it('bills duplicate raw/archive/compressed copies once and preserves claims after move/reload', async () => {
    const { zstdCompressSync } = await import('node:zlib');
    const { rename } = await import('node:fs/promises');
    const { mergeUsageClaims } = await import('./usageReconciler.js');
    const text = codexRollout({ timestamp: '2026-07-01T10:01:00Z', input: 100, cached: 20, output: 50 });
    await writeCodexRollout(['2026', '07', '01'], 'rollout-1.jsonl', text);
    const archive = join(home, '.codex', 'archived_sessions');
    await mkdir(archive, { recursive: true });
    await writeFile(join(archive, 'copy.jsonl.zst'), zstdCompressSync(text));
    const args = { home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:02:00Z' };
    const results = await Promise.all([readMeasuredUsage(args), readMeasuredUsage(args)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({ tokensIn: 80, cacheReadTokens: 20, tokensOut: 50, sessions: 1 });
    const saved = snapshotUsageClaims();
    expect(saved.codexHighWater[0][0]).toMatch(/^codex-session:v1:/);
    await rename(join(home, '.codex', 'sessions', '2026', '07', '01', 'rollout-1.jsonl'), join(archive, 'moved.jsonl'));
    __resetUsageClaims();
    mergeUsageClaims(saved);
    expect(await readMeasuredUsage(args)).toBeNull();
  });

  it('adopts a legacy path claim after an identified rollout moves into an archive', async () => {
    const { mergeUsageClaims } = await import('./usageReconciler.js');
    const id = '12345678-1234-1234-1234-123456789abc';
    const text = codexRollout({ timestamp: '2026-07-01T10:01:00Z', input: 100, cached: 20, output: 50 }).replace('rollout-1', id);
    await writeCodexRollout(['archive'], 'moved.jsonl', text);
    mergeUsageClaims({ codexHighWater: [[`/old/sessions/rollout-2026-07-01-${id}.jsonl`, { tokensIn: 80, cacheReadTokens: 20, tokensOut: 50 }]] });
    expect(await readMeasuredUsage({ home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:02:00Z' })).toBeNull();
    expect(snapshotUsageClaims().codexHighWater[0][1]).not.toHaveProperty('fastTokensOut');
  });

  it('bills Codex speed only after the tier switch, and a legacy frontier does not take the all-done id', async () => {
    const { mergeUsageClaims } = await import('./usageReconciler.js');
    const settings = (timestamp, tier) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'thread_settings_applied', thread_settings: { service_tier: tier, cwd: '/secret/not-stored' } },
    });
    const count = (timestamp, input, cached, output) => JSON.stringify({
      timestamp, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: {
        input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
      } } },
    });
    const text = [
      JSON.stringify({ timestamp: '2026-07-01T10:00:00Z', type: 'session_meta', payload: { id: 'rollout-fast', cwd: WORKSPACE, model: 'gpt-5.3-codex' } }),
      settings('2026-07-01T10:00:10Z', 'default'),
      count('2026-07-01T10:01:00Z', 100, 20, 10),
      settings('2026-07-01T10:01:30Z', 'priority'),
      count('2026-07-01T10:03:00Z', 200, 40, 30),
    ].join('\n');
    await writeCodexRollout(['2026', '07', '01'], 'rollout-fast.jsonl', text);
    const firstArgs = { home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:03:30Z' };
    const first = await readMeasuredUsage(firstArgs);
    expect(first).toMatchObject({ tokensIn: 160, tokensOut: 30, cacheReadTokens: 40, fastTokensIn: 80, fastTokensOut: 20, fastCacheReadTokens: 20 });
    expect(first.speedRepairIds).toEqual([expect.stringMatching(/^codex-speed:v1:/)]);
    const records = recordsFromMeasured('codex', 'gpt-5.3-codex', first, 'parent');
    expect(records[0].repairIds).toEqual(first.speedRepairIds);
    expect(records[0].fastTokensOut).toBe(20);
    expect(await readMeasuredUsage(firstArgs)).toBeNull();

    const claimKey = snapshotUsageClaims().codexHighWater[0][0];
    __resetUsageClaims();
    mergeUsageClaims({ codexHighWater: [[claimKey, { tokensIn: 80, tokensOut: 10, cacheReadTokens: 20, cacheWriteTokens: 0 }]] });
    const partial = await readMeasuredUsage(firstArgs);
    expect(partial).toMatchObject({ tokensIn: 80, tokensOut: 20, fastTokensIn: 80, fastTokensOut: 20 });
    expect(partial.speedRepairIds).toBeUndefined();
    expect(snapshotUsageClaims().codexHighWater[0][1]).toMatchObject({ fastTokensOut: 20, tokensOut: 30 });

    await writeCodexRollout(['2026', '07', '01'], 'rollout-fast.jsonl', `${text}\n${count('2026-07-01T10:05:00Z', 300, 40, 50)}`);
    const grown = await readMeasuredUsage({ home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:04:30Z', endTime: '2026-07-01T10:06:00Z' });
    expect(grown).toMatchObject({ tokensIn: 100, tokensOut: 20, fastTokensIn: 100, fastTokensOut: 20 });
    expect(grown.speedRepairIds).toBeUndefined();
    expect(snapshotUsageClaims().codexHighWater[0][1]).toMatchObject({ fastTokensIn: 180, fastTokensOut: 40, tokensOut: 50 });
  });

  it('invalidates compressed metadata on growth and refuses conflicting or partial copies without advancing claims', async () => {
    const { zstdCompressSync, createZstdDecompress } = await import('node:zlib');
    const { readCodexAccountingSources } = await import('../codexUsageSources.js');
    const archive = join(home, '.codex', 'archived_sessions');
    await mkdir(archive, { recursive: true });
    const path = join(archive, 'copy.jsonl.zst');
    const text = codexRollout({ timestamp: '2026-07-01T10:01:00Z', input: 100, cached: 20, output: 50 });
    await writeFile(path, zstdCompressSync(text));
    const decompress = vi.fn(() => createZstdDecompress());
    const first = await readCodexAccountingSources({ home, decompress });
    const second = await readCodexAccountingSources({ home, decompress });
    expect(first.coverage.complete).toBe(true);
    expect(second.revision).toBe(first.revision);
    expect(decompress).toHaveBeenCalledTimes(1);
    await writeFile(path, zstdCompressSync(text.replace('"output_tokens":50', '"output_tokens":60')));
    const changed = await readCodexAccountingSources({ home, decompress });
    expect(changed.revision).not.toBe(first.revision);
    expect(decompress).toHaveBeenCalledTimes(2);
    await writeFile(join(archive, 'old.jsonl'), text);
    const args = { home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:02:00Z' };
    await expect(readMeasuredUsage(args)).rejects.toMatchObject({ code: 'CODEX_SOURCES_INCOMPLETE' });
    expect(snapshotUsageClaims().codexHighWater).toEqual([]);
    await rm(join(archive, 'old.jsonl'));
    await writeFile(path, Buffer.from('truncated compression'));
    await expect(readMeasuredUsage(args)).rejects.toMatchObject({ code: 'CODEX_SOURCES_INCOMPLETE' });
    expect(snapshotUsageClaims().codexHighWater).toEqual([]);
    await writeFile(path, zstdCompressSync(text));
    expect(await readMeasuredUsage(args)).toMatchObject({ tokensOut: 50 });
  });

  it('advances no claim when one matching session can no longer be loaded, then bills every session on the retry', async () => {
    const { readCodexAccountingSources } = await import('../codexUsageSources.js');
    const rollout = (id, output) => codexRollout({ timestamp: '2026-07-01T10:01:00Z', input: 100, cached: 20, output }).replace('rollout-1', id);
    await writeCodexRollout(['sessions'], 'first.jsonl', rollout('first-session', 50));
    await writeCodexRollout(['sessions'], 'second.jsonl', rollout('second-session', 70));
    const args = { home, workspacePath: WORKSPACE, family: 'codex', startTime: '2026-07-01T10:00:00Z', endTime: '2026-07-01T10:02:00Z' };
    const { sessions } = await readCodexAccountingSources({ home });
    expect(sessions).toHaveLength(2);
    // The first session still loads; the second's stored projection has gone.
    const real = await sessions[0].loadRecords();
    inventoryStore.reads = [Promise.resolve({ fingerprint: sessions[0].fingerprint, records: real }), Promise.resolve(null)];
    await expect(readMeasuredUsage(args)).rejects.toMatchObject({ code: 'CODEX_SOURCES_INCOMPLETE', issues: { source_changed: 1 } });
    expect(snapshotUsageClaims().codexHighWater).toEqual([]);
    expect(await readMeasuredUsage(args)).toMatchObject({ tokensOut: 120 });
  });

  it('reportedRunUsage preserves base, long-context, and speed token tiers while excluding messages', async () => {
    const { reportedRunUsage } = await import('./usageReconciler.js');
    expect(reportedRunUsage({
      reportedUsage: {
        messages: 99,
        tokensIn: 1000,
        tokensOut: 250,
        cacheReadTokens: 400,
        cacheWriteTokens: 50,
        longTokensIn: 1000,
        fastTokensIn: 600,
        fastTokensOut: 150,
        ultrafastTokensIn: 200,
        ultrafastCacheReadTokens: 100,
      },
    })).toEqual({
      tokensIn: 1000,
      tokensOut: 250,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
      longTokensIn: 1000,
      fastTokensIn: 600,
      fastTokensOut: 150,
      ultrafastTokensIn: 200,
      ultrafastCacheReadTokens: 100,
      source: 'measured',
    });
  });
});
