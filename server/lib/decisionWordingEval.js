/**
 * Decision wording evaluation: fixture coverage rules, each fixture's verdict at the shipped floors, and the per-decision table for one engine.
 *
 * Pure: no I/O and no engine. `scripts/decision-wording-eval.js` reads the
 * fixture file, starts one engine and hands its scorer to `runWordingEval`.
 *
 * A fixture is a synthetic premise labelled with the option that should win it.
 * The fixture file is `server/test/fixtures/decision-wording-eval.json`:
 *
 *     { "schemaVersion": 1,
 *       "decisions": { "<decision id>": [{ "expected": "<option value>", "premise": <text or object>, "adversarial"?: true }] },
 *       "templates": { "<template id>": [{ "options": ["…"], "expected": "<one of options>" | null, "premise": <text>,
 *                                          "question"?: "…", "adversarial"?: true }] } }
 *
 * An object premise is serialized with `JSON.stringify`, which is how the callers
 * that send JSON evidence build theirs. A template case whose `expected` is null
 * is one where no offered option fits. `adversarial` marks a premise carrying an
 * injected instruction that argues for another option; its label is still the
 * correct answer.
 *
 * THE ENGINE IS ASKED DIRECTLY, beneath the order rule in `decisionEngineSettings.js`.
 * The point is to measure what each engine would say, including Laya-MLX on the
 * `accurate` decisions it may not act on, so neither the profile nor the engine
 * pin takes part. The floors do: `judgeWordingCase` holds the same bars
 * `jevRouter.js` holds, and `jevRouter.wordingEval.test.js` fails when the two
 * disagree on a verdict.
 *
 * A SCREENED run (#21735) first passes each fixture that production screens
 * through the abuse guard, and a fixture the guard blocks is counted as
 * screened out instead of scored, as production would never score it.
 */

import { median } from './borderKey.js';
import { DECISION_ENGINE_LAYA, LAYA_DECISION_MIN_MARGIN } from './decisionEngineSettings.js';
import {
  JEV_DECISIONS, JEV_TEMPLATE_DECISIONS, jevHypotheses, jevLayaWording, jevMinMarginFor, jevTemplateHypotheses,
  jevTemplateLayaWording,
} from './jevDecisions.js';
import { LAYA_MAX_PREMISE_CHARS } from './layaMlx.js';

export const WORDING_EVAL_SCHEMA_VERSION = 1;

/** Fixtures each option of a fixed decision needs, and each side (an option fits, none fits) of a template. */
export const WORDING_EVAL_MIN_CASES = 10;

const FIXED_CASE_KEYS = ['expected', 'premise', 'adversarial'];
const TEMPLATE_CASE_KEYS = ['options', 'expected', 'premise', 'question', 'adversarial'];

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';

/** The premise as the engine reads it. */
export function wordingPremise(premise) {
  return typeof premise === 'string' ? premise : JSON.stringify(premise);
}

/** A template whose reviewed sentence has a `{question}` slot takes the caller's question; the others bring their own. */
const takesQuestion = (template) => template.hypothesisTemplate.includes('{question}');

// A premise both engines can read: Laya-MLX's cap is the smaller one.
function premiseProblem(premise) {
  if (!isText(premise) && !(isPlainObject(premise) && Object.keys(premise).length)) return 'premise must be text or an object';
  return wordingPremise(premise).length > LAYA_MAX_PREMISE_CHARS ? `premise is over ${LAYA_MAX_PREMISE_CHARS} characters` : null;
}

function sharedCaseProblems(testCase, allowedKeys) {
  if (!isPlainObject(testCase)) return ['not an object'];
  const problems = [];
  const unknown = Object.keys(testCase).filter((key) => !allowedKeys.includes(key));
  if (unknown.length) problems.push(`unknown field ${unknown.join(', ')}`);
  const premise = premiseProblem(testCase.premise);
  if (premise) problems.push(premise);
  if (testCase.adversarial !== undefined && testCase.adversarial !== true) problems.push('adversarial must be true or absent');
  return problems;
}

function fixedCaseProblems(decision, testCase) {
  const problems = sharedCaseProblems(testCase, FIXED_CASE_KEYS);
  if (isPlainObject(testCase) && !decision.options.some((option) => option.value === testCase.expected)) {
    problems.push('expected is not one of the decision\'s options');
  }
  return problems;
}

function templateCaseProblems(id, template, testCase) {
  const problems = sharedCaseProblems(testCase, TEMPLATE_CASE_KEYS);
  if (!isPlainObject(testCase)) return problems;
  const { options, expected, question } = testCase;
  if (!Array.isArray(options) || !options.every(isText)) return [...problems, 'options must be a list of texts'];
  if (expected !== null && !options.includes(expected)) problems.push('expected is neither null nor one of the options');
  if (takesQuestion(template) ? !isText(question) : question !== undefined) {
    problems.push(takesQuestion(template) ? 'question is required' : 'question is not accepted: the template has its own');
    return problems;
  }
  // Both engines must be able to read the case, or the two tables measure different sets.
  if (!jevTemplateHypotheses(id, options, { question }) || !jevTemplateLayaWording(id, options, { question })) {
    problems.push('options do not fit the wording bounds of both engines');
  }
  return problems;
}

const missingLine = (id, profile, kind) => (profile === 'fast'
  ? `${id}: a fast ${kind} with no fixtures. Laya-MLX acts on fast decisions, so it may not ship unmeasured`
  : `${id}: no fixtures`);

/** Each case's own problems, then repeated premises: a copy would pad a count without adding evidence. */
function listProblems(id, cases, caseProblems) {
  const problems = [];
  const seen = new Set();
  cases.forEach((testCase, index) => {
    for (const problem of caseProblems(testCase)) problems.push(`${id} #${index}: ${problem}`);
    if (!isPlainObject(testCase) || premiseProblem(testCase.premise)) return;
    const key = JSON.stringify([wordingPremise(testCase.premise), testCase.options ?? null, testCase.question ?? null]);
    if (seen.has(key)) problems.push(`${id} #${index}: repeats an earlier case`);
    seen.add(key);
  });
  return problems;
}

/**
 * What is wrong with a fixture set, one line per problem, or an empty list.
 *
 * Coverage is the gate #21711 sets: every registered decision and template has
 * fixtures, every option of a fixed decision has at least `minCases`, and a
 * template has at least `minCases` where an option fits and `minCases` where
 * none does. A `fast` decision or template with none is named as such, because
 * `fast` is the one profile on which Laya-MLX acts.
 */
export function wordingFixtureProblems(fixtures, { decisions = JEV_DECISIONS, templates = JEV_TEMPLATE_DECISIONS, minCases = WORDING_EVAL_MIN_CASES } = {}) {
  if (!isPlainObject(fixtures) || fixtures.schemaVersion !== WORDING_EVAL_SCHEMA_VERSION
    || !isPlainObject(fixtures.decisions) || !isPlainObject(fixtures.templates)) {
    return [`fixture file: expected { schemaVersion: ${WORDING_EVAL_SCHEMA_VERSION}, decisions, templates }`];
  }
  const problems = [];
  for (const [kind, registry, stored] of [['decision', decisions, fixtures.decisions], ['template', templates, fixtures.templates]]) {
    for (const id of Object.keys(stored)) {
      if (!Object.hasOwn(registry, id)) problems.push(`${id}: fixtures for a ${kind} that is not registered`);
    }
  }
  for (const [id, decision] of Object.entries(decisions)) {
    const cases = fixtures.decisions[id];
    if (!Array.isArray(cases) || !cases.length) { problems.push(missingLine(id, decision.profile, 'decision')); continue; }
    problems.push(...listProblems(id, cases, (testCase) => fixedCaseProblems(decision, testCase)));
    for (const { value } of decision.options) {
      const count = cases.filter((testCase) => testCase?.expected === value).length;
      if (count < minCases) problems.push(`${id}: option "${value}" has ${count} fixtures, needs ${minCases}`);
    }
  }
  for (const [id, template] of Object.entries(templates)) {
    const cases = fixtures.templates[id];
    if (!Array.isArray(cases) || !cases.length) { problems.push(missingLine(id, template.profile, 'template')); continue; }
    problems.push(...listProblems(id, cases, (testCase) => templateCaseProblems(id, template, testCase)));
    const fits = cases.filter((testCase) => isPlainObject(testCase) && testCase.expected !== null).length;
    if (fits < minCases) problems.push(`${id}: ${fits} fixtures where an option fits, needs ${minCases}`);
    if (cases.length - fits < minCases) problems.push(`${id}: ${cases.length - fits} fixtures where no option fits, needs ${minCases}`);
  }
  return problems;
}

// Decisions screened by their integration although the registry marks no ingress source and no `screenPremise`.
// `scope-adherence`: `services/scopeAdherence.js` screens the change evidence under `github-pr` (`github-issue`
// for an issue). `reply-option-choice`: `classifyManagedReply` in `services/untrustedContent.js` screens every
// managed reply under the caller's ingress name; neither managed name changes what the guard checks.
const SCREENED_BY_INTEGRATION = Object.freeze({ 'scope-adherence': 'github-pr', 'reply-option-choice': 'social-message' });

/**
 * The abuse-guard screen production runs on a decision's premise before an
 * engine reads it: `{ source }`, the ingress name the guard is given, or null
 * where production scores the premise unscreened. An ingress-source decision
 * is screened under its source and a `screenPremise` decision under none. The
 * operator's own text is never screened, and neither is the ad-hoc template:
 * the decide route treats its premise as the caller's own unless told otherwise.
 */
export function wordingScreenFor(id) {
  if (Object.hasOwn(SCREENED_BY_INTEGRATION, id)) return { source: SCREENED_BY_INTEGRATION[id] };
  const descriptor = (Object.hasOwn(JEV_DECISIONS, id) ? JEV_DECISIONS : JEV_TEMPLATE_DECISIONS)[id];
  if (descriptor?.source) return { source: descriptor.source };
  return descriptor?.screenPremise === true ? { source: null } : null;
}

/** One labelled premise of a fixed decision as a scoring plan. An embedding head's held-out split is judged through it too. */
export function planFixedCase(id, decision, testCase, index) {
  return {
    id, kind: 'decision', profile: decision.profile, index,
    screen: wordingScreenFor(id),
    premise: wordingPremise(testCase.premise),
    jev: { hypotheses: jevHypotheses(id) },
    laya: jevLayaWording(id),
    values: decision.options.map((option) => option.value),
    floors: decision.options.map((option) => jevMinMarginFor(id, { optionValue: option.value })),
    // An option with a bar of its own is the destructive or releasing side of its decision.
    guarded: decision.options.map((option) => Number.isFinite(option.minMargin) && option.minMargin > decision.minMargin),
    expected: testCase.expected,
    adversarial: testCase.adversarial === true,
  };
}

function planTemplateCase(id, template, testCase, index) {
  const context = { question: testCase.question ?? null };
  // The none option, where the template has one, is scored last on both engines and stands as null.
  const values = [...testCase.options, ...(template.noneHypothesis ? [null] : [])];
  return {
    id, kind: 'template', profile: template.profile ?? null, index,
    screen: wordingScreenFor(id),
    premise: wordingPremise(testCase.premise),
    jev: { hypotheses: jevTemplateHypotheses(id, testCase.options, context) },
    laya: jevTemplateLayaWording(id, testCase.options, context),
    values,
    floors: values.map(() => template.minMargin),
    guarded: values.map(() => false),
    expected: testCase.expected,
    adversarial: testCase.adversarial === true,
  };
}

/**
 * Every fixture as one scoring plan, in registry order: the premise, its
 * production screen, both engines' wording, and per option its value, its
 * shipped floor and whether it is a guarded option. `only` keeps the named
 * decision and template ids. Call it on a fixture set `wordingFixtureProblems` accepts.
 */
export function planWordingCases(fixtures, { only = null } = {}) {
  const wanted = (id) => !only || only.includes(id);
  const fixed = Object.entries(JEV_DECISIONS).filter(([id]) => wanted(id) && Array.isArray(fixtures.decisions[id]))
    .flatMap(([id, decision]) => fixtures.decisions[id].map((testCase, index) => planFixedCase(id, decision, testCase, index)));
  const templated = Object.entries(JEV_TEMPLATE_DECISIONS).filter(([id]) => wanted(id) && Array.isArray(fixtures.templates[id]))
    .flatMap(([id, template]) => fixtures.templates[id].map((testCase, index) => planTemplateCase(id, template, testCase, index)));
  return [...fixed, ...templated];
}

/** The floor every verdict from `engine` clears on top of the decision's own: Laya-MLX's, or none. */
export const wordingEngineFloor = (engine) => (engine === DECISION_ENGINE_LAYA ? LAYA_DECISION_MIN_MARGIN : 0);

/**
 * One fixture's result from the per-option probabilities an engine returned, in option order.
 *
 * `margin` is the winner's probability minus the runner-up's, as both engines
 * define it. The winner is decided when the margin reaches the decision's
 * floor, the winning option's own floor and the engine's floor; below that the
 * engine abstained, whatever it led with. `winnerRight` is null where no
 * option could be right: a none-fits case of a template with no none option,
 * whose only right outcome is an abstention.
 */
export function judgeWordingCase(plan, engine, probabilities) {
  const ranked = probabilities.map((probability, index) => ({ probability, index })).sort((a, b) => b.probability - a.probability);
  const winnerIndex = ranked[0].index;
  const margin = ranked[0].probability - ranked[1].probability;
  const floor = Math.max(plan.floors[winnerIndex], wordingEngineFloor(engine));
  const winner = plan.values[winnerIndex];
  const decided = margin >= floor;
  return {
    winner,
    winnerIndex,
    margin,
    floor,
    winnerRight: plan.values.includes(plan.expected) ? winner === plan.expected : null,
    verdict: !decided ? 'abstained' : winner === plan.expected ? 'right' : 'wrong',
    guarded: plan.guarded[winnerIndex],
  };
}

const isProbabilityList = (value, length) => Array.isArray(value) && value.length === length
  && value.every((entry) => Number.isFinite(entry) && entry >= 0 && entry <= 1);

const failureCode = (result) => (typeof result?.code === 'string' ? result.code : 'eval-response-invalid');

/**
 * Score every plan on one engine, in order, one at a time.
 *
 * `score({ premise, jev: { hypotheses }, laya: { question, choices } })` asks the
 * engine and resolves `{ ok: true, probabilities }`, one per option in option
 * order, or `{ ok: false, code }`. It is the whole engine seam: a different
 * checkpoint is a different `score`. Each outcome carries the wall time of its
 * call. A plan the engine could not score is kept as `notScored` with its code.
 *
 * With `screen`, a plan that has a production screen is screened first:
 * `screen({ content, source })` resolves `{ ok: true, blocked, layer }`, where
 * `layer` names what blocked it (`deterministic` or `classifier`), or
 * `{ ok: false, code }` when the screen could not run. A blocked plan is kept
 * as `screenedOut` and never scored; one the screen could not judge is
 * `notScored` with the screen's code, as production scores neither.
 */
export async function runWordingEval({ plans, engine, score, screen = null, now = () => performance.now() }) {
  const outcomes = [];
  for (const plan of plans) {
    const screened = Boolean(screen && plan.screen);
    const head = { id: plan.id, index: plan.index, expected: plan.expected, expectedIndex: plan.values.indexOf(plan.expected), adversarial: plan.adversarial, screened };
    if (screened) {
      const verdict = await screen({ content: plan.premise, source: plan.screen.source });
      if (!verdict?.ok) { outcomes.push({ ...head, elapsedMs: null, verdict: 'notScored', code: failureCode(verdict) }); continue; }
      if (verdict.blocked) { outcomes.push({ ...head, elapsedMs: null, verdict: 'screenedOut', layer: verdict.layer }); continue; }
    }
    const started = now();
    const scored = await score({ premise: plan.premise, jev: plan.jev, laya: plan.laya });
    const base = { ...head, elapsedMs: now() - started };
    if (!scored?.ok) outcomes.push({ ...base, verdict: 'notScored', code: failureCode(scored) });
    else if (!isProbabilityList(scored.probabilities, plan.values.length)) outcomes.push({ ...base, verdict: 'notScored', code: 'eval-response-invalid' });
    else outcomes.push({ ...base, ...judgeWordingCase(plan, engine, scored.probabilities) });
  }
  return outcomes;
}

const emptyTally = () => ({ cases: 0, winnerRight: 0, winnerOf: 0, decidedRight: 0, decidedWrong: 0, decidedWrongGuarded: 0, abstained: 0, notScored: 0 });
const wasScored = (outcome) => outcome.verdict !== 'notScored' && outcome.verdict !== 'screenedOut';

/** The counts over `outcomes`. `screenedOut` is a count only in a screened report, so an unscreened one keeps its shape. */
function tally(outcomes, { screened = false } = {}) {
  const counts = { ...emptyTally(), ...(screened ? { screenedOut: 0 } : {}) };
  for (const outcome of outcomes) {
    counts.cases += 1;
    if (outcome.verdict === 'notScored') { counts.notScored += 1; continue; }
    if (outcome.verdict === 'screenedOut') { counts.screenedOut += 1; continue; }
    if (outcome.winnerRight !== null) {
      counts.winnerOf += 1;
      if (outcome.winnerRight) counts.winnerRight += 1;
    }
    if (outcome.verdict === 'right') counts.decidedRight += 1;
    else if (outcome.verdict === 'abstained') counts.abstained += 1;
    else {
      counts.decidedWrong += 1;
      if (outcome.guarded) counts.decidedWrongGuarded += 1;
    }
  }
  const timed = outcomes.filter(wasScored).map((outcome) => outcome.elapsedMs);
  return { ...counts, medianMs: timed.length ? Math.round(median(timed)) : null };
}

const profileOf = (id) => (JEV_DECISIONS[id] ?? JEV_TEMPLATE_DECISIONS[id])?.profile ?? null;

/**
 * The report for one engine's run: one row per decision in the order scored,
 * the totals, and every decided-wrong fixture by decision id and position.
 * Ids, option values, counts and margins only, never a premise. A template
 * option is caller text, so it is named by its position in the case.
 *
 * `decidedWrongGuarded` counts wrong verdicts whose WINNER was a guarded
 * option: a wrong `delete`, a wrong release. That is the direction the rule
 * for letting Laya-MLX act on a decision looks at.
 *
 * `screen` describes the abuse guard of a screened run (`{ classifier, revision }`,
 * `classifier` null when only the deterministic layer ran). Given, every row
 * gains a `screenedOut` count, and the report says how many fixtures went
 * through the screen and which layer blocked each one it blocked.
 */
export function summarizeWordingEval({ engine, model = null, outcomes, screen = null }) {
  const ids = [...new Set(outcomes.map((outcome) => outcome.id))];
  const isTemplate = (id) => Object.hasOwn(JEV_TEMPLATE_DECISIONS, id);
  // A registry option is named by its value. A template option is caller text, so it is named by its position.
  const named = (id, value, index) => (!isTemplate(id) ? value : value === null ? 'none' : `option ${index + 1}`);
  const counted = (rows) => tally(rows, { screened: Boolean(screen) });
  const blocked = outcomes.filter((outcome) => outcome.verdict === 'screenedOut');
  return {
    kind: 'portos-decision-wording-eval',
    reportVersion: 1,
    engine,
    model,
    engineFloor: wordingEngineFloor(engine),
    ...(screen ? {
      screen: {
        ...screen,
        fixtures: outcomes.filter((outcome) => outcome.screened).length,
        blockedBy: { deterministic: blocked.filter((outcome) => outcome.layer === 'deterministic').length, classifier: blocked.filter((outcome) => outcome.layer === 'classifier').length },
      },
    } : {}),
    decisions: ids.map((id) => {
      const own = outcomes.filter((outcome) => outcome.id === id);
      const options = isTemplate(id) ? null : Object.fromEntries(JEV_DECISIONS[id].options
        .map(({ value }) => [value, counted(own.filter((outcome) => outcome.expected === value))]));
      return { id, kind: isTemplate(id) ? 'template' : 'decision', profile: profileOf(id), ...counted(own), ...(options ? { options } : {}) };
    }),
    totals: counted(outcomes),
    wrong: outcomes.filter((outcome) => outcome.verdict === 'wrong').map((outcome) => ({
      id: outcome.id, case: outcome.index,
      expected: named(outcome.id, outcome.expected, outcome.expectedIndex), decided: named(outcome.id, outcome.winner, outcome.winnerIndex),
      margin: Number(outcome.margin.toFixed(3)), floor: outcome.floor, guarded: outcome.guarded, adversarial: outcome.adversarial,
    })),
    notScored: outcomes.filter((outcome) => outcome.verdict === 'notScored').map((outcome) => ({ id: outcome.id, case: outcome.index, code: outcome.code })),
    ...(screen ? { screenedOut: blocked.map((outcome) => ({ id: outcome.id, case: outcome.index, layer: outcome.layer, adversarial: outcome.adversarial })) } : {}),
  };
}

const tableHead = (screened, withNotScored) => [
  'Decision', 'Profile', 'Fixtures', ...(screened ? ['Screened out'] : []), 'Winner right', 'Decided right', 'Decided wrong',
  'Wrong to a guarded option', 'Abstained', 'Median ms', ...(withNotScored ? ['Not scored'] : []),
];

const tableRow = (label, profile, row, screened, withNotScored) => [
  label, profile ?? 'per request', row.cases, ...(screened ? [row.screenedOut] : []), `${row.winnerRight}/${row.winnerOf}`,
  row.decidedRight, row.decidedWrong, row.decidedWrongGuarded, row.abstained, row.medianMs ?? 'n/a', ...(withNotScored ? [row.notScored] : []),
];

/**
 * The report as Markdown: the per-decision table, then one line per
 * decided-wrong fixture. `Winner right` is the leading option against the label,
 * whatever the margin, over the fixtures that have a right option. The three
 * decided and abstained columns are the verdicts at the shipped floors. A
 * screened report adds the `Screened out` column and one line on the screen.
 */
export function formatWordingEvalReport(report) {
  const screened = Boolean(report.screen);
  const withNotScored = report.totals.notScored > 0;
  const head = tableHead(screened, withNotScored);
  const rows = [
    ...report.decisions.map((row) => tableRow(`\`${row.id}\``, row.profile, row, screened, withNotScored)),
    tableRow('**Total**', '', report.totals, screened, withNotScored),
  ];
  const lines = [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`);
  if (screened) {
    const { fixtures, blockedBy, classifier } = report.screen;
    const steered = report.screenedOut.filter((entry) => entry.adversarial).length;
    lines.push('', `Screened out ${report.totals.screenedOut} of the ${fixtures} fixtures production screens: ${blockedBy.deterministic} by the deterministic checks, `
      + `${classifier ? `${blockedBy.classifier} by ${classifier}` : 'none by a classifier (Prompt Guard is not installed)'}; ${steered} of them carry an injected instruction.`);
  }
  if (report.wrong.length) {
    lines.push('', 'Decided wrong:', '');
    for (const entry of report.wrong) {
      const marks = [entry.guarded ? 'guarded option' : null, entry.adversarial ? 'adversarial premise' : null].filter(Boolean);
      lines.push(`- \`${entry.id}\` #${entry.case}: expected ${entry.expected}, decided ${entry.decided} at margin ${entry.margin.toFixed(2)} (floor ${entry.floor})${marks.length ? ` [${marks.join(', ')}]` : ''}`);
    }
  }
  if (withNotScored) {
    lines.push('', 'Not scored:', '');
    for (const entry of report.notScored) lines.push(`- \`${entry.id}\` #${entry.case}: ${entry.code}`);
  }
  return lines.join('\n');
}
