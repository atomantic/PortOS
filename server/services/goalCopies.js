/**
 * A deleted goal's copies outside goals.json: the Telegram check-in log, the
 * saved scorecard, its mapping overrides and the saved `goal-*` AI runs, whose
 * prompts quote goals.
 */

import { PATHS } from '../lib/fileUtils.js';
import { forgetScorecardGoals, forgetScorecardRules } from './goalScorecardStore.js';
import { purgeStoredRunsBySource } from './privacy/runPurge.js';
import { forgetCheckinGoals } from './telegramCheckins.js';

/**
 * Never throws: the delete has already committed. A store that fails is logged
 * by error code only, and does not stop the others.
 */
export async function forgetGoalCopies(goalIds) {
  const ids = new Set(goalIds);
  const steps = [
    ['check-in log', () => forgetCheckinGoals(ids)],
    ['scorecard', () => forgetScorecardGoals(ids)],
    ['scorecard rules', () => forgetScorecardRules(ids)],
    ['AI runs', () => purgeStoredRunsBySource((source) => source.startsWith('goal-'), { runsPath: PATHS.runs })],
  ];
  for (const [store, forget] of steps) {
    await forget().catch((err) => console.error(`🧹 Deleted goal cleanup failed for ${store}: ${err.code || err.name}`));
  }
}
