/**
 * Logs a deferred Eidoverse runtime reconcile at the right level: a missing
 * resident enrollment is a setup step (stdout, no stack); anything else is a
 * real fault and stays on stderr.
 */
import { logFailureWithStack } from '../failureLogging.js';

// Mirrors the ServerError code eidoverseWorldConnection.js throws from v4Join.
// Duplicated as a string so boot/settings paths do not import the world client.
const ENROLLMENT_REQUIRED_CODE = 'EIDOVERSE_WORLD_ENROLLMENT_REQUIRED';

export function logEidoverseStartupDeferred(error, { withStack = false } = {}) {
  if (error?.code === ENROLLMENT_REQUIRED_CODE) {
    console.log('⏭️ Eidoverse presence waits for enrollment');
    return;
  }
  if (withStack) logFailureWithStack('⚠️ Eidoverse startup deferred', error);
  else console.error(`⚠️ Eidoverse startup deferred: ${error?.message ?? String(error)}`);
}
