/** Find an ffmpeg that winget installed. Shared by the installer and the server's discovery; Node builtins only, because setup runs before npm install. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const FFMPEG_WINGET_ID = 'Gyan.FFmpeg';

/**
 * Where a winget install of ffmpeg lands: the Links alias directory (user and machine scope), or, when winget
 * could not create the alias, the package's own versioned bin directory. A server started before the install
 * has neither on PATH, so discovery looks here too (server/lib/ffmpeg/discovery.js).
 */
export function wingetFfmpegCandidates(env = process.env) {
  const roots = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet'), env.ProgramFiles && join(env.ProgramFiles, 'WinGet')].filter(Boolean);
  const candidates = roots.map((root) => join(root, 'Links', 'ffmpeg.exe'));
  for (const root of roots) {
    const packages = join(root, 'Packages');
    const listDirs = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; } };
    for (const pkg of listDirs(packages).filter((name) => name.startsWith(`${FFMPEG_WINGET_ID}_`))) {
      for (const build of listDirs(join(packages, pkg))) candidates.push(join(packages, pkg, build, 'bin', 'ffmpeg.exe'));
    }
  }
  return candidates;
}
