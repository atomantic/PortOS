/**
 * The saved goal scorecard (`data/insights/goal-scorecard.json`) and its mapping
 * overrides: their paths, write queues and the removal of deleted goals. A leaf,
 * so a goal delete does not load the scorecard's compute and provider graph.
 */

import { join } from 'node:path';
import { atomicWrite, readJSONFile, PATHS } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';

export const INSIGHTS_DIR = join(PATHS.data, 'insights');
export const SCORECARD_FILE = join(INSIGHTS_DIR, 'goal-scorecard.json');

export const RULES_FILE = join(INSIGHTS_DIR, 'goal-scorecard-rules.json');

/** Serializes every write of the saved scorecard. */
export const queueScorecardWrite = createFileWriteQueue();
/** Serializes every write of the mapping overrides. */
export const queueRulesWrite = createFileWriteQueue();

/** Drop those goals' user-typed mapping overrides; other goals keep theirs. */
export async function forgetScorecardRules(goalIds) {
  await queueRulesWrite(async () => {
    const rules = await readJSONFile(RULES_FILE, null, { strict: true });
    const entries = Object.entries(rules || {});
    const kept = entries.filter(([goalId]) => !goalIds.has(goalId));
    if (kept.length !== entries.length) await atomicWrite(RULES_FILE, Object.fromEntries(kept));
  });
}

/** Drop those goals from the saved scorecard, with the narrative that may name them. */
export async function forgetScorecardGoals(goalIds) {
  await queueScorecardWrite(async () => {
    const scorecard = await readJSONFile(SCORECARD_FILE, null, { strict: true });
    const goals = scorecard?.goals?.filter((g) => !goalIds.has(g.id));
    if (!goals || goals.length === scorecard.goals.length) return;
    await atomicWrite(SCORECARD_FILE, {
      ...scorecard, goals, narrative: null, narrativeGeneratedAt: null, narrativeModel: null,
    });
  });
}
