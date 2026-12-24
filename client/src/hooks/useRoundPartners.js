/**
 * Hook for a Round's quodlibet partners: all-rounds list, resolved `partnerSongs`, `otherSongs` pick
 * list and capped `togglePartner`.
 *
 * A Round's quodlibet partners: the all-rounds list (re-fetched per open song, best-effort),
 * `partnerSongs` (ids resolved to records, missing ones dropped), `otherSongs` (alphabetical pick
 * list) and `togglePartner` (capped at `PARTNERS_MAX`). Use when: `/rounds/:id` — the "Sings with"
 * editor and the stacked-parts view.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getRound, listRounds } from '../services/apiRounds.js';
import { PARTNERS_MAX } from '../lib/roundDraft.js';

/**
 * Round partners — the rounds sung at the same time as the open one (the
 * quodlibet "Sings with" links that feed the stacked-parts view).
 *
 * The all-songs summary list is re-fetched whenever the open song changes: the
 * page stays mounted across `/rounds/:id` navigation, so a once-on-mount fetch
 * would leave partner titles stale after editing a partner and navigating back.
 * Full partner records (scores, lyrics, recorded takes) are loaded lazily via
 * `getRound` only when `stackOpen` is active, degrading gracefully to summary
 * metadata if an individual partner fetch fails.
 *
 * @param {object} args
 * @param {string} args.id The open round's id.
 * @param {object|null} args.song The current draft (read for `partnerRoundIds`).
 * @param {Function} args.setSong The draft setter from `useRoundDraft`.
 * @param {boolean} [args.stackOpen=false] Whether the stacked-parts view is open.
 */
export default function useRoundPartners({ id, song, setSong, stackOpen = false }) {
  const [allSongs, setAllSongs] = useState([]);
  const [fullPartnersState, setFullPartnersState] = useState({ forId: null, byId: {} });

  useEffect(() => {
    let cancelled = false;
    listRounds({ silent: true })
      .then((data) => { if (!cancelled) setAllSongs(data?.rounds || []); })
      .catch(() => { /* the page degrades to no partner resolution */ });
    return () => { cancelled = true; };
  }, [id]);

  // Resolve this song's partner ids to summary records (skip any that no longer exist).
  const partnerSummaries = useMemo(() => {
    const byId = new Map(allSongs.map((s) => [s.id, s]));
    return (song?.partnerRoundIds || []).map((pid) => byId.get(pid)).filter(Boolean);
  }, [allSongs, song?.partnerRoundIds]);

  const partnerIdsKey = useMemo(
    () => partnerSummaries.map((p) => p.id).join('\0'),
    [partnerSummaries],
  );

  // Lazily hydrate full partner records (score, sections, recordings) only when
  // the stack view is open. Discards stale responses on navigation and falls
  // back to the summary card if an individual partner fetch fails.
  useEffect(() => {
    if (!stackOpen || !partnerIdsKey) return undefined;
    let cancelled = false;
    const ids = partnerIdsKey.split('\0');
    Promise.allSettled(
      ids.map((pid) => getRound(pid, { silent: true }).then((data) => [pid, data?.round || null])),
    ).then((results) => {
      if (cancelled) return;
      const loaded = {};
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value[1]) {
          loaded[result.value[0]] = result.value[1];
        }
      }
      setFullPartnersState((prev) => ({
        forId: id,
        byId: prev.forId === id ? { ...prev.byId, ...loaded } : loaded,
      }));
    });
    return () => { cancelled = true; };
  }, [id, stackOpen, partnerIdsKey]);

  const partnerSongs = useMemo(() => {
    if (!stackOpen || fullPartnersState.forId !== id) return partnerSummaries;
    return partnerSummaries.map((summary) => fullPartnersState.byId[summary.id] || summary);
  }, [stackOpen, fullPartnersState, id, partnerSummaries]);

  // Other songs to offer as partners in the editor, alphabetical.
  const otherSongs = useMemo(
    () => allSongs.filter((s) => s.id !== id).sort((a, b) => (a.title || '').localeCompare(b.title || '')),
    [allSongs, id],
  );

  const togglePartner = useCallback((pid) => setSong((prev) => {
    if (!prev) return prev;
    const cur = prev.partnerRoundIds || [];
    if (cur.includes(pid)) return { ...prev, partnerRoundIds: cur.filter((x) => x !== pid) };
    if (cur.length >= PARTNERS_MAX) return prev;
    return { ...prev, partnerRoundIds: [...cur, pid] };
  }), [setSong]);

  return { allSongs, partnerSongs, otherSongs, togglePartner };
}
