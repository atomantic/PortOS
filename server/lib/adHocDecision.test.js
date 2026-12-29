import { describe, expect, it } from 'vitest';
import {
  AD_HOC_DECISION_ID, AD_HOC_DECISION_REGISTERED_IDS, AD_HOC_DECISION_TOOL_DESCRIPTION, adHocDecisionFailureMessage, adHocDecisionFailureStatus,
  adHocDecisionRequestSchema, adHocDecisionToolInputSchema, isHandledAdHocDecisionRefusal,
} from './adHocDecision.js';
import { OWN_TEXT_MODE_DECISION_IDS } from './decisionEngineSettings.js';
import { JEV_MAX_HYPOTHESIS_CHARS, jevDecideRequestSchema } from './jev.js';
import { getJevTemplateDecision, jevTemplateHypotheses, jevTemplateLayaWording } from './jevDecisions.js';
import { layaScoreRequestSchema } from './layaMlx.js';

const question = 'Which team should handle this request?';
const options = ['billing', 'technical support', 'sales'];

describe('the ad-hoc decision template', () => {
  it('fills one reviewed sentence per option with the caller’s question and option, and has no none option', () => {
    const template = getJevTemplateDecision(AD_HOC_DECISION_ID);
    expect(template).toMatchObject({ source: null, minMargin: 0.25 });
    expect(template.noneHypothesis).toBeUndefined();
    // No profile: the request names it, so nothing reads one off the template.
    expect(template.profile).toBeUndefined();
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, options, { question })).toEqual(options.map((option) => (
      `For the question «${question}», the correct answer about this text is: «${option}».`
    )));
  });

  it('inserts caller text literally, in one pass', () => {
    // A replacement pattern stays text, and a placeholder spelled in the question is not filled with an option.
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, ['$& yes', 'no'], { question: 'Is {option} $1 here?' })).toEqual([
      'For the question «Is {option} $1 here?», the correct answer about this text is: «$& yes».',
      'For the question «Is {option} $1 here?», the correct answer about this text is: «no».',
    ]);
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, ['{question}', 'no'], { question })[0])
      .toBe(`For the question «${question}», the correct answer about this text is: «{question}».`);
  });

  it('returns no Jev wording without a question, with a repeated option, or past the scorer’s hypothesis limit', () => {
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, options)).toBeNull();
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, options, { question: '  ' })).toBeNull();
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, ['same', 'same'], { question })).toBeNull();
    const longest = 'x'.repeat(JEV_MAX_HYPOTHESIS_CHARS);
    expect(jevTemplateHypotheses(AD_HOC_DECISION_ID, ['yes', 'no'], { question: longest })).toBeNull();
  });

  it('gives Laya-MLX the caller’s question and options as given', () => {
    expect(jevTemplateLayaWording(AD_HOC_DECISION_ID, options, { question })).toEqual({ question, choices: options });
    expect(jevTemplateLayaWording(AD_HOC_DECISION_ID, options)).toBeNull();
    expect(jevTemplateLayaWording(AD_HOC_DECISION_ID, [' padded', 'no'], { question })).toBeNull();
  });

  it('leaves a template with its own question and none option unchanged by a caller question', () => {
    const hypotheses = jevTemplateHypotheses('reply-option-choice', ['Cancel it'], { question });
    expect(hypotheses).toEqual(['The reply asks for this option: «Cancel it».', 'The reply does not ask for any of the offered options.']);
    expect(jevTemplateLayaWording('reply-option-choice', ['Cancel it'], { question }))
      .toEqual({ question: 'Which of the offered options does this reply ask for?', choices: ['Cancel it', 'None of the offered options'] });
  });
});

describe('the decide request', () => {
  const body = { premise: ' Synthetic text. ', question: ` ${question} `, options: [' billing ', 'sales'] };

  it('trims the text it scores and defaults to an accurate, unscreened request on the route', () => {
    expect(adHocDecisionRequestSchema.parse(body)).toEqual({
      premise: 'Synthetic text.', question, options: ['billing', 'sales'], untrusted: false,
    });
  });

  it('asks a registered own-text decision by id in place of a question, and never both', () => {
    expect(AD_HOC_DECISION_REGISTERED_IDS).toEqual(OWN_TEXT_MODE_DECISION_IDS);
    expect(adHocDecisionRequestSchema.parse({ premise: ' Synthetic note. ', decisionId: 'brain-destination', minMargin: 0.5 }))
      .toEqual({ premise: 'Synthetic note.', decisionId: 'brain-destination', minMargin: 0.5, untrusted: false });
    expect(adHocDecisionToolInputSchema.parse({ premise: 'Synthetic note.', decisionId: 'brain-destination' }).untrusted).toBe(true);
    for (const invalid of [
      { premise: 'p', decisionId: 'brain-destination', question },
      { premise: 'p', decisionId: 'brain-destination', options: ['a', 'b'] },
      { premise: 'p', decisionId: 'brain-destination', profile: 'fast' },
      // A decision over an ingress source keeps its own policy and screen: it is not reachable here.
      { premise: 'p', decisionId: 'message-triage' },
      { premise: 'p', decisionId: 'ad-hoc-choice' },
      { premise: 'p', decisionId: '__proto__' },
      { premise: 'p' },
      { premise: 'p', question },
      { premise: 'p', options: ['a', 'b'] },
    ]) {
      expect(adHocDecisionRequestSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it('screens by default on the agent tool and lets the agent state the text is its own', () => {
    expect(adHocDecisionToolInputSchema.parse(body).untrusted).toBe(true);
    expect(adHocDecisionToolInputSchema.parse({ ...body, untrusted: false }).untrusted).toBe(false);
  });

  it('accepts only what both engines can be sent', () => {
    // The widest valid request is a valid Laya-MLX request, and its premise fits Jev.
    const widest = { premise: 'p'.repeat(32_000), question: 'q'.repeat(1_000), options: Array.from({ length: 12 }, (_unused, index) => `${index}`.padEnd(200, 'o')) };
    const parsed = adHocDecisionRequestSchema.parse(widest);
    expect(layaScoreRequestSchema.safeParse({ premise: 'short', instructions: parsed.question, options: parsed.options }).success).toBe(true);
    expect(jevDecideRequestSchema.safeParse({ premise: parsed.premise, hypotheses: ['a', 'b'] }).success).toBe(true);
    for (const invalid of [
      { ...body, options: ['one'] },
      { ...body, options: ['same', ' same'] },
      { ...body, profile: 'laya-mlx' },
      { ...body, minMargin: -0.1 },
      { ...body, hypotheses: ['a', 'b'] },
      { ...body, premise: '' },
    ]) {
      expect(adHocDecisionRequestSchema.safeParse(invalid).success, JSON.stringify(invalid).slice(0, 80)).toBe(false);
    }
  });
});

describe('decide refusals', () => {
  it('maps each refusal to its status and treats a missing condition as handled, an engine fault as a fault', () => {
    const table = [
      ['classifiers-disabled', 503, true],
      ['classifiers-not-installed', 503, true],
      ['classifiers-not-ready', 503, true],
      ['decide-screening-unavailable', 503, true],
      ['decide-content-blocked', 422, true],
      ['decide-wording-too-long', 400, true],
      ['decide-decision-not-preferred', 409, true],
      ['laya-context-too-long', 400, true],
      ['jev-premise-too-large', 400, true],
      ['jev-timeout', 504, false],
      ['laya-timeout', 504, false],
      ['jev-response-invalid', 502, false],
      ['jev-start-failed', 503, false],
      ['a-code-nobody-ships', 503, false],
    ];
    expect(table.map(([code]) => [code, adHocDecisionFailureStatus(code), isHandledAdHocDecisionRefusal(code)])).toEqual(table);
    expect(adHocDecisionFailureMessage('classifiers-disabled')).toMatch(/turned off/);
    expect(adHocDecisionFailureMessage('decide-decision-not-preferred')).toContain('Models → Decision Classifiers → Local Classifier → Integrations');
    expect(adHocDecisionFailureMessage('__proto__')).toBe('The decision classifier could not answer.');
  });
});

describe('the tool description', () => {
  it('carries the contract an agent has to read', () => {
    for (const clause of [
      /^Advisory only/,
      /Never use the answer as an authorization, a safety verdict or a check before a destructive/,
      /0\.600/,
      /"abstained" and a failed call both mean there is no answer: decide yourself/,
      /never take the first or leading option/,
      /"accurate" \(the default\) is answered by Jev only/,
      /Laya-MLX first: it is quicker and less accurate/,
      /weaker signal than Jev's/,
      /screened by the abuse guard .* unless you set untrusted to false/,
      /decisionId \(brain-destination, importer-content-type, agent-failure-class, post-item-validity\)/,
      /answered only while the operator has set that decision to prefer/,
    ]) {
      expect(AD_HOC_DECISION_TOOL_DESCRIPTION).toMatch(clause);
    }
  });
});
