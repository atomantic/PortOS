/**
 * Provider-side federated media contract (wire v1).
 *
 * Provider settings and queue records stay machine-local. Only allowlisted
 * capability, job and result projections cross the peer boundary.
 */

export { getFederatedMediaProviderStatus, getLocalVideoRenderCapability, listLocalMediaShareCandidates } from './federatedMedia/providerCapabilities.js';
export {
  FEDERATED_MEDIA_STALE_AFTER_MS,
  FEDERATED_MEDIA_WIRE_VERSION,
  DEFAULT_FEDERATED_MEDIA_PROVIDER,
  normalizeFederatedMediaProviderConfig,
  authorizeFederatedMediaPeer,
} from './federatedMedia/providerPeerAccess.js';
export {
  describeFederatedMediaJob,
  submitFederatedMediaJob,
  cancelFederatedMediaJob,
  getFederatedMediaResult,
  __resetFederatedMediaProviderForTests,
} from './federatedMedia/providerJobs.js';
