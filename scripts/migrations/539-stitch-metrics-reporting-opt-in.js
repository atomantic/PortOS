/** Preserve only deliberately configured, enabled legacy reporting; fresh installs stay off. */
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

export default {
  async up({ rootDir }) {
    const path = join(rootDir, 'data', 'settings.json');
    const settings = await readJsonOrNull(path);
    const stored = settings?.portosMetricsStitch;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || Object.hasOwn(stored, 'reportingEnabled')) return { migrated: false };
    // The historical feature was disabled by default, ungrouped, with no detector.
    // A saved valid workspace AND an explicit enabled flag was the prior opt-in.
    const reportingEnabled = settings.instanceFeatures?.['stitch-loop']?.enabled === true
      && typeof stored.workspaceId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(stored.workspaceId);
    await writeJsonAtomic(path, { ...settings, portosMetricsStitch: { ...stored, reportingEnabled } });
    return { migrated: true };
  },
};
