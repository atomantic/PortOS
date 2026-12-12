/** Push and pull result codes and their user-facing labels for per-record peer sync. */

export const SYNC_RESULT_REASON = Object.freeze({
  CATEGORY_DISABLED: 'category-disabled',
  INVALID_PAYLOAD: 'invalid-payload',
  INVALID_SUBSCRIPTION: 'invalid-subscription',
  LOCAL_SCHEMA_BEHIND: 'local-schema-behind',
  LOCAL_SCHEMA_BEHIND_COOLDOWN: 'local-schema-behind-cooldown',
  NETWORK: 'network',
  NOT_ON_PEER: 'not-on-peer',
  PAYLOAD_TOO_LARGE: 'payload-too-large',
  PEER_COLLECTION_MANIFEST_LIMIT: 'peer-collection-manifest-limit',
  PEER_DISALLOWS_OUTBOUND: 'peer-disallows-outbound',
  PEER_NOT_FOUND: 'peer-not-found',
  PEER_PRE_FEATURE: 'peer-pre-feature',
  PEER_SCHEMA_BEHIND: 'peer-schema-behind',
  PEER_SCHEMA_BEHIND_COOLDOWN: 'peer-schema-behind-cooldown',
  PEER_UNREACHABLE: 'peer-unreachable',
  RECORD_NOT_FOUND: 'record-not-found',
  SCHEMA_VERSION_AHEAD: 'schema-version-ahead',
  UNCHANGED: 'unchanged',
  UNCHANGED_LEGACY_STRIPPED: 'unchanged-legacy-stripped',
  UNKNOWN_LOCAL_INSTANCE: 'unknown-local-instance',
});

const REASON_LABELS = {
  [SYNC_RESULT_REASON.CATEGORY_DISABLED]: 'this category is not enabled for that peer',
  [SYNC_RESULT_REASON.INVALID_PAYLOAD]: 'peer returned an unexpected response',
  [SYNC_RESULT_REASON.INVALID_SUBSCRIPTION]: 'subscription is invalid',
  [SYNC_RESULT_REASON.LOCAL_SCHEMA_BEHIND]: 'update this PortOS to send the record',
  [SYNC_RESULT_REASON.LOCAL_SCHEMA_BEHIND_COOLDOWN]: 'update this PortOS to send the record',
  [SYNC_RESULT_REASON.NETWORK]: 'network error reaching the peer',
  [SYNC_RESULT_REASON.NOT_ON_PEER]: 'record not on that peer (or peer on an older PortOS)',
  [SYNC_RESULT_REASON.PAYLOAD_TOO_LARGE]: 'the record exceeds the sync size limit',
  [SYNC_RESULT_REASON.PEER_COLLECTION_MANIFEST_LIMIT]: 'update the peer to sync collections with more than 2,000 assets',
  [SYNC_RESULT_REASON.PEER_DISALLOWS_OUTBOUND]: 'that peer does not accept outbound sync',
  [SYNC_RESULT_REASON.PEER_NOT_FOUND]: 'peer not found',
  [SYNC_RESULT_REASON.PEER_PRE_FEATURE]: 'update the peer to sync this record type',
  [SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND]: 'peer is on an older PortOS version',
  [SYNC_RESULT_REASON.PEER_SCHEMA_BEHIND_COOLDOWN]: 'peer is on an older PortOS version',
  [SYNC_RESULT_REASON.PEER_UNREACHABLE]: 'peer offline or unreachable',
  [SYNC_RESULT_REASON.RECORD_NOT_FOUND]: 'record missing locally',
  [SYNC_RESULT_REASON.SCHEMA_VERSION_AHEAD]: 'the PortOS versions use incompatible sync formats',
  [SYNC_RESULT_REASON.UNCHANGED]: 'already up to date',
  [SYNC_RESULT_REASON.UNCHANGED_LEGACY_STRIPPED]: 'the peer already has the version it supports',
  [SYNC_RESULT_REASON.UNKNOWN_LOCAL_INSTANCE]: 'this PortOS instance could not identify itself',
};

const HTTP_REASON_PATTERN = /^http-(\d{3})$/;

export function syncHttpResultReason(status) {
  return `http-${status}`;
}

export function syncHttpResultStatus(reason) {
  return HTTP_REASON_PATTERN.exec(reason)?.[1];
}

export function syncResultReasonLabel(reason) {
  if (Object.hasOwn(REASON_LABELS, reason)) return REASON_LABELS[reason];
  const status = syncHttpResultStatus(reason);
  return status ? `the peer returned HTTP ${status}` : 'the peer did not complete the sync';
}
