/**
 * The unknown-failure classifier over the real analyzer, own-text rung, router,
 * registry and engine order.
 *
 * Only the edges are doubled: the two engines (status reads and scoring), the
 * Prompt Guard scan, the feature flag, the settings read, the task store the
 * analyzer's module imports, and the data root the counters are written under.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), decide: vi.fn(), laya: vi.fn(), feature: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
  scan: vi.fn(), emitLog: vi.fn(),
}));
vi.mock('../settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('../jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('../modelAbuseGuard.js', () => ({ runModelAbuseScan: mocks.scan }));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: mocks.emitLog }));
vi.mock('../cos/cosState.js', () => ({ getConfig: vi.fn().mockResolvedValue({}) }));
vi.mock('../cos/cosTaskStore.js', () => ({ addTask: vi.fn(), updateTask: vi.fn(), getAllTasks: vi.fn() }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-agent-failure-class-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

import { JEV_DECISIONS } from '../../lib/jevDecisions.js';
import { PRIVATE_SECURITY_TASK_TYPE } from '../../lib/privateSecurityPolicy.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const {
  AGENT_FAILURE_CLASS_DECISION_ID: DECISION, FAILURE_CLASS_DEADLINE_MS, FAILURE_CLASS_HANDLING, FAILURE_CLASS_TAIL_CHARS,
  analyzeAgentFailureOnResidue,
} = await import('./agentFailureClass.js');
const { analyzeAgentFailure, resolveFailedTaskDecision } = await import('./agentErrorAnalysis.js');
const { resetJevShadowCache } = await import('../jevRouter.js');
const { resetDecisionEngineStates } = await import('../decisionEngines.js');

// Synthetic transcript tails. Neither matches a rule, so the analyzer answers `unknown`.
const MARKER = 'synthetic-tail-marker';
const RESIDUE = `The deploy script asks for the signing passphrase and I do not have it.\nSomeone with access needs to supply it (${MARKER}).\nStopping here.`;
const RULE_NAMED = 'Installing dependencies for the project now.\nnpm ERR! code E404 while fetching the package\nThe install step did not finish.';
const TASK = { id: 'task-synthetic', taskType: 'user', metadata: {} };

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const counters = async () => JSON.parse(await readFile(shadowFile, 'utf8')).decisions[DECISION];
/**
 * The count is not awaited by the code under test. Every case that reaches an
 * engine waits here for its one row, so no write outlives its own case.
 */
const countersLanded = () => vi.waitFor(async () => {
  const engines = Object.values(await counters());
  expect(engines.reduce((total, engine) => total + engine.observed, 0)).toBe(1);
});

const withMode = (mode) => mocks.read.mockResolvedValue({
  corrupt: false, settings: mode ? { decisionClassifiers: { modes: { [DECISION]: mode } } } : {},
});
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};
const jevSays = (value, margin = 0.6) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.9, margin,
  choice: JEV_DECISIONS[DECISION].options.find((option) => option.value === value).hypothesis,
});
const layaSays = (value) => {
  const { options } = JEV_DECISIONS[DECISION];
  const winner = options.find((option) => option.value === value).choice;
  mocks.laya.mockResolvedValue({ ok: true, elapsedMs: 4, answers: { decision: {
    ok: true, classifier: 'laya-mlx', choice: winner, abstained: false, margin: 0.9, entropyConfidence: 0.4,
    scores: options.map((option) => ({ option: option.choice, probability: option.choice === winner ? 0.94 : 0.03 })),
  } } });
};
const noEngineOrGuardAsked = () => {
  expect(mocks.scan).not.toHaveBeenCalled();
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(mocks.laya).not.toHaveBeenCalled();
};
/** What the rules alone say for the same transcript. */
const rulesAnalysis = (output = RESIDUE) => analyzeAgentFailure(output, TASK, 'model');

beforeEach(async () => {
  vi.clearAllMocks();
  await rm(join(tempRoot, 'local-llm'), { recursive: true, force: true });
  resetJevShadowCache();
  mocks.feature.mockResolvedValue(true);
  mocks.scan.mockResolvedValue({ ok: true, safe: true, code: 'security-guard-passed' });
  withMode(null);
  enginesReady({ jev: true, laya: false });
});
afterEach(() => vi.useRealTimers());
afterAll(cleanup);

describe('analyzeAgentFailureOnResidue', () => {
  it('has a handling entry for exactly the options the decision offers', () => {
    expect(Object.keys(FAILURE_CLASS_HANDLING).sort()).toEqual(JEV_DECISIONS[DECISION].options.map((option) => option.value).sort());
    expect(rulesAnalysis()).toMatchObject({ category: 'unknown', origin: 'output-scan', actionable: false });
  });

  it('never puts a rule-named failure to the classifier, even when the operator set prefer', async () => {
    withMode('prefer');
    jevSays('task-defect');
    const analysis = await analyzeAgentFailureOnResidue(RULE_NAMED, TASK, 'model');
    expect(analysis).toEqual(rulesAnalysis(RULE_NAMED));
    expect(analysis.category).toBe('npm-error');
    expect(mocks.feature).not.toHaveBeenCalled();
    noEngineOrGuardAsked();
  });

  it.each([
    ['the feature is off', () => mocks.feature.mockResolvedValue(false)],
    ['no engine is ready', () => enginesReady({ jev: false, laya: false })],
    ['the decision is disabled', () => withMode('disabled')],
  ])('keeps the rules answer and asks nothing when %s', async (_label, arrange) => {
    withMode('prefer');
    jevSays('needs-human');
    arrange();
    expect(await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model')).toEqual(rulesAnalysis());
    noEngineOrGuardAsked();
  });

  it('does not read a private security assessment transcript', async () => {
    withMode('prefer');
    jevSays('needs-human');
    const task = { ...TASK, metadata: { analysisType: PRIVATE_SECURITY_TASK_TYPE } };
    expect(await analyzeAgentFailureOnResidue(RESIDUE, task, 'model')).toEqual(analyzeAgentFailure(RESIDUE, task, 'model'));
    expect(mocks.feature).not.toHaveBeenCalled();
    noEngineOrGuardAsked();
  });

  it('only measures by default: the analysis is the rules answer and the verdict is counted against the retry', async () => {
    jevSays('needs-human');
    const analysis = await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    expect(analysis).toEqual(rulesAnalysis());
    expect(resolveFailedTaskDecision(TASK, analysis).status).toBe('in_progress');
    await countersLanded();
    expect((await counters()).jev).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 0 });
    expect(mocks.emitLog).not.toHaveBeenCalled();
  });

  it('screens the tail before the engine reads it, sends the engine at most the last 4,000 characters, and keeps it out of logs and counters', async () => {
    const consoleSpies = ['log', 'warn', 'error'].map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    withMode('prefer');
    jevSays('needs-human');
    const long = `${'Earlier step finished without a problem.\n'.repeat(400)}${RESIDUE}`;
    const analysis = await analyzeAgentFailureOnResidue(long, TASK, 'model');
    const premise = mocks.decide.mock.calls[0][0].premise;
    expect(premise.length).toBeLessThanOrEqual(FAILURE_CLASS_TAIL_CHARS);
    expect(premise.endsWith('Stopping here.')).toBe(true);
    expect(mocks.scan).toHaveBeenCalledWith(expect.objectContaining({ content: premise }));
    expect(mocks.scan.mock.invocationCallOrder[0]).toBeLessThan(mocks.decide.mock.invocationCallOrder[0]);
    expect(analysis.failureClass).toBe('needs-human');
    await countersLanded();
    const written = JSON.stringify([
      await readFile(shadowFile, 'utf8'), mocks.emitLog.mock.calls, ...consoleSpies.map((spy) => spy.mock.calls),
    ]);
    expect(written).not.toContain(MARKER);
    expect(written).not.toContain('passphrase');
    consoleSpies.forEach((spy) => spy.mockRestore());
  });

  it('in prefer, blocks a needs-human failure through the existing escalation path and says so once', async () => {
    withMode('prefer');
    jevSays('needs-human');
    const analysis = await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    expect(analysis).toEqual({ ...rulesAnalysis(), ...FAILURE_CLASS_HANDLING['needs-human'], failureClass: 'needs-human' });
    expect(analysis).toMatchObject({ category: 'unknown', actionable: true });
    const decision = resolveFailedTaskDecision(TASK, analysis);
    expect(decision).toMatchObject({ status: 'blocked', investigationAnalysis: analysis });
    expect(mocks.emitLog).toHaveBeenCalledTimes(1);
    expect(mocks.emitLog.mock.calls[0][0]).toBe('info');
    await countersLanded();
    // The acting verdict is the one counted: no second scoring call.
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect((await counters()).jev).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 0 });
  });

  it('in prefer, blocks a task-defect failure with no retry and no investigation', async () => {
    withMode('prefer');
    jevSays('task-defect');
    const analysis = await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    expect(analysis).toMatchObject({ category: 'unknown', permanent: true, failureClass: 'task-defect' });
    expect(resolveFailedTaskDecision(TASK, analysis)).toMatchObject({ status: 'blocked', investigationAnalysis: null });
    await countersLanded();
  });

  it('in prefer, leaves a transient failure on the retry it already had', async () => {
    withMode('prefer');
    jevSays('transient');
    const analysis = await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    expect(analysis).toEqual(rulesAnalysis());
    expect(resolveFailedTaskDecision(TASK, analysis).status).toBe('in_progress');
    expect(mocks.emitLog).not.toHaveBeenCalled();
    await countersLanded();
    expect((await counters()).jev).toMatchObject({ compared: 1, agreed: 1 });
  });

  it.each([
    ['the engine abstains', () => mocks.decide.mockResolvedValue({ ok: true, choice: null, confidence: null, margin: 0.05, abstained: true })],
    ['task-defect wins under its own wider floor', () => jevSays('task-defect', 0.35)],
    ['the engine fails', () => mocks.decide.mockResolvedValue({ ok: false, code: 'jev-timeout' })],
    ['the engine rejects', () => mocks.decide.mockRejectedValue(new Error('sidecar gone'))],
  ])('in prefer, stays unknown and retries when %s', async (_label, arrange) => {
    withMode('prefer');
    arrange();
    const analysis = await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    expect(analysis).toEqual(rulesAnalysis());
    expect(mocks.decide).toHaveBeenCalled();
    expect(mocks.emitLog).not.toHaveBeenCalled();
    // A verdict that did not act is still counted, and never as agreement or disagreement.
    await countersLanded();
    expect((await counters()).jev).toMatchObject({ observed: 1, decided: 0, compared: 0 });
  });

  it.each([
    ['the guard flags the tail', () => mocks.scan.mockResolvedValue({ ok: true, safe: false, code: 'security-guard-blocked' })],
    ['the guard is not installed', () => mocks.scan.mockResolvedValue({ ok: false, safe: false, code: 'security-guard-not-ready' })],
    ['the guard rejects', () => mocks.scan.mockRejectedValue(new Error('guard process failed'))],
  ])('never lets an engine read the tail when %s, in either mode', async (_label, arrange) => {
    jevSays('needs-human');
    arrange();
    for (const mode of [null, 'prefer']) {
      withMode(mode);
      expect(await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model')).toEqual(rulesAnalysis());
    }
    await vi.waitFor(() => expect(mocks.scan).toHaveBeenCalledTimes(2));
    // Let the un-awaited shadow branch run past its screen.
    await new Promise((resolve) => setImmediate(resolve));
    expect(mocks.decide).not.toHaveBeenCalled();
    await expect(readFile(shadowFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never acts on Laya-MLX: with only it ready, prefer changes nothing and the verdict is only counted', async () => {
    enginesReady({ jev: false, laya: true });
    layaSays('task-defect');
    withMode('prefer');
    expect(await analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model')).toEqual(rulesAnalysis());
    await countersLanded();
    expect((await counters())['laya-mlx']).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 0 });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('gives up on a verdict that misses the deadline and keeps the retry', async () => {
    vi.useFakeTimers();
    withMode('prefer');
    mocks.decide.mockReturnValue(new Promise(() => {}));
    const pending = analyzeAgentFailureOnResidue(RESIDUE, TASK, 'model');
    await vi.advanceTimersByTimeAsync(FAILURE_CLASS_DEADLINE_MS);
    expect(await pending).toEqual(rulesAnalysis());
    expect(mocks.emitLog).not.toHaveBeenCalled();
  });
});
