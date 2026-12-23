/**
 * Music Video conflict-journal restore: the archived values written back as they were saved.
 *
 * An edit (`applyProjectPatch`) is not that. It merges sub-fields, can only adjust audio layers
 * that still exist, and clears lyric marks a changed line no longer earns.
 */

import { assertMusicVideoMediaSelections } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
// Reuse the frozen v53 -> v54 transform for a snapshot archived before it ran.
import { migrateMusicVideoPreviz } from '../../../../scripts/migrations/459-music-video-previz-timeline.js';
import { applyProjectPatch } from './projectRecordLogic.js';
import { touchProjectRecord } from './projectRecordUpdate.js';

// Edits merge these per sub-field. A merge of chosen fields keeps doing so; a whole restore replaces them.
const SUB_FIELD_MERGED = ['concept', 'visualSpec', 'automation', 'videoSettings', 'productionPolicy'];
const AUDIO_SOURCE_FIELDS = ['trackId', 'uploadedAudioFilename'];

// Sync never carries these, so the snapshot says nothing about them and this machine keeps its own.
const LOCAL_SUB_FIELDS = { composition: ['document', 'documentDraft'], videoSettings: ['backend', 'renderPool'] };
const pickDefined = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

/** Next record with the archived `patch` written back. `replace` is the whole-version restore. */
export function restoreProjectRecord(project, patch, { replace = false } = {}) {
  // An edit's knock-on effects first (a new song drops the caches made from the old one, new lyric
  // lines carry their markers and anchored shots), then the archived values over the result.
  const changedAudio = AUDIO_SOURCE_FIELDS.filter((key) => Object.hasOwn(patch, key) && (patch[key] ?? null) !== (project[key] ?? null));
  const base = applyProjectPatch(project, {
    ...Object.fromEntries(changedAudio.map((key) => [key, patch[key] ?? null])),
    ...(patch.status ? { status: patch.status } : {}),
    ...(Object.hasOwn(patch, 'soundBed') ? { soundBed: patch.soundBed ?? null } : {}),
    // Not when the shots come back too: anchoring would move the ones about to be replaced and note it.
    ...(Array.isArray(patch.lyricCues) && !Object.hasOwn(patch, 'scenes') ? { lyricCues: patch.lyricCues } : {}),
  });

  const values = { ...patch };
  if (!replace) {
    for (const key of SUB_FIELD_MERGED) {
      if (values[key] && project[key]) values[key] = { ...project[key], ...values[key] };
    }
  }
  for (const [key, localKeys] of Object.entries(LOCAL_SUB_FIELDS)) {
    if (!Object.hasOwn(values, key)) continue;
    const local = pickDefined(project[key], localKeys);
    if (Object.keys(local).length) values[key] = { ...values[key], ...local };
  }

  // A post already made stays recorded, or the kit would offer to publish it again.
  if (Object.hasOwn(values, 'publishKit') && Object.keys(project.publishKit?.posts || {}).length) {
    values.publishKit = { ...values.publishKit, posts: { ...values.publishKit?.posts, ...project.publishKit.posts } };
  }

  const next = migrateMusicVideoPreviz(touchProjectRecord(base, values));
  // A whole restore returns to a state that already existed; a partial one can combine a policy with media it forbids.
  // `automation` counts too: its tool list sets the media mode of a film that names none.
  const touchesMedia = 'mediaMode' in patch || patch.automation || patch.scenes || patch.visualSpec || patch.styleReferences;
  if (!replace && touchesMedia) assertMusicVideoMediaSelections(next);
  return next;
}
