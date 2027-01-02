/**
 * Joining Film shots by their frames: "Start from previous shot" (#24998), "End frame from next shot" and
 * "Trade start and end" (#27770).
 *
 * Sibling of Music Video's Continue from previous (services/musicVideo/continueShot.js); both extract through
 * lib/video/handoffFrame.js. A neighbour is the shot before or after it in the active draft, and a clip frame
 * follows that shot's finishing start, speed and reverse (`filmShotSourceWindow`). The cut applies Mirror per shot
 * and flips this shot's frames again, so the picture is flipped when exactly one of the two shots is mirrored.
 */
import { existsSync } from 'node:fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { probeVideoGeometry, safeUnder } from '../../../lib/ffmpeg.js';
import {
  filmDefaultTake, filmScript, insertFilmTake, moveFilmTakeFirst, setFilmStartStill, stableFilmShotIds,
} from '../../../lib/film/filmScript.js';
import { FILM_LAYOUT_JOIN_REFUSAL, shotEndFrame } from '../../../lib/film/shotFrames.js';
import { resolveGalleryImage } from '../../../lib/pathSafety.js';
import { filmShotSourceWindow } from '../../../lib/film/retime/shotSourceWindow.js';
import { extractHandoffFrame, flipHandoffStill } from '../../../lib/video/handoffFrame.js';
import { writeLocalImageSidecarIfMissing } from '../../imageGen/imageRecords.js';
import { getWorkWithBody, saveDraftShotTakes } from '../local.js';

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

// The gallery frame the cut shows first or last (`edge`) of `shot`'s clip `take`.
async function clipFrame(shot, take, finishing, edge, flip) {
  const videoPath = safeUnder(PATHS.videos, take.filename);
  if (!videoPath || !existsSync(videoPath)) throw refuse(`Shot ${shot.sceneId}'s clip ${take.filename} is not in the gallery.`, 'FILM_HANDOFF_CLIP_MISSING');
  const geometry = await probeVideoGeometry(videoPath);
  if (!(geometry?.durationSec > 0)) throw refuse(`Could not read the length of shot ${shot.sceneId}'s clip.`, 'FILM_HANDOFF_CLIP_UNREADABLE', 422);
  const window = filmShotSourceWindow(shot, finishing?.shots?.[shot.sceneId], { durationSec: geometry.durationSec, fps: geometry.fps });
  const atSec = edge === 'first' ? window.firstFrameSec : window.lastFrameSec;
  const filename = await extractHandoffFrame({
    videoPath, clipId: take.filename.replace(/\.[^.]+$/, ''), atSec, flip, stampSidecar: writeLocalImageSidecarIfMissing,
    source: { handoffFrom: { clip: take.filename, atSec } },
    describe: `shot ${shot.sceneId}'s ${edge} frame`, failureCode: 'FILM_HANDOFF_FRAME_FAILED',
  });
  console.log(`🎞️ Film handoff frame: ${shot.sceneId} clip at ${atSec}s of ${geometry.durationSec.toFixed(2)}s`);
  return { filename, atSec };
}

// The gallery picture the cut shows first or last (`edge`) of `shot` while it plays `take`: a still is its own
// picture at both ends (no `atSec`), and a clip gives up a frame.
async function takeFrame(shot, take, finishing, edge, flip) {
  if (take.video) return clipFrame(shot, take, finishing, edge, flip);
  const stillPath = resolveGalleryImage(take.filename);
  if (!stillPath) throw refuse(`Shot ${shot.sceneId}'s still ${take.filename} is not in the gallery.`, 'FILM_HANDOFF_STILL_MISSING');
  if (!flip) return { filename: take.filename };
  return {
    filename: await flipHandoffStill({
      filename: take.filename, stillPath, stampSidecar: writeLocalImageSidecarIfMissing,
      describe: `shot ${shot.sceneId}'s still`, failureCode: 'FILM_HANDOFF_FRAME_FAILED',
    }),
  };
}

const activeFinishing = (manifest) => manifest.drafts?.find(draft => draft.id === manifest.activeDraftVersionId)?.finishing;

const mirrorDiffers = (finishing, neighbour, shotId) =>
  (finishing?.shots?.[neighbour.sceneId]?.mirror === true) !== (finishing?.shots?.[shotId]?.mirror === true);

function savedShot(scenes, shotId) {
  const index = scenes.findIndex(shot => shot.sceneId === shotId);
  if (index < 0) throw refuse(`Shot ${shotId} is not in the saved script. Save the script first.`, 'FILM_HANDOFF_SHOT_NOT_FOUND', 404);
  return index;
}

/**
 * The last picture the cut shows of the previous shot, for `shotId` of the work's active draft. Resolves
 * `{ filename, atSec, fromShotId }`; a previous shot that plays a still has no `atSec`.
 */
export async function createFilmHandoffFrame(workId, shotId) {
  const { manifest, body } = await getWorkWithBody(workId);
  const { scenes } = filmScript(body);
  const previous = scenes[savedShot(scenes, shotId) - 1];
  if (!previous) throw refuse('This is the first shot, so there is no previous shot to start from.', 'FILM_HANDOFF_NO_PREVIOUS_SHOT');
  if (previous.creditsCard) throw refuse(`Shot ${previous.sceneId} is a credits card, so it has no frame to start from.`, 'FILM_HANDOFF_PREVIOUS_CREDITS');
  const take = filmDefaultTake(previous);
  if (!take) throw refuse(`Shot ${previous.sceneId} has no usable take yet. Render or attach one first.`, 'FILM_HANDOFF_NO_PREVIOUS_TAKE');
  const finishing = activeFinishing(manifest);
  const frame = await takeFrame(previous, take, finishing, 'last', mirrorDiffers(finishing, previous, shotId));
  return { ...frame, fromShotId: previous.sceneId };
}

// A take is filed under a shot by its SHOT note, so the shot needs one of its own.
function filableShot(body, shotId) {
  const { scenes } = filmScript(body);
  const shot = scenes[savedShot(scenes, shotId)];
  if (!stableFilmShotIds(scenes).has(shotId)) throw refuse(`Shot ${shotId} needs its own [[SHOT]] note first.`, 'FILM_HANDOFF_SHOT_UNSTABLE');
  return shot;
}

const saved = (filename, { manifest, body }) => ({ filename, work: { ...manifest, activeDraftBody: body } });

// A 3D rehearsal is a guide for a generator, not a frame to join shots with.
const refuseLayout = (take) => { if (take?.rehearsal) throw refuse(FILM_LAYOUT_JOIN_REFUSAL, 'FILM_HANDOFF_LAYOUT'); };

/**
 * List the first picture the next shot shows in the cut as a still take of `shotId`, and end this shot's clip on it.
 * The still goes after the existing takes, so the cut and the start still stay. Resolves `{ filename, work }`.
 */
export async function setFilmEndFrameFromNextShot(workId, shotId, input) {
  const { manifest, body } = await getWorkWithBody(workId);
  const { scenes } = filmScript(body);
  const index = savedShot(scenes, shotId);
  // Without a start still of its own, the new frame would become both ends.
  const own = filableShot(body, shotId);
  const start = filmDefaultTake(own, { kind: 'still' });
  refuseLayout(start ?? own.takes.find(item => !item.video && item.rehearsal));
  if (!start) throw refuse('Give this shot a start frame first.', 'FILM_HANDOFF_NO_START_STILL');
  const next = scenes[index + 1];
  if (!next) throw refuse('This is the last shot, so there is no next shot to end on.', 'FILM_HANDOFF_NO_NEXT_SHOT');
  if (next.creditsCard) throw refuse(`Shot ${next.sceneId} is a credits card, so it has no frame to end on.`, 'FILM_HANDOFF_NEXT_CREDITS');
  const take = filmDefaultTake(next);
  if (!take) throw refuse(`Shot ${next.sceneId} has no usable take yet. Render or attach one first.`, 'FILM_HANDOFF_NO_NEXT_TAKE');
  const finishing = activeFinishing(manifest);
  const { filename } = await takeFrame(next, take, finishing, 'first', mirrorDiffers(finishing, next, shotId));
  return saved(filename, await saveDraftShotTakes(workId, shotId, input, (current, entry) => {
    const listedBody = insertFilmTake(current, shotId, filename, 'From next shot');
    const shot = filableShot(listedBody, shotId);
    const listed = shot.takes.find(item => item.filename === filename);
    refuseLayout(listed);
    if (listed?.review === 'rejected') {
      throw refuse('You rejected this picture on this shot. Clear its rejection first.', 'FILM_HANDOFF_FRAME_REJECTED');
    }
    if (filmDefaultTake(shot, { kind: 'still' }).filename === filename) {
      throw refuse('The next shot opens on this shot\'s start frame.', 'FILM_HANDOFF_SAME_FRAME');
    }
    return { body: listedBody, entry: { ...entry, endFrame: filename } };
  }));
}

/**
 * Swap the start still on screen (`startStill`) with the saved end frame, in one save. A clip the cut plays stays
 * first. With no clip in the cut the cut shows the start still, so it shows the new one. Resolves `{ filename, work }`.
 */
export async function tradeFilmShotFrames(workId, shotId, { startStill, ...input }) {
  let filename;
  const result = await saveDraftShotTakes(workId, shotId, input, (body, entry) => {
    const shot = filableShot(body, shotId);
    const end = shotEndFrame(shot, entry);
    if (!end) throw refuse('Choose an end frame first.', 'FILM_TRADE_NO_END_FRAME');
    const stills = shot.takes.filter(item => !item.video && item.filename === startStill);
    const start = stills.find(item => item.review !== 'rejected');
    refuseLayout(start ?? stills[0]);
    if (!start) throw refuse('The start frame is missing or rejected on this shot.', 'FILM_TRADE_NO_START_STILL');
    if (start.filename === end.filename) throw refuse('The start and end frames are the same picture.', 'FILM_TRADE_SAME_FRAME');
    const missing = [start, end].find(item => !resolveGalleryImage(item.filename));
    if (missing) throw refuse(`${missing.filename} is not in the gallery.`, 'FILM_TRADE_FRAME_MISSING');
    filename = end.filename;
    // `setFilmStartStill` keeps the playing take first; when that take is a still, the new start replaces it.
    const traded = filmDefaultTake(shot).video ? setFilmStartStill(body, shotId, filename) : moveFilmTakeFirst(body, shotId, filename);
    return { body: traded, entry: { ...entry, endFrame: start.filename } };
  });
  return saved(filename, result);
}
