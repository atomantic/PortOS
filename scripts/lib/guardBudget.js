/**
 * Time budget for the always-run structural guards (#16086, #16551, #16996).
 *
 * The guards run on every push, docs-only ones included, so one slow scanner
 * taxes every change. Nearly every scan is a check inside a structural guard
 * runner (GUARD_CHECK_DIRS), so the budget applies to each check — the summed
 * duration of its tests, as `<runner> > <check>` — and to every other always-run
 * file whole. A runner's own wall time is the sum of its checks and is not
 * budgeted. A check's imports and module-scope work run while the runner loads
 * it, which no test duration includes, so the runner logs each load
 * (registerGuardChecks) and its time is charged to the check.
 *
 * The scheduled and opt-in manual Linux CI runs enforce this budget.
 */
import { readFileSync } from 'node:fs';
import { GUARD_CHECK_DIRS } from './guardScanners.js';

/**
 * The enforced budget on hosted CI's ubuntu-latest runner, whose isolated guard
 * pass runs ~1.5x slower than a developer machine. 4s leaves room for runner
 * variance while still failing a server check that grows to several times its cost.
 */
export const CI_GUARD_BUDGET_MS = 4000;

const RUNNERS = new Set(GUARD_CHECK_DIRS.map(({ runner }) => runner));

/**
 * Budget entries `{ name: ms }` for `results` (`{ file, durationMs, checks }`, with
 * `file` repo-relative and `checks` a check name -> summed test ms) and `loads`
 * (`{ runner, check, ms }` from a runner's load log): each runner's checks as
 * `<runner> > <check>`, load plus test time, and every other file by its wall time.
 */
export function guardDurations(results, loads = []) {
  const durations = {};
  const ran = new Set();
  for (const { file, durationMs, checks } of results) {
    if (RUNNERS.has(file)) {
      ran.add(file);
      for (const [check, ms] of Object.entries(checks ?? {})) durations[`${file} > ${check}`] = ms;
    } else if (typeof durationMs === 'number') durations[file] = durationMs;
  }
  for (const { runner, check, ms } of loads) {
    if (!ran.has(runner) || typeof ms !== 'number') continue;
    const key = `${runner} > ${check}`;
    durations[key] = (durations[key] ?? 0) + ms;
  }
  return durations;
}

/** The `{ runner, check, ms }` records a load log holds; empty when the file is missing, and malformed lines are skipped. */
export function readGuardLoads(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).flatMap((line) => {
    try {
      const record = JSON.parse(line);
      return record && typeof record.runner === 'string' && typeof record.check === 'string' && Number.isFinite(record.ms) ? [record] : [];
    } catch {
      return [];
    }
  });
}

/** `{ file, durationMs, budgetMs }` for every guard over its budget, slowest first. */
export function overBudgetGuards(fileDurations, budgetMs = CI_GUARD_BUDGET_MS) {
  return Object.entries(fileDurations ?? {})
    .map(([file, durationMs]) => ({ file, durationMs, budgetMs }))
    .filter(({ durationMs, budgetMs }) => durationMs > budgetMs)
    .sort((a, b) => b.durationMs - a.durationMs);
}

/** `a.test.js 3.4s; b.test.js 3.1s` */
export const describeGuardDurations = (rows) => rows.map(({ file, durationMs }) => `${file} ${(durationMs / 1000).toFixed(1)}s`).join('; ');
