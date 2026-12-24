/**
 * Assist sorting on the classifier rung (`github-notification-sort`).
 *
 * The untrusted-content ladder, the router and the registry run for real. Only
 * the edges are doubled: the database, `gh`, the abuse guard, the two engines
 * (their status reads and their scoring), the feature flag and the chat
 * provider's HTTP call. The database-backed
 * behavior of Assist is covered by `githubNotifications.db.test.js`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(), tx: vi.fn(), gh: vi.fn(), scan: vi.fn(), fetch: vi.fn(), read: vi.fn(),
  providers: vi.fn(), decide: vi.fn(), laya: vi.fn(), feature: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
}));
vi.mock('../../lib/db.js', () => ({ query: mocks.query, withTransaction: async (run) => run({ query: mocks.tx }) }));
vi.mock('./ghCli.js', () => ({ execGh: mocks.gh }));
vi.mock('../modelAbuseGuard.js', () => ({ runModelAbuseScan: mocks.scan }));
vi.mock('../settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('../provider/providers.js', () => ({ getAllProviders: mocks.providers }));
vi.mock('../provider/providerExecutionReadiness.js', () => ({ ensureProviderReadyForExecution: async () => ({ success: true }) }));
vi.mock('../jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-notification-sort-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));
// `lib/jevPaths.js` reads the data root from here: the examples a sort keeps land in the same temp root.
vi.mock('../../lib/paths.js', async (original) => makeProxy(await original()));

import { JEV_DECISIONS, jevHypotheses } from '../../lib/jevDecisions.js';
import { decisionExampleKey } from '../../lib/decisionExamples.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { assistAccountNotifications, learnSortReversal, presentNotificationEvidence } = await import('./githubNotificationAssist.js');
const { settleDecisionExamples } = await import('../decisionExamples.js');
const { resetJevShadowCache } = await import('../jevRouter.js');
const { resetDecisionEngineStates } = await import('../decisionEngines.js');

const SORT = 'github-notification-sort';
const account = { id: 'account-1', host: 'github.com', mode: 'assist', trust: 'public', agentRules: [] };
const row = {
  thread_id: 'thread-1', decision: 'needs-you', evidence: { rule: 'default' },
  repo_full_name: 'example-org/example-repo', reason: 'subscribed', subject_type: 'Issue', subject_title: 'Example thread',
  subject_api_url: 'https://api.github.com/repos/example-org/example-repo/issues/1',
  latest_comment_api_url: 'https://api.github.com/repos/example-org/example-repo/issues/comments/2',
};
const local = { id: 'local', type: 'api', enabled: true, endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'example-text' };
const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const counters = async () => JSON.parse(await readFile(shadowFile, 'utf8')).decisions[SORT];
/** One engine's stored counters. `bins` maps a margin bin to its `[compared, agreed]` counts. */
const tally = ({ bins = {}, ...row }) => ({
  observed: 0, decided: 0, abstained: 0, unavailable: 0, compared: 0, agreed: 0, ...row,
  bins: Array.from({ length: 10 }, (_, bin) => ({ compared: bins[bin]?.[0] ?? 0, agreed: bins[bin]?.[1] ?? 0 })),
});

const withMode = (jevMode) => mocks.read.mockResolvedValue({
  corrupt: false, settings: { untrustedContent: { sources: { 'github-notification': { jevMode } } } },
});
const chatSays = (verdict) => mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ verdict }) }, finish_reason: 'stop' }],
})));
/** A Jev verdict naming one option of the decision by its registered hypothesis. */
const jevSays = (value, margin) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.9, margin,
  choice: JEV_DECISIONS[SORT].options.find((option) => option.value === value).hypothesis,
});
/** Which engines are installed and ready. Only a ready engine is asked. */
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};
const jevAbstains = () => mocks.decide.mockResolvedValue({ ok: true, choice: null, confidence: null, margin: 0.02, abstained: true });
/** A Laya verdict naming one option by its registered choice. */
const layaSays = (value, margin) => {
  const { options } = JEV_DECISIONS[SORT];
  const winner = options.find((option) => option.value === value).choice;
  const rest = (1 - margin) / options.length;
  mocks.laya.mockResolvedValue({ ok: true, elapsedMs: 4, answers: { decision: {
    ok: true, classifier: 'laya-mlx', choice: winner, abstained: false, margin, entropyConfidence: 0.4,
    scores: options.map((option) => ({ option: option.choice, probability: option.choice === winner ? rest + margin : rest })),
  } } });
};

/** Run one Assist pass over the one undecided thread and report what it wrote for it. */
async function sortOnce() {
  mocks.tx.mockClear();
  const result = await assistAccountNotifications(account, {}, { act: vi.fn() });
  const [update, ...later] = mocks.tx.mock.calls;
  return {
    sorted: result.sorted,
    decision: update[1][2],
    rule: update[1][3],
    ai: JSON.parse(update[1][4]),
    triagedEvent: later.some(([sql]) => sql.includes('github_notification_events')),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  // The first read is the undecided batch; the action pass finds nothing to do.
  mocks.query.mockImplementation(async (sql) => ({ rows: sql.includes(`evidence->>'rule' = 'default'`) ? [row] : [] }));
  mocks.tx.mockResolvedValue({ rowCount: 1 });
  mocks.gh.mockImplementation(async (args) => JSON.stringify(args.some((arg) => String(arg).includes('/comments/'))
    ? { author: 'example-user', body: 'Synthetic latest comment.' }
    : { title: 'Example thread', body: 'Synthetic thread body.' }));
  mocks.scan.mockResolvedValue({ ok: true, safe: true });
  mocks.providers.mockResolvedValue({ providers: [local] });
  mocks.feature.mockResolvedValue(true);
  enginesReady({ jev: true, laya: false });
  mocks.read.mockResolvedValue({ corrupt: false, settings: {} });
  chatSays('done');
  await rm(shadowFile, { force: true });
  // A previous case's example write is not awaited by the sort that started it.
  await settleDecisionExamples();
  await rm(join(tempRoot, 'jev'), { recursive: true, force: true });
  resetJevShadowCache();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await settleDecisionExamples();
  cleanup();
});

describe('Assist sorting on the classifier rung', () => {
  it('ships in shadow: the chat verdict is applied unchanged and the classifier is only compared with it', async () => {
    jevSays('surface', 0.9);
    const sorted = await sortOnce();
    const screened = mocks.scan.mock.calls[0][0];
    expect(sorted).toEqual({
      sorted: 1, decision: 'suggest-done', rule: 'ai-done', ai: { verdict: 'done', exampleKey: decisionExampleKey(SORT, screened.content) }, triagedEvent: true,
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    // The classifier reads exactly the text the abuse guard screened, with the registered wording.
    expect(screened).toMatchObject({ source: 'github-notification' });
    expect(JSON.parse(screened.content)).toMatchObject({ title: 'Example thread', latestComment: { author: 'example-user' } });
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({ premise: screened.content, options: jevHypotheses(SORT) }));
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1, compared: 1, agreed: 0, bins: { 9: [1, 0] } }) });
  });

  it('keeps the chat verdict as an example, and an operator reopening the thread relabels it as surface', async () => {
    jevSays('surface', 0.9);
    const { ai } = await sortOnce();
    await settleDecisionExamples();
    const examples = async () => {
      const rows = await Promise.all(['train.jsonl', 'gold.jsonl'].map((name) => readFile(join(tempRoot, 'jev', 'decision-corpora', SORT, name), 'utf8')));
      return rows.join('\n').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    };
    const premise = mocks.scan.mock.calls[0][0].content;
    const value = (row) => JEV_DECISIONS[SORT].options[row.label].value;
    expect((await examples()).map((row) => [row.context, value(row), row.source])).toEqual([[premise, 'done', 'chat']]);
    // Tagged with the account, so removing it can erase the example.
    expect((await examples())[0].accountId).toBe(account.id);

    // A reversal of a sort that is not `done` or `suggest-mute`, or by an action that does not undo one, changes nothing.
    learnSortReversal({ evidence: { rule: 'ai-surface', ai } }, 'reopen');
    learnSortReversal({ evidence: { rule: 'ai-done', ai } }, 'done');
    learnSortReversal({ evidence: { rule: 'ai-done', ai: { verdict: 'done' } } }, 'reopen');
    // Long enough for a relabel to load the store and start, had one been asked for.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await settleDecisionExamples();
    expect((await examples()).map(value)).toEqual(['done']);

    learnSortReversal({ evidence: { rule: 'ai-done', ai } }, 'reopen');
    await vi.waitFor(async () => {
      await settleDecisionExamples();
      expect((await examples()).map((row) => [value(row), row.source])).toEqual([['surface', 'operator']]);
    });
    // The key stays on the row and out of the thread's API evidence.
    expect(presentNotificationEvidence({ rule: 'ai-done', ai })).toEqual({ rule: 'ai-done', ai: { verdict: 'done' } });
  });

  it('records shadow agreement under the engine that answered, and never lets Laya-MLX act', async () => {
    enginesReady({ jev: false, laya: true });
    layaSays('done', 0.95);
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-done', ai: { verdict: 'done' } });
    expect(await counters()).toEqual({ 'laya-mlx': tally({ observed: 1, decided: 1, compared: 1, agreed: 1, bins: { 9: [1, 1] } }) });

    // Under prefer a confident Laya verdict still does not sort the thread: the chat model does.
    withMode('prefer');
    layaSays('suggest-mute', 0.99);
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-done', rule: 'ai-done', ai: { verdict: 'done' } });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect((await counters())['laya-mlx']).toMatchObject({ observed: 2, compared: 2, agreed: 1 });
  });

  it('under prefer, a decided thread makes no provider call and records which engine sorted it', async () => {
    withMode('prefer');
    jevSays('done', 0.5);
    expect(await sortOnce()).toEqual({
      sorted: 1, decision: 'suggest-done', rule: 'ai-done', ai: { verdict: 'done', exampleKey: expect.any(String), engine: 'jev' }, triagedEvent: true,
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await counters()).toEqual({ jev: tally({ observed: 1, decided: 1 }) });
  });

  it('under prefer, an abstention falls back to the chat model', async () => {
    withMode('prefer');
    jevAbstains();
    chatSays('suggest-mute');
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-mute', rule: 'ai-suggest-mute', ai: { verdict: 'suggest-mute' } });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect((await counters()).jev).toMatchObject({ observed: 1, abstained: 1, compared: 0 });
  });

  it('holds done and suggest-mute to wider margins than surface', async () => {
    withMode('prefer');
    chatSays('surface');
    // 0.55 clears the decision floor and the `done` floor, but not the 0.6 a mute needs.
    jevSays('suggest-mute', 0.55);
    expect(await sortOnce()).toMatchObject({ decision: 'surface', rule: 'ai-surface', ai: { verdict: 'surface' } });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    jevSays('suggest-mute', 0.6);
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-mute', ai: { verdict: 'suggest-mute', engine: 'jev' } });
    // 0.3 keeps a thread with the operator but does not mark one done.
    jevSays('done', 0.3);
    expect(await sortOnce()).toMatchObject({ decision: 'surface', ai: { verdict: 'surface' } });
    jevSays('surface', 0.3);
    expect(await sortOnce()).toMatchObject({ decision: 'surface', ai: { verdict: 'surface', engine: 'jev' } });
    // Only the two abstentions reached the chat model.
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('under only, an abstention leaves the thread with the operator and calls no provider', async () => {
    withMode('only');
    jevSays('suggest-mute', 0.55);
    const sorted = await sortOnce();
    expect(sorted).toMatchObject({ sorted: 0, decision: null, rule: null, triagedEvent: false });
    expect(sorted.ai).toEqual({ skipped: 'untrusted-content-jev-abstained', retryAfter: expect.any(String) });
    expect(mocks.fetch).not.toHaveBeenCalled();

    jevSays('done', 0.5);
    expect(await sortOnce()).toMatchObject({ sorted: 1, decision: 'suggest-done', ai: { verdict: 'done', engine: 'jev' } });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('asks no classifier when the feature is off or the source is disabled', async () => {
    mocks.feature.mockResolvedValue(false);
    withMode('prefer');
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-done', ai: { verdict: 'done' } });
    mocks.feature.mockResolvedValue(true);
    withMode('disabled');
    expect(await sortOnce()).toMatchObject({ decision: 'suggest-done', ai: { verdict: 'done' } });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
    const stored = JSON.parse(await readFile(shadowFile, 'utf8'));
    expect(stored.decisions).toEqual({});
    expect(stored.activity[SORT].notAsked).toEqual({ 'feature-off': 1, 'integration-off': 1 });
  });

  it('shows text the abuse guard blocked to neither the classifier nor the chat model', async () => {
    withMode('prefer');
    jevSays('done', 0.9);
    mocks.scan.mockResolvedValue({ ok: true, safe: false, code: 'untrusted-content-blocked' });
    const sorted = await sortOnce();
    // A refusal of the text itself is final: no retry is scheduled.
    expect(sorted).toEqual({ sorted: 0, decision: null, rule: null, ai: { skipped: 'untrusted-content-blocked' }, triagedEvent: false });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('Assist under "Leave in the inbox" rules', () => {
  const rule = (repo, action, kind = 'issue-activity') => ({ id: `${kind}-${repo}-${action}`, kind, repo, action });
  const thread = (thread_id, over = {}) => ({ ...row, thread_id, state: 'open', trust: 'trusted', suspect: false, ...over });

  /** One pass over the given undecided and actionable rows: which were sorted, and what was written. */
  async function assist(agentRules, { undecided = [], actionable = [] }) {
    mocks.tx.mockClear();
    mocks.query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT 1')) return { rowCount: 1, rows: [] };
      if (sql.includes('SELECT * FROM github_notifications')) return { rows: undecided };
      return { rows: actionable };
    });
    const act = vi.fn(async () => {});
    await assistAccountNotifications({ ...account, agentRules }, {}, { act });
    return {
      sorted: mocks.tx.mock.calls.filter(([sql]) => sql.startsWith('UPDATE')).map(([, params]) => params[1]),
      acted: Object.fromEntries(act.mock.calls.map(([id, action]) => [id, action])),
    };
  }

  it('neither sorts, marks done nor mutes an open thread, and still clears closed and repeated ones', async () => {
    const kept = [
      ...['suggest-done', 'suggest-mute', 'handled-by-pr-workflow'].map((decision) => thread(decision, { decision })),
      thread('learned', { decision: 'suggest-mute', rule: 'learned' }),
    ];
    const cleared = [
      thread('closed', { decision: 'suggest-mark-read' }),
      thread('repeat', { decision: 'duplicate' }),
      thread('merged-own-pr', { decision: 'handled-by-pr-workflow', evidence: { subjectState: 'merged' } }),
    ];
    // More kept threads than a run sorts, ahead of one no rule covers.
    const undecided = [...Array.from({ length: 12 }, (_, n) => thread(`open-${n}`)), thread('uncovered', { repo_full_name: 'other-org/repo' })];
    expect(await assist([rule('example-org/*', 'leave')], { undecided, actionable: [...kept, ...cleared] })).toEqual({
      sorted: ['uncovered'],
      acted: { closed: 'done', repeat: 'done', 'merged-own-pr': 'done' },
    });
  });

  it('lets the more specific rule win, reason rules before subject rules', async () => {
    const actionable = [thread('t', { decision: 'suggest-done' })];
    const repo = row.repo_full_name;
    const run = (rules) => assist(rules, { undecided: [thread('u')], actionable });
    expect(await run([rule('*', 'done'), rule(repo, 'leave')])).toEqual({ sorted: [], acted: {} });
    expect(await run([rule('*', 'leave'), rule(repo, 'done')])).toEqual({ sorted: ['u'], acted: { t: 'done' } });
    expect(await run([rule(repo, 'done'), rule('*', 'leave', 'reason-subscribed')])).toEqual({ sorted: [], acted: {} });
  });

  it('keeps the fixed table for a thread with no rule or an agent rule', async () => {
    const actionable = [thread('t', { decision: 'suggest-done' })];
    for (const rules of [[], [rule('*', 'agent')]]) {
      expect(await assist(rules, { undecided: [thread('u')], actionable })).toEqual({ sorted: ['u'], acted: { t: 'done' } });
    }
  });
});
