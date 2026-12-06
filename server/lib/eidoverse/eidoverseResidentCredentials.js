/** Resolve server-only credentials for the managed Eidoverse resident. */
import { readPortosEnvValue } from '../portosEnv.js';

const names = {
  agent: 'PORTOS_EIDOVERSE_AGENT_TOKEN',
  join: 'PORTOS_EIDOVERSE_JOIN_TOKEN',
};

/** A file-backed credential is for the managed loopback world only. Explicit
 * external endpoints must use their own explicitly exported credentials. */
export function readEidoverseResidentCredential(kind, env = process.env, envPath) {
  const key = names[kind];
  if (!Object.hasOwn(names, kind)) return null;
  return env[key]?.trim()
    || (!env.EIDOVERSE_WS_URL?.trim() ? readPortosEnvValue(key, envPath)?.trim() : null)
    || null;
}
