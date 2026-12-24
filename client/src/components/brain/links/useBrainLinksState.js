import { useCallback, useEffect, useState } from 'react';
import {
  cloneBrainLink,
  createBrainLink,
  deleteBrainLink,
  getBrainBuckets,
  getBrainLink,
  getBrainLinks,
  openBrainLinkFolder,
  pullBrainLink,
  reorderBrainBuckets,
  reorderBrainLinks,
  scanBrainLink,
  updateBrainLink,
} from '../../../services/apiBrain.js';
import toast from '../../ui/Toast';
import { sameJsonShape } from '../../../lib/sameJsonShape';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { reorderLinksInBucket } from './bucketReorder';
import { normalizeUrl as normalizeUrlShared } from '../../../lib/urlNormalize';

/**
 * True once a link has a malware-scan report that can actually be opened. A
 * capture-time scan is stamped `queued` before the agent runs, and a scan whose
 * agent never wrote a report file finalizes as `failed` — both carry a reportId
 * with no file behind it, so the "Scan Reports" filter must not offer either
 * (the report route would 404). Legacy records carry no `status` at all and are
 * treated as readable.
 */
export const hasScanReport = (link) => {
  if (!link.malwareScan?.reportId) return false;
  const { status } = link.malwareScan;
  return status === undefined || status === 'completed';
};

/** Normalize a user-entered URL the way the quick-add form does. */
export function normalizeUrl(raw) {
  return normalizeUrlShared(raw, { allowGit: true, requireDot: true });
}

const LINK_EVENTS = ['brain:links:changed'];

// The fields the background clone and its post-clone intake write. An event read
// that is not newer than the record it already has merges ONLY these, so a response
// that was already in flight when the user renamed a link or dragged its chip cannot
// revert that edit with a pre-edit snapshot of the whole record. All five are
// server-owned; nothing in this tab edits them locally.
const CLONE_PROGRESS_FIELDS = ['cloneStatus', 'cloneError', 'localPath', 'malwareScan', 'repoStudy'];

// `malwareScan` / `repoStudy` arrive as fresh objects on every event read, so they
// need a value comparison — otherwise every event would look like a change and
// re-render the whole list. A false "changed" costs one render; there is no
// false "same" for equal content the server serializes consistently.
const sameFieldValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/** The clone-progress fields that actually moved, or null when none did. */
function cloneProgressPatch(fresh, current) {
  const patch = {};
  for (const field of CLONE_PROGRESS_FIELDS) {
    if (!sameFieldValue(fresh[field], current[field])) patch[field] = fresh[field];
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

export default function useBrainLinksState({ onRefresh } = {}) {
  const [links, setLinks] = useState([]);
  const [buckets, setBuckets] = useState([]);
  const [loading, setLoading] = useState(true);
  // A local action-refresh read (revert after a failed optimistic update) failed.
  const [actionReadFailed, setActionReadFailed] = useState(false);
  const [filter, setFilter] = useState('all'); // all, repo, scanned, other, ungrouped
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({});
  // The form as it was opened. Only what differs from it is saved.
  const [openedForm, setOpenedForm] = useState({});
  const [confirmingDeleteId, setConfirmingDeleteId] = useState(null);
  const [scanningId, setScanningId] = useState(null);
  // The one repo whose "Update & study" form is open, if any.
  const [studyingId, setStudyingId] = useState(null);

  // Fetch the full link set; filtering, search, and bucket membership are all
  // computed client-side, so we need every link in one round-trip — the prior
  // `limit: 100` silently truncated power-user collections (>100 links lost
  // from list views, search, and bucket boards). The server schema caps at
  // 5000, which is ample headroom for a single-user bookmark collection.
  const fetchLinks = useCallback(async () => {
    // On failure keep the last good snapshot and flag the collection as
    // unavailable rather than substituting an empty (and authoritative-looking) list.
    const data = await getBrainLinks({ limit: 5000, silent: true }).catch(() => null);
    if (data) {
      setLinks(data.links || []);
      setActionReadFailed(false);
    } else {
      setActionReadFailed(true);
    }
    setLoading(false);
  }, []);

  const readChanges = useCallback(async ({ reconcile, events }) => {
    if (reconcile) {
      const [data, bucketData] = await Promise.all([
        getBrainLinks({ limit: 5000, silent: true }),
        getBrainBuckets({ silent: true }),
      ]);
      return { links: data.links || [], buckets: bucketData.buckets || [] };
    }
    const ids = [...new Set(events.map(({ payload }) => payload.id))];
    const updates = await Promise.all(ids.map((id) => getBrainLink(id, { silent: true })
      .then((fresh) => ({ id, fresh }))
      .catch((error) => {
        if (error?.status === 404) return { id, gone: true };
        return { id }; // Keep this record on transient failure; other updates still land.
      })));
    return { updates };
  }, []);

  const { data: changes, loading: reading, error: readError, refetch } = useSocketResource(readChanges, {
    events: LINK_EVENTS,
    matchesEvent: (payload) => typeof payload?.id === 'string',
    compare: sameJsonShape,
  });

  useEffect(() => {
    if (!reading) setLoading(false);
    if (!changes) return;
    if (changes.links) {
      setLinks(changes.links);
      setBuckets(changes.buckets);
      return;
    }
    // A newer record was saved elsewhere (another tab, another machine): take all of
    // it, or the next edit here starts from old text. From any other read, merge only
    // the progress fields, so a late one cannot undo a local rename or bucket drag.
    setLinks((prev) => {
      const byId = new Map(changes.updates.map((update) => [update.id, update]));
      let changed = false;
      const next = [];
      for (const link of prev) {
        const result = byId.get(link.id);
        byId.delete(link.id);
        if (result?.gone) { changed = true; continue; }
        if (result?.fresh && Date.parse(result.fresh.updatedAt) > Date.parse(link.updatedAt)) {
          changed = true;
          next.push(result.fresh);
          continue;
        }
        const patch = result?.fresh ? cloneProgressPatch(result.fresh, link) : null;
        if (!patch) { next.push(link); continue; }
        changed = true;
        next.push({ ...link, ...patch });
      }
      for (const result of byId.values()) {
        if (result.fresh) { next.push(result.fresh); changed = true; }
      }
      return changed ? next : prev;
    });
  }, [changes, reading]);

  const unavailable = Boolean(readError) || actionReadFailed;
  const retryRead = useCallback(() => {
    if (actionReadFailed) fetchLinks();
    refetch();
  }, [actionReadFailed, fetchLinks, refetch]);

  // Client-side filter (type / bucket membership) then keyword search.
  const matchesFilter = (link) => {
    if (filter === 'repo') return link.isRepo;
    if (filter === 'scanned') return hasScanReport(link);
    if (filter === 'other') return !link.isRepo;
    if (filter === 'ungrouped') return !link.bucketId;
    return true;
  };
  const filteredLinks = links.filter(matchesFilter);

  const query = search.trim().toLowerCase();
  const visibleLinks = query
    ? filteredLinks.filter((link) => {
        const haystack = [
          link.title,
          link.url,
          link.note,
          link.description,
          ...(link.tags || []),
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(query);
      })
    : filteredLinks;

  const handleLinkCreated = useCallback((result) => {
    setLinks((prev) => (prev.some((link) => link.id === result.id) ? prev : [result, ...prev]));
    onRefresh?.();
  }, [onRefresh]);

  // Next bucketOrder for a target bucket (append to the end).
  const nextBucketOrder = useCallback((bucketId) => links
    .filter((l) => l.bucketId === bucketId)
    .reduce((max, l) => Math.max(max, l.bucketOrder ?? 0), -1) + 1, [links]);

  // Assign (or, with bucketId === null, unassign) a link to a bucket.
  const handleAssignLink = useCallback(async (link, bucketId) => {
    const patch = bucketId
      ? { bucketId, bucketOrder: nextBucketOrder(bucketId) }
      : { bucketId: null };
    // Optimistic update so chips move instantly.
    setLinks((prev) => prev.map((l) => (l.id === link.id ? { ...l, ...patch } : l)));
    const updated = await updateBrainLink(link.id, patch, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to update link');
      return null;
    });
    if (updated) {
      setLinks((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));
    } else {
      fetchLinks(); // revert optimistic change on failure
    }
  }, [fetchLinks, nextBucketOrder]);

  // Reposition a chip within (or into) a bucket at a specific index — the
  // intra-bucket reorder the bucket board's "append on assign" path can't do.
  // Renumbers the destination bucket densely and persists the whole batch in
  // one atomic call: N concurrent single-link PUTs would race the shared links
  // store and silently lose-update some chips' bucketOrder.
  const handleMoveLinkToIndex = useCallback(async (link, bucketId, targetIndex) => {
    const { renumbered, changed } = reorderLinksInBucket(links, link, bucketId, targetIndex);
    if (changed.length === 0) return;
    // Optimistic reorder so the chips settle instantly.
    const byId = new Map(renumbered.map((r) => [r.id, r]));
    setLinks((prev) => prev.map((l) => {
      const r = byId.get(l.id);
      return r ? { ...l, bucketId: r.bucketId, bucketOrder: r.bucketOrder } : l;
    }));
    const ok = await reorderBrainLinks(changed).catch(() => null);
    if (!ok) {
      fetchLinks(); // revert optimistic change on failure
    }
  }, [fetchLinks, links]);

  // Quick-add a URL directly into a bucket. Returns true on success.
  const handleAddLinkToBucket = useCallback(async (rawUrl, bucketId) => {
    const url = normalizeUrl(rawUrl);
    if (!url) {
      toast.error('Please enter a valid URL');
      return false;
    }
    const result = await createBrainLink({ url, bucketId, bucketOrder: nextBucketOrder(bucketId) }, { silent: true }).catch((err) => {
      if (err.message?.includes('already exists')) {
        toast.error('This URL is already saved');
      } else {
        toast.error(err.message || 'Failed to add link');
      }
      return null;
    });
    if (result) {
      setLinks((prev) => [result, ...prev]);
      onRefresh?.();
      return true;
    }
    return false;
  }, [nextBucketOrder, onRefresh]);

  const handleEdit = useCallback((link) => {
    setEditingId(link.id);
    const form = {
      url: link.url,
      title: link.title,
      description: link.description || '',
      note: link.note || '',
      linkType: link.linkType,
      tags: link.tags?.join(', ') || '',
    };
    setEditForm(form);
    setOpenedForm(form);
  }, []);

  const handleSaveEdit = useCallback(async (linkId) => {
    const url = editForm.url?.trim();
    if (!url) {
      toast.error('URL cannot be empty');
      return;
    }

    // The other fields show the link as it was opened, which can be old by now.
    const updates = Object.fromEntries(Object.entries({
      ...editForm,
      url,
      tags: editForm.tags.split(',').map((t) => t.trim()).filter(Boolean),
    }).filter(([key]) => editForm[key] !== openedForm[key]));

    const result = await updateBrainLink(linkId, updates, { silent: true }).catch((err) => {
      if (err.message?.includes('already exists')) {
        toast.error('Another link already uses this URL');
      } else {
        toast.error(err.message || 'Failed to update');
      }
      return null;
    });

    if (result) {
      toast.success('Link updated');
      setEditingId(null);
      setEditForm({});
      setLinks((prev) => prev.map((link) => (link.id === result.id ? result : link)));
    }
  }, [editForm, openedForm]);

  const handleCancelEdit = useCallback(() => {
    setEditingId(null);
    setEditForm({});
  }, []);

  const handleDelete = useCallback(async (linkId) => {
    const result = await deleteBrainLink(linkId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to delete');
      return null;
    });
    if (!result) return;

    toast.success('Link deleted');
    setConfirmingDeleteId(null);
    setLinks((prev) => prev.filter((link) => link.id !== linkId));
    onRefresh?.();
  }, [onRefresh]);

  const handleClone = useCallback(async (linkId) => {
    const result = await cloneBrainLink(linkId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to start clone');
      return null;
    });

    if (result) {
      toast.success('Clone started');
      // The persisted clone transition arrives through brain:links:changed.
    }
  }, []);

  const handlePull = useCallback(async (linkId) => {
    const result = await pullBrainLink(linkId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to pull');
      return null;
    });

    if (result) {
      toast.success('Pulled latest changes');
    }
  }, []);

  const handleOpenFolder = useCallback(async (linkId) => {
    await openBrainLinkFolder(linkId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to open folder');
    });
  }, []);

  const handleScan = useCallback(async (linkId) => {
    setScanningId(linkId);
    const result = await scanBrainLink(linkId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to start scan');
      return null;
    });
    setScanningId(null);

    if (result) {
      toast.success('Malware scan queued — track progress in Chief of Staff → Tasks');
    }
  }, []);

  const handleReorderBuckets = useCallback((draggedId, targetId) => {
    if (!draggedId || draggedId === targetId) return;
    setBuckets((prev) => {
      const ids = prev.map((b) => b.id);
      const from = ids.indexOf(draggedId);
      const to = ids.indexOf(targetId);
      if (from === -1 || to === -1) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      reorderBrainBuckets(next.map((b) => b.id), { silent: true }).catch((err) => {
        toast.error(err.message || 'Failed to reorder buckets');
      });
      return next;
    });
  }, []);

  const handleBucketDeleted = useCallback((bucketId) => {
    setLinks((prev) => prev.map((l) => (l.bucketId === bucketId ? { ...l, bucketId: null } : l)));
  }, []);

  const handleRepoStudyQueued = useCallback((updated) => {
    if (updated) {
      setLinks((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));
    }
  }, []);

  return {
    links,
    buckets,
    setBuckets,
    loading,
    unavailable,
    retryRead,
    filter,
    setFilter,
    search,
    setSearch,
    query,
    visibleLinks,
    editingId,
    editForm,
    setEditForm,
    confirmingDeleteId,
    setConfirmingDeleteId,
    scanningId,
    studyingId,
    setStudyingId,
    handleLinkCreated,
    handleAssignLink,
    handleMoveLinkToIndex,
    handleAddLinkToBucket,
    handleEdit,
    handleSaveEdit,
    handleCancelEdit,
    handleDelete,
    handleClone,
    handlePull,
    handleOpenFolder,
    handleScan,
    handleReorderBuckets,
    handleBucketDeleted,
    handleRepoStudyQueued,
  };
}
