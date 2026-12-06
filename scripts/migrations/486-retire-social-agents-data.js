/**
 * Drop the retired Social Agents (Moltbook/Moltworld) `moltbook` untrusted-content source.
 *
 * `data/agents/` (agent personalities, platform account credentials, schedules, drafts, activity and published-content history) is
 * deliberately left in place: an upgrade never deletes a user's data. The user removes it from Data Manager when they choose to.
 *
 * The Moltbook integration also took the `moltbook` entry in `UNTRUSTED_CONTENT_SOURCES`. Both stores that name a source are validated by closed schemas over that list:
 *
 * - `data/settings.json` `untrustedContent.sources` is a strict object, so a stored `moltbook` policy would make the whole untrusted-content policy invalid, and an invalid policy blocks processing for every source.
 * - `data/managed-untrusted-credentials.json` is refused whole as incompatible when any credential lists an unknown source, which would lock out every managed app.
 *
 * The source is removed from each credential's list; a credential granted only `moltbook` has nothing left to authorize and is dropped.
 *
 * Idempotent: with no `moltbook` entry present nothing is written. Touches only the install's own data.
 */

import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonOrNull, writeJsonAtomic } from './_lib.js';

const RETIRED_SOURCE = 'moltbook';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function dropSettingsPolicy(rootDir) {
  const path = join(rootDir, 'data', 'settings.json');
  const settings = await readJsonOrNull(path);
  const sources = settings?.untrustedContent?.sources;
  if (!isPlainObject(sources) || !Object.hasOwn(sources, RETIRED_SOURCE)) return false;
  const { [RETIRED_SOURCE]: _retired, ...kept } = sources;
  await writeJsonAtomic(path, { ...settings, untrustedContent: { ...settings.untrustedContent, sources: kept } });
  return true;
}

async function dropCredentialGrants(rootDir) {
  const path = join(rootDir, 'data', 'managed-untrusted-credentials.json');
  const document = await readJsonOrNull(path);
  if (!Array.isArray(document?.credentials)) return false;
  const grantsRetired = (credential) => Array.isArray(credential?.sources) && credential.sources.includes(RETIRED_SOURCE);
  if (!document.credentials.some(grantsRetired)) return false;
  const credentials = document.credentials
    .map((credential) => (grantsRetired(credential) ? { ...credential, sources: credential.sources.filter((source) => source !== RETIRED_SOURCE) } : credential))
    .filter((credential) => !Array.isArray(credential?.sources) || credential.sources.length > 0);
  // The store holds token digests; keep it owner-only, as the live writer does.
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify({ ...document, credentials }), { mode: 0o600 });
  await rename(tmp, path);
  return true;
}

export default {
  async up({ rootDir }) {
    const settings = await dropSettingsPolicy(rootDir);
    const credentials = await dropCredentialGrants(rootDir);
    if (settings || credentials) {
      console.log(`🧹 Retired the moltbook untrusted-content source (settings: ${settings}, credentials: ${credentials})`);
    }
    return { settings, credentials };
  },
};
