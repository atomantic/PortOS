/**
 * The saved goal scorecard (`data/insights/goal-scorecard.json`): its path, its
 * write queue and the removal of deleted goals. A leaf, so a goal delete does
 * not load the scorecard's compute and provider graph.
 */

import { join } from 'node:path';
import { atomicWrite, readJSONFile, PATHS } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';

export const INSIGHTS_DIR = join(PATHS.data, 'insights');
export const SCORECARD_FILE = join(INSIGHTS_DIR, 'goal-scorecard.json');

/** Serializes every write of the saved scorecard. */
export const queueScorecardWrite = createFileWriteQueue();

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
