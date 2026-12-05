/**
 * The wording evaluation and the classifier rung must give one verdict for one
 * answer. `judgeWordingCase` restates the floors `runJevDecision` and
 * `runJevTemplateDecision` hold, so this runs the same per-option probabilities
 * through both, on each engine, around every option's floor. The runtimes are
 * doubled with the engines' own normalizers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DECISION_ENGINE_IDS } from '../lib/decisionEngineSettings.js';
import { judgeWordingCase, planWordingCases } from '../lib/decisionWordingEval.js';
import { decideFromScores } from '../lib/jev.js';
import { JEV_DECISIONS } from '../lib/jevDecisions.js';
import { normalizeLayaAnswer } from '../lib/layaMlx.js';

const mocks = vi.hoisted(() => ({ probabilities: [], read: vi.fn() }));
vi.mock('./jev.js', () => ({
  getJevStatus: async () => ({ ready: true, setupState: 'ready' }),
  decide: async ({ options, minMargin }) => decideFromScores(
    options.map((hypothesis, index) => ({ hypothesis, entailment: mocks.probabilities[index], contradiction: 0, neutral: 0 })), minMargin),
}));
vi.mock('./layaMlx.js', () => ({
  getLayaStatus: async () => ({ supported: true, ready: true, installing: false, installError: null }),
  scoreLayaQuestions: async ({ questions: [{ id, options, minMargin }] }) => {
    const choice = options[mocks.probabilities.indexOf(Math.max(...mocks.probabilities))];
    const raw = { type: 'choice', choice, confidence: 0.5, probabilities: Object.fromEntries(options.map((option, index) => [option, mocks.probabilities[index]])) };
    return { ok: true, elapsedMs: 1, answers: { [id]: normalizeLayaAnswer(raw, options, minMargin) } };
  },
}));
vi.mock('./settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: async () => true }));
vi.mock('./jevHeads.js', () => ({ getAdoptedJevHeadSlug: async () => null }));

import { resetDecisionEngineStates } from './decisionEngines.js';
import { runJevDecision, runJevTemplateDecision } from './jevRouter.js';

/** Probabilities that sum to one, where `winner` leads every other option by `margin`. */
const leading = (count, winner, margin) => Array.from({ length: count }, (_unused, index) => (index === winner ? (1 + (count - 1) * margin) / count : (1 - margin) / count));
// Either side of every floor in the registry, and of Laya-MLX's own.
const MARGINS = [0.1, 0.24, 0.26, 0.29, 0.31, 0.39, 0.41, 0.49, 0.51, 0.59, 0.61, 0.99];

const pin = (engine) => {
  mocks.read.mockResolvedValue({ corrupt: false, settings: { decisionClassifiers: { engine } } });
  resetDecisionEngineStates();
};

beforeEach(() => vi.clearAllMocks());

describe.each(DECISION_ENGINE_IDS)('the evaluation verdict matches the rung on %s', (engine) => {
  beforeEach(() => pin(engine));

  it.each(Object.keys(JEV_DECISIONS))('for every option and margin of %s', async (id) => {
    const expected = JEV_DECISIONS[id].options[0].value;
    const [plan] = planWordingCases({ decisions: { [id]: [{ expected, premise: 'Synthetic premise.' }] }, templates: {} });
    let decided = 0;
    for (const winner of plan.values.keys()) {
      for (const margin of MARGINS) {
        mocks.probabilities = leading(plan.values.length, winner, margin);
        const rung = await runJevDecision({ decisionId: id, premise: plan.premise, measureOnly: true });
        const judged = judgeWordingCase(plan, engine, mocks.probabilities);
        expect(rung.engine, `${id} ${plan.values[winner]} ${margin}`).toBe(engine);
        expect(rung.kind === 'decided' ? rung.value : null, `${id} ${plan.values[winner]} ${margin}`)
          .toBe(judged.verdict === 'abstained' ? null : judged.winner);
        if (rung.kind === 'decided') decided += 1;
      }
    }
    // The comparison is not vacuous: some margins decide and some abstain.
    expect(decided).toBeGreaterThan(0);
    expect(decided).toBeLessThan(plan.values.length * MARGINS.length);
  });

  it('for a template, where the none slot is the last option', async () => {
    const options = ['Approve the request', 'Decline the request'];
    const [plan] = planWordingCases({ decisions: {}, templates: { 'reply-option-choice': [{ options, expected: null, premise: 'Synthetic reply.' }] } });
    const ids = options.map((text, index) => ({ id: `option-${index}`, text }));
    for (const winner of plan.values.keys()) {
      for (const margin of MARGINS) {
        mocks.probabilities = leading(plan.values.length, winner, margin);
        const rung = await runJevTemplateDecision({ templateId: 'reply-option-choice', options: ids, premise: plan.premise, measureOnly: true });
        const judged = judgeWordingCase(plan, engine, mocks.probabilities);
        const value = judged.verdict === 'abstained' ? null : judged.winner === null ? 'none' : ids[options.indexOf(judged.winner)].id;
        expect(rung.kind === 'decided' ? rung.value : null, `${winner} ${margin}`).toBe(value);
      }
    }
  });
});
