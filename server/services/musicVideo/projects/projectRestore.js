/**
 * Music Video conflict-journal restore: the archived values written back as they were saved.
 *
 * An edit (`applyProjectPatch`) is not that. It merges sub-fields, can only adjust audio layers
 * that still exist, and clears lyric marks a changed line no longer earns.
 */

import { isDeepStrictEqual } from 'node:util';
import { assertMusicVideoMediaSelections } from '../../../lib/musicVideo/musicVideoMediaPolicy.js';
import { emptyMakingOfStory, MAKING_OF_STORY_LIMITS } from '../../../lib/musicVideo/musicVideoMakingOfStoryShared.js';
// Reuse the frozen v53 -> v54 transform for a snapshot archived before it ran.
import { migrateMusicVideoPreviz } from '../../../../scripts/migrations/459-music-video-previz-timeline.js';
import { applyProjectPatch } from './projectRecordLogic.js';
import { touchProjectRecord } from './projectRecordUpdate.js';
import { SONG_SOURCE_FIELDS } from '../../../lib/musicVideo/musicVideoSongSource.js';

// Edits merge these per sub-field. A merge of chosen fields keeps doing so; a whole restore replaces them.
const SUB_FIELD_MERGED = ['concept', 'visualSpec', 'automation', 'videoSettings', 'productionPolicy'];

// Sync never carries these, so the snapshot says nothing about them and this machine keeps its own.
const LOCAL_SUB_FIELDS = { composition: ['document', 'documentDraft'], videoSettings: ['backend', 'renderPool'] };
const pickDefined = (source, keys) => Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

// What a storyboard sync writes onto a shot (storyboardShotSyncPlan); takes, prompts and effects stay the shot's.
const BOARD_SHOT_FIELDS = ['sceneId', 'panelId', 'order', 'startSec', 'endSec', 'preMusic', 'lyricText', 'label',
  'sectionIndex', 'sectionLabel', 'setReference', 'visualIntent', 'panelRev', 'panelArt'];
const boardView = (scenes) => (scenes || []).map((scene) => pickDefined(scene, BOARD_SHOT_FIELDS));
/** Whether returned shots differ in what a storyboard sync writes, so its next sync would overwrite them. */
export const shotsLeaveBoard = (current, returned) => !isDeepStrictEqual(boardView(returned), boardView(current));

const itemIdsOf = (posts) => new Set(posts.flatMap((post) => [...(post.itemIds || []), ...(post.partItemIds || []).flat()]));

// The first `max` entries by ascending rank, left in their original order.
function keepByRank(list, max, rank) {
  if (list.length <= max) return list;
  const kept = new Set([...list].sort((a, b) => rank(a) - rank(b)).slice(0, max));
  return list.filter((entry) => kept.has(entry));
}

/**
 * The archived making-of story with every thread posted since kept as posted, and the media it
 * went out with. Drafting refuses a second post only while the record says `posted`.
 * Held to the story limits, or the wire sanitizer drops the whole story and the peer keeps its
 * old one: what was posted stays first, then what it used.
 */
function keepPostedThreads(current, archived) {
  const posted = new Map((current?.posts || []).filter((post) => post.status === 'posted').map((post) => [post.id, post]));
  if (!posted.size) return archived;
  const story = archived || emptyMakingOfStory();
  const posts = story.posts.map((post) => posted.get(post.id) || post);
  const listed = new Set(posts.map((post) => post.id));
  const keptPosts = keepByRank(
    [...posts, ...[...posted.values()].filter((post) => !listed.has(post.id))],
    MAKING_OF_STORY_LIMITS.maxPosts,
    (post) => (posted.has(post.id) ? 0 : post.status === 'posted' ? 1 : 2),
  );

  const used = itemIdsOf([...posted.values()]);
  const referenced = itemIdsOf(keptPosts);
  const archivedIds = new Set(story.items.map((item) => item.id));
  const items = [...story.items, ...(current.items || []).filter((item) => used.has(item.id) && !archivedIds.has(item.id))];
  const keptItems = keepByRank(items, MAKING_OF_STORY_LIMITS.maxItems,
    (item) => (used.has(item.id) ? 0 : referenced.has(item.id) ? 1 : 2));
  if (keptItems === items) return { ...story, posts: keptPosts, items };

  const keptIds = new Set(keptItems.map((item) => item.id));
  const present = (ids) => ids.filter((id) => keptIds.has(id));
  return {
    ...story,
    items: keptItems,
    posts: keptPosts.map((post) => ({
      ...post,
      ...(post.itemIds ? { itemIds: present(post.itemIds) } : {}),
      ...(post.partItemIds ? { partItemIds: post.partItemIds.map(present) } : {}),
    })),
  };
}

/** What a restore did beyond writing the archived values, for the person who asked for it. */
export function restoreEffects(project, archived, next) {
  const effects = {};
  // Also when the archived copy followed its board and this record had stopped: the restore leaves it off.
  if ((project.storyboardSync === true || archived.storyboardSync === true) && next.storyboardSync !== true) {
    effects.storyboardSyncStopped = true;
  }
  const leftOut = (key) => {
    const kept = new Set((next.makingOfStory?.[key] || []).map((entry) => entry.id));
    return (archived.makingOfStory?.[key] || []).filter((entry) => !kept.has(entry.id)).length;
  };
  const makingOfLeftOut = { posts: leftOut('posts'), items: leftOut('items') };
  if (makingOfLeftOut.posts || makingOfLeftOut.items) effects.makingOfLeftOut = makingOfLeftOut;
  return effects;
}

/** Next record with the archived `patch` written back. `replace` is the whole-version restore. */
export function restoreProjectRecord(project, archived, { replace = false } = {}) {
  // An archived render has no job left to finish it, and a live one is only resumed
  // after a restart while the record says so: either way the current status stands.
  const { status, ...rest } = archived;
  const patch = status && status !== 'rendering' && project.status !== 'rendering' ? { ...rest, status } : rest;
  // An edit's knock-on effects first (a new song drops the caches made from the old one, new lyric
  // lines carry their markers and anchored shots), then the archived values over the result.
  const changedAudio = SONG_SOURCE_FIELDS.filter((key) => Object.hasOwn(patch, key) && (patch[key] ?? null) !== (project[key] ?? null));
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
  if (Object.hasOwn(values, 'makingOfStory')) values.makingOfStory = keepPostedThreads(project.makingOfStory, values.makingOfStory);

  const next = migrateMusicVideoPreviz(touchProjectRecord(base, values));
  // As after an analysis run: a merged analysis (and the song it brings) leaves no draft behind.
  if (!patch.status && patch.audioAnalysis && next.status === 'draft') next.status = 'analyzed';
  // A whole restore returns to a state that already existed; a partial one can combine a policy with media it forbids.
  // `automation` counts too: its tool list sets the media mode of a film that names none.
  const touchesMedia = 'mediaMode' in patch || patch.automation || patch.scenes || patch.visualSpec || patch.styleReferences;
  if (!replace && touchesMedia) assertMusicVideoMediaSelections(next);
  // A board that times the shots would write over the returned ones at its next edit, so stop following it.
  if (next.storyboardSync === true && Object.hasOwn(patch, 'scenes') && shotsLeaveBoard(project.scenes, next.scenes)) {
    next.storyboardSync = false;
  }
  return next;
}
