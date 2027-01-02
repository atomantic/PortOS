/**
 * PortOS's client for the Codex **app-server** — the JSON-RPC-over-stdio
 * endpoint OpenAI documents for embedding Codex in a product.
 *
 * Thin facade over `./codexAppServer/`:
 *   - `transport.js`      child lifecycle, handshake, framing, requests
 *   - `account.js`        readiness cache, ChatGPT sign-in, sign-out
 *   - `modelsAndBench.js` `model/list` catalog cache, text transport bench
 *   - `textTurn.js`       bounded text turns and per-thread notification routing
 *
 * It wires their notification and connection-loss hooks together, owns the
 * shutdown sequence, and re-exports the public surface so importers need not
 * know about the split. Nothing starts at boot; the child is spawned lazily.
 */
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';
import { setConnectionLostHandler, setNotificationHandler, stopTransport, resetTransport, call } from './codexAppServer/transport.js';
import { handleAccountNotification, settleLogin, stopAccount, resetAccount } from './codexAppServer/account.js';
import { clearCodexModelCache, resetModelsAndBench } from './codexAppServer/modelsAndBench.js';
import {
  failActiveTurns,
  removeTextTurnScratch,
  resetTextTurn,
  routeTurnNotification,
} from './codexAppServer/textTurn.js';

export {
  getCodexAccountReadiness,
  peekCodexAccountReadiness,
  startCodexChatGptLogin,
  cancelCodexChatGptLogin,
  codexLogout,
} from './codexAppServer/account.js';
export {
  listCodexModels,
  peekCodexModels,
  peekCodexModelCatalog,
  getCodexTextTransportBench,
  benchCodexTextTransport,
  clearCodexTextTransportBench,
} from './codexAppServer/modelsAndBench.js';
export { runCodexTextTurn, __codexActiveTurnCount } from './codexAppServer/textTurn.js';

// Turn routing runs BEFORE the account handling so a turn keeps streaming even
// while an account notification is invalidating the readiness cache.
setNotificationHandler((method, params) => {
  routeTurnNotification(method, params);
  handleAccountNotification(method, params);
});
setConnectionLostHandler((error, target, wasLive) => {
  failActiveTurns(error, target);
  if (wasLive) settleLogin('ended because the Codex app-server stopped');
});

/** Metadata-only project assignment for a locally started issue-claim thread. */
export async function groupCodexIssueClaim(options) {
  const { groupCodexClaimProject } = await import('./agent/codexClaimProject.js');
  return groupCodexClaimProject({ ...options, request: (method, params) => call(method, params, 4000) });
}

export async function archivePortosCodexChat(options) {
  const { archiveMarkedCodexThread } = await import('./agent/codexCompletedChat.js');
  return archiveMarkedCodexThread({ ...options, request: (method, params) => call(method, params, 4000) });
}

/**
 * Terminate the app-server child, if one is running.
 *
 * Registered with the graceful-shutdown sequence so PortOS never leaves an
 * orphaned Codex process behind. Safe to call when nothing is running.
 */
export async function stopCodexAppServer() {
  stopAccount();
  clearCodexModelCache();
  // The child goes down BEFORE any await (see `stopTransport`).
  stopTransport();
  await removeTextTurnScratch();
}

/** Test-only: drop every module-level handle so a suite starts clean. */
export function __resetCodexAppServer() {
  resetAccount();
  resetTransport();
  resetTextTurn();
  resetModelsAndBench();
}

registerShutdownHook('codexAppServer:stop', stopCodexAppServer);
