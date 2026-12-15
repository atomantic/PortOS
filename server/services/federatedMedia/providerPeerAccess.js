/** Normalize configured federation admission and authorize the originating peer. */

import { ServerError } from '../../lib/errorHandler.js';
import { FEDERATED_MEDIA_STALE_AFTER_MS, FEDERATED_MEDIA_WIRE_VERSION } from '../../lib/federatedMediaWire.js';
import { getSettings } from '../settings.js';
import { readCallerInstanceId } from '../sharing/peerPullAuthorization.js';
import { findPeerById } from '../sharing/peerSyncShared.js';

export { FEDERATED_MEDIA_STALE_AFTER_MS, FEDERATED_MEDIA_WIRE_VERSION };
export const DEFAULT_FEDERATED_MEDIA_PROVIDER = Object.freeze({
  enabled: false,
  maxQueuedJobs: 2,
  audioModels: Object.freeze([]),
  imageModels: Object.freeze([]),
  videoModels: Object.freeze([]),
});

export const unavailable = (message, code, status = 503, context) => {
  throw new ServerError(message, { status, code, ...(context ? { context } : {}) });
};

const sanitizeModelList = (models) => (Array.isArray(models)
  ? models
    .filter((model) => model && typeof model === 'object' && !Array.isArray(model))
    .map(({ engine, modelId }) => ({ engine, modelId }))
    .filter(({ engine, modelId }) => typeof engine === 'string' && typeof modelId === 'string')
  : []);

export function normalizeFederatedMediaProviderConfig(settings) {
  const raw = settings?.federation?.mediaProvider;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_FEDERATED_MEDIA_PROVIDER, audioModels: [], imageModels: [], videoModels: [] };
  }
  return {
    ...raw,
    enabled: raw.enabled === true,
    maxQueuedJobs: Number.isInteger(raw.maxQueuedJobs)
      ? Math.max(1, Math.min(20, raw.maxQueuedJobs))
      : DEFAULT_FEDERATED_MEDIA_PROVIDER.maxQueuedJobs,
    audioModels: sanitizeModelList(raw.audioModels),
    imageModels: sanitizeModelList(raw.imageModels),
    videoModels: sanitizeModelList(raw.videoModels),
  };
}

/**
 * The provider is stricter than ordinary federation reads: it never inherits
 * authGate's auth-off bypass and never accepts a browser session. A verified
 * peer credential (the paired peer token, or legacy Basic) plus a registered,
 * enabled caller is required every time. The pair token is verified even on a
 * password-free install, so pairing keeps working after the password is removed.
 * Status discovery is expected to encounter disabled or misconfigured peers,
 * so callers can mark those denials as warnings: the HTTP response still tells
 * the consumer exactly why discovery failed, but it stays off this provider's
 * global error-toast channel. Job/asset requests keep normal error severity.
 */
export async function authorizeFederatedMediaPeer(req, { statusProbe = false } = {}) {
  const deny = (message, code, status = 503, { responseMessage } = {}) => {
    throw new ServerError(message, {
      status,
      code,
      ...(responseMessage ? { responseMessage } : {}),
      ...(statusProbe ? { severity: 'warning' } : {}),
    });
  };
  if (!['peer', 'basic'].includes(req.portosAuthContext?.method) || req.portosAuthContext?.authenticated !== true) {
    deny(
      'Verified peer authentication is required',
      'MEDIA_PROVIDER_PEER_AUTH_REQUIRED',
      403,
    );
  }
  const callerId = readCallerInstanceId(req);
  if (!callerId) {
    deny('A peer instance id is required', 'MEDIA_PROVIDER_PEER_ID_REQUIRED', 403);
  }
  const peer = await findPeerById(callerId);
  if (!peer || peer.enabled === false) {
    deny(
      'The caller is not an enabled registered peer',
      'MEDIA_PROVIDER_PEER_FORBIDDEN',
      403,
    );
  }
  const config = normalizeFederatedMediaProviderConfig(await getSettings());
  if (!config.enabled) {
    const peerName = typeof peer.name === 'string' ? peer.name.trim().replace(/\s+/g, ' ') : '';
    const peerLabel = peerName ? `peer "${peerName}"` : `peer ${callerId.slice(0, 8)}…`;
    deny(
      `Federated media provider is disabled — refused request from ${peerLabel}`,
      'MEDIA_PROVIDER_DISABLED',
      503,
      { responseMessage: 'Federated media provider is disabled' },
    );
  }
  return { callerId, config };
}
