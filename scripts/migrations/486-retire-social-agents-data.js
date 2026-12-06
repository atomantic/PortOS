/**
 * Delete the retired Social Agents (Moltbook/Moltworld) data and drop the `moltbook` untrusted-content source.
 *
 * `data/agents/` held only that feature's agent personalities, platform account credentials (API keys), schedules, drafts, activity and
 * published-content history. Nothing reads it anymore, and the v3.0.0 release notes tell users updating deletes it, so the whole
 * directory is removed rather than leaving plaintext platform credentials behind.
 *
 * The Moltbook integration also took the `moltbook` entry in `UNTRUSTED_CONTENT_SOURCES`. Both stores that name a source are validated by closed schemas over that list:
 *
 * - `data/settings.json` `untrustedContent.sources` is a strict object, so a stored `moltbook` policy would make the whole untrusted-content policy invalid, and an invalid policy blocks processing for every source.
 * - `data/managed-untrusted-credentials.json` is refused whole as incompatible when any credential lists an unknown source, which would lock out every managed app.
 *
 * The source is removed from each credential's list; a credential granted only `moltbook` has nothing left to authorize and is dropped.
 *
 * Idempotent: with no `data/agents/` directory and no `moltbook` entry present nothing is written. Touches only the install's own data.
 */

import { rename, rm, stat, writeFile } from 'node:fs/promises';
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

async function deleteAgentsData(rootDir) {
  const dir = join(rootDir, 'data', 'agents');
  const present = await stat(dir).then(() => true, (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  });
  if (present) await rm(dir, { recursive: true, force: true });
  return present;
}

export default {
  async up({ rootDir }) {
    const agentsData = await deleteAgentsData(rootDir);
    const settings = await dropSettingsPolicy(rootDir);
    const credentials = await dropCredentialGrants(rootDir);
    if (agentsData || settings || credentials) {
      console.log(`🧹 Retired Social Agents data (agents dir: ${agentsData}, untrusted settings: ${settings}, untrusted credentials: ${credentials})`);
    }
    return { agentsData, settings, credentials };
  },
};
