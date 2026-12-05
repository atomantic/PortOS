import { describe, expect, it } from 'vitest';
import { z } from './schema/index.js';
import { ASSIST_VERDICTS } from './githubNotificationTriage.js';
import { JEV_MAX_HYPOTHESES, JEV_MAX_HYPOTHESIS_CHARS } from './jev.js';
import {
  JEV_DECISIONS,
  JEV_DECISION_IDS,
  JEV_MAX_CHOICE_WORDS,
  getJevDecision,
  isValidJevDecision,
  jevHypotheses,
  jevLayaWording,
  jevMinMarginFor,
  jevValueForHypothesis,
} from './jevDecisions.js';
import { manualDestinationEnum } from './brainSchemas.js';
import { IMPORTER_CONTENT_TYPES } from './importerContentTypes.js';
import { layaQuestionsRequestSchema, layaScoreRequestSchema } from './layaMlx.js';
import { untrustedContentPolicySchema } from './untrustedContent.js';
import { UNTRUSTED_CONTENT_SOURCES } from './untrustedContentSources.js';

// Keep the contract assertion from making the broad jev test suite eagerly
// instantiate the Stacker News service subtree.
const { modelAnalysisSchema } = await import('../services/stackerNewsPolicy.js');

describe('shipped jev decisions', () => {
  // A typo here is silent in production: the scorer rejects the request, the
  // caller falls back, and the chat model keeps answering forever.
  it('every descriptor is actually scorable', () => {
    for (const id of JEV_DECISION_IDS) {
      const decision = JEV_DECISIONS[id];
      expect(isValidJevDecision(decision), id).toBe(true);
      expect(decision.options.length, id).toBeLessThanOrEqual(JEV_MAX_HYPOTHESES);
      // `source` is the ingress CHANNEL, and `null` for a decision that has
      // none (see the field's note in jevDecisions.js). A channel-free
      // decision must say so with an explicit null rather than by omitting the
      // key, or a typo'd channel would read as "not a channel" and skip this
      // guard entirely.
      expect(Object.hasOwn(decision, 'source'), id).toBe(true);
      if (decision.source !== null) expect(UNTRUSTED_CONTENT_SOURCES, id).toContain(decision.source);
      expect(typeof decision.label, id).toBe('string');
    }
    // Each broken shape carries a valid Laya half, so it fails for the reason it names.
    const shape = (options) => ({ minMargin: 0.2, profile: 'accurate', question: 'Which one?', options: options.map((option) => ({ choice: `choice ${option.value}`, ...option })) });
    expect(isValidJevDecision(shape([{ value: 'a', hypothesis: 'a' }, { value: 'b', hypothesis: 'b' }]))).toBe(true);
    expect(isValidJevDecision(shape([{ value: 'a', hypothesis: 'a'.repeat(JEV_MAX_HYPOTHESIS_CHARS + 1) }, { value: 'b', hypothesis: 'b' }]))).toBe(false);
    // One option is a yes/no question, not a closed set: there is no runner-up
    // to measure a margin against.
    expect(isValidJevDecision(shape([{ value: 'a', hypothesis: 'a' }]))).toBe(false);
    expect(isValidJevDecision(shape([{ value: 'a', hypothesis: 'same' }, { value: 'b', hypothesis: 'same' }]))).toBe(false);
  });

  // The same silent failure on the other engine: Laya refuses a question it would
  // have to truncate, so over-long wording retires it for that decision for good.
  it('every descriptor is scorable on Laya: an accurate profile, one question and a short choice per option', () => {
    for (const id of JEV_DECISION_IDS) {
      const decision = JEV_DECISIONS[id];
      expect(decision.profile, id).toBe('accurate');
      const wording = jevLayaWording(id);
      expect(wording, id).toEqual({ question: decision.question, choices: decision.options.map((option) => option.choice) });
      // The exact request the engine seam builds has to pass the worker's own schema.
      expect(layaScoreRequestSchema.safeParse({ premise: 'Synthetic premise.', instructions: wording.question, options: wording.choices }).success, id).toBe(true);
      const parsed = layaQuestionsRequestSchema.parse({ premise: 'Synthetic premise.', questions: [{ id: 'decision', instructions: wording.question, options: wording.choices }] });
      // Validation trims: wording that changed here would not match the labels in the reply.
      expect(parsed.questions[0], id).toMatchObject({ instructions: wording.question, options: wording.choices });
      for (const choice of wording.choices) {
        expect(choice.split(/\s+/).length, `${id}: ${choice}`).toBeLessThanOrEqual(JEV_MAX_CHOICE_WORDS);
        expect(choice.length, `${id}: ${choice}`).toBeLessThanOrEqual(200);
      }
      expect(wording.question.length, id).toBeLessThanOrEqual(1000);
    }
    expect(jevLayaWording('no-such-decision')).toBeNull();
  });

  it('rejects a descriptor whose Laya half is missing, padded, duplicated, over-long or on an undeclared profile', () => {
    const valid = {
      minMargin: 0.2, profile: 'fast', question: 'Which one?',
      options: [{ value: 'a', hypothesis: 'It is a.', choice: 'a: the first' }, { value: 'b', hypothesis: 'It is b.', choice: 'b: the second' }],
    };
    const withChoice = (choice) => ({ ...valid, options: [{ ...valid.options[0], choice }, valid.options[1]] });
    expect(isValidJevDecision(valid)).toBe(true);
    for (const [label, broken] of [
      ['no profile', { ...valid, profile: undefined }],
      ['unknown profile', { ...valid, profile: 'thorough' }],
      ['no question', { ...valid, question: undefined }],
      ['empty question', { ...valid, question: '' }],
      ['padded question', { ...valid, question: ' Which one? ' }],
      ['over-long question', { ...valid, question: 'q'.repeat(1001) }],
      ['no choice', withChoice(undefined)],
      ['padded choice', withChoice('a: the first ')],
      ['duplicate choice', withChoice('b: the second')],
      ['over-long choice', withChoice('c'.repeat(201))],
      ['wordy choice', withChoice(Array.from({ length: JEV_MAX_CHOICE_WORDS + 1 }, () => 'word').join(' '))],
      ['too many options for Laya', { ...valid, options: Array.from({ length: 13 }, (_, index) => ({ value: `v${index}`, hypothesis: `It is ${index}.`, choice: `choice ${index}` })) }],
    ]) expect(isValidJevDecision(broken), label).toBe(false);
  });

  // A flag that is anything but a boolean would read as "screen" or "do not screen" by accident.
  it('accepts screenPremise only as a boolean, and marks exactly the channel-free decisions whose integration screens', () => {
    const valid = {
      minMargin: 0.2, profile: 'accurate', question: 'Which one?',
      options: [{ value: 'a', hypothesis: 'It is a.', choice: 'a: the first' }, { value: 'b', hypothesis: 'It is b.', choice: 'b: the second' }],
    };
    for (const screenPremise of [true, false]) expect(isValidJevDecision({ ...valid, screenPremise })).toBe(true);
    for (const screenPremise of ['true', 1, null, {}]) expect(isValidJevDecision({ ...valid, screenPremise }), String(screenPremise)).toBe(false);
    const marked = JEV_DECISION_IDS.filter((id) => JEV_DECISIONS[id].screenPremise !== undefined);
    expect(marked).toEqual(['agent-failure-class']);
    for (const id of marked) {
      expect(JEV_DECISIONS[id].screenPremise, id).toBe(true);
      // A decision with an ingress source is screened by its source policy, not by this flag.
      expect(JEV_DECISIONS[id].source, id).toBeNull();
    }
  });

  it('round-trips a hypothesis back to the enum value it stands for', () => {
    for (const id of JEV_DECISION_IDS) {
      const hypotheses = jevHypotheses(id);
      expect(hypotheses.map((hypothesis) => jevValueForHypothesis(id, hypothesis)))
        .toEqual(JEV_DECISIONS[id].options.map((option) => option.value));
    }
    expect(jevValueForHypothesis('issue-comment-reply', 'a hypothesis nobody shipped')).toBeNull();
    expect(getJevDecision('no-such-decision')).toBeNull();
    expect(jevHypotheses('no-such-decision')).toBeNull();
  });

  it('keeps a decision floor unreachable from the operator setting, and raises it per option', () => {
    // The setting may only tighten. A `jevMinMargin: 0` install still holds
    // `delete` to its own floor, which is the entire safety argument for
    // letting a local argmax touch a real person's mail.
    expect(jevMinMarginFor('message-triage', { policyMinMargin: 0 })).toBe(JEV_DECISIONS['message-triage'].minMargin);
    expect(jevMinMarginFor('message-triage', { optionValue: 'delete', policyMinMargin: 0 })).toBe(0.6);
    expect(jevMinMarginFor('message-triage', { optionValue: 'archive', policyMinMargin: 0 })).toBe(JEV_DECISIONS['message-triage'].minMargin);
    expect(jevMinMarginFor('message-triage', { optionValue: 'archive', policyMinMargin: 0.9 })).toBe(0.9);
    expect(jevMinMarginFor('stacker-news-classification', { optionValue: 'allowed', policyMinMargin: 0 })).toBe(1);
    expect(jevMinMarginFor('no-such-decision')).toBeNull();
    // Leaving a notification with the operator takes the decision floor; marking it done or muting it does not.
    expect(jevMinMarginFor('github-notification-sort', { optionValue: 'surface' })).toBe(0.25);
    expect(jevMinMarginFor('github-notification-sort', { optionValue: 'done' })).toBe(0.4);
    expect(jevMinMarginFor('github-notification-sort', { optionValue: 'suggest-mute', policyMinMargin: 0 })).toBe(0.6);
    // Every destructive-leaning option carries a floor above its decision's.
    for (const [decisionId, optionValue] of [
      ['message-triage', 'delete'], ['forge-maintenance-disposition', 'inspect-trusted-change'],
      ['github-notification-sort', 'done'], ['github-notification-sort', 'suggest-mute'],
      ['memory-worth-extracting', 'skip'], ['agent-failure-class', 'task-defect'],
    ]) {
      expect(jevMinMarginFor(decisionId, { optionValue }), `${decisionId}/${optionValue}`)
        .toBeGreaterThan(JEV_DECISIONS[decisionId].minMargin);
    }
  });

  it('accepts the policy fields the panel writes and rejects an out-of-range margin', () => {
    expect(untrustedContentPolicySchema.safeParse({ jevMode: 'prefer', jevMinMargin: 0.4 }).success).toBe(true);
    expect(untrustedContentPolicySchema.safeParse({ jevMinMargin: null }).success).toBe(true);
    expect(untrustedContentPolicySchema.safeParse({ jevMode: 'always' }).success).toBe(false);
    expect(untrustedContentPolicySchema.safeParse({ jevMinMargin: 1.5 }).success).toBe(false);
  });

  it('projects onto the enums the callers already validate against', () => {
    // The plans build values for contracts that are declared in the services.
    // Mirroring the enums here is what catches a descriptor and a caller schema
    // drifting apart — the scorer would then answer with a member the caller's
    // own validator rejects, and the fallback would be permanent and silent.
    const enums = {
      'issue-comment-reply': z.enum(['reply', 'none']),
      'message-triage': z.enum(['reply', 'archive', 'delete', 'review']),
      'message-priority': z.enum(['high', 'medium', 'low']),
      'stacker-news-classification': modelAnalysisSchema.shape.classification,
      'stacker-news-risk': modelAnalysisSchema.shape.risk,
      'forge-maintenance-disposition': z.enum(['inspect-trusted-change', 'defer']),
      'github-notification-sort': z.enum(ASSIST_VERDICTS),
      'memory-worth-extracting': z.enum(['extract', 'skip']),
      'scope-adherence': z.enum(['aligned', 'unrelated', 'contradicts']),
      // Every collection a capture can be filed to: `unknown` is an abstention, not an option.
      'brain-destination': manualDestinationEnum,
      'importer-content-type': z.enum(IMPORTER_CONTENT_TYPES),
      // `services/agent/agentFailureClass.test.js` holds this set to the handling table.
      'agent-failure-class': z.enum(['transient', 'needs-human', 'task-defect']),
      'task-acts-in-public': z.enum(['internal', 'acts-in-public']),
      // The semantic validator keeps a boolean per item (`services/meatspace/meatspacePostItemValidity.js`).
      'post-item-validity': z.enum(['valid', 'invalid']),
    };
    expect(Object.keys(enums).sort()).toEqual([...JEV_DECISION_IDS].sort());
    for (const [id, contract] of Object.entries(enums)) {
      expect(JEV_DECISIONS[id].options.map((option) => option.value).sort(), id)
        .toEqual([...contract.options].sort());
    }
  });
});
