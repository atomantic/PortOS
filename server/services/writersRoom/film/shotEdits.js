/** Make a list of cut edits in a Film's active version: script, finishing, soundtrack and 3D blocking in one save, or nothing. */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../../lib/errorHandler.js';
import { writersRoomPrevizSchema } from '../../../lib/film/filmPrevizValidation.js';
import { filmScript } from '../../../lib/film/filmScript.js';
import { applyFilmShotEdits, filmSettingShotIds } from '../../../lib/film/shotEdits.js';
import { cleanShotFinishing } from '../../../lib/film/shotFinishing.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { historySourceDuration } from '../../../lib/video/videoTimelineSourceSpans.js';
import { writersRoomFinishingSchema, writersRoomSoundtrackSchema } from '../../../lib/writersRoomValidation.js';
import { filmContinuityShotIds } from '../../continuityAudit/scopeLifecycle.js';
import { readHistoryById } from '../../videoGen/history.js';
import { wrDraftPath } from '../_shared.js';
import { draftIngredientRefs } from '../draftIngredients.js';
import { workFilmJobs } from '../filmShotJobs.js';
import { editActiveDraft } from '../local.js';
import { readParsedDraft } from './versionChanges.js';

const settingsOf = ({ finishing, soundtrack, previz }) => ({
  shots: finishing?.shots ?? {}, tracks: soundtrack?.tracks ?? [], previz: { cast: previz?.cast ?? [], shots: previz?.shots ?? {} },
});

// Ids a new shot cannot take, because something kept for another shot would then apply to it. All versions count, as settings and takes
// move between them, and so does the script from before this list. A finished render counts too: its take can still be on its way.
async function idsInUse(manifest) {
  const [scripts, jobs, continuity] = await Promise.all([
    mapWithConcurrency(manifest.drafts, 8, (item) => readParsedDraft(wrDraftPath(manifest.id, item.id))),
    workFilmJobs(manifest.id),
    filmContinuityShotIds(manifest.id),
  ]);
  return [
    ...scripts.flatMap((script) => script?.scenes.map(({ sceneId }) => sceneId) ?? []),
    ...manifest.drafts.flatMap((item) => filmSettingShotIds({ ...settingsOf(item), audioCue: item.audioCue?.candidate })),
    ...filmSettingShotIds({ directorReviews: manifest.directorReviews }),
    ...jobs.map(({ params }) => params.filmShot.shotId),
    ...Object.keys(manifest.takeRepairPins ?? {}),
    ...continuity,
  ];
}

// The length of each clip in the script by file name, as the Film page looks it up. A clip that Media History does not know has none.
async function clipSeconds(body) {
  const clips = filmScript(body).scenes.flatMap(({ takes }) => takes.filter(({ video }) => video));
  const history = clips.length ? await readHistoryById() : new Map();
  return new Map(clips.map(({ filename }) => [filename, historySourceDuration(history.get(filename.replace(/\.[^.]+$/, '')))]));
}

// What the page saves each part through, so a list never leaves a version that the page could not save again.
const SAVED_AS = {
  shots: { schema: writersRoomFinishingSchema.shape.shots, name: 'shot settings' },
  tracks: { schema: writersRoomSoundtrackSchema.shape.tracks, name: 'soundtrack' },
  previz: { schema: writersRoomPrevizSchema.shape.previz, name: '3D blocking' },
};

function limit(part, value, before) {
  if (!SAVED_AS[part]) return null;
  const { schema, name } = SAVED_AS[part];
  const { success, error } = schema.safeParse(value);
  // A part that was past a limit before is not this edit's doing.
  return success || !schema.safeParse(before).success ? null : `The ${name} cannot be saved after this edit: ${error.issues[0].message}.`;
}

const cleanShots = (shots) => Object.fromEntries(Object.entries(shots).flatMap(([id, entry]) => {
  const cleaned = cleanShotFinishing(entry);
  return cleaned ? [[id, cleaned]] : [];
}));

// The stored records of the parts that differ, each under a new revision.
function changedSettings({ finishing, soundtrack }, before, after) {
  const changed = (part) => !isDeepStrictEqual(before[part], after[part]);
  const revision = () => ({ revision: randomUUID() });
  return {
    ...(changed('shots') ? { finishing: { filmLook: null, ...finishing, ...revision(), shots: cleanShots(after.shots) } } : {}),
    ...(changed('tracks') ? { soundtrack: { ...soundtrack, ...revision(), tracks: after.tracks } } : {}),
    ...(changed('previz') ? { previz: { ...revision(), ...after.previz } } : {}),
  };
}

/**
 * `edits` (filmShotEditsSchema) made in order in version `draftId`, which must be the active one and still have the script `contentHash`.
 * The settings are read and written under the work's write queue, so they need no revision of their own. Resolves to what the next call needs.
 */
export async function editFilmShots(workId, draftId, { contentHash, edits }) {
  let made;
  const { manifest, body } = await editActiveDraft(workId, { draftVersionId: draftId, expectedContentHash: contentHash }, async (current) => {
    const { draft } = current;
    const before = { body: current.body, ...settingsOf(draft) };
    const result = applyFilmShotEdits(before, edits, {
      limit,
      reserved: edits.some(({ op }) => op === 'split' || op === 'insert') ? await idsInUse(current.manifest) : [],
      takeSeconds: edits.some(({ op }) => op === 'move-cut') ? await clipSeconds(current.body) : undefined,
    });
    if (result.refused) {
      const { index, message } = result.refused;
      const { op, shotId = edits[index].afterShotId } = edits[index];
      throw new ServerError(`Edit ${index + 1} (${op}, shot ${shotId}): ${message} Nothing was changed.`, {
        status: 422, code: 'SHOT_EDIT_REFUSED', context: { edit: index + 1, op, shotId, rule: message },
      });
    }
    made = result.edits;
    const { body: text } = result.version;
    const settings = changedSettings(draft, before, result.version);
    if (text === before.body && !Object.keys(settings).length) return null;
    return { body: text, ...settings, referencedIngredientIds: await draftIngredientRefs(text, workId) };
  });
  const draft = manifest.drafts.find(({ id }) => id === draftId);
  console.log(`✂️ Film: ${edits.length} shot edit(s) in ${draftId.slice(0, 14)}…`);
  return {
    contentHash: draft.contentHash,
    finishingRevision: draft.finishing?.revision ?? null,
    soundtrackRevision: draft.soundtrack?.revision ?? null,
    runtimeSec: filmScript(body).duration,
    edits: made,
  };
}
