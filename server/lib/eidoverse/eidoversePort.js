// Exports EIDOVERSE_PORT without importing the heavy Eidoverse service.
//
// managedVisitorHost.js and the Bun preload (eidoverseSequencerPreload.js) use
// this port. Preserve the process-name export for existing callers, but keep
// generic process policy independent of the visitor bridge port.
export { EIDOVERSE_PROCESS_NAME } from './eidoverseProcessIdentity.js';
export const EIDOVERSE_PORT = 8940;
