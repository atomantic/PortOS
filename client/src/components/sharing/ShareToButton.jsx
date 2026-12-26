/**
 * ShareToButton — dropdown of registered buckets that toggles subscriptions
 * for series + universes, and does one-shot sharing for media items.
 *
 * Subscription kinds (series, universe):
 *   Each bucket row shows a filled CheckCircle when the (recordKind, recordId)
 *   is currently subscribed to that bucket, or an empty Circle otherwise.
 *   Clicking a checked row UNSUBSCRIBES; clicking an unchecked row SUBSCRIBES
 *   (which kicks off the initial export and then auto-re-exports on every
 *   subsequent local edit, debounced).
 *
 * Media kind:
 *   One-shot — clicking a bucket exports the selected items into that bucket
 *   as a manifest. No checked-state tracking because media doesn't mutate
 *   after creation; repeated clicks are repeated shares.
 *
 * Props:
 *   kind: 'series' | 'universe' | 'media'
 *   ids?: string[]            // for series / universe (uses ids[0] as the subject)
 *   items?: [{ kind, ref }]   // for media
 *   label?: string
 *   compact?: boolean
 */

import { useCallback } from 'react';
import { Share2 } from '../icons';
import SubscriptionDropdown from './SubscriptionDropdown';
import {
  listShareBuckets,
  exportToShareBucket,
  listShareSubscriptions,
  subscribeToShareBucket,
  unsubscribeFromShareBucket,
} from '../../services/apiSharing.js';

const SUBSCRIBABLE_KINDS = new Set(['series', 'universe']);

const fetchBuckets = () => listShareBuckets({ silent: true }).then((r) => r?.buckets || []);
const getBucketId = (bucket) => bucket.id;
const getSubscriptionBucketId = (subscription) => subscription.bucketId;
const getBucketRowMeta = (bucket) => ({
  title: bucket.name,
  subtitle: `${bucket.mode === 'auto-merge' ? 'auto-merge' : 'inbox'} · ${bucket.path}`,
});

const formatOneShotSuccess = (bucket, result) => {
  const totals = (result.exports || []).reduce(
    (acc, e) => ({ records: acc.records + (e.recordCount || 0), assets: acc.assets + (e.assetCount || 0) }),
    { records: 0, assets: 0 },
  );
  return `Shared to ${bucket.name} — ${totals.records} record${totals.records === 1 ? '' : 's'}, ${totals.assets} asset${totals.assets === 1 ? '' : 's'}`;
};

export default function ShareToButton({ kind, ids, items, label = 'Share', compact = false, className = '' }) {
  const isSubscribable = SUBSCRIBABLE_KINDS.has(kind);
  const recordId = isSubscribable && Array.isArray(ids) && ids.length > 0 ? ids[0] : null;
  const fetchSubscriptions = useCallback(
    () => (isSubscribable && recordId
      ? listShareSubscriptions({ recordKind: kind, recordId }, { silent: true }).then((r) => r?.subscriptions || [])
      : Promise.resolve([])),
    [isSubscribable, kind, recordId],
  );

  const nothingToShare = isSubscribable
    ? !recordId
    : !(Array.isArray(items) && items.length > 0);

  return (
    <SubscriptionDropdown
      label={label}
      Icon={Share2}
      compact={compact}
      className={className}
      disabled={nothingToShare}
      title={nothingToShare ? 'Nothing selected to share' : 'Share to a bucket'}
      dialogTitle={isSubscribable ? 'Subscribe to bucket' : 'Share to bucket'}
      loadingLabel="Loading buckets…"
      targetResourceLabel="buckets"
      emptyMessage="No buckets yet."
      emptyLinkTo="/sharing"
      footerText="Subscribed buckets receive your edits automatically as you save."
      subscribable={isSubscribable}
      fetchTargets={fetchBuckets}
      fetchSubscriptions={fetchSubscriptions}
      getTargetId={getBucketId}
      getSubscriptionTargetId={getSubscriptionBucketId}
      getRowMeta={getBucketRowMeta}
      onSubscribe={(bucket) => (recordId
        ? subscribeToShareBucket({ bucketId: bucket.id, recordKind: kind, recordId }, { silent: true })
        : null)}
      onUnsubscribe={(_bucket, existing) => unsubscribeFromShareBucket(existing.id, { silent: true })}
      onOneShot={(bucket) => exportToShareBucket(bucket.id, { kind, items: items || [] }, { silent: true })}
      getSubscribeSuccess={(bucket) => `Sharing to ${bucket.name} — updates will sync automatically`}
      getSubscribeError={(bucket) => `Share to ${bucket.name} failed`}
      getUnsubscribeSuccess={(bucket) => `Unshared from ${bucket.name}`}
      getUnsubscribeError={(bucket) => `Unshare from ${bucket.name} failed`}
      getOneShotSuccess={formatOneShotSuccess}
      getOneShotError={(bucket) => `Share to ${bucket.name} failed`}
    />
  );
}
