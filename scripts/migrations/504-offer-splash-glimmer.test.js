/** Test for migration 504 — offer `muse-glimmer-1.5-30b` on the Splash presets (family 7b shared contract). */
import { describe } from 'vitest';
import migration, { TARGETS } from './504-offer-splash-glimmer.js';
import { runAdditiveProviderInsertMigrationTests } from './_testHelpers.js';

describe('migration 504 — Splash Glimmer additive offer', () => {
  runAdditiveProviderInsertMigrationTests({ migration, targets: TARGETS, prefix: 'migration-504-' });
});
