/**
 * Hook for a Round's quodlibet partners: all-rounds list, resolved `partnerSongs`, `otherSongs` pick
 * list and capped `togglePartner`.
 *
 * A Round's quodlibet partners: the all-rounds list (re-fetched per open song, best-effort),
 * `partnerSongs` (ids resolved to records, missing ones dropped), `otherSongs` (alphabetical pick
 * list) and `togglePartner` (capped at `PARTNERS_MAX`). Use when: `/rounds/:id` — the "Sings with"
 * editor and the stacked-parts view.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getRound, listRounds } from '../services/apiRounds.js';
import { PARTNERS_MAX } from '../lib/roundDraft.js';

const EMPTY_FULL_PARTNERS = Object.freeze({
  forId: null,
  partnerIdsKey: '',
  gen: 0,
  byId: new Map(),
});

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
  const [fullPartnersState, setFullPartnersState] = useState(EMPTY_FULL_PARTNERS);
  const loadGenRef = useRef(0);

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
  // the stack view is open. Keyed by round id + partner set + load generation so
  // closing/reopening or a failed refresh clears prior full records and falls
  // back to summary metadata instead of serving stale scores/takes.
  useEffect(() => {
    const gen = (loadGenRef.current += 1);
    if (!stackOpen || !partnerIdsKey) {
      setFullPartnersState((prev) => (prev.forId === null ? prev : EMPTY_FULL_PARTNERS));
      return undefined;
    }
    let cancelled = false;
    setFullPartnersState({ forId: id, partnerIdsKey, gen, byId: new Map() });
    const ids = partnerIdsKey.split('\0');
    Promise.allSettled(
      ids.map((pid) => getRound(pid, { silent: true }).then((data) => [pid, data?.round || null])),
    ).then((results) => {
      if (cancelled || loadGenRef.current !== gen) return;
      const loaded = new Map();
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value[1]) {
          loaded.set(result.value[0], result.value[1]);
        }
      }
      setFullPartnersState({ forId: id, partnerIdsKey, gen, byId: loaded });
    });
    return () => { cancelled = true; };
  }, [id, stackOpen, partnerIdsKey]);

  const partnerSongs = useMemo(() => {
    if (
      !stackOpen
      || fullPartnersState.forId !== id
      || fullPartnersState.partnerIdsKey !== partnerIdsKey
    ) {
      return partnerSummaries;
    }
    return partnerSummaries.map((summary) => fullPartnersState.byId.get(summary.id) || summary);
  }, [stackOpen, fullPartnersState, id, partnerIdsKey, partnerSummaries]);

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
