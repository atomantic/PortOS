/** Test for migration 481 — offer `qwen4-35b-a3b` on the Splash presets (family 7b shared contract). */
import { describe } from 'vitest';
import migration, { TARGETS } from './481-offer-splash-qwen4.js';
import { runAdditiveProviderInsertMigrationTests } from './_testHelpers.js';

describe('migration 481 — Splash Qwen4 additive offer', () => {
  runAdditiveProviderInsertMigrationTests({ migration, targets: TARGETS, prefix: 'migration-481-' });
});
