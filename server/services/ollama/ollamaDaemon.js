/** Compatibility exports for ollamaDaemon. */

export {
  getVersion,
  checkOllamaAvailable,
  getAvailabilityErrors,
  getBaseUrl,
  ollamaRequest,
  ollamaRequestAt,
} from './ollamaConnection.js';
export { appliedEnvCopy, daemonStillLatched, getAppliedContextLength } from './ollamaDaemonState.js';
export { restartWithEnv } from './ollamaLaunchEnvironment.js';
export {
  ensureProviderReady,
  ensureRunning,
  getServiceStatus,
  isOllamaProvider,
  startPersistentService,
  startServer,
  stopPersistentService,
  stopServer,
} from './ollamaProcess.js';
