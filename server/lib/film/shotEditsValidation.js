/** Validate a list of cut edits to the shots of one Film version (shotEdits.js). */

import { z } from '../schema/index.js';
import { FILM_SHOT_ID_PATTERN } from './filmPrevizVocabulary.js';
import { FILM_MAX_SHOT_SEC, FILM_MIN_SHOT_SEC } from './filmScript.js';

// Each `.describe()` is published to agents by the API description; keep it last in its chain so it stays on the field.
const shotId = z.string().regex(FILM_SHOT_ID_PATTERN);
const shot = shotId.describe('The shot to edit: the id in its [[SHOT]] note, not its number. A shot made by an earlier edit of the list has the id it will get.');
const seconds = z.number().min(FILM_MIN_SHOT_SEC).max(FILM_MAX_SHOT_SEC);
const op = (name, text) => z.literal(name).describe(text);

const edit = z.discriminatedUnion('op', [
  z.object({
    op: op('length', 'Give the shot a new length. Later shots move, so the film gets shorter or longer.'),
    shotId: shot,
    seconds: seconds.describe('The new length of the shot, 0.1 to 3600 seconds.'),
  }).strict(),
  z.object({
    op: op('move-cut', 'Move the cut on one side of the shot: it gets longer and its neighbour shorter, or the reverse, and the film keeps its length. Pictures, text, glitches and sound cues keep their place in the film. At the end of the last shot it changes the length of the film.'),
    shotId: shot,
    edge: z.enum(['start', 'end']).describe('The side of the shot the cut is on.'),
    atSec: z.number().min(0).describe('Where the cut goes, in seconds from the start of the film, as the edits before this one left it.'),
  }).strict(),
  z.object({
    op: op('split', 'Cut the shot in two. The new second half comes right after it, plays the rest of the same take and of a framing that moves, and keeps its settings, 3D blocking and followed sound.'),
    shotId: shot,
    atSec: z.number().positive().max(FILM_MAX_SHOT_SEC).describe('Where to cut, in seconds from the start of the shot. Each half needs at least 0.1 seconds.'),
  }).strict(),
  z.object({
    op: op('merge', 'Join the shot with the one beside it in the same scene. This shot stays and the other one\'s text, takes, effects, blocking and sound join it.'),
    shotId: shot,
    side: z.enum(['previous', 'next']).describe('Which neighbour joins this shot.'),
  }).strict(),
  z.object({
    op: op('remove', 'Delete the shot with its text and take notes. Its files stay in the gallery, and later shots move up.'),
    shotId: shot,
  }).strict(),
  z.object({
    op: op('insert', 'Add an empty shot after another one, in the same scene.'),
    afterShotId: shotId.describe('The shot that the new one follows, by id.'),
    seconds: seconds.describe('The length of the new shot, 0.1 to 3600 seconds.'),
    direction: z.string().trim().max(500).optional().describe('What the new shot\'s [[SHOT]] note says after its length, e.g. "Wide on the pier". Absent leaves it empty.'),
  }).strict(),
  z.object({
    op: op('move', 'Move the shot to another place in its chapter, with its text and takes. Across scenes its scene heading goes along.'),
    shotId: shot,
    afterShotId: shotId.nullable().describe('The shot it follows from now on, by id; null makes it the first shot of the film.'),
  }).strict(),
  z.object({
    op: op('use-take', 'Play this take in the shot and mark it approved, as Use in cut does on the Film page.'),
    shotId: shot,
    filename: z.string().min(1).max(255).describe('The file of a take that the shot already lists.'),
  }).strict(),
]);

/** POST /api/writers-room/works/:id/versions/:draftId/shot-edits */
export const filmShotEditsSchema = z.object({
  contentHash: z.string().regex(/^[a-f0-9]{64}$/)
    .describe('The contentHash of the script the edits were planned on, from GET .../shots or the last answer. A script that changed since is refused with 409 DRAFT_CONFLICT. No other revision is needed: shot settings, soundtrack and blocking are edited as they are saved now.'),
  edits: z.array(edit).min(1).max(50)
    .describe('1 to 50 edits, made in order, each in the script that the ones before it left. All are saved together; when one is refused, none is.'),
}).strict();
