/** Resolve server-only credentials for the managed Eidoverse resident. */
import { dirname, join } from 'node:path';
import { readPortosEnvValue } from '../portosEnv.js';
import { MANAGED_RESIDENT_BASENAME, MANAGED_RESIDENT_PATH, readPrivateResidentRecord, validManagedResident } from './eidoverseManagedResident.js';

const names = {
  agent: 'PORTOS_EIDOVERSE_AGENT_TOKEN',
  join: 'PORTOS_EIDOVERSE_JOIN_TOKEN',
};

/** A file-backed credential is for the managed loopback world only. Explicit
 * external endpoints must use their own explicitly exported credentials. */
export function readEidoverseResidentCredential(kind, env = process.env, envPath, world) {
  const key = names[kind];
  if (!Object.hasOwn(names, kind)) return null;
  if (env[key]?.trim()) return env[key].trim();
  if (env.EIDOVERSE_WS_URL?.trim()) return null;
  const configured = readPortosEnvValue(key, envPath)?.trim();
  if (configured || kind !== 'agent') return configured || null;
  if (env.EIDOVERSE_HTTP_URL?.trim() || readPortosEnvValue('EIDOVERSE_HTTP_URL', envPath)?.trim()
    || readPortosEnvValue('EIDOVERSE_WS_URL', envPath)?.trim()) return null;
  try {
    const managed = readPrivateResidentRecord(envPath ? join(dirname(envPath), MANAGED_RESIDENT_BASENAME) : MANAGED_RESIDENT_PATH);
    return validManagedResident(managed) && managed.active === true && (world === undefined || managed.world === world) ? managed.token : null;
  } catch {
    return null;
  }
}
