/**
 * Drop the retired goal-fidelity follow-up settings.
 *
 * The automatic follow-up (file an issue and/or queue an agent when the goal-fidelity review reported a finding) was removed: its findings
 * were overwhelmingly overturned. `settings.codeReview.goalFidelity` is a strict schema, so a stored `fileIssue`, `queueTask` or
 * `followUpOn` would refuse every later save of the Code Reviewers settings.
 *
 * Only configuration is touched. Agent records keep their recorded `goalFidelity.followUp` and `overturned` notes for the agent card.
 *
 * Idempotent: with none of the keys present nothing is written.
 */

import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_KEYS = ['fileIssue', 'queueTask', 'followUpOn'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(path);
    const block = settings?.codeReview?.goalFidelity;
    if (!isPlainObject(block)) return { settings: false };
    const present = RETIRED_KEYS.filter((key) => Object.hasOwn(block, key));
    if (!present.length) return { settings: false };
    for (const key of present) delete block[key];
    await writeJsonAtomic(path, settings);
    console.log(`🧹 Removed retired goal-fidelity follow-up settings: ${present.join(', ')}`);
    return { settings: true };
  },
};
