#!/usr/bin/env node
/** Add fixed-path Time Machine exclusions for regenerable churn on macOS. */
import { resolve } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { excludeFromTimeMachine } from './lib/timeMachineExclude.js';

const installRoot = resolve(import.meta.dirname, '..');

export function setupTimeMachine(root = installRoot, { log = console.log, ...options } = {}) {
  const result = excludeFromTimeMachine(root, options);
  if (result.removed) log(`💾 Returned ${result.removed} PortOS directories with irreplaceable files to Time Machine backups`);
  if (result.added) log(`💾 Added ${result.added} fixed-path Time Machine exclusions for regenerable PortOS directories`);
  if (result.status === 'declined') log('💾 Time Machine exclusions declined; delete data/time-machine-exclusions.json to be asked again.');
  if (result.status === 'undecided') log(`💾 ${result.pending} PortOS directories are not excluded from Time Machine; run node scripts/setup-timemachine.js in a terminal to choose.`);
  if (result.failures?.length) {
    for (const failure of result.failures) log(`⚠️ Time Machine exclusion failed for ${failure.path}: ${failure.error.replace(/\s+/g, ' ')}`);
    log('⚠️ Setup will continue. Fixed-path Time Machine exclusions require sudo; rerun node scripts/setup-timemachine.js to retry.');
  }
  return result;
}

if (isDirectlyInvoked(import.meta.url)) setupTimeMachine();
