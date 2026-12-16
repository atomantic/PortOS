/** Fetch the Public Footage site’s published film index and fixed-origin media assets. */
import { mkdir, link, lstat, mkdtemp, rm, statfs } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { readBodyCapped } from '../../lib/safeUrlFetch.js';
import { ServerError } from '../../lib/errorHandler.js';
import { footageShotIdSchema, footageShotSchema } from '../../lib/footageArchive/validation.js';
import { footageAssetPath } from './catalog.js';

const BASE = 'https://publicfootagearchive.com';
const MiB = 1024 * 1024;
const RESERVE = 10 * 1024 * MiB;
const MP4_LIMIT = 512 * MiB;
const sourceError = (message, status = 502) => new ServerError(message, { status, code: 'FOOTAGE_SOURCE' });
let lastRequest = 0;
let pausedUntil = 0;

async function sourceResponse(path, signal, timeoutMs = 30000) {
  if (Date.now() < pausedUntil) throw sourceError('Public Footage asked us to slow down. Try again later.', 503);
  const wait = lastRequest + (path.startsWith('/api/search?') ? 2000 : 1000) - Date.now();
  if (wait > 0) await sleep(wait, undefined, { signal });
  lastRequest = Date.now();
  const response = await fetch(`${BASE}${path}`, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  }).catch(error => {
    if (signal.aborted) throw error;
    throw sourceError('Public Footage could not be reached. Rerun sync to resume.');
  });
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 429 || response.status === 503) {
    const header = response.headers.get('retry-after');
    const seconds = /^\d+$/.test(header ?? '') ? Number(header) : 0;
    const deadline = seconds ? Date.now() + seconds * 1000 : Date.parse(header);
    pausedUntil = Math.max(Date.now() + 60000, deadline || 0);
    throw sourceError('Public Footage asked us to slow down. Try again later.', 503);
  }
  throw sourceError(`Public Footage returned HTTP ${response.status}.`, response.status === 404 ? 404 : 502);
}

async function sourceJson(path, signal) {
  const response = await sourceResponse(path, signal);
  const data = await readBodyCapped(response, 4 * MiB);
  try {
    if (data) return JSON.parse(data);
  } catch { /* Normalize invalid source responses. */ }
  throw sourceError('Public Footage returned an invalid catalog response.');
}

const archiveRecord = (item, id) => {
  const arc = /^gov\.archives\.arc\.(\d+)$/.exec(item);
  return arc ? `https://catalog.archives.gov/id/${arc[1]}` : `${BASE}/search/?shot=${id}`;
};

export function convertPublicFootageIndex(films, reportedCount) {
  if (!Array.isArray(films) || !Number.isSafeInteger(reportedCount) || reportedCount <= 0) {
    throw sourceError('Public Footage did not return its expected film index.');
  }
  const entries = new Map();
  for (const film of films) {
    if (!Array.isArray(film?.shots)) continue;
    for (const raw of film.shots) {
      const id = footageShotIdSchema.safeParse(raw?.id);
      if (!id.success) continue;
      const description = typeof raw.caption === 'string' ? raw.caption.slice(0, 1500) : undefined;
      const shot = footageShotSchema.safeParse({
        id: id.data,
        title: description?.slice(0, 140) || film.title,
        description,
        collection: film.title,
        year: film.year || undefined,
        durationSeconds: raw.length,
        // Browser preview offsets are not original-reel timecodes.
        sourceUrl: archiveRecord(film.item, id.data),
        rights: 'review-needed',
        sourceIndexed: true,
        credit: ['U.S. National Archives', film.maker, film.item].filter(Boolean).join(' · '),
      });
      if (shot.success) entries.set(id.data, shot.data);
    }
  }
  if (!entries.size || entries.size > reportedCount) throw sourceError('Public Footage returned an inconsistent film index.');
  return [...entries.values()];
}

export async function fetchPublicFootageIndex(signal) {
  const about = await sourceJson('/data/about.json', signal);
  const films = await sourceJson('/data/films.json', signal);
  return { reportedCount: about?.shots, shots: convertPublicFootageIndex(films, about?.shots) };
}

export async function browsePublicFootage(reportedCount, signal) {
  const shots = await sourceJson('/api/search?in=&q=', signal);
  // This is the site's anonymous browse feed; results are random, not pages.
  return Array.isArray(shots) && !shots.length ? [] : convertPublicFootageIndex([{ title: 'Public Footage', shots }], reportedCount);
}

async function checkDownloadRights(id, signal) {
  const { shot } = await sourceJson(`/api/shot?in=&id=${id}`, signal);
  if (shot?.id !== id || !/^public domain\b/i.test(shot.rights ?? '')) {
    return false;
  }
  return true;
}

function mediaInspector(kind, limit, expected) {
  let length = 0;
  let header = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, callback) {
      length += chunk.length;
      if (length > limit) return callback(sourceError('The source file exceeds the archive download limit.'));
      if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)]);
      callback(null, chunk);
    },
    flush(callback) {
      const valid = kind === 'poster'
        ? header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
        : header.toString('ascii', 4, 8) === 'ftyp';
      callback(!valid || length !== expected ? sourceError('Public Footage returned incomplete or invalid media.') : undefined);
    },
  });
}

export async function storeSourceAsset(id, kind, signal) {
  if (!footageShotIdSchema.safeParse(id).success) throw sourceError('Invalid archive clip ID.');
  const file = footageAssetPath(id, kind);
  if (await lstat(file).then(info => info.isFile() && info.size > 0, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  })) return 'existing';
  if (kind === 'video' && !await checkDownloadRights(id, signal)) return 'rights';
  const folder = dirname(file);
  await mkdir(folder, { recursive: true });
  const limit = kind === 'poster' ? 2 * MiB : MP4_LIMIT;
  const stats = await statfs(folder);
  if (stats.bsize * stats.bavail < RESERVE + limit) {
    throw sourceError('Sync paused to keep at least 10 GiB free on the archive volume.', 507);
  }
  const response = await sourceResponse(kind === 'poster' ? `/media/${id}.jpg` : `/download/${id}`, signal, 180000);
  const mime = kind === 'poster' ? 'image/jpeg' : 'video/mp4';
  const expected = Number(response.headers.get('content-length'));
  if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== mime || !Number.isSafeInteger(expected) || expected < 12 || expected > limit || !response.body) {
    await response.body?.cancel();
    throw sourceError('Public Footage did not return a supported media file of a known size.');
  }
  const staging = await mkdtemp(join(folder, '.incoming-'));
  try {
    const partial = join(staging, basename(file));
    await pipeline(response.body, mediaInspector(kind, limit, expected), createWriteStream(partial, { flags: 'wx' }), { signal });
    // A completed file appears all at once and cannot replace an existing local clip.
    await link(partial, file);
    return 'saved';
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}
