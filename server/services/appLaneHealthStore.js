/**
 * Store the normalized issue rows and revert matches used by an app's audit lanes.
 *
 * Storage: `ephemeral-file` under the local data root. Forge reads regenerate this
 * cache, so it is excluded from backups and never registered for federation.
 */
import { join } from 'node:path';
import { z } from '../lib/schema/index.js';
import { atomicWrite, sha256Text } from '../lib/fileCore.js';
import { readJSONFileStrict } from '../lib/jsonIo.js';
import { PATHS } from '../lib/paths.js';

const strings = z.array(z.string());
const snapshotSchema = z.object({
  fetchedAt: z.iso.datetime(),
  truncated: z.boolean(),
  partial: strings,
  issues: z.array(z.object({
    number: z.number().int(), title: z.string(), labels: strings,
    createdAt: z.string(), closedAt: z.string().nullable(), state: z.string(),
    stateReason: z.string().nullable(), url: z.string().nullable(),
    linkedPullRequests: z.array(z.number()), paths: strings, keys: strings,
    reverts: z.array(z.object({ pullRequest: z.number(), commit: z.string().nullable() })),
  })),
});

export function laneHealthFile(app, contributionTarget) {
  const key = sha256Text(JSON.stringify([app.id, app.repoPath, app.workTracker, app.repoUrl, ...(contributionTarget ? [contributionTarget] : [])]));
  return join(PATHS.data, 'cache', 'lane-health', key + '.json');
}

export async function loadLaneHealth(file) {
  const stored = await readJSONFileStrict(file, null, { logError: false });
  if (!stored.ok) return null;
  const parsed = snapshotSchema.safeParse(stored.value);
  return parsed.success ? parsed.data : null;
}

export function saveLaneHealth(file, snapshot) {
  return atomicWrite(file, JSON.stringify(snapshot));
}
