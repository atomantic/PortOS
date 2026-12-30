/** The ffmpeg filter that removes the middle of a sound and crossfades the two sides (Music Video's range removal, Fit music to cut). */

/**
 * Keep `startSec`–`outSec` and `inSec`–`endSec` of `source` and join them in `[out]`. The crossfade covers half of
 * `fadeSec` on each side of both points, so the result is exactly `inSec - outSec` shorter than the kept range.
 * `source` is an input label with any filters every sample passes first. `startSec` 0 and a missing `endSec` keep that end whole.
 */
export function spliceFilter({ source, startSec = 0, outSec, inSec, endSec, fadeSec, curve }) {
  const half = fadeSec / 2;
  const head = startSec > 0 ? `atrim=start=${startSec}:end=${outSec + half},asetpts=PTS-STARTPTS` : `atrim=end=${outSec + half}`;
  const tail = `atrim=start=${inSec - half}${endSec == null ? '' : `:end=${endSec}`},asetpts=PTS-STARTPTS`;
  return `${source},asplit[a][b];[a]${head}[head];[b]${tail}[rest];`
    + `[head][rest]acrossfade=d=${fadeSec}:c1=${curve}:c2=${curve}[out]`;
}
