/**
 * Film "Make loop": stills played in a loop, one at a time or overlapping as a photo stack, encoded on this machine as a
 * silent clip long enough for the shot and filed as its last take. No model and no provider take part.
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
import { photoStackFilter } from '../../../lib/ffmpeg/photoStack.js';
import { stillInputOptions } from '../../../lib/ffmpeg/stillInput.js';
import { frameSize, generationFrame } from '../../../lib/film/filmFrame.js';
import { FRAME_LOOP_FPS, FRAME_LOOP_MAX_SEC, frameLoopLength, loopCycle, loopSequence } from '../../../lib/film/frameLoop.js';
import { filmShotSourceWindow } from '../../../lib/film/retime/shotSourceWindow.js';
import { saveUploadedGalleryVideoFile } from '../../videoUpload.js';
import { fileFilmTake, savedFilmShot, savedPicturePath } from './shotTakes.js';

const refuse = (message, code, status = 409) => new ServerError(message, { status, code });

const ENCODE = ['-r', String(FRAME_LOOP_FPS), ...H264_ENCODE_ARGS, ...BT709_CONTAINER_ARGS, '-an', '-movflags', '+faststart', '-y'];
const QUIET = ['-hide_banner', '-loglevel', 'error'];

/** The ffmpeg arguments for one pass: each picture fitted to the frame and held, joined in order. */
function passArgs({ paths, hold, width, height, colorTagFilter, output }) {
  const pictures = paths.map((_, index) => `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,`
    + `crop=${width}:${height},setsar=1,format=yuv420p,trim=end_frame=${hold},setpts=PTS-STARTPTS[p${index}]`);
  const joined = `${paths.map((_, index) => `[p${index}]`).join('')}concat=n=${paths.length}:v=1:a=0${colorTagFilter ? `,${colorTagFilter}` : ''}[v]`;
  return [
    ...QUIET, ...paths.flatMap((path) => [...stillInputOptions(path, FRAME_LOOP_FPS), '-i', path]),
    '-filter_complex', [...pictures, joined].join(';'), '-map', '[v]', ...ENCODE, output,
  ];
}

/** The ffmpeg arguments that repeat a finished pass to `total` frames. Reading the file again keeps memory flat, where the loop filter would hold the whole decoded pass. */
const repeatArgs = ({ pass, total, colorTagFilter, output }) => [
  ...QUIET, '-stream_loop', '-1', '-i', pass, '-map', '0:v:0', '-vf', `setpts=N/${FRAME_LOOP_FPS}/TB${colorTagFilter ? `,${colorTagFilter}` : ''}`,
  '-frames:v', String(total), ...ENCODE, output,
];

/** The ffmpeg arguments for a photo stack. A picture stays beneath the next pass too, so the whole clip is drawn in one go. */
const stackArgs = ({ paths, sequence, total, width, height, colorTagFilter, output }) => [
  ...QUIET, ...paths.flatMap((path) => [...stillInputOptions(path, FRAME_LOOP_FPS), '-i', path]),
  '-filter_complex', `${photoStackFilter({
    sequence, inputs: paths.map((_, index) => index), key: 'loop', coverW: width, coverH: height, fps: FRAME_LOOP_FPS, frames: total,
    after: `format=yuv420p,trim=end_frame=${total},setpts=PTS-STARTPTS${colorTagFilter ? `,${colorTagFilter}` : ''}[v]`,
  })}`, '-map', '[v]', ...ENCODE, output,
];

/** Encode `shotId`'s loop and file it. `frames` are the shot's stills or any other saved picture. `overlapFrames` and `layouts` make it a photo stack. Resolves `{ filename, seconds, work }`; `work` carries the saved script. */
export async function createFilmFrameLoop(workId, shotId, { draftVersionId, expectedContentHash, frames, holdSec, pingPong = false, overlapFrames = 0, layouts = [] }, signal) {
  const { draft, shot } = await savedFilmShot(workId, shotId, { draftVersionId, expectedContentHash }, 'FILM_LOOP');
  const rejected = shot.takes.find((take) => take.review === 'rejected' && frames.includes(take.filename));
  if (rejected) {
    throw refuse(rejected.rehearsal ? `${rejected.filename} is a 3D rehearsal, not a still of the film.`
      : `${rejected.filename} is rejected on shot ${shotId}. Clear the rejection first.`, 'FILM_LOOP_NOT_A_STILL', 400);
  }
  const files = new Map(frames.map((filename) => [filename, savedPicturePath(filename)]));
  const missing = frames.find((filename) => !files.get(filename));
  if (missing) throw refuse(`${missing} is not on this machine.`, 'FILM_LOOP_STILL_MISSING');
  const { requiredEndSec } = filmShotSourceWindow(shot, draft.finishing?.shots?.[shotId]);
  const length = frameLoopLength({ frames, holdSec, pingPong, coverSec: requiredEndSec });
  if (length.seconds > FRAME_LOOP_MAX_SEC) throw refuse(`This loop would run ${Math.round(length.seconds)} s. A loop can be up to ${FRAME_LOOP_MAX_SEC} s.`, 'FILM_LOOP_TOO_LONG', 400);

  const bin = requireFfmpeg(await findFfmpeg());
  const folder = await mkdtemp(join(tmpdir(), 'portos-film-loop-'));
  try {
    const pass = join(folder, `${randomUUID()}.mp4`);
    const colorTagFilter = await bt709TagFilter();
    const encode = async (args) => {
      const encoded = await runFfmpegProcess({ bin, signal, timeoutMs: FFMPEG_SCAN_TIMEOUT_MS, args });
      signal?.throwIfAborted();
      if (!encoded.ok) throw refuse(`The loop could not be encoded: ${encoded.reason}`, 'FILM_LOOP_ENCODE_FAILED', 500);
    };
    const size = frameSize(generationFrame(draft.finishing?.frame));
    const paths = loopCycle(frames, pingPong).map((filename) => files.get(filename));
    const sequence = loopSequence({ frames, hold: length.hold, pingPong, overlapFrames, layouts });
    let output = pass;
    if (sequence.stacked) await encode(stackArgs({ paths, sequence, total: length.total, ...size, colorTagFilter, output }));
    else await encode(passArgs({ paths, hold: length.hold, ...size, colorTagFilter, output }));
    if (!sequence.stacked && length.total > length.cycle) {
      output = join(folder, `${randomUUID()}.mp4`);
      await encode(repeatArgs({ pass, total: length.total, colorTagFilter, output }));
    }
    const { filename } = await saveUploadedGalleryVideoFile(output, `Loop of ${frames.length} stills`);
    const { work } = await fileFilmTake(workId, shotId, { draftVersionId, filename, kind: 'video', detail: 'Loop' }, 'FILM_LOOP');
    console.log(`🔁 Film loop for ${shotId}: ${frames.length} stills, ${length.seconds.toFixed(2)}s → ${filename}`);
    return { filename, seconds: length.seconds, work };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
