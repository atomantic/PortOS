// A history row describes what a render was, not what now lives at its path.
// Verify the actual file before it can authorize retirement of another copy.
import { lstat } from 'node:fs/promises';
import { basename } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { hasAudioStream, probeVideoDuration, probeVideoStreamInfo, safeUnder } from '../../lib/ffmpeg.js';

export const filmExportPath = entry => entry?.filename && basename(entry.filename) === entry.filename && safeUnder(PATHS.videos, entry.filename);
export const filmFileIdentity = info => info?.isFile() && info.size > 0 ? {
  size: info.size, modified: info.mtimeMs, changed: info.ctimeMs, device: info.dev, inode: info.ino,
} : null;
export const sameFilmFile = (a, b) => !!a && !!b && Object.keys(a).every(key => a[key] === b[key]);

async function fileIdentity(path) {
  return filmFileIdentity(await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }));
}

export async function verifiedFilmExport(entry) {
  const path = filmExportPath(entry);
  if (!path || !Number.isSafeInteger(entry.numFrames) || entry.numFrames <= 0 || !(entry.fps > 0)
    || !Number.isSafeInteger(entry.width) || !Number.isSafeInteger(entry.height) || entry.width <= 0 || entry.height <= 0) return null;
  const before = await fileIdentity(path);
  if (!before) return null;
  const [{ width, height, frameCount, fps }, duration, audio] = await Promise.all([
    probeVideoStreamInfo(path), probeVideoDuration(path), hasAudioStream(path),
  ]);
  if (width !== entry.width || height !== entry.height || !frameCount || Math.abs(frameCount - entry.numFrames) > 1
    || !fps || Math.abs(fps - entry.fps) > 0.01 || !(duration > 0) || Math.abs(duration - entry.numFrames / entry.fps) >= 0.15 || !audio) return null;
  const after = await fileIdentity(path);
  return sameFilmFile(before, after) ? after : null;
}
