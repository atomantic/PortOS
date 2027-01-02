/**
 * Which size and frame rate a Video Timeline cut has while it is edited, and which of the two a save must send.
 *
 * A value chosen in the editor is in `lanes.frame`, so that Undo covers it. Lanes without one have the cut's own (`cut`), null
 * where nothing is stored. The server stores what a clip gives with the first save that has one, and a null that is sent
 * makes it take the value from the clips of that save.
 */
import { isFilmMadeCut } from '../../../server/lib/film/filmCutStatus.js';
import { timelineFrameToStore } from '../../../server/lib/video/videoTimelineEdits.js';

const perKey = (read) => ({ canvas: read('canvas'), fps: read('fps') });

/** The state of a loaded project. `fromClips` says which of its values nobody chose: those that its clips give. */
export function loadedFrame(project, metaFor) {
  const clips = timelineFrameToStore({ segments: project.segments ?? [] }, metaFor);
  const cut = perKey((key) => project[key] ?? null);
  const nobodyChose = (key) => JSON.stringify(cut[key]) === JSON.stringify(clips[key] ?? null);
  return { cut, saved: cut, emptied: 0, fromClips: perKey((key) => !isFilmMadeCut(project.source) && nobodyChose(key)) };
}

/** The state after an edit. It counts the edits that left no clip, as the next clip can come before the save. */
export const editedFrame = (state, { segments }) => (segments.some((segment) => segment.type !== 'still')
  ? state
  : { ...state, emptied: state.emptied + 1 });

/** What a save of `lanes` must send: the values that differ from the saved ones. A cut that lost its clips gives up what they gave. */
export function framePatch({ cut, saved, emptied, fromClips }, { frame }) {
  const wanted = perKey((key) => frame?.[key] ?? (emptied > 0 && fromClips[key] ? null : cut[key]));
  return Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== saved[key]));
}

/** The state after a save of `lanes`, made in the state `sent`, was answered with the `updated` project. */
export function savedFrame(state, sent, { frame }, updated) {
  const cut = perKey((key) => (frame?.[key] ? state.cut[key] : updated[key] ?? null));
  return { ...state, cut, saved: perKey((key) => frame?.[key] ?? cut[key]), emptied: Math.max(0, state.emptied - sent.emptied) };
}

/** The state that sends the chosen values once more, for a save over another writer's: that one can have replaced them. */
export const resendFrame = (state) => ({ ...state, saved: perKey((key) => (state.saved[key] === state.cut[key] ? state.cut[key] : undefined)) });
