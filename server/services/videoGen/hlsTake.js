/**
 * Save a hosted render delivered as an HLS playlist: copy every file it names, then remux the copies to MP4.
 *
 * ffmpeg skips a segment it cannot download and still reports success, so a dropped connection would
 * leave a gap in a paid take. Each file is read whole through the hosted runner's repeating download
 * first, and ffmpeg only ever opens those local copies.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { runFfmpegProcess } from '../../lib/ffmpeg.js';

const isPlaylist = (bytes) => bytes.subarray(0, 7).toString('latin1') === '#EXTM3U';

/** Copy `url` and everything it names into `dir`; returns the local name of the first file. `read(url)` resolves its bytes. */
async function copyHlsFiles({ url, dir, read }) {
  const names = new Map();
  const nameFor = (ref, base) => {
    const { href, protocol, pathname } = new URL(ref, base);
    if (protocol !== 'https:') throw new Error('The playlist names a file that is not served over HTTPS');
    if (!names.has(href)) names.set(href, `${names.size}${/^\.[a-z0-9]{1,5}$/i.test(extname(pathname)) ? extname(pathname) : '.ts'}`);
    return names.get(href);
  };
  const first = nameFor(url);
  // A map visits entries added while it is iterated: a master playlist's variants, then their segments.
  for (const [href, name] of names) {
    let bytes = await read(href);
    if (isPlaylist(bytes)) {
      bytes = bytes.toString('utf8').split(/\r?\n/).map((line) => (line.startsWith('#')
        ? line.replace(/URI="([^"]+)"/g, (_, ref) => `URI="${nameFor(ref, href)}"`)
        : line.trim() && nameFor(line.trim(), href))).join('\n');
    }
    await writeFile(join(dir, name), bytes);
  }
  return first;
}

/** Resolves to runFfmpegProcess's `{ ok, reason }`; a file that cannot be read rejects with its own error. */
export async function saveHlsTake({ url, read, outPath, bin, signal, timeoutMs }) {
  const dir = await mkdtemp(join(tmpdir(), 'portos-hls-take-'));
  try {
    const playlist = await copyHlsFiles({ url, dir, read });
    return await runFfmpegProcess({
      bin, signal, timeoutMs, label: 'hls-take',
      args: ['-v', 'error', '-protocol_whitelist', 'file,crypto', '-allowed_extensions', 'ALL', '-i', join(dir, playlist),
        '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', '-y', outPath],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
