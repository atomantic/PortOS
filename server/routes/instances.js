/**
 * Instances API Routes
 *
 * Federation endpoints for managing PortOS peer instances.
 */

import { Router } from '../lib/http/index.js';
import { isRemoteRequest } from '../lib/requestOrigin.js';
import { verifyRequestSession } from '../services/auth.js';
import { isCrossOrigin } from '../../lib/portosAuthCore.js';
import {
  instanceIdSchema,
  addPeerSchema,
  updatePeerSchema,
  announceSchema,
  reciprocalSyncSchema,
  pairSecretSchema,
  syncStatusQuerySchema,
  updateSelfSchema,
  addTailcatPeerSchema,
  retryTailcatForwardSchema,
  ensureTailcatServeSchema,
} from '../lib/instancesValidation.js';
import * as instances from '../services/instances.js';
import { peerLogLabel } from '../services/instances/peerRecord.js';
import { getSelf, updateSelf } from '../services/instanceIdentity.js';
// Lazy: the sync orchestrator pulls ~30 modules a boot that never syncs doesn't need.
const loadSyncOrchestrator = () => import('../services/syncOrchestrator.js');
import { getFullSyncCoverageForPeer } from '../services/sharing/peerSync.js';
import { provisionTailscaleCert } from '../services/certProvisioner.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import * as tailcatPeer from '../services/tailcatPeer.js';
import * as tailcatServe from '../services/tailcatServe.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { validateRequest } from '../lib/validateRequest.js';
import { tailcatDeviceApprovalSchema, tailcatDeviceEnforcementSchema } from '../lib/tailcatValidation.js';
import { PEER_INSTANCE_HEADER } from '../lib/peer/peerHttpClient.js';
import { checkAnnounceRateLimit } from '../lib/peer/announceRateLimit.js';
import { isPeerBasicBootstrapRequest } from '../lib/apiAccessPolicy.js';
import { requestHasHostControl } from '../services/authGate.js';

const router = Router();

// Peer admission is local authority: an operator session, or a local connection
// on a password-free install (requestHasHostControl, the policy every other
// operator route uses). Announcements remain discoverable. The reciprocal
// category callback additionally accepts a paired peer's scoped credential
// (PEER_API_SURFACE), bound to its own instance id in the route; anonymous and
// Basic callers cannot admit a discovery-only peer.
router.use(asyncHandler(async (req, _res, next) => {
  if (!req.path.toLowerCase().startsWith('/peers') || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    || req.path.toLowerCase().replace(/\/$/, '') === '/peers/announce') return next();
  // Vite and other private transports can forward a remote request over a
  // loopback socket. Neither that socket nor supplied Origin/Host proves the
  // operator's identity. Verify the existing session even when auth is off.
  if (!isCrossOrigin(req) && (await verifyRequestSession(req)
    || (req.portosAuthContext?.method !== 'peer' && requestHasHostControl(req)))) {
    req.peerSettingsOperator = true;
    return next();
  }
  if (req.method === 'POST' && req.path.toLowerCase().replace(/\/$/, '') === '/peers/sync-categories'
    && req.portosAuthContext?.authenticated === true && req.portosAuthContext.method === 'peer') return next();
  // The pairing callback is the only peer-settings mutation accepted with
  // Basic auth. It is bound to the caller's existing peer identity below and
  // installs only a peer-scoped secret; peer tokens still cannot reach it.
  if (req.portosAuthContext?.authenticated === true
    && req.portosAuthContext.method === 'basic'
    && isPeerBasicBootstrapRequest(req.method, `/api/instances${req.path.toLowerCase()}`)) return next();
  throw new ServerError('Sign in with an operator session to change peer settings', {
    status: 403, code: 'PEER_SETTINGS_OPERATOR_REQUIRED',
  });
}));

// GET /api/instances — list self + all peers
router.get('/', asyncHandler(async (req, res) => {
  const [self, peers, syncStatus] = await Promise.all([
    getSelf(),
    instances.getPeers(),
    (await loadSyncOrchestrator()).getSyncStatus({ includeChecksums: true })
  ]);
  // Redact each peer's stored proxy password (keep username + hasPassword) —
  // the browser never needs the secret. Mirrors providers' hasApiKey pattern.
  // Tailcat peers also carry their live forward summary so the peer card is the
  // primary status surface (orphan forwards stay on the dedicated panel).
  const sanitized = await tailcatPeer.attachTailcatForwardsToPeers(
    peers.map(instances.sanitizePeerForClient),
  );
  const pendingDiscoveries = instances.listPendingDiscoveries?.() ?? [];
  res.json({ self, peers: sanitized, pendingDiscoveries, syncStatus });
}));

// GET /api/instances/assignable — id/name pairs a CoS task may be pinned to
// (#4520). Deliberately narrower than GET / above: no addresses, no sync state,
// no peer that has yet to advertise a federation identity — just what the task
// form's instance picker renders.
router.get('/assignable', asyncHandler(async (req, res) => {
  res.json({ instances: await instances.getAssignableInstances() });
}));

// GET /api/instances/sync-status — local sync sequences + checksums (used by peers during probe)
// A probing peer may pass `?forPeer=<its instanceId>` to also receive OUR cursor
// into its data (`cursorForYou`) — how far we've pulled from it. That cursor is
// the peer's push-frontier toward us, so it can render an outbound "N to push"
// count. Older peers omit the param and get the legacy (inbound-only) shape.
//
// `forPeer` is consumed by getSyncStatus() purely as a cursor-cache KEY
// (`cursors[forPeer]`), never as a structurally-validated id — so we must NOT
// demand canonical GUID format here. The endpoint is reachable by ANY tailnet
// machine (not just peers in our list), and a prober running an older PortOS,
// carrying the `unknown` instance-id sentinel, or emitting a bare `?forPeer=`
// (empty string — which `.guid()` rejects) legitimately hits us; rejecting it
// threw a 500 ServerError every probe cycle instead of degrading to the
// unscoped (global) response. Mirror the lenient trim + length-cap the sibling
// /api/sync/* routes already apply (forPeerOf in dataSync.js): any non-empty
// string is a valid key; absent/blank/array → unscoped.
router.get('/sync-status', asyncHandler(async (req, res) => {
  const { forPeer } = validateRequest(syncStatusQuerySchema, req.query);
  const status = await (await loadSyncOrchestrator()).getSyncStatus({ includeChecksums: true, forPeer });
  res.json({
    brainSeq: status.local.brainSeq,
    memorySeq: status.local.memorySeq,
    checksums: status.local.checksums,
    // Present only when `forPeer` was supplied and we've synced it before.
    ...(status.cursorForYou ? { cursorForYou: status.cursorForYou } : {})
  });
}));

// GET /api/instances/tailnet-suffix — detect local Tailscale MagicDNS suffix
// so the UI can auto-suggest DNS names (e.g., `phone-example` + `.example-tailnet.ts.net`)
// for peers that currently use bare IP addresses.
router.get('/tailnet-suffix', asyncHandler(async (req, res) => {
  const status = await getTailscaleStatus();
  res.json({
    suffix: status.magicDnsSuffix,
    self: status.dnsName,
    peers: status.peers,
    reason: status.reason,
  });
}));

// POST /api/instances/provision-cert — runtime helper for the Tailscale/MagicDNS
// certificate path from `npm run setup:cert` (not the script's self-signed fallback
// or regeneration logic). Fetches a Let's Encrypt cert via `tailscale cert` for
// the local MagicDNS hostname so the user can enable trusted HTTPS without dropping
// to a shell.
router.post('/provision-cert', asyncHandler(async (req, res) => {
  const result = await provisionTailscaleCert();
  if (!result.ok) {
    // Map to apiCore.js error envelope so the client auto-toasts the message.
    throw new ServerError(result.message, { status: 400, code: result.reason });
  }
  res.json(result);
}));

// GET /api/instances/self — get this instance's identity
router.get('/self', asyncHandler(async (req, res) => {
  const self = await getSelf();
  res.json(self);
}));

// PUT /api/instances/self — update display name and/or the new-peer full-sync default
router.put('/self', asyncHandler(async (req, res) => {
  const data = validateRequest(updateSelfSchema, req.body);
  const updated = await updateSelf(data.name, { defaultPeerFullSync: data.defaultPeerFullSync });
  if (!updated) throw new ServerError('Self identity not initialized', { status: 500 });
  res.json(updated);
}));

// POST /api/instances/peers/announce — receive announcement from remote peer
router.post('/peers/announce', asyncHandler(async (req, res) => {
  // Derive caller IP from req.ip, stripping ::ffff: prefix for IPv4-mapped addresses
  const rawIp = req.ip || req.socket.remoteAddress || '';
  const address = rawIp.replace(/^::ffff:/, '');
  if (!address) throw new ServerError('Could not determine caller IP', { status: 400 });

  const viaRemoteIngress = isRemoteRequest(req);
  const rateLimit = checkAnnounceRateLimit(viaRemoteIngress ? 'tailcat-ingress' : address);
  if (!rateLimit.allowed) {
    res.set('Retry-After', String(rateLimit.retryAfterSec));
    throw new ServerError('Too many peer announcements — try again later', {
      status: 429,
      code: 'ANNOUNCE_RATE_LIMITED',
    });
  }

  const data = validateRequest(announceSchema, req.body);

  // A paired peer credential is scoped to that peer's own federation identity;
  // it must never announce an arbitrary third-party instanceId.
  if (req.portosAuthContext?.method === 'peer') {
    const peers = (await instances.getPeers?.()) ?? [];
    const authedPeer = req.portosAuthContext.peerId
      ? peers.find((p) => p.id === req.portosAuthContext.peerId)
      : null;
    const expectedInstanceId = authedPeer?.instanceId || req.get(PEER_INSTANCE_HEADER);
    if (!expectedInstanceId || expectedInstanceId !== data.instanceId) {
      throw new ServerError('A paired peer may only announce its own instance identity', {
        status: 403,
        code: 'PEER_IDENTITY_MISMATCH',
      });
    }
  }

  console.log(`🌐 Announce received from ${peerLogLabel()} (port: ${data.port})`);

  const result = await instances.handleAnnounce({
    address,
    port: data.port,
    instanceId: data.instanceId,
    name: data.name,
    host: data.host,
    viaRemoteIngress,
  });

  const self = await getSelf();
  if (result.pending) {
    res.status(202).json({
      self: { instanceId: self?.instanceId, name: self?.name },
      pending: true,
      queued: result.queued,
      peer: null,
    });
    return;
  }

  res.status(result.created ? 201 : 200).json({
    self: { instanceId: self?.instanceId, name: self?.name },
    // Strip our locally-stored proxy credential before echoing the matched
    // peer back to the announcing instance — that password is our secret for
    // reaching them, not theirs to receive.
    peer: instances.redactPeerForWire(result.peer)
  });
}));

// GET /api/instances/peers/discoveries — list pending unapproved peer announcements
router.get('/peers/discoveries', asyncHandler(async (req, res) => {
  await requireTailcatOperator(req);
  res.json({ discoveries: instances.listPendingDiscoveries() });
}));

// POST /api/instances/peers/discoveries/:id/approve — promote a pending discovery into data.peers
router.post('/peers/discoveries/:id/approve', asyncHandler(async (req, res) => {
  const peer = await instances.approvePendingDiscovery(req.params.id);
  if (!peer) throw new ServerError('Pending discovery not found', { status: 404 });
  res.status(201).json(instances.sanitizePeerForClient(peer));
}));

// DELETE /api/instances/peers/discoveries/:id — dismiss a pending discovery without adding it
router.delete('/peers/discoveries/:id', asyncHandler(async (req, res) => {
  const removed = instances.dismissPendingDiscovery(req.params.id);
  if (!removed) throw new ServerError('Pending discovery not found', { status: 404 });
  res.json({ success: true });
}));

// POST /api/instances/peers/tailcat — add a peer via tailcat forward (no Tailscale account).
// Starts `tailcat forward <tc> LOCAL:5565` (LOCAL defaults to 15555) and registers
// a loopback peer. The classic POST /peers path still rejects 127/8.
router.post('/peers/tailcat', asyncHandler(async (req, res) => {
  const data = validateRequest(addTailcatPeerSchema, req.body);
  if (!tailcatPeer.isValidTcAddress(data.tcAddress)) {
    throw new ServerError('Invalid tailcat address — paste a tc… address from the peer', { status: 400 });
  }
  const peer = await tailcatPeer.addPeerViaTailcat(data);
  res.status(201).json(instances.sanitizePeerForClient(peer));
}));

// GET /api/instances/peers/tailcat/forwards — saved tailcat forwards.
// The tc address is a bearer capability, so rows carry only its redacted form;
// what they DO carry is which forward is down and why, so a failed add can be
// retried without the operator producing the address again.
router.get('/peers/tailcat/forwards', asyncHandler(async (_req, res) => {
  res.json({ forwards: await tailcatPeer.listTailcatForwards() });
}));

// POST /api/instances/peers/tailcat/forwards/:id/retry — restart a saved forward
// using the stored capability, registering its peer if the original add never got
// that far.
router.post('/peers/tailcat/forwards/:id/retry', asyncHandler(async (req, res) => {
  const data = validateRequest(retryTailcatForwardSchema, req.body || {});
  const peer = await tailcatPeer.retryTailcatForward(req.params.id, data);
  // A repaired tunnel must not leave the peer in yesterday's probe backoff.
  // Probe also distinguishes a usable tunnel from missing peer credentials.
  const probed = await instances.probePeer(peer);
  res.json(instances.sanitizePeerForClient(probed || peer));
}));

// DELETE /api/instances/peers/tailcat/forwards/:id — stop the forward, drop the
// stored capability, and remove its peer if one was registered.
router.delete('/peers/tailcat/forwards/:id', asyncHandler(async (req, res) => {
  res.json(await tailcatPeer.forgetTailcatForward(req.params.id));
}));

// GET /api/instances/peers/tailcat/serve — this node's managed tailcat serve status.
// Returns the full tc address when known so the operator can Copy it out of band
// (our own serve capability — unlike peer forwards, which stay redacted).
router.get('/peers/tailcat/serve', asyncHandler(async (req, res) => {
  await requireTailcatOperator(req);
  res.json(await tailcatServe.getTailcatServeStatus());
}));

// POST /api/instances/peers/tailcat/serve — ensure serve is running for the remote ingress only.
router.post('/peers/tailcat/serve', asyncHandler(async (req, res) => {
  const data = validateRequest(ensureTailcatServeSchema, req.body || {});
  const status = await tailcatServe.ensureTailcatServe(data);
  res.status(200).json(status);
}));

// POST /api/instances/peers/tailcat/serve/retry — restart from saved config.
router.post('/peers/tailcat/serve/retry', asyncHandler(async (_req, res) => {
  res.json(await tailcatServe.retryTailcatServe());
}));

// DELETE /api/instances/peers/tailcat/serve — stop serve and disable restore-on-boot.
router.delete('/peers/tailcat/serve', asyncHandler(async (_req, res) => {
  res.json(await tailcatServe.stopTailcatServe({ disable: true }));
}));

async function requireTailcatOperator(req) {
  if (isCrossOrigin(req) || !(await verifyRequestSession(req) || requestHasHostControl(req))) {
    throw new ServerError('Operator authority required', { status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
  }
}

// Public identities and trust settings are available only to delegated operators.
router.get('/peers/tailcat/devices', asyncHandler(async (req, res) => {
  await requireTailcatOperator(req);
  res.json(await tailcatServe.getTailcatDevices());
}));

router.post('/peers/tailcat/devices', asyncHandler(async (req, res) => {
  const data = validateRequest(tailcatDeviceApprovalSchema, req.body);
  res.json(await tailcatServe.approveTailcatDevice(data));
}));

router.patch('/peers/tailcat/devices/enforcement', asyncHandler(async (req, res) => {
  const data = validateRequest(tailcatDeviceEnforcementSchema, req.body);
  res.json(await tailcatServe.setTailcatDeviceEnforcement(data.enabled));
}));

router.delete('/peers/tailcat/devices/:id', asyncHandler(async (req, res) => {
  res.json(await tailcatServe.revokeTailcatDevice(req.params.id));
}));

// POST /api/instances/peers — add a peer
router.post('/peers', asyncHandler(async (req, res) => {
  const data = validateRequest(addPeerSchema, req.body);
  // Reject invalid DNS names up front so the UI gets a clear error instead of
  // addPeer() silently dropping the field (validHost returns undefined for invalid input).
  if (data.host !== undefined && data.host !== null && data.host !== '') {
    if (instances.validHost(data.host) === undefined) {
      throw new ServerError('Invalid DNS host — use a hostname like "machine.tailnet.ts.net"', { status: 400 });
    }
  }
  const peer = await instances.addPeer(data);
  res.status(201).json(instances.sanitizePeerForClient(peer));
}));

// PUT /api/instances/peers/:id — update peer
router.put('/peers/:id', asyncHandler(async (req, res) => {
  const data = validateRequest(updatePeerSchema, req.body);
  // Reject invalid DNS names up front so the UI gets a clear error instead of a silent no-op.
  if (data.host !== undefined && data.host !== null && data.host !== '') {
    if (instances.validHost(data.host) === undefined) {
      throw new ServerError('Invalid DNS host — use a hostname like "machine.tailnet.ts.net"', { status: 400 });
    }
  }
  const peer = await instances.updatePeer(req.params.id, data);
  if (!peer) throw new ServerError('Peer not found', { status: 404 });
  res.json(instances.sanitizePeerForClient(peer));
}));

// POST /api/instances/peers/:id/pair-secret — generate and provision a pair
// secret on this peer and the remote instance without exposing it to the UI.
router.post('/peers/:id/pair-secret', asyncHandler(async (req, res) => {
  const peer = await instances.pairPeerSyncSecret(req.params.id);
  res.json(instances.sanitizePeerForClient(peer));
}));

// DELETE /api/instances/peers/:id — remove peer
router.delete('/peers/:id', asyncHandler(async (req, res) => {
  const removed = await instances.removePeer(req.params.id);
  if (!removed) throw new ServerError('Peer not found', { status: 404 });
  res.json({ success: true });
}));

// POST /api/instances/peers/:id/connect — announce ourselves to this peer (make it mutual)
router.post('/peers/:id/connect', asyncHandler(async (req, res) => {
  const result = await instances.connectPeer(req.params.id);
  if (!result) throw new ServerError('Peer not found', { status: 404 });
  res.json(instances.sanitizePeerForClient(result));
}));

// POST /api/instances/peers/sync-categories — reciprocal-sync callback from a
// peer. The peer enabled some categories toward us and is asking us to mirror
// them so the sync is bidirectional. No :id — the peer is identified by the
// instanceId in the body (we may not know its local-peer-id mapping).
router.post('/peers/sync-categories', asyncHandler(async (req, res) => {
  const data = validateRequest(reciprocalSyncSchema, req.body);
  // authGate verified the credential against the instance id in this header;
  // a peer may only reciprocate for itself, never for another registered peer.
  if (req.peerSettingsOperator !== true && req.get(PEER_INSTANCE_HEADER) !== data.instanceId) {
    throw new ServerError('A peer may only change its own reciprocal sync settings', {
      status: 403, code: 'PEER_SETTINGS_OPERATOR_REQUIRED',
    });
  }
  const { changed } = await instances.applyReciprocalSync(data.instanceId, data.syncCategories, { fullSync: data.fullSync });
  // 200 even when the peer is unknown to us / nothing changed — this is a
  // best-effort convergence signal, not a command that must succeed. We return
  // only `applied` so the sender can report the result without receiving our
  // stored proxy-credential metadata (username + hasPassword).
  res.json({ applied: changed });
}));

// POST /api/instances/peers/pair-secret — one-time setup using the instance
// password, bound to the caller's already-registered peer identity. The raw
// secret is persisted locally and never returned to the caller.
router.post('/peers/pair-secret', asyncHandler(async (req, res) => {
  if (req.peerSettingsOperator !== true
    && !(req.portosAuthContext?.authenticated === true
      && req.portosAuthContext.method === 'basic')) {
    throw new ServerError('Pairing requires an operator session or the peer’s saved instance password.', {
      status: 403, code: 'PEER_PAIR_OPERATOR_REQUIRED',
    });
  }
  const { syncSecret } = validateRequest(pairSecretSchema, req.body || {});
  const instanceId = req.get(PEER_INSTANCE_HEADER);
  if (!instanceIdSchema.safeParse(instanceId).success) {
    throw new ServerError('A valid peer instance identity is required for pairing.', {
      status: 400, code: 'PEER_IDENTITY_REQUIRED',
    });
  }
  const peer = await instances.acceptPeerSyncSecretFromPeer(instanceId, syncSecret);
  if (!peer) throw new ServerError('This instance is not registered as a peer here.', { status: 404, code: 'PEER_NOT_FOUND' });
  res.json({ paired: true });
}));

// POST /api/instances/peers/:id/reciprocate — explicit "make all enabled
// categories mutual" for an existing (likely one-directional) peer. Pushes our
// current category map to the peer so it enables the same toward us.
router.post('/peers/:id/reciprocate', asyncHandler(async (req, res) => {
  const peers = await instances.getPeers();
  const peer = peers.find(p => p.id === req.params.id);
  if (!peer) throw new ServerError('Peer not found', { status: 404 });
  // Go through the per-peer serialized queue (same path as the auto-reciprocate
  // on toggle) so a manual "Make mutual" can't race an in-flight toggle send and
  // land a stale map. The queue re-reads the freshest persisted categories.
  const result = await instances.enqueueReciprocalSync(peer.id);
  if (!result || result.ok === false) {
    const reason = result?.reason || (result ? 'unknown' : 'no-result');
    const peerReadyFailure = reason === 'no-peer-identity' || reason === 'no-categories';
    throw new ServerError(
      peerReadyFailure ? 'Peer is not ready to reciprocate sync categories' : 'Peer reciprocation failed',
      {
        status: peerReadyFailure ? 409 : 502,
        code: peerReadyFailure ? 'PEER_NOT_READY' : 'PEER_RECIPROCATE_FAILED',
        context: { reason },
      },
    );
  }
  res.json(result);
}));

// POST /api/instances/peers/:id/probe — force immediate probe
router.post('/peers/:id/probe', asyncHandler(async (req, res) => {
  const peers = await instances.getPeers();
  const peer = peers.find(p => p.id === req.params.id);
  if (!peer) throw new ServerError('Peer not found', { status: 404 });
  const result = await instances.probePeer(peer);
  const sanitized = instances.sanitizePeerForClient(result);
  res.json(await tailcatPeer.attachTailcatForwardToPeer(sanitized));
}));

// POST /api/instances/peers/:id/sync — force an immediate sync with this peer.
// Probe first so the cursor-reset detection has fresh remoteSyncSeqs, then run
// the full sync. syncWithPeer emits `sync:progress` events so the card animates
// live and settles to the new directional summary without a manual refresh.
router.post('/peers/:id/sync', asyncHandler(async (req, res) => {
  const peers = await instances.getPeers();
  const peer = peers.find(p => p.id === req.params.id);
  if (!peer) throw new ServerError('Peer not found', { status: 404 });
  const probed = await instances.probePeer(peer);
  if (probed?.status !== 'online') {
    throw new ServerError('Peer is offline — cannot sync', { status: 409, code: 'PEER_OFFLINE' });
  }
  const result = await (await loadSyncOrchestrator()).syncWithPeer(probed);
  res.json({ ok: true, result });
}));

// GET /api/instances/peers/:id/full-sync-coverage — real coverage diff backing
// the "fully mirrored ✓ / N pending" indicator for a full-sync peer. Computed
// on demand (it lists every subscribable record), so the client fetches it per
// full-sync peer rather than bloating the polled /instances payload.
router.get('/peers/:id/full-sync-coverage', asyncHandler(async (req, res) => {
  const peers = await instances.getPeers();
  const peer = peers.find(p => p.id === req.params.id);
  if (!peer) throw new ServerError('Peer not found', { status: 404 });
  // Coverage is keyed by the peer's federation identity; an un-probed peer
  // (no instanceId yet) has no subscriptions, so coverage is trivially empty.
  if (!peer.instanceId) {
    res.json({ total: 0, confirmed: 0, pending: 0, fullyMirrored: true, byKind: {} });
    return;
  }
  const coverage = await getFullSyncCoverageForPeer(peer.instanceId);
  res.json(coverage);
}));

export default router;
