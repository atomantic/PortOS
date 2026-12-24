/**
 * The own-text rung over the real router, registry and engine order.
 *
 * Only the edges are doubled: the two engines (their status reads and their
 * scoring), the feature flag, the settings read and the data root the counters
 * are written under.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), decide: vi.fn(), laya: vi.fn(), feature: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
}));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-own-text-decisions-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
// `lib/jevPaths.js` reads the data root from here: the labelled examples a comparison keeps land in the temp root too.
vi.mock('../lib/paths.js', async (original) => makeProxy(await original()));

import { JEV_DECISIONS } from '../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { askOwnTextDecision, measureOwnTextDecision, resolveOwnTextMode } = await import('./ownTextDecisions.js');
const { resetJevShadowCache } = await import('./jevRouter.js');
const { resetDecisionEngineStates } = await import('./decisionEngines.js');

const DECISIONS = ['brain-destination', 'importer-content-type', 'agent-failure-class', 'post-item-validity'];
// Synthetic. It must reach the engine and nothing else.
const PREMISE = 'Synthetic own-text premise';
const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const countersText = () => readFile(shadowFile, 'utf8');

const withModes = (modes) => mocks.read.mockResolvedValue({ corrupt: false, settings: { decisionClassifiers: { modes } } });
/** Which engines are installed and ready. Only a ready engine is asked. */
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};
/** A Jev verdict naming one option of the decision by its registered hypothesis. */
const jevSays = (decisionId, value) => mocks.decide.mockResolvedValue({
  ok: true, abstained: false, confidence: 0.9, margin: 0.6,
  choice: JEV_DECISIONS[decisionId].options.find((option) => option.value === value).hypothesis,
});
/** A Laya verdict naming one option by its registered choice. */
const layaSays = (decisionId, value) => {
  const { options } = JEV_DECISIONS[decisionId];
  const winner = options.find((option) => option.value === value).choice;
  const margin = 0.9;
  const rest = (1 - margin) / options.length;
  mocks.laya.mockResolvedValue({ ok: true, elapsedMs: 4, answers: { decision: {
    ok: true, classifier: 'laya-mlx', choice: winner, abstained: false, margin, entropyConfidence: 0.4,
    scores: options.map((option) => ({ option: option.choice, probability: option.choice === winner ? rest + margin : rest })),
  } } });
};

beforeEach(async () => {
  vi.clearAllMocks();
  await rm(join(tempRoot, 'local-llm'), { recursive: true, force: true });
  resetJevShadowCache();
  mocks.feature.mockResolvedValue(true);
  withModes({});
  enginesReady({ jev: true, laya: false });
});
// An example write is not awaited by the comparison that starts it: let the last one land before the root goes.
afterAll(async () => {
  const { settleDecisionExamples } = await import('./decisionExamples.js');
  await settleDecisionExamples();
  cleanup();
});

describe.each(DECISIONS)('%s on the real router', (decisionId) => {
  const [first, second] = JEV_DECISIONS[decisionId].options.map((option) => option.value);

  it('is in shadow by default and acts only when the operator set prefer', async () => {
    expect(await resolveOwnTextMode(decisionId)).toBe('shadow');
    withModes({ [decisionId]: 'prefer' });
    expect(await resolveOwnTextMode(decisionId)).toBe('prefer');
    withModes({ [decisionId]: 'disabled' });
    expect(await resolveOwnTextMode(decisionId)).toBe('disabled');
  });

  it.each([
    ['the feature is off', () => mocks.feature.mockResolvedValue(false)],
    ['no engine is ready', () => enginesReady({ jev: false, laya: false })],
  ])('is disabled when %s, even in prefer, and starts no engine', async (_label, arrange) => {
    withModes({ [decisionId]: 'prefer' });
    arrange();
    expect(await resolveOwnTextMode(decisionId)).toBe('disabled');
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('gets its acting verdict from Jev, over the registered hypotheses, and counts it without the premise', async () => {
    jevSays(decisionId, second);
    const acting = await askOwnTextDecision({ decisionId, premise: PREMISE });
    expect(acting).toMatchObject({ ok: true, kind: 'decided', value: second, engine: 'jev' });
    expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({
      premise: PREMISE, options: JEV_DECISIONS[decisionId].options.map((option) => option.hypothesis),
    }));
    expect(mocks.laya).not.toHaveBeenCalled();

    await measureOwnTextDecision({ decisionId, premise: PREMISE, acting, chatValue: first });
    // Counted as it is: no second scoring call.
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    const stored = await countersText();
    expect(JSON.parse(stored).decisions[decisionId]).toBeTruthy();
    expect(stored).not.toContain(PREMISE);
    expect(stored).not.toContain('Synthetic');
  });

  it('never takes a verdict from Laya-MLX: with only it ready, an acting run is unavailable and a measurement is counted', async () => {
    enginesReady({ jev: false, laya: true });
    layaSays(decisionId, second);
    withModes({ [decisionId]: 'prefer' });
    // The rung stays open so the engine can be compared with the chat model.
    expect(await resolveOwnTextMode(decisionId)).toBe('prefer');

    const acting = await askOwnTextDecision({ decisionId, premise: PREMISE });
    expect(acting).toMatchObject({ ok: false, kind: 'unavailable', measurable: true });
    expect(mocks.laya).not.toHaveBeenCalled();

    await measureOwnTextDecision({ decisionId, premise: PREMISE, acting, chatValue: first });
    expect(mocks.laya).toHaveBeenCalledTimes(1);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(await countersText()).not.toContain(PREMISE);
  });

  it('treats a Jev abstention as no answer and does not ask Laya-MLX in its place', async () => {
    enginesReady({ jev: true, laya: true });
    mocks.decide.mockResolvedValue({ ok: true, choice: null, confidence: null, margin: 0.02, abstained: true });
    const acting = await askOwnTextDecision({ decisionId, premise: PREMISE });
    expect(acting).toMatchObject({ ok: true, kind: 'abstained', engine: 'jev' });
    expect(acting.value).toBeUndefined();
    expect(mocks.laya).not.toHaveBeenCalled();
  });
});
