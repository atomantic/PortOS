/**
 * The committer identity a run was SPAWNED with, recorded at spawn so completion-time probes count
 * the commits the child actually made instead of working the identity out again (a re-derivation
 * drifts: inbox accounts ride `provider.envVars`, a pinned forge identity lookup can fail or expire,
 * the pin can change mid-run).
 *
 * The address is an identifier, so it lives in a private file inside the agent's own run directory:
 * never in `agent.metadata` (emitted over sockets and returned by the agent API), never logged, and
 * outside the three archive files the peer history sync copies.
 */

import { join } from 'node:path';
import { atomicWrite, safeJSONParse, tryReadFile } from '../../lib/fileUtils.js';

const IDENTITY_FILE = 'run-identity.json';

// Deferred: this module sits on every spawn path, and the agent index drags in the CoS state subtree.
const pathFor = async agentId => join((await import('../cos/cosAgentIndex.js')).getAgentDir(agentId), IDENTITY_FILE);

/** Persist the child env's final committer email (or its absence). Never throws. */
export async function recordRunCommitterEmail(agentId, childEnv) {
  const email = typeof childEnv?.GIT_COMMITTER_EMAIL === 'string' ? childEnv.GIT_COMMITTER_EMAIL.trim() : '';
  try {
    const path = await pathFor(agentId);
    await atomicWrite(path, { committerEmail: email || null }, { mode: 0o600, bestEffortMode: true });
  } catch (err) {
    console.log(`ℹ️ Run committer identity not recorded for ${agentId}: ${err.code || err.name}`);
  }
}

/**
 * @returns {Promise<string|null|undefined>} the recorded email; null when the spawn set none (git's
 *   own identity applies); undefined when nothing was recorded (a run spawned before this existed).
 */
export async function readRunCommitterEmail(agentId) {
  if (!agentId) return undefined;
  const raw = await pathFor(agentId).then(tryReadFile).catch(() => null);
  if (!raw) return undefined;
  const parsed = safeJSONParse(raw, null, { logError: false });
  if (!parsed || !('committerEmail' in parsed)) return undefined;
  return typeof parsed.committerEmail === 'string' && parsed.committerEmail ? parsed.committerEmail : null;
}
