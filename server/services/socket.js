/**
 * Socket.IO composition root: wires per-socket handler registrars, subscriber
 * registry, auth/revocation middleware, and process-wide domain event bridges.
 */
import { getBuildId } from '../lib/buildId.js';
import { errorRecoverSchema, validateSocketData } from '../lib/socketValidation.js';
import { registerAgentProcessHandlers } from '../sockets/agentProcesses.js';
import { registerAppHandlers } from '../sockets/apps.js';
import { eidoverseSessionFromHandshake } from '../lib/eidoverse/eidoverseHandshakeSession.js';
import { registerEidoverseTravelHandlers } from '../sockets/eidoverseTravel.js';
import { registerFableLoomHostedNamespace } from '../sockets/fableLoomHosted.js';
import { detachItermSocket, registerItermHandlers } from '../sockets/iterm.js';
import { cleanupSocketStreams, registerLogHandlers } from '../sockets/logs.js';
import { registerProcessHandlers } from '../sockets/processes.js';
import { detachShellSocket, registerShellHandlers } from '../sockets/shell.js';
import { registerVoiceHandlers } from '../sockets/voice.js';
import { handleErrorRecovery } from './autoFixer.js';
import { registerBrowserStatusSocket } from './browserStatus.js';
import { registerGeneratedPreviewHandlers } from './generatedPreview/sessions.js';
import { getImporterProgressFrames } from './importerEvents.js';
import { registerModelObservationSocket } from './modelObservation.js';
import { registerPeerSyncSubscriber, setupPeerSyncEventForwarding } from './peer/peerSyncDelivery.js';
import { armReadinessWatchers, registerReadinessSocket } from './readinessNotify.js';
import {
  isPeerSocket,
  PEER_RELAY_ALLOWED_EVENTS,
  registerAuthHandlers,
  registerAuthRevocationHandler,
} from './socket/authMiddleware.js';
import { setupCosBridge } from './socket/cosBridge.js';
import { setupDomainBridges } from './socket/domainBridges.js';
import { setupInstanceBridge } from './socket/instanceBridge.js';
import { setupMediaGenBridge } from './socket/mediaGenBridge.js';
import { setupSimpleBridges } from './socket/simpleBridges.js';
import { createSubscriberRegistry, registerDefaultSubscribers } from './socket/subscribers.js';
import {
  broadcastToCommandSubscribers,
  commandSubscribers,
  emitToOperatorsOn,
  getIo,
  PEER_SOCKET_ROOM,
  setIo,
} from './socketIo.js';
import { bindSystemActivityIo } from './systemActivityNotify.js';
import { armSystemActivityWatchers } from './systemActivityWatchers.js';
import { wireProactiveTriggers } from './voice/proactiveTriggers.js';

export { broadcastToCommandSubscribers, getIo };

const subscribers = createSubscriberRegistry({ command: commandSubscribers });

function registerBuildHandlers(socket, _io) {
  // The bundle hash is safe to push across federated socket relays. Git
  // identity remains on the machine-local system-build API (#4694).
  socket.emit('build:id', { buildId: getBuildId() });
}

function registerImporterHandlers(socket, _io) {
  // Replay on demand because the importer UI mounts after the shared socket.
  socket.on('importer:progress:replay', () => {
    for (const frame of getImporterProgressFrames()) {
      socket.emit('importer:progress', frame);
    }
  });
}

function registerSubscriptionHandlers(socket, _io) {
  registerDefaultSubscribers(socket, subscribers, isPeerSocket);
  registerPeerSyncSubscriber(socket);
}

function registerErrorHandlers(socket, io) {
  socket.on('error:recover', async (rawData) => {
    try {
      const data = validateSocketData(errorRecoverSchema, rawData, socket, 'error:recover');
      if (!data) return;
      const { code, context } = data;
      console.log(`🔧 Error recovery requested: ${code}`);

      const task = await handleErrorRecovery(code, context);
      emitToOperatorsOn(io, 'error:recover:requested', {
        code,
        context,
        taskId: task.id,
        timestamp: Date.now(),
      });
    } catch (err) {
      const message = err?.message ?? String(err);
      console.error(`❌ Socket handler error [error:recover]: ${message}`);
      socket.emit('error:recover:error', { message });
    }
  });
}

function registerLifecycleHandlers(socket, _io) {
  socket.on('disconnect', () => {
    console.log(`🔌 Client disconnected: ${socket.id}`);
    cleanupSocketStreams(socket.id);
    subscribers.remove(socket);
    const detached = detachShellSocket(socket);
    if (detached > 0) {
      console.log(`🐚 Detached ${detached} shell session(s) (still running)`);
    }
    detachItermSocket(socket);
    socket.removeAllListeners();
  });
}

// The fleet host observer statically imports the whole host service; load it on first use so it
// stays out of the boot closure. One shared promise keeps handler order per socket.
let fleetHostNotify = null;
const loadFleetHostNotify = () => (fleetHostNotify ??= import('./fleetHostNotify.js'));
const invokeFleetHost = (socket, method) => () => {
  loadFleetHostNotify().then((mod) => mod[method](socket)).catch((err) => console.error(`❌ Fleet host socket handler failed: ${err.message}`));
};

function registerFleetHostSocket(socket) {
  socket.on('fleet-host:subscribe', invokeFleetHost(socket, 'subscribeFleetHostSocket'));
  socket.on('fleet-host:unsubscribe', invokeFleetHost(socket, 'releaseFleetHostSocket'));
  // A socket that never subscribed must not load the observer just to disconnect.
  socket.on('disconnect', () => {
    if (fleetHostNotify) fleetHostNotify.then((mod) => mod.releaseFleetHostSocket(socket)).catch(() => {});
  });
}

const SOCKET_HANDLER_REGISTRARS = [
  registerAuthHandlers,
  registerReadinessSocket,
  registerModelObservationSocket,
  registerBrowserStatusSocket,
  registerFleetHostSocket,
  registerVoiceHandlers,
  registerBuildHandlers,
  registerImporterHandlers,
  registerAppHandlers,
  registerProcessHandlers,
  registerAgentProcessHandlers,
  registerLogHandlers,
  registerSubscriptionHandlers,
  registerEidoverseTravelHandlers,
  registerErrorHandlers,
  registerShellHandlers,
  registerItermHandlers,
  registerGeneratedPreviewHandlers,
  registerLifecycleHandlers,
];

let forwardingRegistered = false;

// Registers every process-wide emitter → Socket.IO bridge exactly once, however
// many times initSocket runs. Forwarders read `getIo()` at emit time (never
// capture `io`), so a re-init forwards through the latest server.
function setupEventForwarding() {
  if (forwardingRegistered) return;
  forwardingRegistered = true;
  setupSimpleBridges();
  const { invalidateMindVisibility } = setupCosBridge(subscribers);
  setupMediaGenBridge(subscribers);
  setupInstanceBridge(subscribers);
  setupDomainBridges(subscribers, { invalidateMindVisibility });
  wireProactiveTriggers({ io: getIo() });
  setupPeerSyncEventForwarding();
}

// A browser signed in to Eidoverse lets PortOS enroll its resident and grant it
// Owner without a manual step. The sign-in stays in memory (see the helper).
function reconcileEidoverseResidentFor(socket) {
  const session = eidoverseSessionFromHandshake(socket.handshake);
  if (!session) return;
  import('./eidoverse/eidoverseResidentOwnerGrant.js')
    .then(({ reconcileResidentIfEnabled }) => reconcileResidentIfEnabled({ sessions: [session] }))
    .catch((error) => console.error(`❌ Eidoverse resident setup failed: ${error.message}`));
}

export function initSocket(io) {
  registerAuthRevocationHandler(io);
  registerFableLoomHostedNamespace(io);

  io.on('connection', (socket) => {
    console.log(`🔌 Client connected: ${socket.id}`);
    // Each registrar hangs its own per-socket cleanup on 'disconnect' (13+
    // today), past Node's default cap of 10 — which warned on every connect.
    socket.setMaxListeners(50);
    if (isPeerSocket(socket)) socket.join?.(PEER_SOCKET_ROOM);
    else reconcileEidoverseResidentFor(socket);
    for (const registerHandlers of SOCKET_HANDLER_REGISTRARS) {
      registerHandlers(socket, io);
    }
  });

  setIo(io);
  setupEventForwarding();
  // Invalidation only. Clients coalesce the frame into one bounded activity
  // read; a missed frame is repaired by the reconnect read, not by polling.
  bindSystemActivityIo(io);
  armReadinessWatchers().catch((err) => {
    console.error(`❌ Readiness watchers failed: ${err.message}`);
  });
  armSystemActivityWatchers().catch((err) => {
    console.error(`❌ system activity watchers failed: ${err.message}`);
  });
}

// Test-only seam (mirrors the `__testing` convention in authGate.js): lets an
// integration test wire auth checks, revocation and subscriptions onto a live
// Socket.IO server without starting the other socket handlers.
export const __testing = {
  registerAuthHandlers,
  registerAuthRevocationHandler,
  PEER_RELAY_ALLOWED_EVENTS,
  registerSubscriptionHandlers,
};
