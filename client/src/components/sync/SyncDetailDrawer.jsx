/**
 * SyncDetailDrawer — deep-linkable right-side panel showing per-peer sync
 * status for a single record, plus action buttons.
 *
 * Reusable across kinds: 'mediaCollection', 'universe', 'series'.
 *
 * Props:
 *   kind       — record kind ('mediaCollection' | 'universe' | 'series')
 *   recordId   — the record's id (from URL param)
 *   onClose    — called to navigate back (e.g. useNavigate() back to list)
 *
 * Deep-linkability: mounted under kind-specific routes via SyncView.
 * Fetches all its own data so it loads standalone from a direct URL.
 */

import { useEffect, useState, useCallback, useRef } from 'react';
import useMounted from '../../hooks/useMounted';
import { RefreshCw, ArrowUpCircle, Download, CheckCircle2, AlertTriangle, WifiOff, Loader2, Trash2 } from '../icons';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import Drawer from '../Drawer';
import { useSyncIntegrity } from '../../hooks/useSyncIntegrity';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { getMediaCollection, removeMediaCollectionItems } from '../../services/apiImageVideo.js';
import { getUniverse } from '../../services/apiUniverseBuilder.js';
import { getPipelineSeries } from '../../services/apiPipeline.js';
import { syncRecordToPeer, pullRecordFromPeer, pullMissingMetadata } from '../../services/apiPeerSync.js';
import MediaImage from '../MediaImage';
import { formatCount } from '../../utils/formatters.js';
import { pluralize } from '../../lib/textUtils';
import { MEDIA_COLLECTION_BULK_MAX } from '../../../../server/lib/mediaItemKey.js';

// ── Per-kind record fetcher ──────────────────────────────────────────────────
// Returns a promise resolving to { name, ...rest } for use in the drawer header.
// Only mediaCollection additionally exposes an `items` array for the thumbnail grid.
const KIND_FETCHER = {
  mediaCollection: getMediaCollection,
  universe: getUniverse,
  series: getPipelineSeries,
};

// Cap how long the drawer waits on the record fetch before surfacing an error
// state — guarantees the "Loading…" spinner can't hang forever if a request stalls.
const RECORD_LOAD_TIMEOUT_MS = 12000;

// ── Per-status display config ────────────────────────────────────────────────
const STATUS_CONFIG = {
  'in-parity': {
    label: 'In parity',
    className: 'text-port-success',
    Icon: CheckCircle2,
  },
  diverged: {
    label: 'Diverged',
    className: 'text-port-warning',
    Icon: AlertTriangle,
  },
  'assets-missing': {
    label: 'Asset differences',
    className: 'text-port-warning',
    Icon: AlertTriangle,
  },
  'metadata-missing': {
    label: 'Metadata missing',
    className: 'text-port-warning',
    Icon: AlertTriangle,
  },
  'local-only': {
    label: 'Local only',
    className: 'text-port-warning',
    Icon: AlertTriangle,
  },
  'peer-only': {
    label: 'On peer only',
    className: 'text-port-warning',
    Icon: AlertTriangle,
  },
};

const UNAVAILABLE_REASON_LABELS = {
  'peer-unreachable': 'Peer offline or unreachable',
  'peer-too-old': 'Peer needs a PortOS update',
  'fetch-failed': 'Integrity check failed',
  'peer-not-found': 'Peer not found',
};

function StatusPill({ status, reason }) {
  if (status === 'unknown') {
    return <span className="text-gray-400 text-xs">{reason === 'timestamp-tie' ? 'Tied timestamps, content unverified' : 'Sync unknown'}</span>;
  }
  const config = Object.hasOwn(STATUS_CONFIG, status) ? STATUS_CONFIG[status] : null;
  if (!config) return <span className="text-gray-400 text-xs">Sync unknown</span>;
  const { label, className, Icon } = config;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${className}`}>
      <Icon className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
      {label}
    </span>
  );
}

// ── Collection preview (mediaCollection kind) ────────────────────────────────
// Presentational only — the collection state is owned by the drawer (fetched
// once there) and passed down, so the "Pull missing metadata" action can read
// the same already-loaded record without a second fetch.
function CollectionPreview({ collection, loading, error }) {
  if (loading) {
    return (
      <div className="text-sm py-2">
        <BrailleSpinner text="Loading…" />
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex items-center gap-2 text-port-warning text-sm py-2">
        <AlertTriangle className="w-4 h-4" />
        Couldn’t load this collection — try Refresh.
      </div>
    );
  }
  if (!collection) {
    return <p className="text-gray-500 text-sm">Collection not found.</p>;
  }

  const items = collection.items ?? [];
  const imageItems = items.filter((it) => it.kind === 'image').slice(0, 8);

  return (
    <div className="space-y-2">
      <div>
        <h3 className="text-white font-medium text-sm">{collection.name}</h3>
        <p className="text-gray-500 text-xs">{items.length} item{items.length !== 1 ? 's' : ''}</p>
      </div>
      {imageItems.length > 0 && (
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-4">
          {imageItems.map((it) => (
            <MediaImage
              key={`${it.kind}:${it.ref}`}
              src={`/data/images/${it.ref}`}
              alt={it.ref}
              className="w-full aspect-square object-cover rounded"
            />
          ))}
        </div>
      )}
      {imageItems.length === 0 && (
        <p className="text-gray-600 text-xs">No image thumbnails available.</p>
      )}
    </div>
  );
}

// Friendly labels for the `{ pushed:false, reason }` shapes the server's
// forcePushRecord → pushRecordToPeer can return with HTTP 200 (the push was
// accepted as a request but no bytes actually went out). Unmapped reasons
// (e.g. `http-409`) fall back to the raw string.
const PUSH_SKIP_LABELS = {
  'category-disabled': 'this category is not enabled for that peer',
  'peer-disallows-outbound': 'that peer does not accept outbound sync',
  'peer-not-found': 'peer not found',
  'record-not-found': 'record missing locally',
  'peer-schema-behind': 'peer is on an older PortOS version',
  'peer-schema-behind-cooldown': 'peer is on an older PortOS version',
  'local-schema-behind': 'update this PortOS to send the record',
  'local-schema-behind-cooldown': 'update this PortOS to send the record',
  'invalid-subscription': 'subscription is invalid',
  unchanged: 'already up to date',
  network: 'network error reaching the peer',
};

// Friendly labels for the `{ pulled:false, reason }` shapes pullRecordFromPeer
// can return. Unmapped reasons (e.g. `http-500`) fall back to the raw string.
const PULL_SKIP_LABELS = {
  'peer-not-found': 'peer not found',
  'peer-unreachable': 'peer offline or unreachable',
  'not-on-peer': 'record not on that peer (or peer on an older PortOS)',
  'invalid-payload': 'peer returned an unexpected response',
};

const ASSET_AVAILABILITY = {
  neither: 'No verified copy on either machine',
  different: 'Different file contents',
  local: 'Stored only here',
  peer: 'Stored only on this peer',
};

function AssetDifferences({ differences, peerName, collectionId, onRefresh }) {
  // A file no machine holds can't be synced back, so the only fix is dropping
  // the dangling item. The server sends `itemKey` only for those.
  const removableKeys = collectionId
    ? [...new Set((differences ?? []).map((asset) => asset.itemKey).filter(Boolean))].slice(0, MEDIA_COLLECTION_BULK_MAX)
    : [];
  const [removeMissing, removing] = useAsyncAction(async () => {
    const result = await removeMediaCollectionItems(collectionId, removableKeys, { silent: true });
    const n = result?.removed ?? 0;
    toast.success(`Removed ${pluralize(n, 'missing item')} from the collection`);
    onRefresh();
  }, { errorMessage: 'Failed to remove the missing items' });
  if (!differences?.length) return null;
  return (
    <div className="mt-2 space-y-1 text-xs text-gray-400">
      {differences.some(({ availability }) => availability === 'local' || availability === 'peer') && (
        <p>When media is peer-hosted, one stored copy can be enough.</p>
      )}
      {Object.entries(ASSET_AVAILABILITY).map(([availability, label]) => {
        const assets = differences.filter((asset) => asset.availability === availability);
        if (!assets.length) return null;
        return (
          <details key={availability} open={availability === 'neither' || undefined}>
            <summary className="cursor-pointer">{availability === 'peer' ? `Stored only on ${peerName}` : label} ({formatCount(assets.length)})</summary>
            {availability === 'neither' && removableKeys.length > 0 && (
              <button
                type="button"
                onClick={() => removeMissing()}
                disabled={removing}
                className="my-1 flex items-center gap-1 px-2 py-1 rounded text-xs bg-port-error/15 hover:bg-port-error/30 text-port-error disabled:opacity-40"
                title="These files exist on no machine, so sync can't restore them. Remove their entries from this collection."
              >
                {removing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                Remove {formatCount(removableKeys.length)} from collection
              </button>
            )}
            <ul className="max-h-48 overflow-y-auto pl-4">
              {assets.map(({ kind, filename }) => (
                <li key={`${kind}:${filename}`} className="break-all py-0.5">{filename}</li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

// ── Peer row with per-peer sync action ───────────────────────────────────────
function PeerRow({ entry, kind, recordId, onRefresh }) {
  const { peerId, peerName, status, reason, assetDifferences } = entry;
  // Direction-aware actions. local-only → we have it, peer doesn't → PUSH.
  // peer-only → peer has it, we don't → PULL. diverged / assets-missing /
  // metadata-missing are
  // ambiguous (either side could be ahead) → offer BOTH so the fix is always
  // reachable from the machine you're on. (Pre-fix, only push existed, which
  // couldn't resolve a record the LOCAL side was behind on.)
  const timestampUnknown = status === 'unknown' && reason === 'timestamp-tie';
  const canPush = timestampUnknown || ['local-only', 'diverged', 'assets-missing', 'metadata-missing'].includes(status);
  const canPull = timestampUnknown || ['peer-only', 'diverged', 'assets-missing', 'metadata-missing'].includes(status);

  const [syncToPeer, syncing] = useAsyncAction(async () => {
    // The endpoint returns 200 even when nothing was pushed ({ pushed:false,
    // reason }) — toasting success unconditionally would mislead the user.
    const result = await syncRecordToPeer(peerId, kind, recordId, { silent: true });
    if (result?.pushed) {
      toast.success(`Synced to ${peerName}`);
    } else {
      const reason = result?.reason;
      const detail = reason ? ` — ${PUSH_SKIP_LABELS[reason] ?? reason}` : '';
      toast.error(`Nothing synced to ${peerName}${detail}`);
    }
    onRefresh();
  }, { errorMessage: `Failed to sync to ${peerName}` });

  const [pullFromPeer, pulling] = useAsyncAction(async () => {
    const result = await pullRecordFromPeer(peerId, kind, recordId, { silent: true });
    if (result?.pulled) {
      const n = result?.missingAssets ?? 0;
      toast.success(`Pulled from ${peerName}${n > 0 ? ` — fetching ${n} asset${n === 1 ? '' : 's'}` : ''}`);
    } else {
      const detail = result?.reason ? ` — ${PULL_SKIP_LABELS[result.reason] ?? result.reason}` : '';
      toast.error(`Nothing pulled from ${peerName}${detail}`);
    }
    onRefresh();
  }, { errorMessage: `Failed to pull from ${peerName}` });

  return (
    <div className="py-2 border-b border-port-border/60 last:border-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm text-white truncate">{peerName}</p>
          <StatusPill status={status} reason={reason} />
          {timestampUnknown && (
            <p className="text-gray-400 text-xs">Timestamps compare equal at millisecond precision. Contents may differ, and syncing may not replace either copy while the times tie.</p>
          )}
        </div>
        <div className="flex-shrink-0 flex items-center gap-1.5">
          {canPull && (
            <button
              type="button"
              onClick={() => pullFromPeer()}
              disabled={pulling || syncing}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-port-success/15 hover:bg-port-success/30 text-port-success disabled:opacity-40"
              title="Fetch this record + its assets from the peer (fixes when this machine is behind)"
            >
              {pulling ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
              Pull from peer
            </button>
          )}
          {canPush && (
            <button
              type="button"
              onClick={() => syncToPeer()}
              disabled={syncing || pulling}
              className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-port-accent/20 hover:bg-port-accent/40 text-port-accent disabled:opacity-40"
              title="Push this record + its assets to the peer"
            >
              {syncing ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowUpCircle className="w-3 h-3" />}
              Sync to peer
            </button>
          )}
        </div>
      </div>
      <AssetDifferences
        differences={assetDifferences}
        peerName={peerName}
        collectionId={kind === 'mediaCollection' ? recordId : null}
        onRefresh={onRefresh}
      />
    </div>
  );
}

// ── Main drawer ──────────────────────────────────────────────────────────────
export default function SyncDetailDrawer({ kind, recordId, onClose, onRecordNotFound }) {
  const { byPeer, unavailablePeers, noSyncingPeers, integrityUnavailable, loading, error, refresh } = useSyncIntegrity(
    kind, { recordId: kind === 'mediaCollection' ? recordId : undefined },
  );
  const peerEntries = byPeer.get(recordId) ?? [];

  // Record state is owned here (fetched once) so the preview and the
  // "Pull missing metadata" action share the same record — no second fetch
  // and no double-toast (kind fetchers have no {silent} support).
  // For non-mediaCollection kinds we still fetch to show the record name in
  // the header, but skip the thumbnail grid and pull-metadata button.
  const fetcher = KIND_FETCHER[kind] ?? null;
  const [record, setRecord] = useState(null);
  const [recordLoading, setRecordLoading] = useState(!!fetcher);
  // True when the record fetch failed or timed out (distinct from "loaded but
  // empty"). Drives an explicit error state so the drawer can never sit on a
  // permanent "Loading…" spinner if the request hangs.
  const [recordError, setRecordError] = useState(false);

  // Drop async results that resolve after the drawer unmounts (fast route
  // change / close while a fetch is in flight) to avoid setState-on-unmounted
  // warnings.
  const mountedRef = useMounted();
  // Generation counter so only the LATEST in-flight fetch commits state — a
  // rapid recordId change (or switch to empty) bumps this, and an older fetch
  // that resolves afterward fails the equality check and is dropped, instead
  // of overwriting the newer record with a stale name/preview.
  const loadGenRef = useRef(0);
  // Hold the in-flight load timeout so it can be cleared on unmount or on a
  // rapid re-load — not only when the fetch settles. Without this, closing the
  // drawer (or switching records) mid-fetch leaves the 12s timer scheduled.
  const loadTimeoutRef = useRef(null);
  // Last recordId we began loading — lets us clear stale metadata only when
  // SWITCHING records (not on a same-id refresh, which should keep the current
  // record visible while it reloads).
  const lastRecordIdRef = useRef(null);

  const loadRecord = useCallback(() => {
    if (!fetcher) return;
    const gen = ++loadGenRef.current; // invalidates any prior in-flight fetch
    const fresh = () => mountedRef.current && gen === loadGenRef.current;
    if (loadTimeoutRef.current) clearTimeout(loadTimeoutRef.current); // drop a prior timer on rapid re-load
    // Switching to a DIFFERENT record: drop the old record up front so the
    // header/preview never shows the prior record's name while the new one
    // loads — and can't stay stuck on it if the new fetch errors/times out.
    if (recordId !== lastRecordIdRef.current) {
      setRecord(null);
      lastRecordIdRef.current = recordId;
    }
    // An empty recordId (e.g. a param-less route mount) would fetch
    // `/media/collections/` and 404/toast — skip the request, and clear any
    // previously-loaded record so a stale name/preview can't linger.
    if (!recordId) { setRecord(null); setRecordError(false); setRecordLoading(false); return; }
    setRecordError(false);
    setRecordLoading(true);
    // Hard timeout so a hung request can never leave the drawer on a permanent
    // "Loading…" spinner. Bumping the generation also drops a late response.
    // Capture THIS invocation's timer locally: a later loadRecord() overwrites
    // loadTimeoutRef.current, so clearing the ref here would kill the newer
    // request's timeout. Clear only our own timer, and null the ref only while
    // it still points at us (so unmount/rapid-reload cleanup stays correct).
    const timeout = setTimeout(() => {
      if (fresh()) { loadGenRef.current += 1; setRecordError(true); setRecordLoading(false); }
    }, RECORD_LOAD_TIMEOUT_MS);
    loadTimeoutRef.current = timeout;
    fetcher(recordId)
      .then((data) => { if (fresh()) { setRecord(data); setRecordError(false); } })
      .catch((error) => {
        if (!fresh()) return;
        if (error?.status === 404) onRecordNotFound?.();
        setRecord(null);
        setRecordError(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (loadTimeoutRef.current === timeout) loadTimeoutRef.current = null;
        if (fresh()) setRecordLoading(false);
      });
  }, [fetcher, onRecordNotFound, recordId]);

  // Run on mount/recordId change; clear any pending load timer on unmount.
  useEffect(() => {
    loadRecord();
    return () => { if (loadTimeoutRef.current) clearTimeout(loadTimeoutRef.current); };
  }, [loadRecord]);

  // Keep the mediaCollection-specific alias in scope so the pull action below
  // can read it without changing its reference to `collection`.
  const collection = kind === 'mediaCollection' ? record : null;
  const collectionLoading = kind === 'mediaCollection' ? recordLoading : false;
  const collectionError = kind === 'mediaCollection' ? recordError : false;

  // Convenience alias so the header can show `record?.name` regardless of kind.
  const recordName = record?.name ?? null;

  // Read the image filenames from the already-loaded collection state.
  // Only runs for mediaCollection — the button is gated to that kind below.
  const [pullMissing, pulling] = useAsyncAction(async () => {
    if (!collection) { toast.error('Collection not loaded yet'); return; }
    const filenames = (collection.items ?? [])
      .filter((it) => it.kind === 'image')
      .map((it) => it.ref);
    if (filenames.length === 0) { toast('No image files to pull'); return; }
    const result = await pullMissingMetadata(filenames, { silent: true });
    const recovered = result?.recovered ?? 0;
    const attempted = result?.attempted ?? filenames.length;
    // Mirror MediaCollectionDetail's Unsorted "Pull missing prompts": only
    // claim success when something was actually recovered — recovered=0 (or
    // attempted=0) is a neutral "nothing to do", not a win.
    if (recovered > 0) {
      toast.success(`Pulled ${recovered}/${attempted} metadata item${attempted === 1 ? '' : 's'}`);
    } else {
      toast(`No missing metadata found (${attempted} checked)`);
    }
    refresh();
    loadRecord(); // refresh the preview thumbnails post-pull
  }, { errorMessage: 'Failed to pull missing metadata' });

  return (
    // Migrated onto the shared Drawer primitive (backdrop, scroll-lock, Esc,
    // and role="dialog"/aria-modal all come from there). `size="sm"` (520px)
    // adopts the shared width bracket instead of the old hand-rolled 480px, so
    // future drawer UX changes land here too. The record-name subtitle keeps its
    // header slot via the primitive's `subtitle` prop.
    <Drawer
      open
      onClose={onClose}
      title="Sync Details"
      subtitle={recordName ?? (recordLoading ? <BrailleSpinner text="Loading…" /> : null)}
      size="sm"
      bodyClassName="space-y-5"
      closeLabel="Close sync details"
    >
      {/* Collection preview */}
      {kind === 'mediaCollection' && (
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Collection</h3>
          <CollectionPreview collection={collection} loading={collectionLoading} error={collectionError} />
        </section>
      )}

      {/* Per-peer breakdown */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">Peer Status</h3>
          <button
            type="button"
            onClick={() => { refresh(); loadRecord(); }}
            title="Refresh sync status + reload record" aria-label="Refresh sync status + reload record"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-gray-300 rounded"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>

        {loading && (
          <div className="flex items-center gap-2 text-gray-500 text-sm">
            <Loader2 className="w-4 h-4 animate-spin" />
            Checking peers…
          </div>
        )}

        {!loading && error && (
          <p role="status" className="text-port-error text-sm">Failed to load sync status.</p>
        )}

        {/* noSyncingPeers is also true when peers EXIST but this category's
            toggle is off — so the copy must not imply "no peers at all"
            (mirrors the SyncBadge 'not-syncing' tooltip). */}
        {!loading && !error && noSyncingPeers && (
          <div className="flex items-center gap-2 text-gray-500 text-sm">
            <WifiOff className="w-4 h-4" />
            No peers are syncing this category — enable it for a peer to sync this record.
          </div>
        )}

        {/* Eligible peers exist but none returned integrity data (all
            offline / unreachable / on an older PortOS). Distinct from the
            "record not present anywhere" case below — otherwise this would
            read as a misleading "No peer data for this record." */}
        {!loading && !error && !noSyncingPeers && integrityUnavailable && (
          <div className="flex items-center gap-2 text-gray-500 text-sm">
            <WifiOff className="w-4 h-4" />
            Sync status unavailable — every peer was offline, unreachable, or on an older PortOS.
          </div>
        )}

        {!loading && !error && !noSyncingPeers && integrityUnavailable && unavailablePeers?.length > 0 && (
          <div className="mt-2 rounded border border-port-border/70 divide-y divide-port-border/60">
            {unavailablePeers.map((peer) => (
              <div key={peer.peerId} className="flex items-center justify-between gap-3 px-2 py-1.5">
                <span className="min-w-0 truncate text-sm text-white">{peer.peerName}</span>
                <span className="shrink-0 text-xs text-gray-400">
                  {UNAVAILABLE_REASON_LABELS[peer.reason] ?? peer.reason ?? 'Unavailable'}
                </span>
              </div>
            ))}
          </div>
        )}

        {!loading && !error && !noSyncingPeers && !integrityUnavailable && peerEntries.length === 0 && (
          <p className="text-gray-500 text-sm">No peer data for this record.</p>
        )}

        {!loading && !error && peerEntries.length > 0 && (
          <div>
            {peerEntries.map((entry) => (
              <PeerRow
                key={entry.peerId}
                entry={entry}
                kind={kind}
                recordId={recordId}
                onRefresh={() => { refresh(); loadRecord(); }}
              />
            ))}
          </div>
        )}
      </section>

      {/* Actions — only mediaCollection has pull-metadata right now */}
      {kind === 'mediaCollection' && (
        <section>
          <h3 className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Actions</h3>
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => pullMissing()}
              disabled={pulling}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm bg-port-accent/20 hover:bg-port-accent/40 text-port-accent disabled:opacity-40"
            >
              {pulling
                ? <Loader2 className="w-4 h-4 animate-spin" />
                : <Download className="w-4 h-4" />}
              Pull missing metadata
            </button>
          </div>
        </section>
      )}
    </Drawer>
  );
}
