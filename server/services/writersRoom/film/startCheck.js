/**
 * Film start check (#27727): compare the first picture the cut plays of each shot's clip with the shot's start still,
 * so a later image-to-video pass does not revive a replaced composition.
 *
 * Both pictures go through the cut's own clip window (`filmShotSourceWindow`) and picture transform
 * (`timelineFitFilter`), at low resolution, on this machine. The result is a list of review candidates: nothing here
 * changes an approval or starts a render.
 */
import { existsSync } from 'node:fs';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { findFfmpeg, probeVideoGeometry, runFfmpegProcess, safeUnder } from '../../../lib/ffmpeg.js';
import { createRevisionCache, fileRevision } from '../../../lib/fileRevisionCache.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';
import { frameRatio } from '../../../lib/film/filmFrame.js';
import { filmScript, setFilmStartStill, stableFilmShotIds } from '../../../lib/film/filmScript.js';
import { filmStartInputs, filmStartSignature } from '../../../lib/film/filmStartCheck.js';
import { filmShotSourceWindow } from '../../../lib/film/retime/shotSourceWindow.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';
import { timelineFitFilter } from '../../../lib/video/videoTimelineConstraints.js';
import { extractHandoffFrame } from '../../../lib/video/handoffFrame.js';
import { writeLocalImageSidecarIfMissing } from '../../imageGen/imageRecords.js';
import { getWorkWithBody, saveDraftBody } from '../local.js';

const WIDTH = 320;
const CELL = 5;
// A cell is a CELL-pixel square's mean colour, which averages codec noise away. A picture differs when its cells move
// this much on average, or when this share of them changes outright (a costume or prop in part of the frame).
const MEAN_LIMIT = 12;
const CHANGED_CELL = 40;
const CHANGED_SHARE = 0.04;

// One comparison per shot, kept until its inputs or files change. An entry is two JPEG previews of at most 320x568 as
// base64: about 20 KB for ordinary pictures and under 260 KB for pure noise, so 500 shots never hold more than 130 MB.
const comparisons = createRevisionCache(500);

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });
const even = (value) => Math.round(value / 2) * 2;

async function readActive(workId) {
  const { manifest, body } = await getWorkWithBody(workId);
  const draft = manifest.drafts?.find(item => item.id === manifest.activeDraftVersionId);
  if (!draft) throw refuse('This film has no active draft.', 'FILM_START_NO_DRAFT');
  return { draft, body, scenes: filmScript(body).scenes };
}

/** One frame of `path` as the cut frames it, as raw RGB at the comparison size, or null when it cannot be decoded. */
async function framePixels(ffmpeg, path, inputs, size, atSec = null) {
  const chunks = [];
  const result = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-hide_banner', '-loglevel', 'error', ...(atSec === null ? [] : ['-ss', String(atSec)]), '-i', path,
      '-frames:v', '1', '-vf', `${timelineFitFilter(inputs.picture, size.width, size.height)},format=rgb24`, '-f', 'rawvideo', 'pipe:1'],
    onStdout: (chunk) => chunks.push(chunk),
  });
  const pixels = Buffer.concat(chunks);
  return result.ok && pixels.length === size.width * size.height * 3 ? pixels : null;
}

function cells(pixels, { width, height }) {
  const values = [];
  for (let top = 0; top + CELL <= height; top += CELL) {
    for (let left = 0; left + CELL <= width; left += CELL) {
      const sum = [0, 0, 0];
      for (let y = top; y < top + CELL; y++) {
        for (let x = left; x < left + CELL; x++) for (let c = 0; c < 3; c++) sum[c] += pixels[(y * width + x) * 3 + c];
      }
      values.push(sum.map(total => total / (CELL * CELL)));
    }
  }
  return values;
}

function differs(a, b, size) {
  const other = cells(b, size);
  const distances = cells(a, size).map((cell, i) => cell.reduce((sum, value, c) => sum + Math.abs(value - other[i][c]), 0) / 3);
  const mean = distances.reduce((sum, value) => sum + value, 0) / distances.length;
  return mean > MEAN_LIMIT || distances.filter(value => value > CHANGED_CELL).length / distances.length > CHANGED_SHARE;
}

async function preview(pixels, { width, height }) {
  if (!pixels) return null;
  const { default: sharp } = await import('sharp');
  const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 70 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

const firstFrameSec = (shot, finishing, { durationSec, fps }) =>
  filmShotSourceWindow(shot, finishing?.shots?.[shot.sceneId], { durationSec, fps }).firstFrameSec;

/** The seek time of the first picture the cut shows of the shot's clip, or why it cannot be read. */
async function clipHead(shot, inputs, finishing) {
  const videoPath = safeUnder(PATHS.videos, inputs.clip);
  if (!videoPath || !existsSync(videoPath)) return { problem: `The clip ${inputs.clip} is not in the gallery.` };
  const geometry = await probeVideoGeometry(videoPath);
  if (!(geometry?.durationSec > 0)) return { problem: `The length of ${inputs.clip} could not be read.` };
  if (inputs.clipStartSec >= geometry.durationSec) return { problem: 'The clip start is past the end of the clip.' };
  return { videoPath, geometry, atSec: firstFrameSec(shot, finishing, geometry) };
}

/** What the pictures of one shot show: `{ status, atSec, reason?, headPreview?, stillPreview? }`, before `keptStart`. */
async function comparePictures(ffmpeg, shot, inputs, finishing, size, stillPath) {
  const head = await clipHead(shot, inputs, finishing);
  const headPixels = head.problem ? null : await framePixels(ffmpeg, head.videoPath, inputs, size, head.atSec);
  if (!headPixels) return { result: { status: 'unreadable', reason: head.problem ?? `No picture could be read from ${inputs.clip}.` } };
  const { atSec, geometry } = head;
  const stillThere = Boolean(stillPath && existsSync(stillPath));
  const stillPixels = stillThere ? await framePixels(ffmpeg, stillPath, inputs, size) : null;
  if (stillThere && !stillPixels) return { result: { atSec, status: 'unreadable', reason: `The still ${inputs.still} could not be read.` } };
  const found = !stillPixels ? 'missing' : differs(headPixels, stillPixels, size) ? 'different' : 'match';
  if (found === 'match') return { geometry, result: { atSec, status: found } };
  return {
    geometry,
    result: {
      atSec,
      status: found,
      ...(found === 'missing' ? { reason: inputs.still ? `The still ${inputs.still} is not in the gallery.` : 'This shot has no start still.' } : {}),
      headPreview: await preview(headPixels, size),
      stillPreview: await preview(stillPixels, size),
    },
  };
}

async function compareShot(workId, ffmpeg, shot, inputs, finishing, size) {
  const signature = filmStartSignature(inputs);
  const videoPath = safeUnder(PATHS.videos, inputs.clip);
  const stillPath = inputs.still ? safeUnder(PATHS.images, inputs.still) : null;
  const slot = JSON.stringify([workId, shot.sceneId]);
  // The signature holds the clip start and the aspect that sets the comparison size. The files are read from disk,
  // because either one can be replaced under the same name.
  const revision = JSON.stringify([signature, size, ...await Promise.all([videoPath, stillPath].map(path => path && fileRevision(path)))]);
  let entry = comparisons.get(slot, revision);
  // A shot's length can move the first picture of a very short window without changing the signature.
  if (!entry || firstFrameSec(shot, finishing, entry.geometry) !== entry.result.atSec) {
    entry = await comparePictures(ffmpeg, shot, inputs, finishing, size, stillPath);
    // An unreadable picture may be a passing failure, so the next check tries again.
    if (entry.result.status !== 'unreadable') comparisons.set(slot, revision, entry);
  }
  const { status } = entry.result;
  return {
    shotId: shot.sceneId, number: shot.number, clip: inputs.clip, still: inputs.still,
    reversed: inputs.reverse, mirrored: inputs.picture.mirror === true, signature,
    ...entry.result,
    status: inputs.keptStart === signature && (status === 'different' || status === 'missing') ? 'kept' : status,
  };
}

/** `{ draftId, contentHash, shots }` for every shot of the active draft whose cut take is a clip. Writes nothing. */
export async function checkFilmStarts(workId) {
  const { draft, scenes } = await readActive(workId);
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const finishing = draft.finishing;
  const checked = scenes.flatMap(shot => {
    const inputs = filmStartInputs(shot, finishing);
    return inputs ? [{ shot, inputs }] : [];
  });
  const shots = await mapWithConcurrency(checked, 3, ({ shot, inputs }) => compareShot(
    workId, ffmpeg, shot, inputs, finishing, { width: WIDTH, height: even(WIDTH / frameRatio(inputs.aspect)) },
  ));
  console.log(`🎞️ Film start check: ${shots.filter(row => row.status !== 'match' && row.status !== 'kept').length} of ${shots.length} clip shots need a look`);
  return { draftId: draft.id, contentHash: draft.contentHash, shots };
}

/**
 * Save the clip head of `shotId` to the gallery and list it as the shot's start still. Refuses when the draft or
 * anything the comparison read has changed. Resolves `{ filename, work }` with the saved work and its script.
 */
export async function saveFilmStartFrame(workId, shotId, { draftVersionId, expectedContentHash, signature }) {
  const current = async () => {
    const active = await readActive(workId);
    const stale = () => refuse('The script, take or framing changed since this check. Check the start stills again.', 'FILM_START_STALE');
    if (active.draft.id !== draftVersionId || active.draft.contentHash !== expectedContentHash) throw stale();
    const shot = stableFilmShotIds(active.scenes).has(shotId) && active.scenes.find(item => item.sceneId === shotId);
    if (!shot) throw refuse(`Shot ${shotId} needs its own SHOT note before a still can be filed under it.`, 'FILM_START_SHOT_NOT_FOUND', 404);
    const inputs = filmStartInputs(shot, active.draft.finishing);
    if (!inputs || filmStartSignature(inputs) !== signature) throw stale();
    return { ...active, shot, inputs };
  };
  const { draft, shot, inputs } = await current();
  const head = await clipHead(shot, inputs, draft.finishing);
  if (head.problem) throw refuse(head.problem, 'FILM_START_CLIP_UNREADABLE', 422);
  // The source frame, unframed: the cut applies its crop and mirror again to the clip rendered from it.
  const filename = await extractHandoffFrame({
    videoPath: head.videoPath, clipId: inputs.clip.replace(/\.[^.]+$/, ''), atSec: head.atSec,
    stampSidecar: writeLocalImageSidecarIfMissing, source: { handoffFrom: { clip: inputs.clip, atSec: head.atSec } },
    describe: `shot ${shotId}'s first frame`, failureCode: 'FILM_START_FRAME_FAILED',
  });
  const latest = await current();
  const { manifest, body } = await saveDraftBody(workId, setFilmStartStill(latest.body, shotId, filename, 'Clip head'), {
    baseDraft: { id: draftVersionId, contentHash: expectedContentHash },
  });
  return { filename, work: { ...manifest, activeDraftBody: body } };
}
