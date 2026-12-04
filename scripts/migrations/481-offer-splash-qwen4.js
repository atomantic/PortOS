/**
 * Offer `qwen4-35b-a3b` on the four Splash presets that list `inkling2-mini`.
 *
 * Splash 1.7.6 serves a chosen reviewed model, and the served id must be in a
 * preset's catalog before the agent check and coding trials can pick it.
 * ADDITIVE (`_lib.js` family 7b): the new id is inserted right after
 * `inkling2-mini`, which stays, and `defaultModel` is left alone. A record
 * already listing it, or not listing Inkling, is untouched.
 */

import { makeAdditiveProviderInsertMigration } from './_lib.js';

export const TARGETS = ['opencode-splash', 'opencode-splash-tui', 'claude-splash', 'splash']
  .map((id) => ({ id, retired: 'inkling2-mini', current: 'qwen4-35b-a3b' }));

export default makeAdditiveProviderInsertMigration({ targets: TARGETS, label: 'qwen4-35b-a3b' });
