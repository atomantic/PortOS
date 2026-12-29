/**
 * Per-entry `own`/`others` annotations with back-compat aliases.
 *
 * Use when: Showing media annotations + ownership.
 */

import { useCallback, useEffect, useRef } from 'react';
import { listMediaAnnotations, setMediaAnnotation, setMediaAnnotationsBulk } from '../services/apiImageVideo.js';
import { MEDIA_ANNOTATION_BULK_MAX } from '../../../server/lib/mediaAnnotationConstraints.js';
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
function enrich(entry) {
  if (!entry || typeof entry !== 'object') return null;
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

function enrichAll(raw) {
  const out = {};
  for (const [key, entry] of Object.entries(raw || {})) {
    const e = enrich(entry);
    if (e) out[key] = e;
  }
  return out;
}

function buildOptimisticEntry(prior, patch, now) {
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
  return enrich({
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
 */
export function useAnnotationMap({ kinds = null } = {}) {
  const { data, refetch, updateData } = useSocketResource(
    async () => enrichAll((await listMediaAnnotations(kinds ? { kinds } : {}))?.annotations),
    { events: ANNOTATION_EVENTS, resourceKey: kinds ? kinds.join(',') : null }
  );
  const inScope = useCallback((key) => !kinds || kinds.some((kind) => key.startsWith(`${kind}:`)), [kinds]);
  const annotations = data || EMPTY_ANNOTATIONS;
  const setAnnotations = useCallback(update => updateData(previous => update(previous || EMPTY_ANNOTATIONS)), [updateData]);
  // Mirror the latest annotations in a ref so toggleStar can read prior state
  // without using setAnnotations as a side-channel. Calling setState with a
  // side effect inside the updater function is unsafe under StrictMode /
  // concurrent rendering (state updaters must be pure).
  const annotationsRef = useRef(annotations);
  useEffect(() => { annotationsRef.current = annotations; }, [annotations]);

  // Mirror server broadcasts so a note/star toggle in one view (or browser tab,
  // or a peer's machine via the sharing pipeline) shows up in every other open
  // consumer. The originator also receives this; the server entry is
  // authoritative and overrides the optimistic merge.
  useSocketEvent('media:annotation:updated', ({ key, entry }) => {
    if (!key || !inScope(key)) return;
    if (data === null) void refetch();
    setAnnotations((prev) => {
      const enriched = enrich(entry);
      // Bail out when the broadcast carries nothing new: an identical entry
      // (the originator re-receives its own write) or a delete of a key we
      // never held. Returning `prev` lets React skip the re-render and the
      // downstream MediaCard churn instead of allocating a fresh map.
      if (enriched) {
        if (sameJsonShape(prev[key], enriched)) return prev;
      } else if (!(key in prev)) {
        return prev;
      }
      const next = { ...prev };
      if (enriched) next[key] = enriched;
      else delete next[key];
      return next;
    });
  });

  useSocketEvent('media:annotations:bulk-updated', ({ entries } = {}) => {
    if (!entries || typeof entries !== 'object') return;
    const pairs = Object.entries(entries).filter(([key]) => key && inScope(key));
    if (pairs.length === 0) return;
    if (data === null) void refetch();
    setAnnotations((prev) => {
      let next = null;
      for (const [key, entry] of pairs) {
        if (!key) continue;
        const enriched = enrich(entry);
        const isEmpty = !enriched || (!enriched.own && enriched.others.length === 0);
        if (isEmpty) {
          if (!(key in prev)) continue;
          if (!next) next = { ...prev };
          delete next[key];
        } else {
          if (sameJsonShape(prev[key], enriched)) continue;
          if (!next) next = { ...prev };
          next[key] = enriched;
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
    const nextEntry = buildOptimisticEntry(prior, patch, new Date().toISOString());
    setAnnotations((prev) => {
      const next = { ...prev };
      if (!nextEntry || (!nextEntry.own && nextEntry.others.length === 0)) delete next[key];
      else next[key] = nextEntry;
      return next;
    });
    let failed = false;
    const res = await setMediaAnnotation(key, patch, { silent: true }).catch((err) => {
      failed = true;
      if (!silent) toast.error(err?.message || 'Failed to save annotation');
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
  }, [setAnnotations]);

  const updateAnnotationsBulk = useCallback(async (keys, patch, { silent = false } = {}) => {
    const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
    if (uniqueKeys.length === 0) {
      return { ok: true, entries: {}, updatedCount: 0, failedCount: 0 };
    }
    const priorByKey = new Map(uniqueKeys.map((key) => [key, annotationsRef.current[key]]));
    const now = new Date().toISOString();
    setAnnotations((prev) => {
      const next = { ...prev };
      for (const key of uniqueKeys) {
        const nextEntry = buildOptimisticEntry(prev[key], patch, now);
        if (!nextEntry || (!nextEntry.own && nextEntry.others.length === 0)) delete next[key];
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
  }, [setAnnotations]);

  return { annotations, loaded: data !== null, annotationsRef, updateAnnotation, updateAnnotationsBulk };
}

export function useMediaAnnotations() {
  const { annotations, annotationsRef, updateAnnotation, updateAnnotationsBulk } = useAnnotationMap();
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
    const priorStarred = !!annotationsRef.current[item.key]?.own?.starred;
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

  return { annotations, toggleStar, updateAnnotation, updateAnnotationsBulk, getCardProps };
}
