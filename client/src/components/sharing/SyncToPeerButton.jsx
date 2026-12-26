/**
 * SyncToPeerButton — dropdown of federated PortOS peers that toggles per-record
 * peer-sync subscriptions for supported creative records.
 *
 * Sibling of `ShareToButton` (which targets cloud-synced share buckets); this
 * targets *other PortOS instances over Tailnet*. The contract is the same:
 *   - Filled CheckCircle when (recordKind, recordId) is subscribed to that peer.
 *   - Empty Circle otherwise.
 *   - Clicking checked → unsubscribe; clicking unchecked → subscribe (which
 *     triggers an initial push and then auto-pushes on every subsequent edit).
 *
 * Bidirectional sync: when this peer subscribes to a record on our end, the
 * receiver-side `applyIncomingPush` on the peer auto-creates a *reverse*
 * subscription (when their `directions` config allows it). The button doesn't
 * expose the reverse state — the user only manages the *outbound* direction
 * from this UI; the Instances page shows the bidirectional picture.
 *
 * Props:
 *   recordKind: 'universe' | 'series' | 'fableLoom'
 *   recordId: string  (required — the record's id)
 *   label?: string
 *   compact?: boolean
 */

import { useCallback } from 'react';
import { KIND_TO_CATEGORY } from '../../../../server/lib/instanceSyncCategories.js';
import { SYNC_CATEGORY_META } from '../instances/syncCategoryMeta.js';
import { Cloud } from '../icons';
import SubscriptionDropdown from './SubscriptionDropdown';
import { getInstances } from '../../services/apiInstances.js';
import { listPeerSubscriptions, subscribeToPeer, unsubscribeFromPeer } from '../../services/apiPeerSync.js';

// Only show enabled, online-or-connectable peers — Tailnet peers that are
// marked enabled but currently offline are still listed so the user can
// create the subscription now and let the push pipeline retry on reconnect.
const fetchPeers = () => getInstances({ silent: true })
  .then((instances) => (instances?.peers || []).filter((p) => p.enabled && p.instanceId));

const getPeerId = (peer) => peer.instanceId;
const getSubscriptionPeerId = (subscription) => subscription.peerId;

export default function SyncToPeerButton({
  recordKind,
  recordId,
  label = 'Sync',
  compact = false,
  className = '',
}) {
  const fetchSubscriptions = useCallback(
    () => listPeerSubscriptions({ recordKind, recordId }, { silent: true }).then((r) => r?.subscriptions || []),
    [recordKind, recordId],
  );

  // Per-record subscribability — mirrors server-side guards in peerSync.js
  // (peerAllowsOutbound + peerHasCategory). Without this triple gate the
  // UI would let the user subscribe to a peer that silently rejects every
  // push (with peer-disabled, peer-disallows-outbound, or
  // category-disabled), leaving the row checked but no records ever landing.
  const requiredCategory = KIND_TO_CATEGORY[recordKind] || recordKind;
  const categoryLabel = SYNC_CATEGORY_META.find((c) => c.key === requiredCategory)?.label || recordKind;

  const peerCanReceiveOutbound = (peer) => {
    if (!peer) return false;
    // Global sync flag off → server's pushRecordToPeer refuses.
    if (peer.syncEnabled === false) return false;
    // Inbound-only direction → outbound pushes silently dropped.
    if (Array.isArray(peer.directions) && peer.directions.length > 0
        && !peer.directions.includes('outbound')) return false;
    // A full-sync peer mirrors every category, so it can always receive.
    if (peer.fullSync === true) return true;
    const cats = peer.syncCategories;
    return !!cats && typeof cats === 'object' && cats[requiredCategory] === true;
  };

  const getPeerRowMeta = (peer, { subscribed }) => {
    // Disable when the peer can't actually receive outbound pushes for this
    // record kind — global sync off, inbound-only directions, or the
    // per-record category is off. UI mirrors server-side guards in
    // pushRecordToPeer.
    const canSync = peerCanReceiveOutbound(peer);
    // Compute the most-specific reason for the inline hint.
    const disabledReason = !canSync
      ? (peer.syncEnabled === false
          ? 'Sync disabled for this peer'
          : (Array.isArray(peer.directions) && peer.directions.length > 0
              && !peer.directions.includes('outbound')
              ? 'Peer is inbound-only'
              : `${categoryLabel} sync off`))
      : null;
    // Allow UNSUBSCRIBE even when the peer can no longer receive outbound
    // pushes — the user may have a stranded subscription from when sync was on,
    // and disabling the row would leave them unable to remove it.
    // Subscribe-from-scratch still requires canSync.
    const rowDisabled = !canSync && !subscribed;
    const tooltip = subscribed && !canSync
      ? `Unsubscribe — pushes are currently blocked (${disabledReason || 'sync disabled'}), but you can still remove the subscription.`
      : (disabledReason ? `${disabledReason}. Enable on the Instances page first.` : undefined);
    const statusText = peer.status === 'online' ? 'online' : peer.status || 'offline';
    const hostSuffix = peer.host ? ` · ${peer.host}` : peer.address ? ` · ${peer.address}` : '';
    const reasonSuffix = disabledReason ? ` · ${disabledReason}` : '';
    return {
      title: peer.name || peer.host || peer.address || 'Unnamed peer',
      subtitle: `${statusText}${hostSuffix}${reasonSuffix}`,
      disabled: rowDisabled,
      tooltip,
    };
  };

  const nothingToSync = !recordId;

  return (
    <SubscriptionDropdown
      label={label}
      Icon={Cloud}
      compact={compact}
      className={className}
      disabled={nothingToSync}
      title={nothingToSync ? 'Nothing to sync' : 'Sync to a peer instance'}
      dialogTitle="Subscribe to peer"
      loadingLabel="Loading peers…"
      targetResourceLabel="peers"
      emptyMessage="No peers configured."
      emptyLinkTo="/instances"
      footerText="Subscribed peers receive your edits automatically; their edits flow back if their config allows."
      subscribable
      fetchTargets={fetchPeers}
      fetchSubscriptions={fetchSubscriptions}
      getTargetId={getPeerId}
      getSubscriptionTargetId={getSubscriptionPeerId}
      getRowMeta={getPeerRowMeta}
      onSubscribe={(peer) => subscribeToPeer({ peerId: peer.instanceId, recordKind, recordId }, { silent: true })}
      onUnsubscribe={(_peer, existing) => unsubscribeFromPeer(existing.id, { silent: true })}
      getSubscribeSuccess={(peer) => `Syncing to ${peer.name} — edits will push automatically`}
      getSubscribeError={(peer) => `Sync to ${peer.name} failed`}
      getUnsubscribeSuccess={(peer) => `Stopped syncing to ${peer.name}`}
      getUnsubscribeError={(peer) => `Unsync from ${peer.name} failed`}
    />
  );
}
