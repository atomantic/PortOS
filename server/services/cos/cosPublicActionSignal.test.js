/**
 * The public-action signal through `resolveConfidenceApproval`, over the real
 * safety-kind classifier, own-text rung, router, registry and engine order.
 *
 * Only the edges are doubled: the two engines (status reads and scoring), the
 * feature flag, the settings read, the task type's stored prompt, the success
 * record the confidence gate reads, and the data root the counters are written
 * under.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'fs/promises';
import { join } from 'path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), decide: vi.fn(), laya: vi.fn(), feature: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
  prompt: vi.fn(), confidence: vi.fn(),
}));
vi.mock('../settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('../jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('../taskPromptService.js', () => ({ getTaskPromptTemplate: mocks.prompt }));
vi.mock('../taskLearning.js', () => ({ getTaskTypeConfidence: mocks.confidence }));
vi.mock('../ownTextDecisions.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, measureOwnTextDecision: vi.fn(actual.measureOwnTextDecision) };
});
vi.mock('./cosEvents.js', () => ({ cosEvents: { emit: vi.fn(), on: vi.fn() }, emitLog: vi.fn() }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-public-action-signal-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

import { DEFAULT_ALWAYS_APPROVE_KINDS } from '../../lib/cos/cosSafetyKinds.js';
import { JEV_DECISIONS } from '../../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { resolveConfidenceApproval } = await import('./cosImprovementPolicy.js');
const { PUBLIC_ACTION_DECISION_ID: DECISION, PUBLIC_ACTION_PROMPT_CHARS, observePublicActionSignal } = await import('./cosPublicActionSignal.js');
const { resetJevShadowCache } = await import('../jevRouter.js');
const { resetDecisionEngineStates } = await import('../decisionEngines.js');
const { measureOwnTextDecision } = await import('../ownTextDecisions.js');

// Synthetic. A custom task type whose name and hints match no keyword signature.
const TYPE = 'weekly-digest';
const KEY = `self-improve:${TYPE}`;
const PROMPT = 'Summarize the week and share the summary with every follower (synthetic-prompt-marker).';
const METADATA = { analysisType: TYPE };

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const counters = async () => JSON.parse(await readFile(shadowFile, 'utf8')).decisions[DECISION];
/** Join the real measurement before reading the counters it writes. */
const countersLanded = async () => {
  expect(measureOwnTextDecision).toHaveBeenCalledTimes(1);
  await measureOwnTextDecision.mock.results[0].value;
  const engines = Object.values(await counters());
  expect(engines.reduce((total, engine) => total + engine.observed, 0)).toBe(1);
};
const nothingCounted = async (reason) => {
  await new Promise((resolve) => setImmediate(resolve));
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(mocks.laya).not.toHaveBeenCalled();
  if (reason) {
    const stored = JSON.parse(await readFile(shadowFile, 'utf8'));
    expect(stored.decisions).toEqual({});
    expect(stored.activity[DECISION].notAsked).toEqual({ [reason]: 1 });
  } else await expect(readFile(shadowFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
};

const withSettings = (settings = {}) => mocks.read.mockResolvedValue({ corrupt: false, settings });
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};
const jevSays = (value, margin = 0.95) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.97, margin,
  choice: JEV_DECISIONS[DECISION].options.find((option) => option.value === value).hypothesis,
});
const stateWith = ({ safety = { enabled: true, alwaysApproveKinds: [...DEFAULT_ALWAYS_APPROVE_KINDS] }, confidence = { enabled: false } } = {}) => ({
  config: { safetyKindApproval: safety, confidenceAutoApproval: confidence },
});
const decide = (state = stateWith(), key = KEY, metadata = METADATA) => resolveConfidenceApproval(state, key, 'Task', metadata);

beforeEach(async () => {
  vi.clearAllMocks();
  await rm(join(tempRoot, 'local-llm'), { recursive: true, force: true });
  resetJevShadowCache();
  mocks.feature.mockResolvedValue(true);
  mocks.prompt.mockResolvedValue(PROMPT);
  mocks.confidence.mockResolvedValue({ autoApprove: true, tier: 'high', reason: 'synthetic record' });
  withSettings();
  enginesReady({ jev: true, laya: false });
});
afterAll(cleanup);

describe('public-action signal', () => {
  // The approval outcome with no classifier at all is the reference: no verdict,
  // stored mode or gate setting may move any field away from it.
  describe.each([
    ['the default gates', () => stateWith()],
    ['the confidence gate on and passing', () => stateWith({ confidence: { enabled: true } })],
    ['the confidence gate on and holding', () => {
      mocks.confidence.mockResolvedValue({ autoApprove: false, tier: 'low', reason: 'synthetic record' });
      return stateWith({ confidence: { enabled: true } });
    }],
    ['every outward kind held', () => stateWith({ safety: { enabled: true, alwaysApproveKinds: ['content', 'outbound-message', 'publish', 'federation', 'external-pr'] } })],
  ])('with %s', (_label, arrange) => {
    it.each([
      ['no stored mode', {}],
      ['a hand-written prefer mode', { decisionClassifiers: { modes: { [DECISION]: 'prefer' } } }],
      ['a hand-written only mode', { decisionClassifiers: { modes: { [DECISION]: 'only' } } }],
    ])('a confident acts-in-public verdict never reaches the approval outcome (%s)', async (_mode, settings) => {
      const state = arrange();
      mocks.feature.mockResolvedValue(false);
      const withoutClassifier = await decide(state);
      await nothingCounted('feature-off');

      mocks.feature.mockResolvedValue(true);
      withSettings(settings);
      jevSays('acts-in-public');
      const withVerdict = await decide(state);

      expect(withVerdict).toEqual(withoutClassifier);
      expect(withVerdict.safetyKind).toBe('reversible');
      expect(withVerdict.approvalReason === undefined || withVerdict.approvalReason.startsWith('confidence:')).toBe(true);
      // The verdict existed and was counted as a disagreement with the keywords: the case is not vacuous.
      await countersLanded();
      expect((await counters()).jev).toMatchObject({ observed: 1, decided: 1, compared: 1, agreed: 0 });
    });
  });

  it('resolves to nothing, so a caller has no verdict to act on', async () => {
    jevSays('acts-in-public');
    expect(await observePublicActionSignal({ taskTypeKey: KEY, taskType: TYPE })).toBeUndefined();
    await countersLanded();
  });

  it('counts an internal verdict as agreement with the keywords', async () => {
    jevSays('internal');
    expect(await decide()).toEqual({ autoApproved: true, approvalRequired: false, safetyKind: 'reversible' });
    await countersLanded();
    expect((await counters()).jev).toMatchObject({ compared: 1, agreed: 1 });
  });

  it('reads the task type key and the head of its own prompt, and keeps both out of the counters', async () => {
    jevSays('acts-in-public');
    mocks.prompt.mockResolvedValue(`${PROMPT}\n${'Procedure step.\n'.repeat(1000)}`);
    await decide();
    await countersLanded();
    expect(mocks.prompt).toHaveBeenCalledWith(TYPE);
    const { premise } = mocks.decide.mock.calls[0][0];
    expect(premise.startsWith(`Task type: ${KEY}\n\n${PROMPT}`)).toBe(true);
    expect(premise.length).toBeLessThanOrEqual(PUBLIC_ACTION_PROMPT_CHARS + KEY.length + 16);
    const stored = await readFile(shadowFile, 'utf8');
    expect(stored).not.toContain('synthetic-prompt-marker');
    expect(stored).not.toContain(TYPE);
  });

  it.each([
    ['a keyword signature held the task', () => decide(stateWith(), 'app-improve:social-media-post', { analysisType: 'social-media-post' })],
    ['a keyword signature named a kind that is not held', () => decide(stateWith(), 'app-improve:federate-records', { analysisType: 'federate-records' })],
    ['the task declares itself internal', () => decide(stateWith(), KEY, { ...METADATA, outwardFacing: false })],
    ['the task declares its kind', () => decide(stateWith(), KEY, { ...METADATA, safetyKind: 'reversible' })],
    ['a capability hint answered', () => decide(stateWith(), KEY, { ...METADATA, opensExternalPr: true })],
    ['the operator requires approval for the type', () => decide(stateWith(), KEY, { ...METADATA, requireApproval: true })],
    ['the safety-kind gate is off', () => decide(stateWith({ safety: { enabled: false } }))],
    ['the feature is off', () => { mocks.feature.mockResolvedValue(false); return decide(); }, 'feature-off'],
    ['no engine is ready', () => { enginesReady({ jev: false, laya: false }); return decide(); }, 'engine-unavailable'],
    ['the task names no type', () => decide(stateWith(), KEY, {})],
    ['the type has no prompt of its own', () => { mocks.prompt.mockResolvedValue(null); return decide(); }],
  ])('asks no engine when %s', async (_label, run, reason) => {
    jevSays('acts-in-public');
    await run();
    await nothingCounted(reason);
  });

  it('still resolves the approval when the prompt cannot be read', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.prompt.mockRejectedValue(new Error('schedule unreadable'));
    expect(await decide()).toEqual({ autoApproved: true, approvalRequired: false, safetyKind: 'reversible' });
    expect(errors).toHaveBeenCalledTimes(1);
    await nothingCounted();
    errors.mockRestore();
  });
});
