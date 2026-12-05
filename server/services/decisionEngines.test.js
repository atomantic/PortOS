/**
 * The scoring seam's routing rules. Both runtimes are doubled: what is under
 * test is which engine is asked, in what order, and what its answer becomes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYA_MAX_PREMISE_CHARS } from '../lib/layaMlx.js';

const mocks = vi.hoisted(() => ({ decide: vi.fn(), laya: vi.fn(), read: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn() }));
vi.mock('./jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('./layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.read }));

import { isClosedSetEngineReady, scoreClosedSet } from './decisionEngines.js';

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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.read.mockResolvedValue({ corrupt: false, settings: {} });
  mocks.decide.mockResolvedValue(jevChose(0));
  mocks.laya.mockResolvedValue(layaChose(1));
});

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

describe('engine readiness for a profile', () => {
  const engines = (jev, laya) => {
    mocks.jevStatus.mockResolvedValue({ ready: jev });
    mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya });
  };

  it('is ready when an engine that may act on the profile is installed, and reads status without scoring', async () => {
    for (const [jev, laya, fast, accurate] of [[true, false, true, true], [false, true, true, false], [true, true, true, true], [false, false, false, false]]) {
      engines(jev, laya);
      expect(await isClosedSetEngineReady('fast'), `${jev}/${laya}`).toBe(fast);
      // Laya alone cannot act on an accurate decision, so it does not make one ready.
      expect(await isClosedSetEngineReady('accurate'), `${jev}/${laya}`).toBe(accurate);
    }
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.laya).not.toHaveBeenCalled();
  });

  it('counts only the pinned engine, and an unsupported, isolated or unreadable engine as not ready', async () => {
    engines(true, true);
    pin('laya-mlx');
    // A Laya pin leaves nothing that may act on an accurate decision, however ready both engines are.
    expect(await isClosedSetEngineReady('accurate')).toBe(false);
    expect(await isClosedSetEngineReady('fast')).toBe(true);
    engines(true, false);
    expect(await isClosedSetEngineReady('fast')).toBe(false);
    pin('jev');
    expect(await isClosedSetEngineReady('fast')).toBe(true);
    pin('auto');
    mocks.jevStatus.mockRejectedValue(new Error('status unavailable'));
    mocks.layaStatus.mockResolvedValue({ supported: false, ready: true });
    expect(await isClosedSetEngineReady('fast')).toBe(false);
    mocks.layaStatus.mockResolvedValue({ supported: true, ready: true, available: false });
    expect(await isClosedSetEngineReady('fast')).toBe(false);
    expect(await isClosedSetEngineReady('thorough')).toBe(false);
  });
});
