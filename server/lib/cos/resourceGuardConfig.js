/**
 * CoS resource guard settings: low-disk detection, slowdown alerts, scheduled-claim CPU/native coordinator admission and the grant to clear rebuildable caches.
 *
 * Detection only reads the host, so it is on by default. `autoClearCaches` lets CoS delete files,
 * so it stays off until the user turns it on.
 */

import { z } from '../schema/index.js';

export const DEFAULT_RESOURCE_GUARD = Object.freeze({
  enabled: true,
  minFreeGb: 20,
  performanceAlerts: true,
  maxNativeClaimCoordinators: 1,
  autoClearCaches: false,
});

export const resourceGuardSchema = z.object({
  enabled: z.boolean().optional(),
  minFreeGb: z.number().int().min(1).max(1000).optional(),
  performanceAlerts: z.boolean().optional(),
  maxNativeClaimCoordinators: z.number().int().min(1).max(4).optional(),
  autoClearCaches: z.boolean().optional(),
}).strict();

/** Keep each valid stored field and fall back per field, so one bad value cannot reset the others. */
export function normalizeResourceGuard(raw) {
  return Object.fromEntries(Object.entries(DEFAULT_RESOURCE_GUARD).map(([key, fallback]) => {
    const parsed = resourceGuardSchema.safeParse({ [key]: raw?.[key] });
    return [key, parsed.success ? parsed.data[key] ?? fallback : fallback];
  }));
}

export const mergeResourceGuard = (previous, update) => normalizeResourceGuard({
  ...normalizeResourceGuard(previous), ...update,
});
