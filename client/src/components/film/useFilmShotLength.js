// The open shot's length as an unsaved script edit: either the film changes length, or the next shot makes up the difference.

import { useState } from 'react';
import { FILM_MAX_SHOT_SEC, FILM_MIN_SHOT_SEC, moveFilmShotCut, setFilmShotLength } from '../../lib/filmScript.js';
import toast from '../ui/Toast';

/** The `shotLength` prop of the shot studio controls, or null when the script cannot be edited. */
export default function useFilmShotLength({ bodyRef, plan, shot, stableIds, disabled, preview, onReplaceBody }) {
  // Kept for the visit, so stepping through shots keeps the choice. A film changes length unless told otherwise.
  const [wanted, setWanted] = useState('film');
  if (!shot || disabled) return null;
  const { sceneId, startSec } = shot;
  const next = plan.scenes[plan.scenes.findIndex((item) => item.sceneId === sceneId) + 1] ?? null;
  const blocked = stableIds.has(sceneId) ? null : 'Give this shot its own [[SHOT]] note in Script to change its length here.';
  const keepBlocked = !next ? 'This is the last shot, so no shot after it can make up the difference.'
    : stableIds.has(next.sceneId) ? null : `Shot ${next.sceneId} needs its own [[SHOT]] note in Script first.`;
  const scope = keepBlocked ? 'film' : wanted;
  return {
    scope,
    onScope: setWanted,
    filmSec: plan.duration,
    nextId: next?.sceneId ?? null,
    minSec: FILM_MIN_SHOT_SEC,
    maxSec: scope === 'next' ? Math.min(FILM_MAX_SHOT_SEC, next.endSec - startSec - FILM_MIN_SHOT_SEC) : FILM_MAX_SHOT_SEC,
    blocked,
    keepBlocked,
    onChange: (seconds) => {
      const body = scope === 'next' ? moveFilmShotCut(bodyRef.current, sceneId, 'end', startSec + seconds)
        : setFilmShotLength(bodyRef.current, sceneId, seconds);
      if (body === null) {
        toast.error(`Could not change shot ${sceneId}'s length. Check its [[SHOT]] note in Script.`);
        return;
      }
      // A playhead past the new end would open the next shot.
      preview(startSec);
      onReplaceBody(body, 'Change shot length', { save: true });
    },
  };
}
