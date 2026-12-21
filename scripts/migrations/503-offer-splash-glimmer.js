/**
 * Offer `muse-glimmer-1.5-30b` on the Splash presets that list `qwen4-35b-a3b`.
 *
 * Splash 1.9.0 serves a chosen reviewed model, and the served id must be in a
 * preset's catalog before the agent check and coding trials can pick it.
 * ADDITIVE (`_lib.js` family 7b): the new id is inserted right after
 * `qwen4-35b-a3b`, which stays, and `defaultModel` is left alone. A record
 * already listing it, or not listing Inkling, is untouched.
 */

import { makeAdditiveProviderInsertMigration } from './_lib.js';

export const TARGETS = ['opencode-splash', 'opencode-splash-tui', 'claude-splash', 'splash']
  .map((id) => ({ id, retired: 'qwen4-35b-a3b', current: 'muse-glimmer-1.5-30b' }));

export default makeAdditiveProviderInsertMigration({ targets: TARGETS, label: 'muse-glimmer-1.5-30b' });
