/**
 * Film previz document schemas: per draft version, shot blocking keyed by stable shot ID with
 * shot-relative key times, cast instances, sets, cameras and head turns (lib/film/filmPreviz.js).
 */

import { z } from '../schema/index.js';
import { GREYBOX_SHOT_ID_MAX, GREYBOX_SHOT_ID_PATTERN } from '../greybox/greyboxVocabulary.js';
import { PREVIZ_PAWN_COLOR_IDS } from '../musicVideo/musicVideoPrevizLimits.js';
import {
  FILM_PREVIZ_INSTANCE_ID_PATTERN, FILM_PREVIZ_LIMITS, FILM_PREVIZ_POSES, FILM_PREVIZ_SETS, FILM_SHOT_ID_PATTERN,
} from './filmPrevizVocabulary.js';

const L = FILM_PREVIZ_LIMITS;
const coord = z.number().finite().min(-L.coordinate).max(L.coordinate);
const point = z.tuple([coord, coord, coord]);
const handCoord = z.number().finite().min(-L.handCoordinate).max(L.handCoordinate);
const handTarget = z.tuple([handCoord, handCoord, handCoord]);
// Shot-relative time: 0 is the shot's first frame, 1 its cut, so retiming a shot carries its movement.
const at = z.number().finite().min(0).max(1);
const instanceId = z.string().regex(FILM_PREVIZ_INSTANCE_ID_PATTERN);
const angle = (limit) => z.number().finite().min(-limit).max(limit);
const increasing = (keys) => keys.every((key, i) => i === 0 || key.at > keys[i - 1].at);

const castInstance = z.object({
  id: instanceId,
  name: z.string().trim().min(1).max(80),
  // The Catalog character this instance stands in for; null for an unlinked stand-in.
  ingredientId: z.string().trim().min(1).max(128).nullable().optional(),
  color: z.enum(PREVIZ_PAWN_COLOR_IDS).nullable().optional(),
  scale: z.number().finite().min(L.scale.min).max(L.scale.max).optional(),
}).strict();

const setRef = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('builtin'), id: z.enum(FILM_PREVIZ_SETS) }).strict(),
  z.object({ kind: z.literal('catalog'), ingredientId: z.string().trim().min(1).max(128) }).strict(),
]);

const blockingKey = z.object({
  at,
  position: point,
  facingDegrees: angle(720),
  pose: z.enum(FILM_PREVIZ_POSES).optional(),
  // Relative to the body: a glance turns the head while the shoulders hold.
  head: z.object({
    yaw: angle(L.head.yaw),
    pitch: angle(L.head.pitch),
    roll: angle(L.head.roll),
  }).strict().optional(),
  // Actor-local wrist targets; a side left out rests. Saved drafts without it play unchanged.
  hands: z.object({ left: handTarget.optional(), right: handTarget.optional() }).strict().optional(),
}).strict();

const cameraKey = z.object({
  at,
  position: point,
  target: point,
  focalLengthMm: z.number().finite().min(L.focalLengthMm.min).max(L.focalLengthMm.max),
}).strict().refine((key) => key.position.some((v, i) => v !== key.target[i]), { message: 'A camera must look somewhere other than where it stands' });

const shotPreviz = z.object({
  set: setRef.nullable().optional(),
  // A saved greybox camera of a Catalog place (or of a built-in set).
  viewShotId: z.string().min(1).max(GREYBOX_SHOT_ID_MAX).regex(GREYBOX_SHOT_ID_PATTERN).nullable().optional(),
  // A point-of-view: the camera rides this instance's eyes and they are hidden.
  holderId: instanceId.nullable().optional(),
  // null = every blocked instance but the holder.
  visibleIds: z.array(instanceId).max(L.blocking).nullable().optional(),
  aimId: instanceId.nullable().optional(),
  camera: z.array(cameraKey).max(L.cameraKeys)
    .refine(increasing, { message: 'Camera key times must strictly increase' }).optional(),
  blocking: z.array(z.object({
    instanceId,
    gaze: z.boolean().optional(),
    keys: z.array(blockingKey).min(1).max(L.keys).refine(increasing, { message: 'Blocking key times must strictly increase' }),
  }).strict()).max(L.blocking)
    .refine((tracks) => new Set(tracks.map((track) => track.instanceId)).size === tracks.length, { message: 'One blocking track per cast instance' })
    .optional(),
}).strict();

const previzBody = {
  cast: z.array(castInstance).max(L.cast),
  shots: z.record(z.string().regex(FILM_SHOT_ID_PATTERN), shotPreviz),
};

/** Instance references, the shot count and the total key budget across the document. */
function checkPreviz(previz, ctx) {
  const ids = new Set();
  for (const instance of previz.cast) {
    if (ids.has(instance.id)) ctx.addIssue({ code: 'custom', message: `Cast instance ${instance.id} is listed twice` });
    ids.add(instance.id);
  }
  const shots = Object.entries(previz.shots);
  if (shots.length > L.shots) ctx.addIssue({ code: 'custom', message: `At most ${L.shots} shots` });
  let keys = 0;
  for (const [shotId, shot] of shots) {
    const named = [shot.holderId, shot.aimId, ...(shot.visibleIds || []), ...(shot.blocking || []).map((track) => track.instanceId)];
    for (const id of named) {
      if (id && !ids.has(id)) ctx.addIssue({ code: 'custom', message: `Shot ${shotId} names cast instance ${id}, which is not in the cast` });
    }
    keys += (shot.camera?.length || 0) + (shot.blocking || []).reduce((sum, track) => sum + track.keys.length, 0);
  }
  if (keys > L.totalKeys) ctx.addIssue({ code: 'custom', message: `At most ${L.totalKeys} keys across the previz` });
}

/** The stored document (a draft version's `previz`), as bundles carry it. */
export const filmPrevizStoredSchema = z.object({
  revision: z.string().min(1).max(128),
  ...previzBody,
}).strict().superRefine(checkPreviz);

/** PUT /api/writers-room/works/:id/versions/:draftId/previz */
export const writersRoomPrevizSchema = z.object({
  // The previz revision the client last saw; null when the version had none.
  baseRevision: z.string().max(128).nullable(),
  // The saved screenplay the blocking was edited against; another editor's save makes it stale.
  baseContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  previz: z.object(previzBody).strict().superRefine(checkPreviz),
}).strict();
