/**
 * Instance federation, Tailcat forward enrichment, peer auth revocation, and
 * remote peer-agent streaming Socket.IO bridges.
 */
import { instanceEvents } from '../instanceEvents.js';
import { sanitizePeerForClient } from '../instances.js';
import { emitToOperators, getIo } from '../socketIo.js';
import { attachTailcatForwardsToPeers } from '../tailcatPeer.js';

const PEER_AGENT_EVENTS = [
  'peer:agents:updated',
  'peer:agent:spawned',
  'peer:agent:updated',
  'peer:agent:output',
  'peer:agent:completed',
];

export function setupInstanceBridge(subscribers) {
  let peerUpdateSequence = 0;

  // Invalidation only: the copyable serve capability stays behind the status API.
  instanceEvents.on('tailcat:serve:changed', () => emitToOperators('tailcat:serve:changed', {}));

  // A disabled, removed or re-keyed peer must lose its inbound sockets at once,
  // not only on its next event (it may be a passive subscriber).
  instanceEvents.on('peer:auth-revoked', async ({ peerId, instanceId } = {}) => {
    try {
      const sockets = await getIo()?.fetchSockets() ?? [];
      let dropped = 0;
      for (const socket of sockets) {
        const { portosAuthMethod, portosPeerId, portosPeerInstanceId } = socket.data ?? {};
        if (portosAuthMethod !== 'peer') continue;
        if (portosPeerId !== peerId && (!instanceId || portosPeerInstanceId !== instanceId)) continue;
        socket.disconnect(true);
        dropped++;
      }
      if (dropped > 0) console.log(`🔐 Peer auth revoked — disconnected ${dropped} inbound socket(s)`);
    } catch (err) {
      console.error(`❌ Peer auth revocation failed: ${err?.message ?? err}`);
    }
  });

  // Redact each peer's stored proxy password before it reaches the browser
  // (keep username + hasPassword) — same secret-stripping GET /instances applies.
  instanceEvents.on('peers:updated', (data) => {
    const sequence = ++peerUpdateSequence;
    const publishIfCurrent = (peers) => {
      if (sequence === peerUpdateSequence) subscribers.broadcast('instances', 'instances:peers:updated', peers);
    };
    const sanitized = Array.isArray(data) ? data.map(sanitizePeerForClient) : data;
    // Best-effort attach; never block the broadcast if forward metadata is busy.
    Promise.resolve(Array.isArray(sanitized) ? attachTailcatForwardsToPeers(sanitized) : sanitized)
      .then(publishIfCurrent)
      .catch(() => publishIfCurrent(sanitized));
  });

  // Realtime pending-discovery queue updates for the Instances UI.
  instanceEvents.on('discoveries:updated', (data) => {
    subscribers.broadcast('instances', 'instances:discoveries:updated', Array.isArray(data) ? data : []);
  });

  // Realtime sync lifecycle for the Instances cards: { phase, peerId, ... }.
  // No secrets — just a peer instanceId + counts — so forward as-is.
  instanceEvents.on('sync:progress', (data) => {
    subscribers.broadcast('instances', 'sync:progress', data);
  });

  for (const event of PEER_AGENT_EVENTS) {
    instanceEvents.on(event, (data) => subscribers.broadcast('instances', `instances:${event}`, data));
  }
}
