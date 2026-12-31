// The open shot's length as an unsaved script edit: either the film changes length, or the next shot makes up the difference.

import { useState } from 'react';
import { FILM_MAX_SHOT_SEC, FILM_MIN_SHOT_SEC, filmScript, moveFilmShotCut, setFilmShotLength } from '../../lib/filmScript.js';
import { toastFilmRecoveryError } from './filmRecoveryToast.jsx';

/** The `shotLength` prop of the shot studio controls, or null when the script cannot be edited. */
export default function useFilmShotLength({ bodyRef, plan, shot, stableIds, disabled, preview, onReplaceBody, onPromoteShot = null, onOpenScript = null }) {
  // Kept for the visit, so stepping through shots keeps the choice. A film changes length unless told otherwise.
  const [wanted, setWanted] = useState('film');
  if (!shot || disabled) return null;
  const { sceneId, startSec } = shot;
  const next = plan.scenes[plan.scenes.findIndex((item) => item.sceneId === sceneId) + 1] ?? null;
  const canPromote = !plan.issues?.length && Boolean(onPromoteShot);
  const blocked = stableIds.has(sceneId) ? null : 'Name this shot first to change its length here.';
  const blockedAction = blocked
    ? (shot.estimated && canPromote
      ? { label: 'Name this shot', onClick: () => onPromoteShot(sceneId) }
      : onOpenScript
        ? { label: 'Open in Script', onClick: () => onOpenScript(sceneId) }
        : null)
    : null;
  const keepBlocked = !next ? 'This is the last shot, so no shot after it can make up the difference.'
    : stableIds.has(next.sceneId) ? null : `Name shot ${next.sceneId} first so it can absorb the length change.`;
  const scope = keepBlocked ? 'film' : wanted;
  return {
    scope,
    onScope: setWanted,
    filmSec: plan.duration,
    nextId: next?.sceneId ?? null,
    minSec: FILM_MIN_SHOT_SEC,
    maxSec: scope === 'next' ? Math.min(FILM_MAX_SHOT_SEC, next.endSec - startSec - FILM_MIN_SHOT_SEC) : FILM_MAX_SHOT_SEC,
    blocked,
    blockedAction,
    keepBlocked,
    onChange: (seconds) => {
      const body = scope === 'next' ? moveFilmShotCut(bodyRef.current, sceneId, 'end', startSec + seconds)
        : setFilmShotLength(bodyRef.current, sceneId, seconds);
      if (body === null) {
        const current = filmScript(bodyRef.current).scenes.find((item) => item.sceneId === sceneId);
        const provisional = Boolean(current?.estimated);
        const message = provisional
          ? `Name shot ${sceneId} before changing its length.`
          : `Could not change shot ${sceneId}'s length. Open it in Script to check its timing.`;
        const action = provisional && canPromote
          ? { label: 'Name this shot', onClick: () => onPromoteShot(sceneId) }
          : onOpenScript
            ? { label: 'Open in Script', onClick: () => onOpenScript(sceneId) }
            : null;
        toastFilmRecoveryError(message, action);
        return;
      }
      // A playhead past the new end would open the next shot.
      preview(startSec);
      onReplaceBody(body, 'Change shot length', { save: true });
    },
  };
}
