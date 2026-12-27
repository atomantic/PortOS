/**
 * Focused local pregate selection: structural guards and the tests nearest to
 * the change. The CLI owns stage execution.
 */

import { BROWSER_SUITES, isClientBrowserSuite } from './browserSuites.js';
import {
  fixtureOwnerFor, getAlwaysRunTests, isClientGuardInput, runnerForTest, serverSeedTestsFor, structuralTestsFor,
} from './ciPlanRules.js';
import { guardRunnerFor, isGuardTest } from './guardScanners.js';
import { nearestTests } from './nearestTests.js';

/**
 * Replace a full-suite plan with the always-run guards.
 *
 * A full plan is CI's answer to "this diff could break anything", which is
 * correct there and unusable here — the complete suite is far longer than
 * anyone runs before a push, so the honest local default is the subset that
 * catches always-run and diff-selected structural guards, plus a line saying
 * what was dropped. The resource flags stay as the planner set them so the
 * summary can still name what CI will run; `--full` opts back in.
 */
export function downgradeFullPlan(plan, trackedFiles, changedFiles = []) {
  const tracked = new Set(trackedFiles);
  const structuralGuards = structuralTestsFor(changedFiles, tracked);
  const serverStructuralGuards = structuralGuards.filter((path) => !path.startsWith('client/'));
  const clientStructuralGuards = structuralGuards.filter((path) => path.startsWith('client/'));
  const ownerTests = [
    ...changedFiles.flatMap((path) => fixtureOwnerFor(path)?.tests ?? []),
    ...changedFiles.flatMap((path) => serverSeedTestsFor(path, tracked)),
  ]
    .map((path) => guardRunnerFor(path) ?? path)
    .filter((path) => tracked.has(path) && !BROWSER_SUITES.includes(path) && !isClientBrowserSuite(path));
  const serverOwnerTests = ownerTests.filter((path) => runnerForTest(path) === 'server');
  const clientOwnerTests = ownerTests.filter((path) => runnerForTest(path) === 'client');
  // Client tree guards join the local gate by their suffix, the same name the
  // planner selects them by, so there is no second list (guards under hooks/ included).
  // Selected like CI (ciPlanRules): only when the plan is full or a client source or stylesheet changed.
  const touchesClient = plan.full || changedFiles.some(isClientGuardInput);
  const clientGuards = touchesClient
    ? trackedFiles.filter((path) => path.startsWith('client/src/') && isGuardTest(path))
    : [];
  const clientFiles = [...new Set([...clientGuards, ...clientStructuralGuards, ...clientOwnerTests])];
  return {
    ...plan,
    full: false,
    server: {
      mode: 'files',
      files: [...new Set([
        ...getAlwaysRunTests(trackedFiles).filter((path) => tracked.has(path)),
        ...serverStructuralGuards,
        ...serverOwnerTests,
      ])],
    },
    client: {
      mode: clientFiles.length > 0 ? 'files' : 'skip',
      files: clientFiles,
    },
    // A scoped plan already lints only its changed files; only a full plan lints everything.
    lint: plan.full ? { mode: 'full', files: [] } : plan.lint,
  };
}

/**
 * The local plan's always-run guards plus the tests nearest to the change (`nearestTests`).
 * Edited client real-Chromium suites (`clientBrowser.edited`) run here; related ones are only
 * reported. A supplied basePlan is the caller-owned copy to augment.
 */
export async function focusedLocalPlan(plan, trackedFiles, changedFiles, readText, { basePlan, ...options } = {}) {
  const local = basePlan ?? downgradeFullPlan(plan, trackedFiles, changedFiles);
  const tracked = new Set(trackedFiles);
  const { tests, relatedOverflow, clientBrowser } = await nearestTests(trackedFiles, changedFiles, readText, options);
  // A structural guard check runs only inside its runner (#16996): the Vitest configs
  // exclude its directory, so a changed or source-reading check selects the runner.
  const runnable = tests.map(path => guardRunnerFor(path) ?? path).filter(path => tracked.has(path));
  for (const scope of ['server', 'client']) {
    const files = [...new Set([...local[scope].files, ...runnable.filter(path => scope === 'client' ? path.startsWith('client/') : !path.startsWith('client/'))])];
    local[scope] = { mode: files.length ? 'files' : 'skip', files };
  }
  return Object.assign(local, { relatedOverflow, clientBrowser });
}
