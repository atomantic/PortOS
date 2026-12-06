import { describe, expect, it } from 'vitest';
import { RETIRED_TABLES } from '../lib/retiredFeatures.js';
import { getDatabaseResetPlan } from './backupDatabaseReset.js';

describe('full-restore reset plan', () => {
  // A retired feature's tables stay on an upgraded install until the user deletes them.
  // Preflight must accept them, and the reset must drop them, or a restore would fail.
  it('treats lingering retired-feature tables as known application tables', async () => {
    const { preflight, reset } = await getDatabaseResetPlan();
    const dropList = reset.match(/DROP TABLE IF EXISTS ([^;]+) RESTRICT;/)[1].split(', ');
    for (const table of RETIRED_TABLES) {
      expect(preflight).toContain(`'${table}'`);
      expect(dropList).toContain(`public.${table}`);
    }
    expect(dropList).toContain('public.tribe_people');
    expect(new Set(dropList).size).toBe(dropList.length);
  });
});
