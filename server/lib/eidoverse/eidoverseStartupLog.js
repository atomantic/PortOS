/** Logs Eidoverse setup transitions on stdout and unexpected startup failures on stderr. */
import { logFailureWithStack } from '../failureLogging.js';
import { RESIDENT_SETUP_STEPS } from './eidoverseResidentSetupCodes.js';

let lastSetupCode;

export function resetEidoverseStartupSetupLog() {
  lastSetupCode = undefined;
}

export function logEidoverseStartupDeferred(error) {
  const code = error?.code;
  const step = RESIDENT_SETUP_STEPS.get(code);
  if (step) {
    if (lastSetupCode === code) return;
    lastSetupCode = code;
    console.log(`⏭️ Eidoverse presence waits for ${step}`);
    return;
  }
  logFailureWithStack('⚠️ Eidoverse startup deferred', error);
}
