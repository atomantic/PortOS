/**
 * What each test of the newest runs got, for every Digital Twin evaluation suite.
 *
 * Kept on this machine: `meta.json`, which holds the run history, syncs to the
 * other machines. The answers are not stored.
 */

import { join } from 'node:path';
import { atomicWrite, readJSONFile } from '../../lib/fileUtils.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { DIGITAL_TWIN_DIR } from './digital-twin-helpers.js';

const RUN_DETAILS_FILE = join(DIGITAL_TWIN_DIR, 'test-run-details.json');
const RUNS_PER_SUITE = 10;
const REASONING_MAX_CHARS = 500;

// `{ [suite]: { [runId]: tests } }`, the oldest run first.
const readRunDetails = () => readJSONFile(RUN_DETAILS_FILE, {}, { strict: true });
// Several models run at the same time and end in any order.
const withRunDetailsFile = createMutex();

export const saveRunDetails = (suite, runId, results) => withRunDetailsFile(async () => {
  const details = await readRunDetails();
  const tests = results.map(({ testId, testName, result, reasoning }) => ({
    testId, testName, result, reasoning: String(reasoning ?? '').slice(0, REASONING_MAX_CHARS),
  }));
  details[suite] = Object.fromEntries([...Object.entries(details[suite] ?? {}), [runId, tests]].slice(-RUNS_PER_SUITE));
  await atomicWrite(RUN_DETAILS_FILE, details, { mode: 0o600, dirMode: 0o700 });
});

/** The tests of one run, or null when this machine kept none for it. */
export async function getRunDetails(runId) {
  const suites = Object.values(await readRunDetails());
  return suites.find(runs => Object.hasOwn(runs, runId))?.[runId] ?? null;
}
