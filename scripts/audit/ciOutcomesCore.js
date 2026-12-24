/** Pure grouping, labelling and formatting for `npm run audit:ci-outcomes`. */

import { increment, table } from './report.js';

/**
 * What a CI failure turned out to be. The commit that fixes one ends with
 * `CI-Failure: <label> <test file, or job when no test failed>` (docs/TESTING_STRATEGY.md).
 */
export const CI_FAILURE_LABELS = Object.freeze({
  'bug-run': 'Real bug that only running the code shows',
  'bug-review': 'Real bug a review step would have caught',
  'bug-code': 'Real bug a coding rule would have prevented',
  'stale-test': 'Test followed an intended change',
  'bad-test': 'Test was wrong or flaky',
  rule: 'Rule or registry upkeep',
  'from-main': 'Inherited from main',
  runner: 'Runner or network',
});

// Report-only outcomes, for a failure whose fix carries no label.
const UPKEEP = 'upkeep';
const RERUN_PASSED = 'rerun-passed';
const UNLABELLED = 'unlabelled';
const OUTCOMES = {
  ...CI_FAILURE_LABELS,
  [UPKEEP]: 'Test upkeep, inferred from a test-only fix',
  [RERUN_PASSED]: 'Passed on a re-run, cause unknown',
  [UNLABELLED]: 'Not labelled',
};
const UPKEEP_LABELS = ['stale-test', 'bad-test', 'rule', UPKEEP];

const STAGES = { pr: 'Pull requests', main: 'Main', full: 'Full runs' };
const NEXT_STEPS = {
  'bug-run': 'Keep the test, in the cheapest stage that catches the bug',
  'bug-review': 'Add the step to the review instructions',
  'bug-code': 'Add the coding rule or lint check',
};

// The limits in docs/TESTING_STRATEGY.md for moving tests back to pull requests.
const MAX_LATE_BUGS_PER_DAY = 1;
const MAX_MAIN_RED_SHARE = 0.1;
const DAY_MS = 86_400_000;
const MAX_ROWS = 20;

const isBug = (label) => label.startsWith('bug-');
const isTest = (path) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
const isGuard = (path) => path.includes('/test/guards/');
/** Tests and what only tests read: fixtures, snapshots and the shared server test tree. */
const isTestOnly = (path) => isTest(path)
  || /(?:^|\/)(?:__snapshots__|__fixtures__|fixtures)\/|^server\/test\/|\.snap$|\.snapshot\.json$/.test(path);

/** The recognized `CI-Failure:` lines of one commit message. */
export function parseCiFailureTrailers(message) {
  return [...String(message ?? '').matchAll(/^CI-Failure:[ \t]*([a-z-]+)[ \t]+(\S.*?)[ \t]*$/gim)]
    .map(([, label, target]) => ({ label: label.toLowerCase(), target: target.replace(/^`+|`+$/g, '') }))
    .filter(({ label }) => Object.hasOwn(CI_FAILURE_LABELS, label));
}

/** The run history a run belongs to: one per pull request branch, `main` and the schedule. */
function historyOf(run) {
  if (run.event === 'pull_request') return `pr ${run.head_repository?.full_name}:${run.head_branch}`;
  if (run.event === 'push' && run.head_branch === 'main') return 'main';
  return run.event === 'schedule' ? 'schedule' : null;
}

export const isRed = (attempt) => attempt?.conclusion === 'failure' || attempt?.conclusion === 'timed_out';

/**
 * Failures: each is the consecutive red runs of one history, closed by its next green run (`green`
 * is null while it has not passed again). A run is red when its first attempt failed (`first`, set on
 * a run that was run again), also when its re-run was cancelled. A run that then passed is a failure
 * of its own. Other cancelled runs say nothing either way.
 */
export function findFailures(runs) {
  const failures = [];
  const open = new Map();
  for (const run of [...runs].sort((a, b) => a.run_number - b.run_number)) {
    const history = historyOf(run);
    if (!history) continue;
    const source = history.split(' ')[0];
    if (run.conclusion === 'success') {
      if (open.has(history)) open.get(history).green = run;
      open.delete(history);
      if (isRed(run.first)) failures.push({ source, reds: [run], green: run });
    } else if (isRed(run) || isRed(run.first)) {
      if (!open.has(history)) {
        open.set(history, { source, reds: [], green: null });
        failures.push(open.get(history));
      }
      open.get(history).reds.push(run);
    }
  }
  return failures;
}

/** Whether the failed run itself passed when run again, so nothing changed in between. */
export const passedUnchanged = ({ reds: [first], green }) => green?.id === first.id;

/** What a failure was when no commit says, or `unlabelled` when its fix does not settle it. */
function inferLabel({ files, jobs, commits, changed, mixed }) {
  if (mixed || !commits.length) return UNLABELLED;
  if (commits.every((commit) => commit.merge)) return 'from-main';
  if (!jobs.length && files.every(isGuard)) return 'rule';
  return changed?.length && changed.every(isTestOnly) ? UPKEEP : UNLABELLED;
}

/** Labels the fix itself argues against. */
function doubtsAbout(labels, changed) {
  if (!changed?.length) return [];
  return labels.flatMap((label) => {
    if (isBug(label) && changed.every(isTestOnly)) return [{ label, why: 'The fix changed only tests' }];
    if (['stale-test', 'bad-test'].includes(label) && !changed.some(isTestOnly)) return [{ label, why: 'The fix changed no test' }];
    return [];
  });
}

/**
 * Label each failing test file, and each failed job whose log named none. `commits` hold the fix, and
 * `changed` the files they touched (null: unknown). `mixed` says they may hold other work too, so a
 * trailer counts only for the file or job it names. `unchanged` says no commit fixed it, because the
 * same run passed when run again. A race in the code does that as well as a flaky test, so the cause
 * stays open and the test does not count as upkeep.
 */
export function labelFailure({ files, jobs, commits, changed, mixed, unchanged }) {
  const targets = [...files, ...jobs];
  const trailers = commits.flatMap((commit) => parseCiFailureTrailers(commit.message))
    .filter(({ target }) => !mixed || targets.includes(target));
  const named = new Map(trailers.map(({ target, label }) => [target, label]));
  const given = [...new Set(named.values())];
  // One label covers every file that failed with it; two leave an unnamed file open.
  const rest = given.length === 1 && !mixed ? given[0]
    : given.length ? UNLABELLED : inferLabel({ files, jobs, commits, changed, mixed });
  const outcomes = targets.map((target) => ({ target, label: unchanged ? RERUN_PASSED : named.get(target) ?? rest }));
  return {
    // With no failed test or job to label, only the runner broke.
    labels: outcomes.length ? [...new Set(outcomes.map(({ label }) => label))] : given.length ? given : ['runner'],
    byFixer: given.length > 0,
    outcomes,
    doubts: doubtsAbout(given, changed),
  };
}

const mostBy = (key) => (a, b) => b[key] - a[key] || a.file.localeCompare(b.file);

const redMs = ({ reds: [run], green }, now) => (green ? Date.parse(green.updated_at) : now) - Date.parse((run.first ?? run).updated_at);

/** Aggregate failures, each carrying `stage`, `pr` and its `labelFailure` result. */
export function buildCiOutcomesReport({ failures, runs, unreadable, days, now }) {
  const outcomes = {};
  const byTest = new Map();
  for (const { stage, labels, outcomes: results } of failures) {
    for (const label of labels) (outcomes[label] ??= { pr: 0, main: 0, full: 0 })[stage] += 1;
    for (const { target, label } of results.filter((result) => isTest(result.target))) {
      if (!byTest.has(target)) byTest.set(target, new Map());
      increment(byTest.get(target), label);
    }
  }
  const tests = [...byTest].map(([file, counts]) => ({
    file,
    upkeep: UPKEEP_LABELS.reduce((sum, label) => sum + (counts.get(label) ?? 0), 0),
    rerunPassed: counts.get(RERUN_PASSED) ?? 0,
    unlabelled: counts.get(UNLABELLED) ?? 0,
    bugs: [...counts].reduce((sum, [label, count]) => sum + (isBug(label) ? count : 0), 0),
  }));
  const late = failures.filter(({ stage }) => stage !== 'pr');
  return {
    runs,
    unreadable,
    failures: failures.length,
    passedUnchanged: failures.filter(passedUnchanged).length,
    labelledByFixer: failures.filter(({ byFixer }) => byFixer).length,
    pullRequestsStoppedPerDay: failures.filter(({ source }) => source === 'pr').length / days,
    lateBugsPerDay: late.filter(({ labels }) => labels.some(isBug)).length / days,
    lateUnlabelled: late.filter(({ labels }) => labels.includes(UNLABELLED)).length,
    // Main was not broken for the next change when only the runner failed or the same commit then passed.
    mainRedShare: failures.filter((failure) => failure.source === 'main' && !passedUnchanged(failure) && failure.labels.some((label) => label !== 'runner'))
      .reduce((sum, failure) => sum + redMs(failure, now), 0) / (days * DAY_MS),
    outcomes,
    bugs: failures.flatMap(({ stage, pr, outcomes: results }) => results.filter(({ label }) => isBug(label))
      .map(({ target, label }) => ({ pr, stage, label, target }))),
    upkeepTests: tests.filter(({ upkeep, bugs }) => upkeep > 1 && !bugs).sort(mostBy('upkeep')),
    intermittentTests: tests.filter(({ rerunPassed }) => rerunPassed > 1).sort(mostBy('rerunPassed')),
    doubts: failures.flatMap(({ pr, doubts }) => doubts.map((doubt) => ({ pr, ...doubt }))),
    unlabelled: failures.filter(({ labels }) => labels.includes(UNLABELLED))
      .map(({ stage, pr, reds: [{ id }], outcomes: results }) => ({ run: id, pr, stage, targets: results.map(({ target }) => target) })),
  };
}

const percent = (share) => `${(share * 100).toFixed(1)}%`;
const prName = (pr) => (pr ? `#${pr}` : '-');

function section(title, note, headers, rows) {
  if (!rows.length) return [];
  const more = rows.length > MAX_ROWS ? [`${rows.length - MAX_ROWS} more with --json.`] : [];
  return [`## ${title}`, ...(note ? [note] : []), table(headers, rows.slice(0, MAX_ROWS)), ...more];
}

export function renderCiOutcomes(report) {
  const overLimit = [
    report.lateBugsPerDay > MAX_LATE_BUGS_PER_DAY && 'real bugs past the pull request stage',
    report.mainRedShare > MAX_MAIN_RED_SHARE && 'the time main was red',
  ].filter(Boolean);
  const stages = Object.keys(STAGES);
  // What could not be read may hold more failures, so a rate without them is only a lower bound.
  const atLeast = report.unreadable ? 'at least ' : '';
  return [
    `${report.failures} failures in ${report.runs} CI runs. ${report.passedUnchanged} passed on a re-run of the same commit. Of the other ${report.failures - report.passedUnchanged}, the fixing commit labelled ${report.labelledByFixer}.`,
    [
      `- Pull requests stopped: ${atLeast}${report.pullRequestsStoppedPerDay.toFixed(1)} a day.`,
      `- Real bugs past the pull request stage: ${atLeast}${report.lateBugsPerDay.toFixed(1)} a day (limit ${MAX_LATE_BUGS_PER_DAY}). Failures there without a label: ${atLeast}${report.lateUnlabelled}.`,
      `- Main was red ${atLeast}${percent(report.mainRedShare)} of the time (limit ${percent(MAX_MAIN_RED_SHARE)}).`,
      ...(report.unreadable ? [`- Left out because GitHub could not be read: ${report.unreadable}.`] : []),
    ].join('\n'),
    ...(overLimit.length ? [`Over the limit: ${overLimit.join(' and ')}. If a week stays over, move the tests that caught those failures back to pull requests.`] : []),
    ...section('What the failures were', '', ['Outcome', ...Object.values(STAGES)],
      Object.entries(OUTCOMES).filter(([label]) => report.outcomes[label])
        .map(([label, name]) => [`${name} (${label})`, ...stages.map((stage) => report.outcomes[label][stage])])),
    ...section('Real bugs', '', ['PR', 'Found on', 'Label', 'Test or job', 'Next step'],
      report.bugs.map(({ pr, stage, label, target }) => [prName(pr), STAGES[stage], label, target, NEXT_STEPS[label]])),
    ...section('Tests that needed upkeep twice and caught no labelled bug',
      'Make each one check a single outcome, or delete it. Keep guards and the contract, migration, security and data tests, and generate the lists they pin.',
      ['Test', 'Upkeep', 'Not labelled'], report.upkeepTests.map(({ file, upkeep, unlabelled }) => [file, upkeep, unlabelled])),
    ...section('Tests that passed on a re-run more than once',
      'Find the cause before you change or delete the test. A race in the code is a real bug.',
      ['Test', 'Times'], report.intermittentTests.map(({ file, rerunPassed }) => [file, rerunPassed])),
    ...section('Labels the fix argues against', '', ['PR', 'Label', 'Why'],
      report.doubts.map(({ pr, label, why }) => [prName(pr), label, why])),
  ].join('\n\n');
}
