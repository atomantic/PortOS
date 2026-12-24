import { jevEvents } from './jevEvents.js';
/**
 * The jev rung of the screen → reason → validate ladder.
 *
 * Kept in its own file rather than folded into `untrustedContent.test.js`
 * because every case here needs the scorer and the instance-feature gate
 * doubled, and that suite's whole point is that the chat path is unchanged when
 * neither exists.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from '../lib/schema/index.js';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  scan: vi.fn(), fetch: vi.fn(), read: vi.fn(), providers: vi.fn(),
  decide: vi.fn(), feature: vi.fn(), laya: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
}));
vi.mock('./modelAbuseGuard.js', () => ({ runModelAbuseScan: mocks.scan }));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('./provider/providers.js', () => ({ getAllProviders: mocks.providers }));
vi.mock('./provider/providerExecutionReadiness.js', () => ({ ensureProviderReadyForExecution: async () => ({ success: true }) }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
// The second engine is doubled so no case can reach a real Laya runtime on the host.
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
// The counters store runs for real against a temp data root, so these
// assertions describe the bytes an install would actually keep — which is the
// point of the privacy case below.
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-jev-shadow-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
// `lib/jevPaths.js` reads the data root from here: the labelled examples a comparison keeps land in the temp root too.
vi.mock('../lib/paths.js', async (original) => makeProxy(await original()));

import { JEV_DECISIONS, jevHypotheses, jevTemplateHypotheses, jevTemplateLayaWording } from '../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer, so the
// mock factory would run before the temp data root exists.
const { jevBatchGate, runUntrustedContentAnalysis } = await import('./untrustedContent.js');
const jevRouter = await import('./jevRouter.js');
const { resetDecisionEngineStates } = await import('./decisionEngines.js');
const { resetJevShadowCache, recordJevObservations, readJevDecisionStats, runJevDecision, runJevTemplateDecision } = jevRouter;

const local = { id: 'local', type: 'api', enabled: true, endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'example-text' };
const dispositionSchema = z.object({
  disposition: z.enum(['inspect-trusted-change', 'defer']),
  concerns: z.array(z.enum(['prompt-injection'])).max(1),
}).strict();
const jevPlan = {
  decisions: [{ id: 'forge-maintenance-disposition', premise: 'Example discussion about a merged change.' }],
  toValue: (choices) => ({ disposition: choices['forge-maintenance-disposition'], concerns: [] }),
  fromValue: (value) => ({ 'forge-maintenance-disposition': value.disposition }),
};
const args = {
  content: 'Example discussion about a merged change.',
  prompt: 'Return {"disposition":"defer","concerns":[]}.',
  // GitHub also requires a text security-model verdict, covered separately.
  source: 'stacker-news',
  responseSchema: dispositionSchema,
};
const completion = (text) => new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));

/** A scorer verdict naming one option of a shipped decision by its hypothesis. */
const chose = (decisionId, value, margin) => {
  const option = JEV_DECISIONS[decisionId].options.find((entry) => entry.value === value);
  return { ok: true, choice: option.hypothesis, confidence: 0.9, margin, abstained: false };
};
const abstained = (margin = 0.01) => ({ ok: true, choice: null, confidence: null, margin, abstained: true });

const withPolicy = (policy) => mocks.read.mockResolvedValue({
  corrupt: false, settings: { untrustedContent: { defaults: policy } },
});

const JEV_STATUS = {
  ready: { ready: true, setupState: 'ready' },
  'not-installed': { ready: false, setupState: 'not-installed' },
  'needs-repair': { ready: false, setupState: 'incomplete' },
};
const LAYA_STATUS = {
  ready: { supported: true, ready: true, installing: false, installError: null },
  'not-installed': { supported: true, ready: false, installing: false, installError: null },
  'needs-repair': { supported: true, ready: false, installing: false, installError: 'laya-install-model-failed' },
};
/** Put each engine in a state the status reads report, and forget what the seam remembered. */
const engines = (jev, laya) => {
  mocks.jevStatus.mockResolvedValue(JEV_STATUS[jev]);
  mocks.layaStatus.mockResolvedValue(LAYA_STATUS[laya]);
  resetDecisionEngineStates();
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.read.mockResolvedValue({ corrupt: false, settings: {} });
  mocks.providers.mockResolvedValue({ providers: [local] });
  mocks.scan.mockResolvedValue({ ok: true, safe: true });
  mocks.feature.mockResolvedValue(true);
  engines('ready', 'ready');
  mocks.laya.mockResolvedValue({ ok: false, code: 'laya-not-ready' });
  mocks.fetch.mockReset().mockImplementation(async () => completion('{"disposition":"defer","concerns":[]}'));
  await rm(shadowFile, { force: true });
  resetJevShadowCache();
});
afterEach(() => vi.unstubAllGlobals());
// An example write is not awaited by the comparison that starts it: let the last one land before the root goes.
afterAll(async () => {
  const { settleDecisionExamples } = await import('./decisionExamples.js');
  await settleDecisionExamples();
  cleanup();
});

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const readShadow = async () => JSON.parse(await readFile(shadowFile, 'utf8'));
/** Stored margin bins. `counts` maps a bin to its `[compared, agreed]` counts. */
const bins = (counts = {}) => Array.from({ length: 10 }, (_, bin) => ({ compared: counts[bin]?.[0] ?? 0, agreed: counts[bin]?.[1] ?? 0 }));

describe('jev rung of the untrusted-content ladder', () => {
  it('answers from the scorer with zero provider calls, and asks the shipped hypotheses in order', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'defer', 0.8));
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, via: 'jev', engine: 'jev', value: { disposition: 'defer', concerns: [] } });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({
      options: jevHypotheses('forge-maintenance-disposition'),
    }));
  });

  it('disabled source uses chat without shadow scoring in both analysis paths', async () => {
    withPolicy({ jevMode: 'disabled' });
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: true });
    const gate = await jevBatchGate({ content: args.content, source: args.source,
      items: [{ key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] }],
    });
    await gate.measure?.({ a: { 'issue-comment-reply': 'none' } });
    expect(gate.pending).toHaveLength(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('measures a qualifying PR only after a compatible security assessment and a valid disposition', async () => {
    const { screenForgeMaintenance } = await import('./forgeMaintenanceEvidence.js');
    const item = { number: 7, state: 'open', user: { login: 'operator' }, title: 'Sample', body: 'Example' };
    const runGh = async args => JSON.stringify(args.at(-1) === 'user' ? item.user
      : args.includes('--paginate') ? [[]] : item);
    const run = () => screenForgeMaintenance({
      records: [{ number: 7 }], kind: 'pr', host: 'forge.example.com', repoFullName: 'operator/project', runGh,
    });
    mocks.providers.mockResolvedValue({ providers: [{ ...local, numCtx: 4096 }] });
    expect(await run()).toMatchObject({ ok: false, code: 'untrusted-content-context-too-small' });
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect((await readJevDecisionStats()).decisions[0].notAsked).toEqual({ 'input-over-limit': 1 });
    mocks.providers.mockResolvedValue({ providers: [{ ...local, numCtx: 16384 }] });
    const reply = content => new Response(JSON.stringify({ message: { content }, done: true, done_reason: 'stop' }));
    mocks.fetch.mockResolvedValueOnce(reply('{"verdict":"uncertain","reason":"Example"}'));
    expect(await run()).toMatchObject({ ok: false, code: 'security-model-uncertain' });
    expect(mocks.decide).not.toHaveBeenCalled();
    mocks.fetch.mockResolvedValueOnce(reply('{"verdict":"compatible","reason":"Example"}'))
      .mockResolvedValueOnce(reply('{"disposition":"defer","concerns":[]}'));
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'inspect-trusted-change', 0.95));
    expect(await run()).toMatchObject({ ok: false, code: 'maintenance-discussion-deferred' });
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: 'forge-maintenance-disposition', lastAskedAt: expect.any(String), observed: 1, agreed: 0 },
    ]);
  });

  it('records failed shadow chat without scoring single or batch premises', async () => {
    withPolicy({ jevMode: 'off' });
    mocks.fetch.mockResolvedValueOnce(completion('bad response'));
    expect((await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).ok).toBe(false);
    const gate = await jevBatchGate({ content: args.content, source: args.source,
      items: [{ key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] }],
    });
    await gate.noChatAnswer('untrusted-content-context-too-small');
    expect(mocks.decide).not.toHaveBeenCalled();
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: 'forge-maintenance-disposition', lastAskedAt: null, notAsked: { 'no-chat-answer': 1 } },
      { decisionId: 'issue-comment-reply', lastAskedAt: null, notAsked: { 'input-over-limit': 1 } },
    ]);
  });

  it('never consults the scorer for content phase 1 blocked', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.scan.mockResolvedValue({ ok: true, safe: false, code: 'model-abuse-detected' });
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: false });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    // Same guarantee on the batch entry point, which screens for itself.
    mocks.decide.mockClear();
    const gate = await jevBatchGate({
      content: args.content, source: args.source,
      items: [{ key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] }],
    });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(gate.decided.size).toBe(0);
    expect(gate.pending).toHaveLength(1);
  });

  it('holds a destructive option to a wider margin than the option beside it', async () => {
    withPolicy({ jevMode: 'prefer' });
    // 0.30 clears `message-triage`'s 0.25 decision floor but not `delete`'s own
    // 0.60 floor, so the same margin decides for `archive` and abstains for
    // `delete`. Without the per-option floor the mail would be discarded.
    mocks.decide.mockResolvedValue(chose('message-triage', 'delete', 0.3));
    const discard = await jevBatchGate({
      content: args.content, source: 'email',
      items: [{ key: 'a', premise: 'x', decisionIds: ['message-triage'] }],
    });
    expect(discard.decided.size).toBe(0);
    mocks.decide.mockResolvedValue(chose('message-triage', 'archive', 0.3));
    const file = await jevBatchGate({
      content: args.content, source: 'email',
      items: [{ key: 'a', premise: 'x', decisionIds: ['message-triage'] }],
    });
    expect(file.decided.get('a')).toEqual({ 'message-triage': 'archive' });
  });

  it('lets the operator margin raise a floor but never lower one', async () => {
    mocks.decide.mockResolvedValue(chose('issue-comment-reply', 'none', 0.3));
    withPolicy({ jevMode: 'prefer', jevMinMargin: 0 });
    const relaxed = await jevBatchGate({
      content: args.content, source: args.source,
      items: [{ key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] }],
    });
    // A 0 setting cannot drop the decision's own 0.20 floor, and 0.30 clears it.
    expect(relaxed.decided.get('a')).toEqual({ 'issue-comment-reply': 'none' });
    expect(mocks.decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: 0.2 }));
    withPolicy({ jevMode: 'prefer', jevMinMargin: 0.5 });
    const strict = await jevBatchGate({
      content: args.content, source: args.source,
      items: [{ key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] }],
    });
    expect(strict.decided.size).toBe(0);
    expect(mocks.decide).toHaveBeenLastCalledWith(expect.objectContaining({ minMargin: 0.5 }));
  });

  it('falls back to the chat model on an abstention, and skips with a reason under only', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.decide.mockResolvedValue(abstained());
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: true, providerId: 'local' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    withPolicy({ jevMode: 'only' });
    mocks.fetch.mockClear();
    const skipped = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(skipped).toMatchObject({ ok: false, code: 'untrusted-content-jev-abstained' });
    // NOT coerced into `defer` — a skip has to stay distinguishable from a
    // verdict, or "cannot tell" silently becomes a decision nobody made.
    expect(skipped.value).toBeUndefined();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('takes the chat path untouched when the feature is off, and measures without changing the answer', async () => {
    withPolicy({ jevMode: 'off' });
    mocks.feature.mockResolvedValue(false);
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: true, providerId: 'local' });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
    expect((await readJevDecisionStats()).decisions).toMatchObject([
      { decisionId: 'forge-maintenance-disposition', observed: 0, lastAskedAt: null, notAsked: { 'feature-off': 1 } },
    ]);

    // Feature on, mode off: the chat model still answers, and the scorer's
    // discarded verdict is folded into counters afterwards.
    mocks.feature.mockResolvedValue(true);
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'defer', 0.9));
    const shadowed = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(shadowed).toMatchObject({ ok: true, providerId: 'local', value: { disposition: 'defer' } });
    expect(shadowed.via).toBeUndefined();
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect((await readShadow()).decisions['forge-maintenance-disposition'].jev)
      .toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 1 });
  });

  it('records counts only — never a premise, a body or a choice tied to one', async () => {
    withPolicy({ jevMode: 'off' });
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'inspect-trusted-change', 0.9));
    await runUntrustedContentAnalysis({
      ...args,
      content: 'Example discussion with a distinctive marker phrase.',
      jev: {
        ...jevPlan,
        decisions: [{ id: 'forge-maintenance-disposition', premise: 'Example discussion with a distinctive marker phrase.' }],
      },
    });
    const serialized = await readFile(shadowFile, 'utf8');
    expect(serialized).not.toContain('distinctive marker phrase');
    // Neither side's verdict is kept — only that they differed. A stored
    // `inspect-trusted-change` would say which discussions a local scorer was
    // willing to release, which is a claim about the content itself.
    expect(serialized).not.toContain('inspect-trusted-change');
    expect(serialized).not.toContain('defer');
    // The chat model said `defer` and the scorer said `inspect-trusted-change`:
    // counted as a disagreement, with neither verdict retained.
    expect(JSON.parse(serialized).decisions['forge-maintenance-disposition'].jev).toMatchObject({ compared: 1, agreed: 0 });
    // The margin is kept as its bin's count and nothing else: every stored counter is a non-negative integer.
    // `decisions` only: `updatedAt` is a timestamp that can contain any digits.
    expect(JSON.stringify(JSON.parse(serialized).decisions)).not.toContain('0.9');
    const leaves = [];
    const walk = (node) => (node && typeof node === 'object' ? Object.values(node).forEach(walk) : leaves.push(node));
    walk(JSON.parse(serialized).decisions);
    expect(leaves.length).toBeGreaterThan(20);
    expect(leaves.every((leaf) => Number.isInteger(leaf) && leaf >= 0)).toBe(true);
  });

  it('in shadow, compares the leader of a below-floor score in its margin bin without changing the answer', async () => {
    withPolicy({ jevMode: 'off' });
    // Under the decision's 0.25 floor: no verdict, but the leader (`defer`) is what the chat model said.
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'defer', 0.12));
    const shadowed = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(shadowed).toEqual(expect.objectContaining({ ok: true, providerId: 'local', value: { disposition: 'defer', concerns: [] } }));
    expect(shadowed.via).toBeUndefined();
    // A measuring run asks Jev for its leader under any margin.
    expect(mocks.decide.mock.calls[0][0].minMargin).toBe(0);
    expect((await readShadow()).decisions['forge-maintenance-disposition'].jev)
      .toEqual({ observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0, bins: bins({ 1: [1, 1] }) });

    // Over the decision floor, under `inspect-trusted-change`'s own: still no verdict, and the leader disagreed.
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'inspect-trusted-change', 0.45));
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toEqual(expect.objectContaining({ value: { disposition: 'defer', concerns: [] } }));
    expect((await readShadow()).decisions['forge-maintenance-disposition'].jev)
      .toEqual({ observed: 2, decided: 0, abstained: 2, unavailable: 0, compared: 0, agreed: 0, bins: bins({ 1: [1, 1], 4: [1, 0] }) });
  });

  it('in prefer, never hands a below-floor leader to the acting run, and counts that abstention uncompared', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.decide.mockResolvedValue(abstained(0.12));
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, providerId: 'local' });
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(mocks.decide.mock.calls[0][0].minMargin).toBe(0.25);
    expect((await readShadow()).decisions['forge-maintenance-disposition'].jev)
      .toEqual({ observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0, bins: bins() });
  });

  it('fills margin bins from a shadow batch the same way', async () => {
    withPolicy({ jevMode: 'off' });
    const items = [
      { key: 'a', premise: 'first', decisionIds: ['issue-comment-reply'] },
      { key: 'b', premise: 'second', decisionIds: ['issue-comment-reply'] },
    ];
    mocks.decide
      .mockResolvedValueOnce(chose('issue-comment-reply', 'none', 0.05))
      .mockResolvedValueOnce(chose('issue-comment-reply', 'none', 0.8));
    const gate = await jevBatchGate({ content: args.content, source: args.source, items });
    expect(gate.decided.size).toBe(0);
    expect(gate.pending).toHaveLength(2);
    await gate.measure({ a: { 'issue-comment-reply': 'none' }, b: { 'issue-comment-reply': 'reply' } });
    expect((await readShadow()).decisions['issue-comment-reply'].jev)
      .toEqual({ observed: 2, decided: 1, abstained: 1, unavailable: 0, compared: 1, agreed: 0, bins: bins({ 0: [1, 1], 8: [1, 0] }) });
  });

  it('resolves only the batch items the scorer settled, and measures the rest against the chat answer', async () => {
    withPolicy({ jevMode: 'prefer' });
    const items = [
      { key: 'a', premise: 'first', decisionIds: ['issue-comment-reply'] },
      { key: 'b', premise: 'second', decisionIds: ['issue-comment-reply'] },
    ];
    mocks.decide
      .mockResolvedValueOnce(chose('issue-comment-reply', 'none', 0.9))
      .mockResolvedValueOnce(abstained());
    const gate = await jevBatchGate({ content: args.content, source: args.source, items });
    expect([...gate.decided.keys()]).toEqual(['a']);
    expect(gate.pending.map((item) => item.key)).toEqual(['b']);
    expect(gate.skipped).toEqual([]);
    await gate.measure({ b: { 'issue-comment-reply': 'reply' } });
    // Two observations, one abstention, and only `b` had a chat verdict to be
    // compared against — `a` never woke the model.
    expect((await readShadow()).decisions['issue-comment-reply'].jev)
      .toMatchObject({ observed: 2, decided: 1, abstained: 1, compared: 0 });
  });

  it('falls through rather than returning a value the caller contract rejects', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'defer', 0.9));
    const result = await runUntrustedContentAnalysis({
      ...args,
      // A plan whose projection does not satisfy the caller's own schema.
      jev: { ...jevPlan, toValue: () => ({ disposition: 'defer' }) },
    });
    expect(result).toMatchObject({ ok: true, providerId: 'local' });
    expect(result.via).toBeUndefined();
  });
});

describe('the second engine on the classifier rung', () => {
  /** A Laya verdict naming one option of a shipped decision by its choice wording. */
  const layaChose = (decisionId, value, margin) => {
    const { options } = JEV_DECISIONS[decisionId];
    const winner = options.find((entry) => entry.value === value).choice;
    const rest = (1 - margin) / options.length;
    return { ok: true, elapsedMs: 4, answers: { decision: {
      ok: true, classifier: 'laya-mlx', choice: winner, abstained: false, margin, entropyConfidence: 0.4,
      scores: options.map((entry) => ({ option: entry.choice, probability: entry.choice === winner ? rest + margin : rest })),
    } } };
  };

  const forge = 'forge-maintenance-disposition';
  // Jev is not installed, so it is never asked: the status read says so before any scoring call.
  const onlyLaya = () => engines('not-installed', 'ready');
  const withPin = (policy, engine) => mocks.read.mockResolvedValue({
    corrupt: false, settings: { untrustedContent: { defaults: policy }, decisionClassifiers: { engine } },
  });
  const firstCall = (mock) => mock.mock.invocationCallOrder[0];

  it('with only Laya, a prefer source on a fixed decision gets the chat model\'s answer and Laya is only compared with it', async () => {
    withPolicy({ jevMode: 'prefer' });
    onlyLaya();
    // A confident Laya release, well over the option's 0.6 floor: it must not release the task.
    mocks.laya.mockResolvedValue(layaChose(forge, 'inspect-trusted-change', 0.95));
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, providerId: 'local', value: { disposition: 'defer', concerns: [] } });
    expect(result.via).toBeUndefined();
    expect(result.engine).toBeUndefined();
    // Laya ran once, after the chat model had answered: a measurement, never a gate.
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.laya).toHaveBeenCalledTimes(1);
    expect(firstCall(mocks.laya)).toBeGreaterThan(firstCall(mocks.fetch));
    const decision = JEV_DECISIONS[forge];
    expect(mocks.laya).toHaveBeenCalledWith({
      premise: jevPlan.decisions[0].premise,
      questions: [{ id: 'decision', instructions: decision.question, options: decision.options.map((option) => option.choice), minMargin: 0.5 }],
    });
    // Its verdict is recorded against the chat answer it disagreed with, and nothing is counted twice.
    expect((await readShadow()).decisions[forge])
      .toEqual({ 'laya-mlx': { observed: 1, decided: 1, abstained: 0, unavailable: 0, compared: 1, agreed: 0, bins: bins({ 9: [1, 0] }) } });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('with only Laya, an only source skips instead of acting on Laya or calling a provider', async () => {
    withPolicy({ jevMode: 'only' });
    onlyLaya();
    mocks.laya.mockResolvedValue(layaChose(forge, 'defer', 0.95));
    const skipped = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(skipped).toMatchObject({ ok: false, code: 'untrusted-content-jev-abstained' });
    expect(skipped.value).toBeUndefined();
    expect(mocks.fetch).not.toHaveBeenCalled();
    // No chat answer exists to compare with, so Laya is not woken at all.
    expect(mocks.laya).not.toHaveBeenCalled();
    expect(mocks.decide).not.toHaveBeenCalled();
    // The skip is counted: an `only` source getting nothing is something the operator has to see.
    expect((await readShadow()).decisions[forge]).toEqual({ jev: expect.objectContaining({ observed: 1, unavailable: 1, compared: 0 }) });
  });

  it('fills the Laya counters in shadow mode without changing the chat answer', async () => {
    withPolicy({ jevMode: 'off' });
    onlyLaya();
    mocks.laya.mockResolvedValue(layaChose(forge, 'defer', 0.8));
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, providerId: 'local', value: { disposition: 'defer' } });
    expect(result.via).toBeUndefined();
    expect((await readShadow()).decisions[forge]['laya-mlx']).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 1 });

    // The batch path measures the same way after the chat model has answered.
    const item = { key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] };
    mocks.laya.mockResolvedValue(layaChose('issue-comment-reply', 'none', 0.9));
    const gate = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
    expect(gate.pending).toEqual([item]);
    await gate.measure({ a: { 'issue-comment-reply': 'reply' } });
    expect((await readShadow()).decisions['issue-comment-reply']['laya-mlx']).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 0 });
  });

  it('with only Laya, a prefer batch leaves every item to the chat model and measures Laya afterwards', async () => {
    withPolicy({ jevMode: 'prefer' });
    onlyLaya();
    const item = { key: 'a', premise: 'x', decisionIds: ['message-triage', 'message-priority'] };
    mocks.laya.mockImplementation(async ({ questions }) => (questions[0].options.length === 4
      ? layaChose('message-triage', 'archive', 0.95)
      : layaChose('message-priority', 'low', 0.95)));
    const gate = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
    expect(gate.decided.size).toBe(0);
    expect(gate.pending).toEqual([item]);
    expect(mocks.laya).not.toHaveBeenCalled();
    await gate.measure({ a: { 'message-triage': 'reply', 'message-priority': 'low' } });
    expect((await readShadow()).decisions).toMatchObject({
      'message-triage': { 'laya-mlx': { decided: 1, compared: 1, agreed: 0 } },
      'message-priority': { 'laya-mlx': { decided: 1, compared: 1, agreed: 1 } },
    });
  });

  it('does not act on an accurate decision under a Laya pin, and never falls back to Jev', async () => {
    withPin({ jevMode: 'prefer' }, 'laya-mlx');
    mocks.decide.mockResolvedValue(chose(forge, 'defer', 0.9));
    mocks.laya.mockResolvedValue(layaChose(forge, 'defer', 0.95));
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, providerId: 'local' });
    expect(result.via).toBeUndefined();
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(firstCall(mocks.laya)).toBeGreaterThan(firstCall(mocks.fetch));
    expect((await readShadow()).decisions[forge]).toEqual({ 'laya-mlx': expect.objectContaining({ decided: 1, compared: 1, agreed: 1 }) });
  });

  it('does not measure a second time after an abstention or a fault', async () => {
    withPolicy({ jevMode: 'prefer' });
    mocks.laya.mockResolvedValue(layaChose(forge, 'defer', 0.95));
    mocks.decide.mockResolvedValue(abstained());
    await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    mocks.decide.mockResolvedValue({ ok: false, code: 'jev-timeout' });
    await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    // One scorer call per run: the acting outcome is what gets measured.
    expect(mocks.decide).toHaveBeenCalledTimes(2);
    expect(mocks.laya).not.toHaveBeenCalled();
    expect((await readShadow()).decisions[forge]).toEqual({ jev: expect.objectContaining({ observed: 2, abstained: 1, unavailable: 1 }) });
  });

  // The probe for the rule: remove the acting filter in `decisionEngineOrder` and every row here decides.
  it('never lets a confident Laya verdict act on any shipped fixed decision, and still measures each one', async () => {
    onlyLaya();
    for (const [id, decision] of Object.entries(JEV_DECISIONS)) {
      expect(decision.profile, id).toBe('accurate');
      for (const option of decision.options) {
        mocks.laya.mockClear();
        mocks.laya.mockResolvedValue(layaChose(id, option.value, 0.99));
        expect(await runJevDecision({ decisionId: id, premise: 'Synthetic premise.' }), `${id}:${option.value}`)
          .toEqual({ ok: false, kind: 'unavailable', code: 'jev-not-installed', measurable: true });
        expect(mocks.laya, `${id}:${option.value}`).not.toHaveBeenCalled();
        expect(await runJevDecision({ decisionId: id, premise: 'Synthetic premise.', measureOnly: true }), `${id}:${option.value}`)
          .toMatchObject({ ok: true, engine: 'laya-mlx' });
      }
    }
  });

  it('returns the first engine\'s abstention as an abstention, without asking the second', async () => {
    withPolicy({ jevMode: 'only' });
    mocks.decide.mockResolvedValue(abstained());
    mocks.laya.mockResolvedValue(layaChose(forge, 'defer', 0.9));
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: false, code: 'untrusted-content-jev-abstained' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('does not resolve an item whose decisions were answered by different engines', async () => {
    withPolicy({ jevMode: 'prefer' });
    const item = { key: 'a', premise: 'x', decisionIds: ['message-triage', 'message-priority'] };
    const verdict = (value, engine) => ({ ok: true, kind: 'decided', value, margin: 0.9, confidence: 0.9, engine });
    // No shipped plan is `fast`, so the two-engine case is staged at the router boundary.
    const scripted = vi.spyOn(jevRouter, 'runJevDecision');
    try {
      scripted.mockResolvedValueOnce(verdict('archive', 'jev')).mockResolvedValueOnce(verdict('low', 'laya-mlx'));
      const mixed = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
      // An action from one model and a priority from another is a pair neither proposed.
      expect(mixed.decided.size).toBe(0);
      expect(mixed.pending).toEqual([item]);
      // Each verdict is still measured against the chat answer, under the engine that gave it.
      await mixed.measure({ a: { 'message-triage': 'archive', 'message-priority': 'high' } });
      expect((await readShadow()).decisions).toMatchObject({
        'message-triage': { jev: { decided: 1, compared: 1, agreed: 1 } },
        'message-priority': { 'laya-mlx': { decided: 1, compared: 1, agreed: 0 } },
      });
      // The same two answers from one engine do resolve it.
      scripted.mockResolvedValueOnce(verdict('archive', 'laya-mlx')).mockResolvedValueOnce(verdict('low', 'laya-mlx'));
      const whole = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
      expect(whole.decided.get('a')).toEqual({ 'message-triage': 'archive', 'message-priority': 'low' });
    } finally {
      scripted.mockRestore();
    }
  });

  it('counts a ready engine that fails mid-call as unavailable, lets the chat model answer, and checks the engine again', async () => {
    withPolicy({ jevMode: 'prefer' });
    engines('ready', 'not-installed');
    mocks.decide.mockResolvedValue({ ok: false, code: 'jev-start-failed' });
    const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(result).toMatchObject({ ok: true, providerId: 'local' });
    expect(result.via).toBeUndefined();
    expect((await readShadow()).decisions[forge]).toEqual({ jev: expect.objectContaining({ observed: 1, unavailable: 1, compared: 0 }) });
    // That failure dropped the remembered state: the next analysis reads the status again, finds
    // the engine broken, and records only a skip.
    expect(mocks.jevStatus).toHaveBeenCalledTimes(1);
    mocks.jevStatus.mockResolvedValue(JEV_STATUS['needs-repair']);
    mocks.decide.mockClear();
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: true, providerId: 'local' });
    expect(mocks.jevStatus).toHaveBeenCalledTimes(2);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect((await readShadow()).decisions[forge].jev).toMatchObject({ observed: 1, unavailable: 1 });
  });
});

describe('the feature is on and no engine is ready', () => {
  const item = { key: 'a', premise: 'x', decisionIds: ['issue-comment-reply'] };
  const stats = vi.fn();
  beforeEach(() => { stats.mockClear(); jevEvents.on('stats', stats); });
  afterEach(() => jevEvents.off('stats', stats));

  const onlySkipsRecorded = async () => {
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
    expect(stats).toHaveBeenCalled();
    expect((await readShadow()).decisions).toEqual({});
    expect((await readJevDecisionStats()).decisions[0].notAsked).toEqual({ 'engine-unavailable': expect.any(Number) });
  };

  it.each([
    ['no engine is installed', 'not-installed', 'not-installed'],
    ['the installed engine needs repair', 'needs-repair', 'not-installed'],
    ['both engines need repair', 'needs-repair', 'needs-repair'],
  ])('answers from the chat model and records only skips when %s, in every mode that may call a provider', async (_label, jev, laya) => {
    for (const jevMode of ['off', 'prefer']) {
      withPolicy({ jevMode });
      engines(jev, laya);
      mocks.fetch.mockClear();
      const result = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
      expect(result).toMatchObject({ ok: true, providerId: 'local', value: { disposition: 'defer', concerns: [] } });
      expect(result.via).toBeUndefined();
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
      // The batch gate leaves every item to the chat model, and its measurement is a no-op.
      const gate = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
      expect(gate.decided.size).toBe(0);
      expect(gate.pending).toEqual([item]);
      expect(gate.skipped).toEqual([]);
      expect(await gate.measure({ a: { 'issue-comment-reply': 'none' } })).toBeNull();
      await onlySkipsRecorded();
    }
    // The readiness came from the status reads, at most once per engine per state.
    expect(mocks.jevStatus).toHaveBeenCalledWith({ reuseProbe: true });
  });

  it('keeps an only source skipping instead of handing it to the chat model, and asks no engine', async () => {
    withPolicy({ jevMode: 'only' });
    engines('needs-repair', 'not-installed');
    const skipped = await runUntrustedContentAnalysis({ ...args, jev: jevPlan });
    expect(skipped).toMatchObject({ ok: false, code: 'untrusted-content-jev-abstained' });
    const gate = await jevBatchGate({ content: args.content, source: args.source, items: [item] });
    expect(gate.pending).toEqual([]);
    expect(gate.skipped).toEqual([item]);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
    // Counted, so the operator can see the source is getting nothing.
    expect((await readShadow()).decisions['forge-maintenance-disposition'].jev).toMatchObject({ observed: 1, unavailable: 1 });
  });

  it('starts answering after an install without a restart', async () => {
    withPolicy({ jevMode: 'prefer' });
    engines('not-installed', 'not-installed');
    expect((await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).via).toBeUndefined();
    await onlySkipsRecorded();
    // The install's own status event is what the seam listens for.
    mocks.jevStatus.mockResolvedValue(JEV_STATUS.ready);
    jevEvents.emit('status', {});
    mocks.decide.mockResolvedValue(chose('forge-maintenance-disposition', 'defer', 0.8));
    expect(await runUntrustedContentAnalysis({ ...args, jev: jevPlan })).toMatchObject({ ok: true, via: 'jev', engine: 'jev' });
  });
});

it('announces aggregate counters only after the durable observation write', async () => {
  const snapshots = [];
  const changed = payload => snapshots.push({ payload, read: readShadow() });
  jevEvents.on('stats', changed);
  try {
    await recordJevObservations({ decisionId: 'scope-adherence', kind: 'decided', agreed: true });
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].payload).toEqual({});
    expect((await snapshots[0].read).decisions['scope-adherence'].jev).toMatchObject({ observed: 1, agreed: 1 });
    await recordJevObservations({ decisionId: 'unknown-decision', kind: 'decided' });
    expect(snapshots).toHaveLength(1);
  } finally {
    jevEvents.off('stats', changed);
  }
});

describe('template decisions (managed reply option choice)', () => {
  const options = [{ id: 'yes', text: 'Send the schedule' }, { id: 'no', text: 'Cancel the meeting' }];
  const hypotheses = jevTemplateHypotheses('reply-option-choice', options.map((option) => option.text));
  const scored = (choice, margin) => ({ ok: true, choice, confidence: 0.9, margin, abstained: false });

  it('fills only the option text into the frozen wording, with the none hypothesis last', () => {
    expect(hypotheses).toEqual([
      'The reply asks for this option: «Send the schedule».',
      'The reply asks for this option: «Cancel the meeting».',
      'The reply does not ask for any of the offered options.',
    ]);
    expect(jevTemplateHypotheses('reply-option-choice', ['$& injected'])[0]).toBe('The reply asks for this option: «$& injected».');
    expect(jevTemplateHypotheses('reply-option-choice', ['same', 'same'])).toBeNull();
    expect(jevTemplateHypotheses('reply-option-choice', ['x'.repeat(600)])).toBeNull();
    expect(jevTemplateHypotheses('unknown', ['x'])).toBeNull();
  });

  it('maps the winning hypothesis to the caller option id or none, with no head and the template floor', async () => {
    mocks.decide.mockResolvedValueOnce(scored(hypotheses[1], 0.6));
    expect(await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'cancel it' }))
      .toEqual({ ok: true, kind: 'decided', value: 'no', margin: 0.6, confidence: 0.9, engine: 'jev' });
    expect(mocks.decide).toHaveBeenCalledWith({ premise: 'cancel it', options: hypotheses, head: null, minMargin: 0.25 });
    mocks.decide.mockResolvedValueOnce(scored(hypotheses[2], 0.6));
    expect((await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'hello' })).value).toBe('none');
    // An operator margin can only raise the floor.
    mocks.decide.mockResolvedValueOnce(scored(hypotheses[0], 0.3));
    expect(await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'send', policyMinMargin: 0.5 }))
      .toMatchObject({ kind: 'abstained', engine: 'jev' });
    expect((await runJevTemplateDecision({ templateId: 'reply-option-choice', options: [{ id: 'none', text: 'x' }], premise: 'x' })).ok).toBe(false);
  });

  it('never takes an acting verdict from Laya-MLX, and measures it with the option texts as choices and the none choice last', async () => {
    const laya = (choice, margin) => {
      const all = [...options.map((option) => option.text), 'None of the offered options'];
      const rest = (1 - margin) / all.length;
      return { ok: true, elapsedMs: 4, answers: { decision: {
        ok: true, classifier: 'laya-mlx', choice, abstained: false, margin, entropyConfidence: 0.4,
        scores: all.map((option) => ({ option, probability: option === choice ? rest + margin : rest })),
      } } };
    };
    // `accurate` since #21732: with only Laya-MLX ready, nothing may answer for the caller.
    engines('not-installed', 'ready');
    expect(await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'cancel it' }))
      .toMatchObject({ ok: false, kind: 'unavailable' });
    expect(mocks.laya).not.toHaveBeenCalled();
    mocks.laya.mockResolvedValueOnce(laya('Cancel the meeting', 0.7));
    expect(await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'cancel it', measureOnly: true }))
      .toMatchObject({ ok: true, kind: 'decided', value: 'no', margin: 0.7, engine: 'laya-mlx' });
    expect(mocks.laya).toHaveBeenCalledExactlyOnceWith({
      premise: 'cancel it',
      questions: [{
        id: 'decision', instructions: 'Which of the offered options does this reply ask for?',
        options: ['Send the schedule', 'Cancel the meeting', 'None of the offered options'], minMargin: 0.5,
      }],
    });
    expect(mocks.decide).not.toHaveBeenCalled();
    mocks.laya.mockResolvedValueOnce(laya('None of the offered options', 0.7));
    expect((await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'hello', measureOnly: true })).value).toBe('none');
  });

  it('leaves option texts Laya cannot take to Jev instead of failing the decision', async () => {
    const wording = (texts) => jevTemplateLayaWording('reply-option-choice', texts);
    expect(wording(['Send the schedule'])).toEqual({
      question: 'Which of the offered options does this reply ask for?', choices: ['Send the schedule', 'None of the offered options'],
    });
    for (const texts of [[' padded '], ['x'.repeat(201)], ['None of the offered options'], Array.from({ length: 12 }, (_, index) => `option ${index}`), ['same', 'same'], []]) {
      expect(wording(texts), JSON.stringify(texts).slice(0, 40)).toBeNull();
    }
    expect(jevTemplateLayaWording('unknown', ['x'])).toBeNull();
    const long = [{ id: 'long', text: 'x'.repeat(201) }];
    mocks.decide.mockResolvedValueOnce(scored(jevTemplateHypotheses('reply-option-choice', [long[0].text])[0], 0.6));
    expect(await runJevTemplateDecision({ templateId: 'reply-option-choice', options: long, premise: 'do it' }))
      .toMatchObject({ kind: 'decided', value: 'long', engine: 'jev' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('records counters under the template id, never the caller option text', async () => {
    await recordJevObservations([{ decisionId: 'reply-option-choice', kind: 'decided', engine: 'jev', agreed: true }]);
    const stats = await readJevDecisionStats();
    expect(stats.decisions.find((row) => row.decisionId === 'reply-option-choice')).toMatchObject({ label: 'Reply option choice', profile: 'accurate', decided: 1, agreed: 1 });
    expect(await readFile(shadowFile, 'utf8')).not.toContain('Send the schedule');
  });
});
