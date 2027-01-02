/**
 * Per-entry `own`/`others` annotations with back-compat aliases.
 *
 * Use when: Showing media annotations + ownership.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { listMediaAnnotations, setMediaAnnotation, setMediaAnnotationsBulk } from '../services/apiImageVideo.js';
import { MEDIA_ANNOTATION_BULK_MAX } from '../../../server/lib/mediaAnnotationConstraints.js';
import { MEDIA_ANNOTATION_KINDS } from '../../../server/lib/mediaItemKey.js';
import { useSocketEvent } from './useSocketEvent';
import { useSocketResource } from './useSocketResource';
import toast from '../components/ui/Toast';
import { sameJsonShape } from '../lib/sameJsonShape';
import { retainMediaHolderKey, useMediaHolders } from './useMediaHolders';
import { retainMediaUsageKey, useMediaUsages } from './useMediaUsages';

function retainCardLookups(key) {
  const releaseHolders = retainMediaHolderKey(key);
  const releaseUsages = retainMediaUsageKey(key);
  return () => {
    releaseHolders?.();
    releaseUsages?.();
  };
}

// Per-entry: `own`/`others` from the server, plus back-compat aliases
// (`starred`/`rating`/`note`/`updatedAt` = local author) and `anyNote` for the
// card-level "has notes" indicator (true when any author has a note).
// When `summary` is true, both compact GET entries and full socket broadcasts
// project into `{ starred, rating, hasNote, anyNote, updatedAt }` without
// retaining note text or peer arrays in gallery state.
export function enrichAnnotation(entry, { summary = false } = {}) {
  if (!entry || typeof entry !== 'object') return null;
  if (summary) {
    if ('own' in entry || 'others' in entry) {
      const own = entry.own || null;
      const others = Array.isArray(entry.others) ? entry.others : [];
      if (!own && others.length === 0) return null;
      const hasNote = !!(own?.note) || others.some((o) => o.note);
      return {
        starred: !!own?.starred,
        rating: own?.rating ?? null,
        hasNote,
        anyNote: hasNote,
        updatedAt: own?.updatedAt ?? null,
      };
    }
    const hasNote = Boolean(entry.hasNote ?? entry.anyNote);
    return {
      starred: Boolean(entry.starred),
      rating: entry.rating ?? null,
      hasNote,
      anyNote: hasNote,
      updatedAt: entry.updatedAt ?? null,
    };
  }
  const own = entry.own || null;
  const others = Array.isArray(entry.others) ? entry.others : [];
  return {
    own,
    others,
    starred: !!own?.starred,
    rating: own?.rating ?? null,
    note: own?.note ?? '',
    updatedAt: own?.updatedAt ?? null,
    anyStarred: !!own?.starred || others.some((o) => o.starred),
    anyNote: !!(own?.note) || others.some((o) => o.note),
  };
}

function enrichAll(raw, options) {
  const out = {};
  for (const [key, entry] of Object.entries(raw || {})) {
    const e = enrichAnnotation(entry, options);
    if (e) out[key] = e;
  }
  return out;
}

function isEmptyEntry(enriched, summary) {
  if (!enriched) return true;
  if (summary) return false;
  return !enriched.own && enriched.others.length === 0;
}

function sameFilterFields(a, b) {
  return Boolean(a?.starred) === Boolean(b?.starred) && (a?.rating ?? null) === (b?.rating ?? null);
}

function hasFilterChange(prev, next) {
  if (prev === next) return false;
  const a = prev || EMPTY_ANNOTATIONS;
  const b = next || EMPTY_ANNOTATIONS;
  for (const [key, entry] of Object.entries(b)) {
    if (!sameFilterFields(a[key], entry)) return true;
  }
  for (const [key, entry] of Object.entries(a)) {
    if (!(key in b) && !sameFilterFields(entry, null)) return true;
  }
  return false;
}

function buildOptimisticEntry(prior, patch, now, { summary = false } = {}) {
  if (summary) {
    const starred = 'starred' in patch ? patch.starred : Boolean(prior?.starred);
    const rating = 'rating' in patch ? patch.rating : (prior?.rating ?? null);
    const hasNote = 'note' in patch ? Boolean(patch.note) : Boolean(prior?.hasNote ?? prior?.anyNote);
    if (!starred && !rating && !hasNote) return null;
    return {
      starred,
      rating,
      hasNote,
      anyNote: hasNote,
      updatedAt: now,
    };
  }
  const priorOwn = prior?.own ?? null;
  const mergedOwn = {
    authorName: priorOwn?.authorName ?? '',
    starred: 'starred' in patch ? patch.starred : (priorOwn?.starred ?? false),
    note: 'note' in patch ? patch.note : (priorOwn?.note ?? ''),
    rating: 'rating' in patch ? patch.rating : (priorOwn?.rating ?? null),
    updatedAt: now,
  };
  const others = prior?.others ?? [];
  const ownEmpty = !mergedOwn.starred && !mergedOwn.note && !mergedOwn.rating;
  return enrichAnnotation({
    own: ownEmpty ? null : mergedOwn,
    others,
  });
}

const ANNOTATION_EVENTS = [];
const EMPTY_ANNOTATIONS = {};

/**
 * The annotation map and its writers, without the gallery-only holders and usages.
 * `kinds` (a stable, module-level array) narrows the read and the live updates to
 * those annotation kinds, e.g. the tracks and takes a music view rates.
 * `summary` projects fetched and broadcast entries into compact card fields
 * (`starred`, `rating`, `hasNote`, `updatedAt`) without note bodies or peer arrays.
 */
export function useAnnotationMap({ kinds = null, summary = false } = {}) {
  const fetchedMapsRef = useRef(new WeakSet());
  const { data, refetch, updateData } = useSocketResource(
    async () => {
      const fetched = enrichAll(
        (await listMediaAnnotations({
          ...(kinds ? { kinds } : {}),
          ...(summary ? { summary: true } : {}),
        }))?.annotations,
        { summary },
      );
      fetchedMapsRef.current.add(fetched);
      return fetched;
    },
    {
      events: ANNOTATION_EVENTS,
      resourceKey: `${kinds ? kinds.join(',') : '*'}:${summary ? 'summary' : 'full'}`,
    }
  );
  const inScope = useCallback((key) => !kinds || kinds.some((kind) => key.startsWith(`${kind}:`)), [kinds]);
  const annotations = data || EMPTY_ANNOTATIONS;
  const [filterRevision, setFilterRevision] = useState(0);
  const setAnnotations = useCallback(update => updateData(previous => update(previous || EMPTY_ANNOTATIONS)), [updateData]);
  // Mirror the latest annotations in a ref so toggleStar can read prior state
  // without using setAnnotations as a side-channel. Calling setState with a
  // side effect inside the updater function is unsafe under StrictMode /
  // concurrent rendering (state updaters must be pure).
  // Also advance filterRevision once when a committed initial/reconciliation
  // read (mount, socket reconnect, visibility return) changes filter membership
  // (including deletions), without scanning on unrelated renders or local writes.
  const annotationsRef = useRef(annotations);
  useEffect(() => {
    const prev = annotationsRef.current;
    annotationsRef.current = annotations;
    if (data && fetchedMapsRef.current.has(data)) {
      fetchedMapsRef.current.delete(data);
      if (hasFilterChange(prev, data)) {
        setFilterRevision((n) => n + 1);
      }
    }
  }, [annotations, data]);

  // Mirror server broadcasts so a note/star toggle in one view (or browser tab,
  // or a peer's machine via the sharing pipeline) shows up in every other open
  // consumer. The originator also receives this; the server entry is
  // authoritative and overrides the optimistic merge.
  useSocketEvent('media:annotation:updated', ({ key, entry }) => {
    if (!key || !inScope(key)) return;
    if (data === null) void refetch();
    const enriched = enrichAnnotation(entry, { summary });
    const nextEntry = isEmptyEntry(enriched, summary) ? null : enriched;
    if (!sameFilterFields(annotationsRef.current[key], nextEntry)) {
      setFilterRevision((n) => n + 1);
    }
    setAnnotations((prev) => {
      // Bail out when the broadcast carries nothing new: an identical entry
      // (the originator re-receives its own write) or a delete of a key we
      // never held. Returning `prev` lets React skip the re-render and the
      // downstream MediaCard churn instead of allocating a fresh map.
      if (nextEntry) {
        if (sameJsonShape(prev[key], nextEntry)) return prev;
      } else if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      if (nextEntry) next[key] = nextEntry;
      else delete next[key];
      return next;
    });
  });

  useSocketEvent('media:annotations:bulk-updated', ({ entries } = {}) => {
    if (!entries || typeof entries !== 'object') return;
    const pairs = Object.entries(entries).filter(([key]) => key && inScope(key));
    if (pairs.length === 0) return;
    if (data === null) void refetch();
    const projected = pairs.map(([key, entry]) => {
      const enriched = enrichAnnotation(entry, { summary });
      return [key, isEmptyEntry(enriched, summary) ? null : enriched];
    });
    if (projected.some(([key, nextEntry]) => !sameFilterFields(annotationsRef.current[key], nextEntry))) {
      setFilterRevision((n) => n + 1);
    }
    setAnnotations((prev) => {
      let next = null;
      for (const [key, nextEntry] of projected) {
        if (!key) continue;
        if (!nextEntry) {
          if (!(key in prev)) continue;
          if (!next) next = { ...prev };
          delete next[key];
        } else {
          if (sameJsonShape(prev[key], nextEntry)) continue;
          if (!next) next = { ...prev };
          next[key] = nextEntry;
        }
      }
      return next || prev;
    });
  });

  const updateAnnotation = useCallback(async (key, patch, { silent = false } = {}) => {
    // Snapshot prior state synchronously from the ref — state updaters in
    // React 18 concurrent mode can be deferred or retried, so mutating an
    // outer `let prior` from inside `setAnnotations((prev) => { ... })` is
    // unsafe and would leave the revert path with the wrong (or undefined)
    // snapshot. The ref always reflects the latest committed state.
    const prior = annotationsRef.current[key];
    const nextEntry = buildOptimisticEntry(prior, patch, new Date().toISOString(), { summary });
    const filterChanged = inScope(key) && !sameFilterFields(prior, nextEntry);
    if (filterChanged) setFilterRevision((n) => n + 1);
    setAnnotations((prev) => {
      const next = { ...prev };
      if (isEmptyEntry(nextEntry, summary)) delete next[key];
      else next[key] = nextEntry;
      return next;
    });
    let failed = false;
    const res = await setMediaAnnotation(key, patch, { silent: true }).catch((err) => {
      failed = true;
      if (!silent) toast.error(err?.message || 'Failed to save annotation');
      if (filterChanged) setFilterRevision((n) => n + 1);
      setAnnotations((prev) => {
        const reverted = { ...prev };
        if (prior) reverted[key] = prior;
        else delete reverted[key];
        return reverted;
      });
      return null;
    });
    // `entry` is legitimately `null` on a real success too (the server clears
    // the entry entirely once both `starred` and `note` are empty) — `ok` is
    // the only reliable success signal, entry alone can't disambiguate.
    return { ok: !failed, entry: res?.entry ?? null };
  }, [setAnnotations, inScope, summary]);

  const updateAnnotationsBulk = useCallback(async (keys, patch, { silent = false } = {}) => {
    const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
    if (uniqueKeys.length === 0) {
      return { ok: true, entries: {}, updatedCount: 0, failedCount: 0 };
    }
    const priorByKey = new Map(uniqueKeys.map((key) => [key, annotationsRef.current[key]]));
    const now = new Date().toISOString();
    const filterChangedKeys = new Set();
    for (const key of uniqueKeys) {
      const prior = priorByKey.get(key);
      const nextEntry = buildOptimisticEntry(prior, patch, now, { summary });
      if (inScope(key) && !sameFilterFields(prior, nextEntry)) filterChangedKeys.add(key);
    }
    if (filterChangedKeys.size > 0) setFilterRevision((n) => n + 1);
    setAnnotations((prev) => {
      const next = { ...prev };
      for (const key of uniqueKeys) {
        const nextEntry = buildOptimisticEntry(prev[key], patch, now, { summary });
        if (isEmptyEntry(nextEntry, summary)) delete next[key];
        else next[key] = nextEntry;
      }
      return next;
    });

    const entries = {};
    const failedKeys = [];
    let updatedCount = 0;
    let firstError = null;
    for (let i = 0; i < uniqueKeys.length; i += MEDIA_ANNOTATION_BULK_MAX) {
      const chunk = uniqueKeys.slice(i, i + MEDIA_ANNOTATION_BULK_MAX);
      const res = await setMediaAnnotationsBulk(chunk, patch, { silent: true }).catch((err) => {
        if (!firstError) firstError = err?.message || 'Failed to save annotations';
        return null;
      });
      if (res) {
        Object.assign(entries, res.entries || {});
        updatedCount += chunk.length;
      } else {
        failedKeys.push(...chunk);
      }
    }

    if (failedKeys.length > 0) {
      if (!silent) toast.error(firstError || 'Failed to save annotations');
      if (failedKeys.some((key) => filterChangedKeys.has(key))) setFilterRevision((n) => n + 1);
      setAnnotations((prev) => {
        const reverted = { ...prev };
        for (const key of failedKeys) {
          const prior = priorByKey.get(key);
          if (prior) reverted[key] = prior;
          else delete reverted[key];
        }
        return reverted;
      });
    }

    return {
      ok: failedKeys.length === 0,
      entries,
      updatedCount,
      failedCount: failedKeys.length,
    };
  }, [setAnnotations, inScope, summary]);

  return { annotations, loaded: data !== null, filterRevision, annotationsRef, updateAnnotation, updateAnnotationsBulk };
}

export function useMediaAnnotations({ kinds = MEDIA_ANNOTATION_KINDS } = {}) {
  const { annotations, filterRevision, annotationsRef, updateAnnotation, updateAnnotationsBulk } = useAnnotationMap({ kinds, summary: true });
  const holders = useMediaHolders();
  const usages = useMediaUsages();

  // Reads prior starred state from the ref so the callback's identity stays
  // stable across annotations updates (otherwise every MediaCard receives a
  // new `onToggleStar` prop after each star flip). The ref pattern replaces
  // the previous setAnnotations-as-side-channel, which violated React's
  // "state updaters must be pure" contract under StrictMode / concurrent
  // rendering.
  const toggleStar = useCallback((item) => {
    if (!item?.key) return;
    const priorStarred = !!annotationsRef.current[item.key]?.starred;
    updateAnnotation(item.key, { starred: !priorStarred });
  }, [updateAnnotation, annotationsRef]);

  // Shortcut for the `{ starred, rating, hasNote, onToggleStar }` props that every
  // <MediaCard> consumer reads from this hook. Callers spread it onto the card
  // and can still override individual fields (e.g. clear onToggleStar in
  // select/stitch modes by passing `onToggleStar={undefined}` after the spread).
  // `hosts` is the card's holders entry (useMediaHolders) when another machine
  // holds the file too, so the card can show where it lives and offer Make primary.
  // `usages` lists the records using the file (useMediaUsages).
  const getCardProps = useCallback((key) => {
    return {
      retainLookups: retainCardLookups,
      starred: !!annotations[key]?.starred,
      rating: annotations[key]?.rating ?? null,
      hasNote: !!annotations[key]?.anyNote,
      onToggleStar: toggleStar,
      hosts: holders[key] ?? null,
      usages: usages[key] ?? null,
    };
  }, [annotations, toggleStar, holders, usages]);

  return { annotations, filterRevision, toggleStar, updateAnnotation, updateAnnotationsBulk, getCardProps };
}
