/** Cuts a range out of a song file with ffmpeg and files the result in the music library. */
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';
import { importUploadedTrack } from '../pipeline/musicLibrary.js';

const CROSSFADE_SEC = 0.03;
// How far the written file may be from the length the timeline was moved by.
const LENGTH_TOLERANCE_SEC = 0.1;

/**
 * The kept audio of `cut` (songRangeCut). The join crossfades over the 15 ms on each side of the range, so the
 * result is exactly the range shorter. A range at either end leaves one part, faded so it does not click.
 */
function cutFilter({ startSec, endSec, durationSec, tail }) {
  // Count samples from the first decoded one, as the analysis does; a compressed file's timestamps start later.
  const source = '[0:a]asetpts=N/SR/TB';
  if (startSec === 0) return `${source},atrim=start=${endSec},asetpts=PTS-STARTPTS,afade=t=in:d=0.01[out]`;
  if (tail) return `${source},atrim=end=${startSec},afade=t=out:st=${Math.max(0, durationSec - CROSSFADE_SEC)}:d=${CROSSFADE_SEC}[out]`;
  const half = CROSSFADE_SEC / 2;
  return `${source},asplit[a][b];[a]atrim=end=${startSec + half}[head];[b]atrim=start=${endSec - half},asetpts=PTS-STARTPTS[rest];`
    + `[head][rest]acrossfade=d=${CROSSFADE_SEC}:c1=tri:c2=tri[out]`;
}

/** Write `sourcePath` without `cut` to a new lossless library file and answer its filename; the source stays. */
export async function cutSongFile(sourcePath, cut) {
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const outPath = join(tmpdir(), `portos-song-cut-${randomUUID()}.flac`);
  const result = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-i', sourcePath, '-filter_complex', cutFilter(cut), '-map', '[out]',
    '-c:a', 'flac', '-sample_fmt', 's16', '-map_metadata', '-1', '-y', outPath] });
  const writtenSec = result.ok ? await probeVideoDuration(outPath) : null;
  if (writtenSec == null || Math.abs(writtenSec - cut.durationSec) > LENGTH_TOLERANCE_SEC) {
    await unlink(outPath).catch(() => {});
    throw new ServerError(result.ok ? 'The song file does not match its analysis. Analyze the song again, then remove the range.' : `Could not cut the song: ${result.reason}`,
      { status: result.ok ? 409 : 500, code: 'MUSIC_VIDEO_SONG_CUT_FAILED' });
  }
  return (await importUploadedTrack(outPath, 'video-edit.flac')).filename;
}
