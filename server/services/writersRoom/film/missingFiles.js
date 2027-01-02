/**
 * The pictures and sounds of a film that are not on this machine: listed for the Film page, and named by shot and take in the
 * refusal of a cut that needs them.
 *
 * A render reads local files only, while the page also plays a picture from another machine of the owner
 * (`peer/peerHostedMedia.js`). Such a file is `elsewhere`: here it is as good as missing for a render, and it is not lost.
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { filmDefaultTake, filmScript, isProvisionalFilmShotId } from '../../../lib/film/filmScript.js';
import { cueWindow, resolveSoundtrackCues } from '../../../lib/film/soundtrack/cues.js';
import { mapWithConcurrency } from '../../../lib/mapWithConcurrency.js';

const DIRECTORIES = { video: () => PATHS.videos, image: () => PATHS.images, music: () => PATHS.music };
// A refusal names this many shots, and as many sounds, then counts the others.
const NAMED = 3;
const SHOT_PLACEMENT = 'shot-';

const pictureKind = take => (take.video ? 'video' : 'image');
// Only a file that is not there counts. One that cannot be looked at is the render's to report.
const isGone = ({ kind, filename }) => stat(join(DIRECTORIES[kind](), filename)).then(() => false, error => error.code === 'ENOENT');

/** `files` (`{ kind, filename }`), each picture that another machine has marked `elsewhere`. */
async function markElsewhere(files) {
  const pictures = files.filter(({ kind }) => kind !== 'music');
  if (!pictures.length) return files;
  const { resolveMediaLocations } = await import('../../peer/peerHostedMedia.js');
  const locations = await resolveMediaLocations(pictures.map(({ kind, filename }) => ({ kind, ref: filename })), { knownFilenames: true });
  const away = new Set(pictures.filter((_, index) => locations[index].location === 'remote'));
  return files.map(file => (away.has(file) ? { ...file, elsewhere: true } : file));
}

/**
 * The files that the full film of one version plays and that are not on this machine: `[{ kind, filename, elsewhere? }]`, `kind`
 * being `video`, `image` or `music`. One `stat` for each file, and nothing is opened.
 */
export async function missingFilmFiles(draft, body) {
  const plan = filmScript(body);
  const files = new Map();
  const add = (kind, filename) => files.set(`${kind}:${filename}`, { kind, filename });
  for (const shot of plan.scenes) {
    const take = filmDefaultTake(shot);
    if (take) add(pictureKind(take), take.filename);
  }
  for (const track of resolveSoundtrackCues(plan, draft?.soundtrack?.tracks)) {
    if (cueWindow(track, 0, plan.duration)) add('music', track.filename);
  }
  const gone = await mapWithConcurrency([...files.values()], 16, async file => (await isGone(file) ? [file] : []));
  return markElsewhere(gone.flat());
}

/** `Shot 7 (hands)`. A shot without an id of its own goes by its number, and one that left the script by its id. */
function shotName({ sceneId, number }) {
  if (!number) return `Shot ${sceneId}`;
  return isProvisionalFilmShotId(sceneId) ? `Shot ${number}` : `Shot ${number} (${sceneId})`;
}

const counted = (count, one, many) => `${count} more ${count === 1 ? one : many}`;
const named = ({ sceneId, number, take }) => ({ sceneId, kind: pictureKind(take), filename: take.filename, name: take.name, where: shotName({ sceneId, number }) });

/** `Shot 7 (hands): the clip "Hands A" is missing.` for the first pictures, then the number of the others. */
function pictureText(pictures, isWhere) {
  const others = pictures.length - NAMED;
  return [
    ...pictures.slice(0, NAMED).map(picture => `${picture.where}: the ${picture.kind === 'video' ? 'clip' : 'still'} "${picture.name}" is ${isWhere(picture)}.`),
    others > 0 && `${counted(others, 'shot has', 'shots have')} the same problem.`,
  ].filter(Boolean).join(' ');
}

/** What to do about the missing pictures. */
function pictureAdvice(pictures) {
  const away = pictures.filter(({ elsewhere }) => elsewhere).length;
  const gone = pictures.length - away;
  if (away && gone) return 'Choose another take, bring the file back or copy it to this machine.';
  if (away) return `Copy the ${away === 1 ? 'file' : 'files'} to this machine or choose another take.`;
  return `Choose another take or bring the ${gone === 1 ? 'file' : 'files'} back.`;
}

function refusalText(pictures, sounds, overlays) {
  return [
    pictures.length > 0 && `${pictureText(pictures, ({ elsewhere }) => (elsewhere ? 'only on another machine' : 'missing'))} ${pictureAdvice(pictures)}`,
    ...sounds.slice(0, NAMED).map(({ track, filename }) => `${track}: the sound file "${filename}" is missing.`),
    sounds.length > NAMED && `${counted(sounds.length - NAMED, 'sound track has', 'sound tracks have')} the same problem.`,
    sounds.length > 0 && `Bring the ${sounds.length === 1 ? 'file' : 'files'} back or choose another sound in Soundtrack.`,
    ...overlays.slice(0, NAMED).map(file => `The overlay "${file}" is missing. Bring the file back or remove it in the timeline.`),
  ].filter(Boolean).join(' ');
}

/**
 * The refusal of a cut whose files `resolveTimeline` did not find (`error`, code MISSING_CLIPS). `shots` says what each of
 * `segments` shows (`{ sceneId, number, take }`, where `take` has its name, file and `video`), and `tracks` are the cut's sounds.
 * `context.missingShotIds` names every shot, in play order.
 */
export async function missingFilesRefusal(error, { segments, shots, tracks }) {
  const { missingClipIds = [], missingAssets = [] } = error.context ?? {};
  const isMissing = ({ clipId, assetKind, assetFile }) => (clipId ? missingClipIds.includes(clipId) : missingAssets.includes(`${assetKind}/${assetFile}`));
  const pictures = await markElsewhere(segments.flatMap((segment, index) => {
    if (!isMissing(segment)) return [];
    const picture = named(shots[index]);
    return [picture.sceneId ? picture : { ...picture, where: `Clip ${index + 1} of the timeline` }];
  }));
  const sounds = [...new Map(tracks.filter(isMissing).map(({ assetFile, label }) => [assetFile, { filename: assetFile, track: label || 'Music' }])).values()];
  const explained = new Set([...segments, ...tracks].map(({ assetKind, assetFile }) => `${assetKind}/${assetFile}`));
  const overlays = missingAssets.filter(asset => !explained.has(asset)).map(asset => asset.split('/').at(-1));
  return new ServerError(refusalText(pictures, sounds, overlays), {
    status: 404, code: error.code,
    context: { missingShotIds: [...new Set(pictures.flatMap(({ sceneId }) => sceneId ?? []))], missingClipIds, missingAssets },
  });
}

/** The refusal of a cut whose clips have no row in Media History, as after a delete there. A cut names its clips by that row. */
export const unlistedClipsRefusal = shots => new ServerError(
  `${pictureText(shots.map(named), () => 'missing from Media History')} Choose another take or add the ${shots.length === 1 ? 'clip' : 'clips'} again.`,
  { status: 422, code: 'FILM_CHAPTER_CUT', context: { missingShotIds: shots.map(({ sceneId }) => sceneId) } },
);

/** `missingFilesRefusal` for a saved cut that Film made: its segments say which shot they show (`withShotPlacements`). */
export async function savedCutRefusal(error, project) {
  const [{ readDraftFile }, { readHistorySnapshot }] = await Promise.all([import('../workManifest.js'), import('../../videoGen/history.js')]);
  const [body, history] = await Promise.all([readDraftFile(project.source.workId, project.source.draftId), readHistorySnapshot()]);
  // The script can have moved on since the cut was made, so a shot or its take can be gone from it.
  const scenes = new Map(filmScript(body).scenes.map(shot => [shot.sceneId, shot]));
  const clipFiles = new Map(history.map(entry => [entry.id, entry.filename]));
  const shots = project.segments.map(({ placementId, clipId, assetFile }) => {
    const sceneId = placementId?.startsWith(SHOT_PLACEMENT) ? placementId.slice(SHOT_PLACEMENT.length) : null;
    const shot = scenes.get(sceneId);
    const filename = clipId ? clipFiles.get(clipId) ?? `${clipId}.mp4` : assetFile;
    const take = shot?.takes.find(item => item.filename === filename) ?? { name: filename, filename, video: !!clipId };
    return { sceneId, number: shot?.number, take };
  });
  return missingFilesRefusal(error, { segments: project.segments, shots, tracks: project.audio.tracks });
}
