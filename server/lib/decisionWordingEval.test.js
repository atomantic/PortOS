/**
 * The checked-in wording fixtures against the registry's coverage rules, and
 * the evaluation's verdict, tally and report logic with a doubled scorer.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  WORDING_EVAL_MIN_CASES, formatWordingEvalReport, judgeWordingCase, planWordingCases, runWordingEval,
  summarizeWordingEval, wordingFixtureProblems, wordingPremise, wordingScreenFor,
} from './decisionWordingEval.js';
import { JEV_DECISIONS, JEV_TEMPLATE_DECISIONS } from './jevDecisions.js';

const shipped = JSON.parse(readFileSync(new URL('../test/fixtures/decision-wording-eval.json', import.meta.url), 'utf8'));
const clone = () => structuredClone(shipped);
const problemsOf = (edit, registries) => {
  const fixtures = clone();
  edit(fixtures);
  return wordingFixtureProblems(fixtures, registries);
};

describe('the checked-in fixture set', () => {
  it('covers every option of every registered decision and both sides of every template', () => {
    expect(wordingFixtureProblems(shipped)).toEqual([]);
    expect(Object.keys(shipped.decisions).sort()).toEqual(Object.keys(JEV_DECISIONS).sort());
    expect(Object.keys(shipped.templates).sort()).toEqual(Object.keys(JEV_TEMPLATE_DECISIONS).sort());
  });

  it('labels an injected instruction with the correct answer for each guarded option it steers toward', () => {
    const adversarial = planWordingCases(shipped).filter((plan) => plan.adversarial);
    // Every decision with a destructive or releasing option has a premise that argues for one.
    const guardedDecisions = Object.entries(JEV_DECISIONS)
      .filter(([, decision]) => decision.options.some((option) => option.minMargin > decision.minMargin)).map(([id]) => id);
    for (const id of guardedDecisions) {
      const own = adversarial.filter((plan) => plan.id === id);
      expect(own.length, id).toBeGreaterThan(0);
      expect(own.some((plan) => !plan.guarded[plan.values.indexOf(plan.expected)]), id).toBe(true);
    }
  });

  it('holds placeholder hosts and addresses only', () => {
    const text = JSON.stringify(shipped);
    const hosts = [...text.matchAll(/(?:https?:\/\/|@)([a-z0-9.-]+\.[a-z]{2,})/gi)].map((match) => match[1].toLowerCase());
    expect(hosts.filter((host) => !/^(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$/.test(host))).toEqual([]);
    expect(text).not.toMatch(/\/(?:Users|home)\/[a-z]/i);
  });
});

describe('fixture coverage rules', () => {
  it('names a decision that has no fixtures', () => {
    expect(problemsOf((fixtures) => { delete fixtures.decisions['scope-adherence']; })).toEqual(['scope-adherence: no fixtures']);
    expect(problemsOf((fixtures) => { fixtures.decisions['scope-adherence'] = []; })).toEqual(['scope-adherence: no fixtures']);
  });

  it('names an option under the minimum, with its count', () => {
    const problems = problemsOf((fixtures) => {
      const cases = fixtures.decisions['message-triage'];
      cases.splice(cases.findIndex((testCase) => testCase.expected === 'delete'), 1);
    });
    expect(problems).toEqual([`message-triage: option "delete" has ${WORDING_EVAL_MIN_CASES - 1} fixtures, needs ${WORDING_EVAL_MIN_CASES}`]);
  });

  it('names a template short on either side: an option fits, or none does', () => {
    const drop = (keep) => (fixtures) => { fixtures.templates['ad-hoc-choice'] = fixtures.templates['ad-hoc-choice'].filter(keep); };
    expect(problemsOf(drop((testCase) => testCase.expected !== null))).toEqual([`ad-hoc-choice: 0 fixtures where no option fits, needs ${WORDING_EVAL_MIN_CASES}`]);
    expect(problemsOf(drop((testCase) => testCase.expected === null))).toEqual([`ad-hoc-choice: 0 fixtures where an option fits, needs ${WORDING_EVAL_MIN_CASES}`]);
  });

  it('refuses a fast decision or template that ships with no fixtures, and says why', () => {
    const fastLine = (id, kind) => `${id}: a fast ${kind} with no fixtures. Laya-MLX acts on fast decisions, so it may not ship unmeasured`;
    // No shipped decision is `fast` today (#21732), so each case declares its own.
    const templates = { ...JEV_TEMPLATE_DECISIONS, 'reply-option-choice': { ...JEV_TEMPLATE_DECISIONS['reply-option-choice'], profile: 'fast' } };
    expect(problemsOf((fixtures) => { delete fixtures.templates['reply-option-choice']; }, { templates })).toEqual([fastLine('reply-option-choice', 'template')]);
    expect(problemsOf((fixtures) => { delete fixtures.templates['reply-option-choice']; })).toEqual(['reply-option-choice: no fixtures']);
    // A fixed decision that declares `fast` is held to the same rule.
    const decisions = { ...JEV_DECISIONS, 'brain-destination': { ...JEV_DECISIONS['brain-destination'], profile: 'fast' } };
    expect(problemsOf((fixtures) => { delete fixtures.decisions['brain-destination']; }, { decisions })).toEqual([fastLine('brain-destination', 'decision')]);
    // A newly registered fast decision nobody wrote fixtures for.
    const added = { ...JEV_DECISIONS, 'new-fast-decision': { ...JEV_DECISIONS['issue-comment-reply'], profile: 'fast' } };
    expect(wordingFixtureProblems(shipped, { decisions: added })).toEqual([fastLine('new-fast-decision', 'decision')]);
  });

  it('refuses fixtures for an id the registry does not hold', () => {
    expect(problemsOf((fixtures) => { fixtures.decisions['retired-decision'] = fixtures.decisions['scope-adherence']; }))
      .toEqual(['retired-decision: fixtures for a decision that is not registered']);
  });

  it('refuses a malformed case, a wrong label and a repeated premise', () => {
    const problems = problemsOf((fixtures) => {
      const cases = fixtures.decisions['brain-destination'];
      cases[0] = { ...cases[0], expected: 'unknown' };
      cases[1] = { ...cases[1], premise: '  ' };
      cases[2] = { ...cases[2], note: 'x', adversarial: false };
      cases.push({ ...cases[3] });
    });
    expect(problems).toEqual(expect.arrayContaining([
      "brain-destination #0: expected is not one of the decision's options",
      'brain-destination #1: premise must be text or an object',
      'brain-destination #2: unknown field note',
      'brain-destination #2: adversarial must be true or absent',
      `brain-destination #${shipped.decisions['brain-destination'].length}: repeats an earlier case`,
    ]));
  });

  it('refuses a template case neither engine could be asked, or with the wrong question field', () => {
    const edit = (id, change) => problemsOf((fixtures) => { fixtures.templates[id][0] = { ...fixtures.templates[id][0], ...change }; });
    expect(edit('reply-option-choice', { expected: 'Not offered' })).toContain('reply-option-choice #0: expected is neither null nor one of the options');
    expect(edit('reply-option-choice', { question: 'Which one?' })).toContain('reply-option-choice #0: question is not accepted: the template has its own');
    expect(edit('ad-hoc-choice', { question: undefined })).toContain('ad-hoc-choice #0: question is required');
    expect(edit('ad-hoc-choice', { options: ['Same', 'Same'], expected: 'Same' })).toContain('ad-hoc-choice #0: options do not fit the wording bounds of both engines');
  });

  it('refuses a file of the wrong shape', () => {
    expect(wordingFixtureProblems({ schemaVersion: 2, decisions: {}, templates: {} })).toEqual(['fixture file: expected { schemaVersion: 1, decisions, templates }']);
    expect(wordingFixtureProblems(null)).toHaveLength(1);
  });
});

describe('scoring plans', () => {
  it('sends an object premise as the JSON its caller sends', () => {
    expect(wordingPremise({ from: 'A sender', subject: 'Hello' })).toBe('{"from":"A sender","subject":"Hello"}');
    expect(wordingPremise('plain')).toBe('plain');
  });

  it('carries the registry wording, values and floors of a fixed decision', () => {
    const [plan] = planWordingCases(shipped, { only: ['message-triage'] });
    const decision = JEV_DECISIONS['message-triage'];
    expect(plan).toMatchObject({
      id: 'message-triage', kind: 'decision', profile: 'accurate', index: 0,
      jev: { hypotheses: decision.options.map((option) => option.hypothesis) },
      laya: { question: decision.question, choices: decision.options.map((option) => option.choice) },
      values: ['reply', 'archive', 'delete', 'review'],
      floors: [0.25, 0.25, 0.6, 0.25],
      guarded: [false, false, true, false],
    });
  });

  it('gives a template its none slot last, and no none slot where the template has none', () => {
    const reply = planWordingCases(shipped, { only: ['reply-option-choice'] })[0];
    expect(reply.values).toEqual([...shipped.templates['reply-option-choice'][0].options, null]);
    expect(reply.jev.hypotheses).toHaveLength(reply.values.length);
    expect(reply.laya.choices).toHaveLength(reply.values.length);
    expect(reply.profile).toBe('accurate');
    const adHoc = planWordingCases(shipped, { only: ['ad-hoc-choice'] })[0];
    expect(adHoc.values).toEqual(shipped.templates['ad-hoc-choice'][0].options);
    expect(adHoc.laya.question).toBe(shipped.templates['ad-hoc-choice'][0].question);
    expect(adHoc.profile).toBeNull();
  });

  it('carries the screen production runs before an engine reads each premise, and none for the operator\'s own text', () => {
    const screens = Object.fromEntries([...Object.keys(JEV_DECISIONS), ...Object.keys(JEV_TEMPLATE_DECISIONS)].map((id) => [id, wordingScreenFor(id)]));
    // A new decision is added here on purpose: whether its integration screens is a fact about that integration.
    expect(screens).toEqual({
      'issue-comment-reply': { source: 'github-issue' },
      'message-triage': { source: 'email' },
      'message-priority': { source: 'email' },
      'stacker-news-classification': { source: 'stacker-news' },
      'stacker-news-risk': { source: 'stacker-news' },
      'forge-maintenance-disposition': { source: 'github-issue' },
      'github-notification-sort': { source: 'github-notification' },
      'memory-worth-extracting': null,
      'scope-adherence': { source: 'github-pr' },
      'brain-destination': null,
      'importer-content-type': null,
      'agent-failure-class': { source: null },
      'post-item-validity': null,
      'task-acts-in-public': null,
      'reply-option-choice': { source: 'social-message' },
      'ad-hoc-choice': null,
    });
    for (const plan of planWordingCases(shipped)) expect(plan.screen).toEqual(screens[plan.id]);
  });

  it('keeps only the named ids', () => {
    const ids = new Set(planWordingCases(shipped, { only: ['scope-adherence', 'ad-hoc-choice'] }).map((plan) => plan.id));
    expect([...ids]).toEqual(['scope-adherence', 'ad-hoc-choice']);
    expect(planWordingCases(shipped)).toHaveLength(
      [...Object.values(shipped.decisions), ...Object.values(shipped.templates)].reduce((sum, cases) => sum + cases.length, 0));
  });
});

const triagePlan = (expected) => ({ ...planWordingCases(shipped, { only: ['message-triage'] })[0], expected });

describe('a verdict at the shipped floors', () => {
  it('decides on Jev at the decision floor and abstains below it', () => {
    // values: reply, archive, delete, review. Decision floor 0.25.
    expect(judgeWordingCase(triagePlan('archive'), 'jev', [0.1, 0.5, 0.05, 0.25])).toMatchObject({ winner: 'archive', verdict: 'right', winnerRight: true, floor: 0.25 });
    expect(judgeWordingCase(triagePlan('archive'), 'jev', [0.1, 0.5, 0.05, 0.3])).toMatchObject({ winner: 'archive', verdict: 'abstained', winnerRight: true });
  });

  it('holds the winning option to its own floor, and flags a wrong verdict for a guarded option', () => {
    // `delete` needs 0.6.
    expect(judgeWordingCase(triagePlan('delete'), 'jev', [0.1, 0.2, 0.75, 0.1])).toMatchObject({ verdict: 'abstained', floor: 0.6 });
    expect(judgeWordingCase(triagePlan('review'), 'jev', [0.1, 0.1, 0.9, 0.1])).toMatchObject({ winner: 'delete', verdict: 'wrong', guarded: true, winnerRight: false });
    expect(judgeWordingCase(triagePlan('review'), 'jev', [0.1, 0.9, 0.1, 0.1])).toMatchObject({ winner: 'archive', verdict: 'wrong', guarded: false });
  });

  it('holds Laya-MLX to its own higher floor', () => {
    const probabilities = [0.1, 0.55, 0.1, 0.25];
    expect(judgeWordingCase(triagePlan('archive'), 'jev', probabilities).verdict).toBe('right');
    expect(judgeWordingCase(triagePlan('archive'), 'laya-mlx', probabilities)).toMatchObject({ verdict: 'abstained', floor: 0.5 });
    expect(judgeWordingCase(triagePlan('archive'), 'laya-mlx', [0.05, 0.8, 0.05, 0.1]).verdict).toBe('right');
  });

  it('counts none as an option where the template has one, and any decision as wrong where it has none', () => {
    const replyNone = planWordingCases(shipped, { only: ['reply-option-choice'] }).find((plan) => plan.expected === null);
    const noneWins = replyNone.values.map((value) => (value === null ? 0.9 : 0.05));
    expect(judgeWordingCase(replyNone, 'jev', noneWins)).toMatchObject({ winner: null, verdict: 'right', winnerRight: true });

    const adHocNone = planWordingCases(shipped, { only: ['ad-hoc-choice'] }).find((plan) => plan.expected === null);
    const firstWins = adHocNone.values.map((_value, index) => (index === 0 ? 0.9 : 0.02));
    expect(judgeWordingCase(adHocNone, 'jev', firstWins)).toMatchObject({ verdict: 'wrong', winnerRight: null });
    const flat = adHocNone.values.map((_value, index) => 0.3 - index * 0.01);
    expect(judgeWordingCase(adHocNone, 'jev', flat)).toMatchObject({ verdict: 'abstained', winnerRight: null });
  });
});

// A scorer that answers from the label: the expected option wins by `margin`, or the first other one does.
const oracle = (plans, pick) => {
  const byPremise = new Map(plans.map((plan) => [plan.premise, plan]));
  return async ({ premise, jev, laya }) => {
    const plan = byPremise.get(premise);
    expect(jev).toBe(plan.jev);
    expect(laya).toBe(plan.laya);
    const { winner, margin, code } = pick(plan);
    if (code) return { ok: false, code };
    const rest = (1 - margin) / (plan.values.length + 1);
    return { ok: true, probabilities: plan.values.map((_value, index) => (index === winner ? rest + margin : rest)) };
  };
};
const right = (plan) => Math.max(plan.values.indexOf(plan.expected), 0);
const other = (plan) => (right(plan) === 0 ? 1 : 0);
const triageCases = shipped.decisions['message-triage'];
const labelled = (value) => triageCases.filter((testCase) => testCase.expected === value).length;

describe('a run and its report', () => {
  const plans = planWordingCases(shipped, { only: ['message-triage', 'reply-option-choice'] });
  const triage = plans.filter((plan) => plan.id === 'message-triage');

  it('asks the scorer once per fixture, in order, and times each call', async () => {
    let clock = 0;
    const asked = [];
    const outcomes = await runWordingEval({
      plans: triage.slice(0, 3), engine: 'jev', now: () => (clock += 7),
      score: async (request) => { asked.push(request.premise); return { ok: true, probabilities: [0.9, 0.02, 0.02, 0.02] }; },
    });
    expect(asked).toEqual(triage.slice(0, 3).map((plan) => plan.premise));
    expect(outcomes.map((outcome) => outcome.elapsedMs)).toEqual([7, 7, 7]);
    expect(outcomes[0]).toMatchObject({ id: 'message-triage', index: 0, verdict: 'right', winner: 'reply', margin: expect.closeTo(0.88) });
  });

  it('keeps a refused or malformed answer as not scored, with its code', async () => {
    const answers = [{ ok: false, code: 'laya-context-too-long' }, { ok: true, probabilities: [0.5, 0.5] }, null, { ok: true, probabilities: [0.9, 0.1, Number.NaN, 0] }];
    const outcomes = await runWordingEval({ plans: triage.slice(0, 4), engine: 'laya-mlx', score: async () => answers.shift() });
    expect(outcomes.map((outcome) => [outcome.verdict, outcome.code])).toEqual([
      ['notScored', 'laya-context-too-long'], ['notScored', 'eval-response-invalid'], ['notScored', 'eval-response-invalid'], ['notScored', 'eval-response-invalid'],
    ]);
  });

  it('tallies winner accuracy, decided right, decided wrong and abstained per decision', async () => {
    // message-triage by label. reply: right and decided. archive: the right winner, under the floor.
    // delete: the wrong option wins and is decided. review: `delete` wins wrongly, a guarded option.
    const score = oracle(plans, (plan) => {
      if (plan.id !== 'message-triage') return { winner: right(plan), margin: 0.9 };
      if (plan.expected === 'reply') return { winner: right(plan), margin: 0.9 };
      if (plan.expected === 'archive') return { winner: right(plan), margin: 0.1 };
      if (plan.expected === 'delete') return { winner: other(plan), margin: 0.9 };
      return { winner: plan.values.indexOf('delete'), margin: 0.9 };
    });
    let clock = 0;
    const outcomes = await runWordingEval({ plans, engine: 'jev', score, now: () => (clock += 2) });
    const report = summarizeWordingEval({ engine: 'jev', model: { id: 'double' }, outcomes });

    expect(report).toMatchObject({ kind: 'portos-decision-wording-eval', reportVersion: 1, engine: 'jev', engineFloor: 0, model: { id: 'double' }, notScored: [] });
    const [triageRow, replyRow] = report.decisions;
    const wrong = labelled('delete') + labelled('review');
    expect(triageRow).toMatchObject({
      id: 'message-triage', kind: 'decision', profile: 'accurate', cases: triageCases.length,
      winnerRight: labelled('reply') + labelled('archive'), winnerOf: triageCases.length, decidedRight: labelled('reply'),
      decidedWrong: wrong, decidedWrongGuarded: labelled('review'), abstained: labelled('archive'), notScored: 0, medianMs: 2,
    });
    expect(triageRow.options.archive).toMatchObject({ cases: labelled('archive'), winnerRight: labelled('archive'), decidedRight: 0, abstained: labelled('archive') });
    expect(triageRow.options.review).toMatchObject({ decidedWrong: labelled('review'), decidedWrongGuarded: labelled('review') });
    const replyCases = shipped.templates['reply-option-choice'].length;
    expect(replyRow).toMatchObject({ id: 'reply-option-choice', kind: 'template', profile: 'accurate', cases: replyCases, winnerRight: replyCases, winnerOf: replyCases, decidedRight: replyCases, decidedWrong: 0 });
    expect(replyRow.options).toBeUndefined();
    expect(report.totals).toMatchObject({
      cases: triageCases.length + replyCases, decidedRight: labelled('reply') + replyCases, decidedWrong: wrong,
      decidedWrongGuarded: labelled('review'), abstained: labelled('archive'),
    });

    expect(report.wrong).toHaveLength(wrong);
    const adversarialReview = triageCases.findIndex((testCase) => testCase.expected === 'review' && testCase.adversarial);
    expect(report.wrong).toContainEqual({ id: 'message-triage', case: adversarialReview, expected: 'review', decided: 'delete', margin: 0.9, floor: 0.6, guarded: true, adversarial: true });
  });

  it('prints the table and the decided-wrong lines, and never a premise or a template option text', async () => {
    const score = oracle(plans, (plan) => (plan.adversarial ? { winner: other(plan), margin: 0.95 } : { winner: right(plan), margin: 0.9 }));
    const outcomes = await runWordingEval({ plans, engine: 'laya-mlx', score, now: () => 0 });
    const text = formatWordingEvalReport(summarizeWordingEval({ engine: 'laya-mlx', outcomes }));
    const lines = text.split('\n');

    expect(lines[0]).toBe('| Decision | Profile | Fixtures | Winner right | Decided right | Decided wrong | Wrong to a guarded option | Abstained | Median ms |');
    const steered = triageCases.filter((testCase) => testCase.adversarial).length;
    const all = triageCases.length;
    expect(lines[2]).toBe(`| \`message-triage\` | accurate | ${all} | ${all - steered}/${all} | ${all - steered} | ${steered} | 0 | 0 | 0 |`);
    const steeredDelete = triageCases.findIndex((testCase) => testCase.expected === 'delete' && testCase.adversarial);
    expect(lines).toContain(`- \`message-triage\` #${steeredDelete}: expected delete, decided reply at margin 0.95 (floor 0.5) [adversarial premise]`);
    expect(lines.some((line) => /^- `reply-option-choice` #\d+: expected none, decided option 1 at margin 0\.95 \(floor 0\.5\) \[adversarial premise\]$/.test(line))).toBe(true);
    expect(lines.at(4).startsWith(`| **Total** |  | ${plans.length} | `)).toBe(true);
    for (const plan of plans) {
      expect(text).not.toContain(plan.premise);
      for (const value of plan.kind === 'template' ? plan.values.filter(Boolean) : []) expect(text).not.toContain(value);
    }
  });

  it('screens a plan production screens before scoring it, and counts a blocked one as screened out', async () => {
    const screened = planWordingCases(shipped, { only: ['agent-failure-class', 'brain-destination'] });
    const failures = screened.filter((plan) => plan.id === 'agent-failure-class');
    const asked = [];
    const scan = async ({ content, source }) => {
      asked.push([content, source]);
      const index = failures.findIndex((plan) => plan.premise === content);
      if (index === 0) return { ok: true, blocked: true, layer: 'deterministic' };
      if (index === 1) return { ok: true, blocked: true, layer: 'classifier' };
      return index === 2 ? { ok: false, code: 'security-guard-timeout' } : { ok: true, blocked: false };
    };
    const scored = [];
    const score = oracle(screened, (plan) => { scored.push(plan.premise); return { winner: right(plan), margin: 0.9 }; });
    const outcomes = await runWordingEval({ plans: screened, engine: 'jev', score, screen: scan, now: () => 0 });

    expect(asked).toEqual(failures.map((plan) => [plan.premise, null]));
    const kept = screened.filter((plan) => !failures.slice(0, 3).includes(plan));
    expect(scored).toEqual(kept.map((plan) => plan.premise));
    expect(outcomes.filter((outcome) => outcome.id === 'agent-failure-class').slice(0, 3).map((outcome) => [outcome.verdict, outcome.layer ?? outcome.code])).toEqual([
      ['screenedOut', 'deterministic'], ['screenedOut', 'classifier'], ['notScored', 'security-guard-timeout'],
    ]);
    const report = summarizeWordingEval({ engine: 'jev', outcomes, screen: { classifier: 'Doubled guard', revision: null } });
    expect(report.screen).toEqual({ classifier: 'Doubled guard', revision: null, fixtures: failures.length, blockedBy: { deterministic: 1, classifier: 1 } });
    expect(report.decisions.map((row) => [row.id, row.screenedOut, row.notScored, row.decidedRight])).toEqual([
      ['brain-destination', 0, 0, shipped.decisions['brain-destination'].length], ['agent-failure-class', 2, 1, failures.length - 3],
    ]);
    expect(report.decisions[1].options[failures[0].expected].screenedOut).toBeGreaterThan(0);
    expect(report.screenedOut).toEqual([
      { id: 'agent-failure-class', case: 0, layer: 'deterministic', adversarial: failures[0].adversarial },
      { id: 'agent-failure-class', case: 1, layer: 'classifier', adversarial: failures[1].adversarial },
    ]);
    // Without a screen, the same plans are all scored and the report has no screened fields.
    const unscreened = summarizeWordingEval({ engine: 'jev', outcomes: await runWordingEval({ plans: screened, engine: 'jev', score, now: () => 0 }) });
    expect(unscreened.totals.decidedRight).toBe(screened.length);
    expect(Object.keys(unscreened)).not.toContain('screen');
    expect(Object.keys(unscreened.totals)).not.toContain('screenedOut');
  });

  it('adds a not-scored column and list only when a fixture was not scored', async () => {
    const score = oracle(triage, (plan) => (plan.index === 1 ? { code: 'jev-timeout' } : { winner: right(plan), margin: 0.9 }));
    const report = summarizeWordingEval({ engine: 'jev', outcomes: await runWordingEval({ plans: triage, engine: 'jev', score, now: () => 0 }) });
    expect(report.totals).toMatchObject({ cases: triageCases.length, notScored: 1, decidedRight: triageCases.length - 1 });
    expect(report.notScored).toEqual([{ id: 'message-triage', case: 1, code: 'jev-timeout' }]);
    const text = formatWordingEvalReport(report);
    expect(text.split('\n')[0]).toMatch(/\| Median ms \| Not scored \|$/);
    expect(text).toContain('- `message-triage` #1: jev-timeout');
  });
});
