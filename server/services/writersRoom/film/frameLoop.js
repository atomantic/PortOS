/**
 * Film "Make loop": a shot's own stills played in a loop, encoded on this machine as a silent clip long enough for the
 * shot and filed as its last take. No model and no provider take part.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import {
  BT709_CONTAINER_ARGS, FFMPEG_SCAN_TIMEOUT_MS, H264_ENCODE_ARGS, bt709TagFilter, findFfmpeg, runFfmpegProcess,
} from '../../../lib/ffmpeg.js';
import { requireFfmpeg } from '../../../lib/ffmpeg/missing.js';
import { stillInputOptions } from '../../../lib/ffmpeg/stillInput.js';
import { frameSize, generationFrame } from '../../../lib/film/filmFrame.js';
import { FRAME_LOOP_FPS, FRAME_LOOP_MAX_SEC, frameLoopLength, loopCycle } from '../../../lib/film/frameLoop.js';
import { filmScript, filmTakeLabel, insertFilmTake } from '../../../lib/film/filmScript.js';
import { filmShotSourceWindow } from '../../../lib/film/retime/shotSourceWindow.js';
import { resolveImageInputPath } from '../../../lib/pathSafety.js';
import { saveUploadedGalleryVideoFile } from '../../videoUpload.js';
import { ERR_DRAFT_CONFLICT, editDescendantDraftBody, getWorkWithBody } from '../local.js';

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

/** The ffmpeg arguments for one loop: each picture held, one pass joined, then repeated to the clip's length. */
export function frameLoopArgs({ paths, hold, cycle, total, width, height, colorTagFilter, output }) {
  const pictures = paths.map((_, index) => `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,`
    + `crop=${width}:${height},setsar=1,format=yuv420p,trim=end_frame=${hold},setpts=PTS-STARTPTS[p${index}]`);
  const pass = `${paths.map((_, index) => `[p${index}]`).join('')}concat=n=${paths.length}:v=1:a=0`;
  const repeat = `loop=loop=-1:size=${cycle}:start=0,trim=end_frame=${total},setpts=N/${FRAME_LOOP_FPS}/TB${colorTagFilter ? `,${colorTagFilter}` : ''}[v]`;
  return [
    '-hide_banner', '-loglevel', 'error',
    ...paths.flatMap((path) => [...stillInputOptions(path, FRAME_LOOP_FPS), '-i', path]),
    '-filter_complex', [...pictures, `${pass},${repeat}`].join(';'), '-map', '[v]',
    '-r', String(FRAME_LOOP_FPS), ...H264_ENCODE_ARGS, ...BT709_CONTAINER_ARGS, '-an', '-movflags', '+faststart', '-y', output,
  ];
}

/** Encode `shotId`'s loop and file it. Resolves `{ filename, seconds, work }`; `work` carries the saved script. */
export async function createFilmFrameLoop(workId, shotId, { draftVersionId, expectedContentHash, frames, holdSec, pingPong = false }, signal) {
  const { manifest, body, textPending } = await getWorkWithBody(workId);
  const draft = manifest.drafts.find((item) => item.id === manifest.activeDraftVersionId);
  if (textPending || draft?.id !== draftVersionId || draft.contentHash !== expectedContentHash) {
    throw refuse('The saved script changed. Reload it before making a loop.', ERR_DRAFT_CONFLICT);
  }
  const shots = filmScript(body).scenes.filter((item) => item.sceneId === shotId);
  if (shots.length !== 1 || shots[0].estimated) throw refuse(`Shot ${shotId} needs its own SHOT note before a loop can be filed under it.`, 'FILM_LOOP_SHOT_NOT_FOUND', 404);
  const [shot] = shots;
  const stills = new Set(shot.takes.filter((take) => !take.video && take.review !== 'rejected').map((take) => take.filename));
  const unlisted = frames.find((filename) => !stills.has(filename));
  if (unlisted) throw refuse(`${unlisted} is not a usable still of shot ${shotId}.`, 'FILM_LOOP_NOT_A_STILL', 400);
  const files = new Map(frames.map((filename) => [filename, resolveImageInputPath(filename)]));
  const missing = frames.find((filename) => !files.get(filename));
  if (missing) throw refuse(`${missing} is not on this machine.`, 'FILM_LOOP_STILL_MISSING');
  const { requiredEndSec } = filmShotSourceWindow(shot, draft.finishing?.shots?.[shotId]);
  const length = frameLoopLength({ frames, holdSec, pingPong, coverSec: requiredEndSec });
  if (length.seconds > FRAME_LOOP_MAX_SEC) throw refuse(`This loop would run ${Math.round(length.seconds)} s. A loop can be up to ${FRAME_LOOP_MAX_SEC} s.`, 'FILM_LOOP_TOO_LONG', 400);

  const bin = requireFfmpeg(await findFfmpeg());
  const folder = await mkdtemp(join(tmpdir(), 'portos-film-loop-'));
  try {
    const output = join(folder, `${randomUUID()}.mp4`);
    const encoded = await runFfmpegProcess({
      bin, signal, timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
      args: frameLoopArgs({
        paths: loopCycle(frames, pingPong).map((filename) => files.get(filename)),
        ...length, ...frameSize(generationFrame(draft.finishing?.frame)), colorTagFilter: await bt709TagFilter(), output,
      }),
    });
    signal?.throwIfAborted();
    if (!encoded.ok) throw refuse(`The loop could not be encoded: ${encoded.reason}`, 'FILM_LOOP_ENCODE_FAILED', 500);
    const { filename } = await saveUploadedGalleryVideoFile(output, `Loop of ${frames.length} stills`);
    const filed = await editDescendantDraftBody(workId, draftVersionId, (text) => {
      const current = filmScript(text).scenes.find((item) => item.sceneId === shotId);
      return insertFilmTake(text, shotId, filename, filmTakeLabel(current, { kind: 'video', detail: 'Loop' }));
    });
    if (filed.status !== 'saved') throw refuse(`The loop ${filename} is in the gallery, but shot ${shotId} is no longer in the active script.`, 'FILM_LOOP_NOT_FILED');
    console.log(`🔁 Film loop for ${shotId}: ${frames.length} stills, ${length.seconds.toFixed(2)}s → ${filename}`);
    return { filename, seconds: length.seconds, work: { ...filed.manifest, activeDraftBody: filed.body } };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
