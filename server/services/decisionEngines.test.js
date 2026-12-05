/**
 * The scoring seam's routing rules and the one availability read. Both runtimes
 * are doubled: what is under test is which engine is asked, in what order, what
 * its answer becomes, and when an engine is read as ready.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYA_MAX_PREMISE_CHARS } from '../lib/layaMlx.js';
import { jevEvents } from './jevEvents.js';
import { layaMlxEvents } from './layaMlxEvents.js';

const mocks = vi.hoisted(() => ({ decide: vi.fn(), laya: vi.fn(), read: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(), feature: vi.fn() }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));

import { getDecisionClassifierAvailability, readDecisionEngineStatus, resetDecisionEngineStates, scoreClosedSet } from './decisionEngines.js';

const hypotheses = ['The message needs a reply.', 'The message needs no reply.', 'The message is junk.'];
const choices = ['reply: needs an answer', 'none: needs no answer', 'junk: spam'];
const request = (overrides = {}) => ({
  decisionKey: 'example-decision', profile: 'accurate', premise: 'Synthetic premise.',
  jev: { hypotheses, head: null }, laya: { question: 'What does this message need?', choices }, minMargin: 0.2,
  ...overrides,
});

const jevChose = (index, margin = 0.6, confidence = 0.9) => ({ ok: true, choice: hypotheses[index], confidence, margin, abstained: false });
const jevAbstained = (margin = 0.05) => ({ ok: true, choice: null, confidence: null, margin, abstained: true });
const jevFailed = (code) => ({ ok: false, code });
const layaAnswered = (answer) => ({ ok: true, elapsedMs: 4, answers: { decision: answer } });
const layaChose = (index, probabilities = [0.1, 0.1, 0.1].map((value, at) => (at === index ? 0.8 : value))) => {
  const ranked = [...probabilities].sort((a, b) => b - a);
  return layaAnswered({
    ok: true, classifier: 'laya-mlx', choice: choices[index], abstained: false, margin: ranked[0] - ranked[1], entropyConfidence: 0.4,
    scores: choices.map((option, at) => ({ option, probability: probabilities[at] })),
  });
};
const layaAbstained = (margin = 0.3) => layaAnswered({ ok: true, classifier: 'laya-mlx', choice: null, abstained: true, margin, entropyConfidence: 0.1, scores: [] });
const layaFailed = (code) => ({ ok: false, code });
const pin = (engine) => mocks.read.mockResolvedValue({ corrupt: false, settings: { decisionClassifiers: { engine } } });

const JEV_STATUS = {
  ready: { ready: true, setupState: 'ready' },
  'not-installed': { ready: false, setupState: 'not-installed' },
  'needs-repair': { ready: false, setupState: 'incomplete' },
  unsupported: { ready: false, available: false },
};
const LAYA_STATUS = {
  ready: { supported: true, ready: true, installing: false, installError: null },
  'not-installed': { supported: true, ready: false, installing: false, installError: null },
  'needs-repair': { supported: true, ready: false, installing: false, installError: 'laya-install-model-failed' },
  installing: { supported: true, ready: true, installing: true, installError: null },
  unsupported: { supported: false, ready: false },
};
/** Put each engine in a state and forget what the seam remembered, as its status event would. */
const engines = (jev, laya) => {
  mocks.jevStatus.mockResolvedValue(JEV_STATUS[jev]);
  mocks.layaStatus.mockResolvedValue(LAYA_STATUS[laya]);
  resetDecisionEngineStates();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.read.mockResolvedValue({ corrupt: false, settings: {} });
  mocks.feature.mockResolvedValue(true);
  mocks.decide.mockResolvedValue(jevChose(0));
  mocks.laya.mockResolvedValue(layaChose(1));
  engines('ready', 'ready');
});
afterEach(() => vi.useRealTimers());

describe('engine order', () => {
  it('answers an accurate decision on Jev when both engines can run, and never wakes Laya', async () => {
    expect(await scoreClosedSet(request())).toEqual({ ok: true, kind: 'decided', index: 0, margin: 0.6, confidence: 0.9, engine: 'jev' });
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({ premise: 'Synthetic premise.', options: hypotheses, head: null, minMargin: 0.2 });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('answers a fast decision on Laya when both engines can run, and never wakes Jev', async () => {
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({
      ok: true, kind: 'decided', index: 1, margin: expect.closeTo(0.7), confidence: 0.8, engine: 'laya-mlx',
    });
    expect(mocks.laya).toHaveBeenCalledExactlyOnceWith({
      premise: 'Synthetic premise.',
      questions: [{ id: 'decision', instructions: 'What does this message need?', options: choices, minMargin: 0.5 }],
    });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it.each(['jev-not-installed', 'jev-start-failed', 'jev-unavailable', 'jev-premise-too-large'])(
    'measures an accurate decision on Laya when Jev reports %s, and does not let Laya act on it', async (code) => {
      mocks.decide.mockResolvedValue(jevFailed(code));
      expect(await scoreClosedSet(request({ measureOnly: true }))).toMatchObject({ ok: true, kind: 'decided', index: 1, engine: 'laya-mlx' });
      mocks.laya.mockClear();
      // Acting: Jev's reason comes back, marked as something a measuring run could still answer.
      expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code, measurable: true });
      expect(mocks.laya).not.toHaveBeenCalled();
    },
  );

  it('does not mark a fault as measurable: a measuring run would hit the same engine again', async () => {
    mocks.decide.mockResolvedValue(jevFailed('jev-timeout'));
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code: 'jev-timeout' });
    expect(await scoreClosedSet(request({ laya: null, measureOnly: false }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-timeout' });
    // Nothing is held back on a fast decision, so nothing is measurable there either.
    mocks.decide.mockResolvedValue(jevFailed('jev-not-installed'));
    mocks.laya.mockResolvedValue(layaFailed('laya-not-ready'));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-not-ready' });
    // No Laya wording: a measuring run has no second engine to ask.
    expect(await scoreClosedSet(request({ laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-not-installed' });
  });

  it.each(['laya-unsupported', 'laya-not-ready', 'laya-busy', 'laya-start-failed', 'laya-unavailable', 'laya-context-too-long'])(
    'falls through to Jev on a fast decision when Laya reports %s', async (code) => {
      mocks.laya.mockResolvedValue(layaFailed(code));
      expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ ok: true, kind: 'decided', index: 0, engine: 'jev' });
    },
  );

  it('falls through when Laya refuses only this question as too long', async () => {
    mocks.laya.mockResolvedValue(layaAnswered({ ok: false, code: 'laya-context-too-long' }));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ kind: 'decided', engine: 'jev' });
  });

  it('passes a premise beyond Laya\'s bound to Jev without a worker round trip', async () => {
    const premise = 'x'.repeat(LAYA_MAX_PREMISE_CHARS + 1);
    expect(await scoreClosedSet(request({ profile: 'fast', premise }))).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('reports the preferred engine\'s reason when neither engine can run', async () => {
    mocks.decide.mockResolvedValue(jevFailed('jev-not-installed'));
    mocks.laya.mockResolvedValue(layaFailed('laya-unsupported'));
    expect(await scoreClosedSet(request({ measureOnly: true }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-not-installed' });
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-unsupported' });
  });
});

describe('an abstention never cascades', () => {
  it('returns Jev\'s abstention without asking Laya', async () => {
    mocks.decide.mockResolvedValue(jevAbstained(0.05));
    expect(await scoreClosedSet(request())).toEqual({ ok: true, kind: 'abstained', margin: 0.05, engine: 'jev' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('returns Laya\'s abstention without asking Jev', async () => {
    mocks.laya.mockResolvedValue(layaAbstained(0.3));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: true, kind: 'abstained', margin: 0.3, engine: 'laya-mlx' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it.each([
    ['jev-timeout', 'accurate'], ['jev-response-invalid', 'accurate'], ['jev-head-revision-mismatch', 'accurate'], ['jev-request-invalid', 'accurate'],
    ['laya-timeout', 'fast'], ['laya-response-invalid', 'fast'], ['laya-scoring-failed', 'fast'], ['laya-queue-full', 'fast'], ['laya-request-invalid', 'fast'],
  ])('does not retry %s on the other engine', async (code, profile) => {
    mocks.decide.mockResolvedValue(jevFailed(code));
    mocks.laya.mockResolvedValue(layaFailed(code));
    expect(await scoreClosedSet(request({ profile }))).toEqual({ ok: false, kind: 'unavailable', code });
    expect(mocks.decide.mock.calls.length + mocks.laya.mock.calls.length).toBe(1);
  });
});

describe('margin floors', () => {
  it('holds Laya to at least one half, and to the decision floor when that is higher', async () => {
    await scoreClosedSet(request({ profile: 'fast', minMargin: 0.2 }));
    await scoreClosedSet(request({ profile: 'fast', minMargin: 0.75 }));
    await scoreClosedSet(request({ profile: 'fast', minMargin: undefined }));
    expect(mocks.laya.mock.calls.map(([body]) => body.questions[0].minMargin)).toEqual([0.5, 0.75, 0.5]);
  });

  it('leaves Jev on the decision floor', async () => {
    await scoreClosedSet(request({ minMargin: 0.2 }));
    expect(mocks.decide.mock.calls[0][0].minMargin).toBe(0.2);
  });

  it('names the leader of an abstention only on a measuring run, and holds Jev to the floor itself there', async () => {
    // A measuring run asks Jev for its leader under any margin; the floor is applied to what comes back.
    mocks.decide.mockResolvedValue(jevChose(1, 0.12));
    expect(await scoreClosedSet(request({ measureOnly: true }))).toEqual({ ok: true, kind: 'abstained', margin: 0.12, engine: 'jev', leading: 1 });
    expect(mocks.decide.mock.calls.at(-1)[0].minMargin).toBe(0);
    mocks.decide.mockResolvedValue(jevChose(1, 0.2));
    expect(await scoreClosedSet(request({ measureOnly: true }))).toMatchObject({ kind: 'decided', index: 1, margin: 0.2 });
    // A tie has no leader.
    mocks.decide.mockResolvedValue(jevChose(1, 0));
    expect(await scoreClosedSet(request({ measureOnly: true }))).toEqual({ ok: true, kind: 'abstained', margin: 0, engine: 'jev' });
    // An acting run keeps the engine's own abstention, which names no leader.
    mocks.decide.mockResolvedValue(jevAbstained(0.12));
    expect(await scoreClosedSet(request())).toEqual({ ok: true, kind: 'abstained', margin: 0.12, engine: 'jev' });
    expect(mocks.decide.mock.calls.at(-1)[0].minMargin).toBe(0.2);

    const layaUnderFloor = layaAnswered({
      ok: true, classifier: 'laya-mlx', choice: null, abstained: true, margin: 0.3, entropyConfidence: 0.1,
      scores: choices.map((option, at) => ({ option, probability: [0.2, 0.25, 0.55][at] })),
    });
    mocks.laya.mockResolvedValue(layaUnderFloor);
    expect(await scoreClosedSet(request({ profile: 'fast', measureOnly: true }))).toEqual({ ok: true, kind: 'abstained', margin: 0.3, engine: 'laya-mlx', leading: 2 });
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: true, kind: 'abstained', margin: 0.3, engine: 'laya-mlx' });
  });

  it('reports the winner\'s probability as confidence on Laya, not its entropy figure', async () => {
    mocks.laya.mockResolvedValue(layaChose(2, [0.05, 0.03, 0.92]));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ index: 2, confidence: 0.92, margin: expect.closeTo(0.87) });
  });
});

describe('wording and heads', () => {
  it('applies an adopted head only on Jev', async () => {
    await scoreClosedSet(request({ jev: { hypotheses, head: 'scope-adherence' } }));
    expect(mocks.decide.mock.calls[0][0].head).toBe('scope-adherence');
    mocks.decide.mockResolvedValue(jevFailed('jev-not-installed'));
    await scoreClosedSet(request({ jev: { hypotheses, head: 'scope-adherence' } }));
    expect(JSON.stringify(mocks.laya.mock.calls)).not.toContain('scope-adherence');
  });

  it('skips an engine that has no wording for the decision', async () => {
    expect(await scoreClosedSet(request({ jev: null, measureOnly: true }))).toMatchObject({ kind: 'decided', engine: 'laya-mlx' });
    // Acting on an accurate decision with only Laya wording: no engine may answer.
    expect(await scoreClosedSet(request({ jev: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-wording-missing', measurable: true });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(await scoreClosedSet(request({ profile: 'fast', laya: { question: '', choices } }))).toMatchObject({ kind: 'decided', engine: 'jev' });
    expect(await scoreClosedSet(request({ profile: 'fast', laya: { question: 'Which?', choices: ['only one'] } }))).toMatchObject({ engine: 'jev' });
    expect(mocks.laya).toHaveBeenCalledTimes(1);
  });

  it('is unavailable when no engine has wording, or the two halves disagree about the option count', async () => {
    expect(await scoreClosedSet(request({ jev: null, laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-wording-missing' });
    expect(await scoreClosedSet(request({ profile: 'fast', jev: null, laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-wording-missing' });
    expect(await scoreClosedSet(request({ laya: { question: 'Which?', choices: choices.slice(0, 2) } }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-request-invalid' });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('refuses a request with no premise, no decision key or an undeclared profile before any engine', async () => {
    for (const overrides of [{ premise: '   ' }, { premise: undefined }, { decisionKey: '' }, { profile: 'thorough' }, { profile: undefined }]) {
      expect(await scoreClosedSet(request(overrides)), JSON.stringify(overrides)).toEqual({ ok: false, kind: 'unavailable', code: 'jev-request-invalid' });
    }
    expect(await scoreClosedSet()).toEqual({ ok: false, kind: 'unavailable', code: 'jev-request-invalid' });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('treats a winner outside the option list as a broken reply, not a verdict', async () => {
    mocks.decide.mockResolvedValue({ ok: true, choice: 'A hypothesis nobody asked about.', confidence: 0.9, margin: 0.8, abstained: false });
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code: 'jev-response-invalid' });
    mocks.laya.mockResolvedValue(layaAnswered({ ok: true, choice: 'unknown', abstained: false, margin: 0.9, scores: choices.map(option => ({ option, probability: 0.3 })) }));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-response-invalid' });
  });
});

describe('operator engine pin', () => {
  it('never lets a Laya pin act on an accurate decision, and still measures on it', async () => {
    pin('laya-mlx');
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code: 'laya-measure-only', measurable: true });
    expect(mocks.laya).not.toHaveBeenCalled();
    expect(await scoreClosedSet(request({ measureOnly: true }))).toMatchObject({ kind: 'decided', engine: 'laya-mlx' });
    mocks.laya.mockResolvedValue(layaFailed('laya-not-ready'));
    expect(await scoreClosedSet(request({ measureOnly: true }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-not-ready' });
    // The pin holds: Jev is never the fallback.
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('lets a Laya pin act on a fast decision', async () => {
    pin('laya-mlx');
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ kind: 'decided', engine: 'laya-mlx' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('tries only Jev when pinned to it, even on a fast decision', async () => {
    pin('jev');
    mocks.decide.mockResolvedValue(jevFailed('jev-not-installed'));
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-not-installed' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('is unavailable when the pinned engine has no wording for the decision', async () => {
    pin('laya-mlx');
    expect(await scoreClosedSet(request({ profile: 'fast', laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-wording-missing' });
    expect(await scoreClosedSet(request({ laya: null, measureOnly: true }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-wording-missing' });
    // Acting on an accurate decision the pin already rules out, with nothing left to measure either.
    expect(await scoreClosedSet(request({ laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-measure-only' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it('follows the profile for auto, an unknown pin or unreadable settings', async () => {
    for (const state of [{ corrupt: false, settings: { decisionClassifiers: { engine: 'auto' } } }, { corrupt: false, settings: { decisionClassifiers: { engine: 'gpt' } } }, { corrupt: true, settings: { decisionClassifiers: { engine: 'laya-mlx' } } }]) {
      mocks.read.mockResolvedValue(state);
      expect(await scoreClosedSet(request())).toMatchObject({ engine: 'jev' });
    }
  });
});

describe('only a ready engine is asked', () => {
  it.each([
    ['not-installed', 'jev-not-installed'], ['needs-repair', 'jev-start-failed'], ['unsupported', 'jev-unavailable'],
  ])('never asks a Jev that is %s, and reports %s for it', async (state, code) => {
    engines(state, 'ready');
    // Acting on an accurate decision: nothing may answer, and a measuring run could still reach Laya.
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code, measurable: true });
    expect(mocks.laya).not.toHaveBeenCalled();
    expect(await scoreClosedSet(request({ measureOnly: true }))).toMatchObject({ ok: true, kind: 'decided', engine: 'laya-mlx' });
    // A fast decision passes straight to the ready engine.
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ ok: true, engine: 'laya-mlx' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it.each([
    ['not-installed', 'laya-not-ready'], ['needs-repair', 'laya-not-ready'], ['installing', 'laya-busy'], ['unsupported', 'laya-unsupported'],
  ])('never asks a Laya that is %s, and reports %s for it', async (state, code) => {
    engines('ready', state);
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toMatchObject({ ok: true, engine: 'jev' });
    pin('laya-mlx');
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code });
    // Nothing is measurable under the pin either: the one engine a measuring run would ask is not ready.
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code: 'laya-measure-only' });
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('asks nothing and reports the preferred engine when no engine is ready', async () => {
    engines('needs-repair', 'not-installed');
    expect(await scoreClosedSet(request())).toEqual({ ok: false, kind: 'unavailable', code: 'jev-start-failed' });
    expect(await scoreClosedSet(request({ measureOnly: true }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-start-failed' });
    expect(await scoreClosedSet(request({ profile: 'fast' }))).toEqual({ ok: false, kind: 'unavailable', code: 'laya-not-ready' });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('checks a ready engine again after it fails a call, and not after an input that does not fit', async () => {
    await scoreClosedSet(request());
    expect(mocks.jevStatus).toHaveBeenCalledTimes(1);
    mocks.decide.mockResolvedValueOnce(jevFailed('jev-premise-too-large'));
    await scoreClosedSet(request({ laya: null }));
    await scoreClosedSet(request());
    expect(mocks.jevStatus).toHaveBeenCalledTimes(1);

    // The engine broke under a call that reached it: that call is still an unavailable result to count.
    mocks.decide.mockResolvedValueOnce(jevFailed('jev-start-failed'));
    mocks.jevStatus.mockResolvedValue(JEV_STATUS['needs-repair']);
    expect(await scoreClosedSet(request({ laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-start-failed' });
    mocks.decide.mockClear();
    // The next call reads the status again and no longer asks it.
    expect(await scoreClosedSet(request({ laya: null }))).toEqual({ ok: false, kind: 'unavailable', code: 'jev-start-failed' });
    expect(mocks.jevStatus).toHaveBeenCalledTimes(2);
    expect(mocks.decide).not.toHaveBeenCalled();
  });
});

describe('getDecisionClassifierAvailability', () => {
  const profile = (available, measureOnly, engine, code) => ({ available, measureOnly, engine, code });

  it('needs the feature on, an engine that may answer installed, and that engine ready', async () => {
    const both = await getDecisionClassifierAvailability();
    expect(both).toEqual({
      enabled: true, pin: 'auto', engines: { jev: 'ready', 'laya-mlx': 'ready', 'embedding-head': 'not-installed' }, active: true,
      profiles: { accurate: profile(true, false, 'jev', null), fast: profile(true, false, 'laya-mlx', null) },
      summary: { state: 'ready', engines: ['jev', 'laya-mlx'] },
    });

    engines('not-installed', 'unsupported');
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      enabled: true, engines: { jev: 'not-installed', 'laya-mlx': 'unsupported' }, active: false,
      profiles: { accurate: profile(false, false, null, 'classifiers-not-installed'), fast: profile(false, false, null, 'classifiers-not-installed') },
      summary: { state: 'not-installed', engines: [] },
    });

    engines('needs-repair', 'not-installed');
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      engines: { jev: 'needs-repair', 'laya-mlx': 'not-installed' }, active: false,
      profiles: { accurate: profile(false, false, null, 'classifiers-not-ready'), fast: profile(false, false, null, 'classifiers-not-ready') },
      summary: { state: 'needs-repair', engines: ['jev'] },
    });

    engines('not-installed', 'installing');
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      engines: { jev: 'not-installed', 'laya-mlx': 'installing' }, active: false,
      profiles: { accurate: profile(false, false, null, 'classifiers-not-installed'), fast: profile(false, false, null, 'classifiers-not-ready') },
      summary: { state: 'installing', engines: ['laya-mlx'] },
    });

    engines('ready', 'ready');
    mocks.feature.mockResolvedValue(false);
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      enabled: false, active: false,
      profiles: { accurate: profile(false, false, null, 'classifiers-disabled'), fast: profile(false, false, null, 'classifiers-disabled') },
      // The engine summary ignores the toggle, so a page holding the toggle can pair the two.
      summary: { state: 'ready', engines: ['jev', 'laya-mlx'] },
    });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('reports an accurate decision as measure-only when Laya is the only ready engine', async () => {
    engines('not-installed', 'ready');
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      active: true,
      profiles: { accurate: profile(false, true, 'laya-mlx', 'classifiers-not-installed'), fast: profile(true, false, 'laya-mlx', null) },
      summary: { state: 'measure-only', engines: ['laya-mlx'] },
    });
    engines('needs-repair', 'ready');
    expect((await getDecisionClassifierAvailability()).profiles.accurate).toEqual(profile(false, true, 'laya-mlx', 'classifiers-not-ready'));
  });

  it('narrows every answer to the pinned engine', async () => {
    pin('laya-mlx');
    // A Laya pin leaves nothing that may answer an accurate decision, however ready both engines are.
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      pin: 'laya-mlx', active: true,
      profiles: { accurate: profile(false, true, 'laya-mlx', 'classifiers-not-installed'), fast: profile(true, false, 'laya-mlx', null) },
      summary: { state: 'measure-only', engines: ['laya-mlx'] },
    });
    engines('ready', 'not-installed');
    expect(await getDecisionClassifierAvailability()).toMatchObject({ active: false, profiles: { fast: profile(false, false, null, 'classifiers-not-installed') } });
    pin('jev');
    expect(await getDecisionClassifierAvailability()).toMatchObject({ active: true, profiles: { fast: profile(true, false, 'jev', null) }, summary: { state: 'ready', engines: ['jev'] } });
    engines('not-installed', 'ready');
    expect(await getDecisionClassifierAvailability()).toMatchObject({ active: false, summary: { state: 'not-installed', engines: [] } });
  });

  it('reads an isolated server as unsupported, and a status read or feature read that fails as not available', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.jevStatus.mockRejectedValue(new Error('status unavailable'));
    mocks.layaStatus.mockResolvedValue({ supported: true, ready: true, available: false });
    resetDecisionEngineStates();
    expect(await getDecisionClassifierAvailability()).toMatchObject({
      engines: { jev: 'needs-repair', 'laya-mlx': 'unsupported' }, active: false,
      profiles: { accurate: { available: false, code: 'classifiers-not-ready' } },
    });
    engines('ready', 'ready');
    mocks.feature.mockRejectedValue(new Error('settings unreadable'));
    expect(await getDecisionClassifierAvailability()).toMatchObject({ enabled: false, active: false });
  });

  it('reads each engine once for a burst, again after a minute, and reuses a failed Jev package probe', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    resetDecisionEngineStates();
    await Promise.all(Array.from({ length: 25 }, () => getDecisionClassifierAvailability()));
    for (let call = 0; call < 25; call += 1) await getDecisionClassifierAvailability();
    await scoreClosedSet(request());
    expect(mocks.jevStatus).toHaveBeenCalledExactlyOnceWith({ reuseProbe: true });
    expect(mocks.layaStatus).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(59_000);
    await getDecisionClassifierAvailability();
    expect(mocks.jevStatus).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await getDecisionClassifierAvailability();
    expect(mocks.jevStatus).toHaveBeenCalledTimes(2);
    expect(mocks.layaStatus).toHaveBeenCalledTimes(2);
  });

  it('sees an install or a repair on the next call, through each engine\'s own status event', async () => {
    engines('not-installed', 'not-installed');
    expect((await getDecisionClassifierAvailability()).active).toBe(false);
    mocks.jevStatus.mockResolvedValue(JEV_STATUS.ready);
    mocks.layaStatus.mockResolvedValue(LAYA_STATUS.ready);
    // Remembered: nothing announced a change.
    expect((await getDecisionClassifierAvailability()).engines).toMatchObject({ jev: 'not-installed', 'laya-mlx': 'not-installed' });
    jevEvents.emit('status', {});
    expect((await getDecisionClassifierAvailability()).engines).toMatchObject({ jev: 'ready', 'laya-mlx': 'not-installed' });
    layaMlxEvents.emit('updated', {});
    expect((await getDecisionClassifierAvailability()).engines).toMatchObject({ jev: 'ready', 'laya-mlx': 'ready' });
    expect(mocks.jevStatus).toHaveBeenCalledTimes(2);
    // A counters event is not a status change.
    jevEvents.emit('stats', {});
    await getDecisionClassifierAvailability();
    expect(mocks.jevStatus).toHaveBeenCalledTimes(2);
  });

  it('does not remember a status that an event overtook while it was being read', async () => {
    let finish;
    mocks.jevStatus.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    resetDecisionEngineStates();
    const stale = getDecisionClassifierAvailability();
    await vi.waitFor(() => expect(mocks.jevStatus).toHaveBeenCalledTimes(1));
    jevEvents.emit('status', {});
    finish(JEV_STATUS['not-installed']);
    expect((await stale).engines.jev).toBe('not-installed');
    // The install finished after that read began: the next call reads again instead of trusting it.
    expect((await getDecisionClassifierAvailability()).engines.jev).toBe('ready');
  });

  it('remembers what a direct status read saw, and returns the reduced status without throwing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.layaStatus.mockResolvedValue(LAYA_STATUS['needs-repair']);
    expect(await readDecisionEngineStatus('laya-mlx')).toMatchObject({ supported: true, ready: false, setupState: 'incomplete', issue: { code: 'laya-install-model-failed' } });
    expect((await getDecisionClassifierAvailability()).engines['laya-mlx']).toBe('needs-repair');
    expect(mocks.layaStatus).toHaveBeenCalledTimes(1);
    mocks.jevStatus.mockRejectedValue(new Error('marker unreadable'));
    expect(await readDecisionEngineStatus('jev')).toEqual({ supported: null, ready: false, setupState: 'unknown', issue: { code: 'status-unavailable', message: 'Status could not be read.', action: null } });
  });
});
