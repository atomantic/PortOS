/**
 * Move a DAW session's references from one library track to another, after the
 * two were merged. Pure, so the server and the open studio apply the same change.
 */

/**
 * The fields of `session` that name `fromId`, pointed at `intoId`, or null when
 * it names neither. `renderIds` maps a take id to the one that now stands for it.
 */
export function repointSessionTrack(session, fromId, intoId, renderIds = {}) {
  const clipUses = (clip) => clip.sourceTrackId === fromId;
  const used = session.trackId === fromId || session.lanes.some((lane) => lane.clips.some(clipUses))
    || session.bounces.some((bounce) => bounce.trackId === fromId);
  if (!used) return null;
  const moved = (renderId, key) => (renderId ? { [key]: renderIds[renderId] ?? renderId } : {});
  return {
    ...(session.trackId === fromId ? { trackId: intoId } : {}),
    lanes: session.lanes.map((lane) => ({
      ...lane,
      clips: lane.clips.map((clip) => (clipUses(clip)
        ? { ...clip, sourceTrackId: intoId, ...moved(clip.sourceRenderId, 'sourceRenderId') }
        : clip)),
    })),
    bounces: session.bounces.map((bounce) => (bounce.trackId === fromId
      ? { ...bounce, trackId: intoId, ...moved(bounce.renderId, 'renderId') }
      : bounce)),
  };
}
