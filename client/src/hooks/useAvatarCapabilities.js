/**
 * Hook loading verified animated avatar records plus state-to-clip resolvers (`resolveStateClip`,
 * `resolvePlaybackClip`, `coverageSummary`) for avatar selectors.
 *
 * Verified animated records for the avatar selectors (`GET /avatar/rigged`) plus the honest state→clip
 * resolvers (`resolveStateClip`, `resolvePlaybackClip`, `coverageSummary`): an uncovered CoS state
 * falls back to a clip the character actually has, never a pretended one. Use when: Any surface
 * offering or playing a rigged-record avatar (CoS avatar selector, CoS playback).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from './useMounted';
import { getRiggedAvatars } from '../services/apiRigging.js';

// Avatar capabilities for rigged + animated records (#5894). A retargeted character carries only the clips its ONE retarget produced while every CoS state wants its own motion; the server reports per-state coverage
// (`GET /avatar/rigged`, `server/services/rigging/clipCapabilities.js`) and these resolvers turn it into a playable clip WITHOUT pretending an uncovered state is covered (falling back to a clip the character has).

/** `?variant=` namespace prefix for record-backed avatar styles. */
export const RIGGED_AVATAR_PREFIX = 'rigged-';

/** Whether an avatar-style value selects a rigged record vs a built-in style. */
export const isRiggedAvatarStyle = (style) => typeof style === 'string' && style.startsWith(RIGGED_AVATAR_PREFIX);

/** The selector entry for a style value, or null when it is not offered. */
export const riggedRecordForStyle = (records, style) => (
  isRiggedAvatarStyle(style) && Array.isArray(records)
    ? records.find((record) => record?.variant === style) || null
    : null
);

/**
 * The clip a CoS state maps to under a server coverage report: the covered
 * clip when the state is covered, else the first available clip
 * (deterministic — same record, same answer), else null when the character
 * carries no clip at all. Never invents coverage.
 * @param {object|null} coverage The `coverage` half of a `/avatar/rigged` entry.
 * @param {string} state A CoS agent state.
 * @returns {string|null}
 */
export function resolveStateClip(coverage, state) {
  const stateClip = coverage?.coverageByState?.[state]?.clip;
  if (typeof stateClip === 'string' && stateClip) return stateClip;
  const available = Array.isArray(coverage?.availableClips) ? coverage.availableClips : [];
  return available.find((clip) => typeof clip === 'string' && clip) || null;
}

/**
 * The clip to actually PLAY from a loaded GLB's roster. The coverage answer
 * wins when the GLB still carries that clip (the record may have been
 * re-retargeted since the selector read it, so presence is re-checked —
 * never trusted blindly); then the caller's ordered fallbacks; then the
 * roster's first clip, so an uncovered state degrades to real motion instead
 * of a frozen frame. Null when the GLB carries nothing playable.
 * @param {string[]} names Clip names on the loaded GLB.
 * @param {{state?: string|null, coverage?: object|null, fallbacks?: string[]}} opts
 * @returns {string|null}
 */
export function resolvePlaybackClip(names, { state = null, coverage = null, fallbacks = [] } = {}) {
  const roster = Array.isArray(names) ? names.filter((name) => typeof name === 'string' && name) : [];
  const candidates = [
    ...(state && coverage ? [resolveStateClip(coverage, state)] : []),
    ...(Array.isArray(fallbacks) ? fallbacks : []),
  ];
  return candidates.find((clip) => clip && roster.includes(clip)) || roster[0] || null;
}

/**
 * One-line honest summary of a coverage report for selector copy.
 * @param {object|null} coverage
 * @returns {string}
 */
export function coverageSummary(coverage) {
  const states = coverage?.coverageByState ? Object.keys(coverage.coverageByState) : [];
  const covered = Array.isArray(coverage?.coveredStates) ? coverage.coveredStates.length : 0;
  if (states.length === 0) return 'No animation clips';
  if (covered >= states.length) return `Covers all ${states.length} agent states`;
  if (covered > 0) return `Covers ${covered} of ${states.length} agent states`;
  const fallback = resolveStateClip(coverage);
  return fallback ? `No covered agent state — plays ${fallback} throughout` : 'No animation clips';
}

/**
 * The install's verified animated records for the avatar selectors. Fetches
 * once when `enabled` is true; `refresh` re-reads (e.g. after a retarget completes
 * elsewhere). Failures and HTTP 200 `{ degraded: true }` responses preserve the
 * last good records (default `[]`) while setting `degraded`/`error` so callers
 * can surface a retry affordance and keep built-in avatar styles usable.
 * @param {{enabled?: boolean}} [options]
 * @returns {{records: object[], loading: boolean, degraded: boolean, error: Error|null, refresh: Function}}
 */
export function useAvatarCapabilities({ enabled = true } = {}) {
  const mountedRef = useMounted();
  const seqRef = useRef(0);
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(Boolean(enabled));
  const [degraded, setDegraded] = useState(false);
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const data = await getRiggedAvatars({ silent: true });
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (data?.degraded) {
        const reason = typeof data.reason === 'string' && data.reason ? data.reason : 'DATABASE_UNAVAILABLE';
        const degradedError = new Error(`Rigged avatars unavailable (${reason})`);
        degradedError.degraded = true;
        degradedError.reason = reason;
        setDegraded(true);
        setError(degradedError);
        return;
      }
      setRecords(Array.isArray(data?.records) ? data.records : []);
      setDegraded(false);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setDegraded(false);
      setError(err);
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [mountedRef]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    refresh();
  }, [enabled, refresh]);

  return { records, loading, degraded, error, refresh };
}
