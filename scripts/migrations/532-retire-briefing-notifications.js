/**
 * Drop the removed `briefing_ready` type from the saved Telegram forward choice (#25760).
 *
 * The settings page keeps a saved type it does not know but cannot show it, and an empty list forwards every
 * type. So a list that held only `briefing_ready` would forward nothing while the page says that everything is
 * forwarded, and dropping the entry would start forwarding everything. That list becomes the goal dates type.
 * Idempotent: a second run finds nothing to change and writes nothing.
 */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_TYPE = 'briefing_ready';

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(path);
    const types = settings?.telegram?.forwardTypes;
    if (!Array.isArray(types) || !types.includes(RETIRED_TYPE)) return { updated: false };
    const kept = types.filter(type => type !== RETIRED_TYPE);
    settings.telegram.forwardTypes = kept.length ? kept : ['goal_check_in'];
    await writeJsonAtomic(path, settings);
    console.log('🧹 Removed the retired briefing type from the Telegram forward choice');
    return { updated: true };
  },
};
