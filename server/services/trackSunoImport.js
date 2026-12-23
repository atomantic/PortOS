/**
 * Track import from a Suno song link — the Suno sibling of the YouTube import
 * (trackYoutubeImport.js). Reads the song page for its title, lyrics and style,
 * downloads the song's audio from Suno, lands it in the shared music library
 * (data/music/), and creates a Track carrying that metadata.
 *
 * Same job contract as the YouTube import so the client drives both through one
 * slot: kickoff returns a jobId at once, the work runs detached, and progress
 * streams over SSE. Terminal frames: `{ type: 'complete', trackId, track, renderId, source, reused?, takeCandidate? }`,
 * `{ type: 'error', error }`, or `{ type: 'canceled' }`. With a `trackId` the song
 * becomes a new take of that track instead of a new track.
 */

import { randomUUID } from 'crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { extname, join } from 'path';
import { CANCEL_ALREADY_TERMINAL } from '../lib/cancelResponse.js';
import { ServerError } from '../lib/errorHandler.js';
import { shortId } from '../lib/fileUtils.js';
import { findFfmpeg, probeVideoDuration, runFfmpegProcess } from '../lib/ffmpeg.js';
import { broadcastSse, attachSseClient as attachSse, closeJobAfterDelay } from '../lib/sseUtils.js';
import { fetchPublicBinary } from '../lib/safeUrlFetch.js';
import {
  isSunoSongUrl, normalizeSunoSongId, sunoCdnAudioUrl, sunoCdnVideoUrl, parseSunoSongPage, SUNO_URL_INVALID_MESSAGE,
} from '../lib/sunoSong.js';
import { fetchSunoSongPage, resolveSunoSongId, SUNO_FETCH_HEADERS as HEADERS } from './sunoShareLink.js';
import { importUploadedTrack, MUSIC_UPLOAD_MAX_BYTES } from './pipeline/musicLibrary.js';
import { createTrack, listTracks, mutateTrackRenders } from './tracks/index.js';
import { RENDER_SOURCES, selectRenderPatch } from './tracks/logic.js';
import { trackedRenderMap } from './renderActivity.js';
import { appendImportedTake, suggestTakeTarget } from './tracks/importTake.js';
import { requireTrack } from './tracks/requireTrack.js';

const AUDIO_TIMEOUT_MS = 5 * 60 * 1000;
// The song's video carries a picture track too, so it may run well past the audio cap.
const VIDEO_MAX_BYTES = 250 * 1024 * 1024;

// Suno's CDN serves audio/mpeg; a missing type or octet-stream is still worth probing.
const isAudioResponse = (contentType) => {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return !type || type.startsWith('audio/') || type === 'video/mp4' || type === 'application/octet-stream';
};

const isVideoResponse = (contentType) => {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return !type || type === 'video/mp4' || type === 'application/octet-stream';
};

// The first source that answers with audio, or null when Suno refuses them all.
async function fetchSongAudio(urls) {
  for (const url of [...new Set(urls.filter(Boolean))]) {
    const res = await fetchPublicBinary(url, {
      timeoutMs: AUDIO_TIMEOUT_MS, headers: HEADERS, maxBytes: MUSIC_UPLOAD_MAX_BYTES, throwOnUnsafe: false,
    });
    if (res?.buffer?.byteLength && isAudioResponse(res.contentType)) return res;
  }
  return null;
}

// Copy the video's audio track out (Suno's is AAC); transcode only if a copy fails.
async function extractAudio(videoPath, outPath, signal) {
  const bin = await findFfmpeg();
  if (!bin) throw new Error('Suno only offers this song as a video, and ffmpeg is needed to take its audio out');
  for (const codec of [['-c:a', 'copy'], ['-c:a', 'aac', '-b:a', '256k']]) {
    const res = await runFfmpegProcess({ bin, signal, args: ['-y', '-i', videoPath, '-vn', '-map', '0:a:0', ...codec, outPath] });
    if (res.ok || signal?.aborted) return;
    console.warn(`⚠️ Suno audio extract (${codec[1]}) failed: ${res.reason}`);
  }
  throw new Error('Could not take the audio out of the video Suno offers for this song');
}

// The browser export's budget here. The autopilot allows 10 minutes, but a
// signed-out browser shows no usable Download menu (no sign-in redirect), so
// only a timeout ends that wait; an import should fall back long before then.
const BROWSER_EXPORT_TIMEOUT_MS = 90_000;
// The whole browser leg, including its wait in the shared browser queue
// (behind an autopilot song or a publish draft), which the export's own
// budget doesn't count. Mutable for tests.
const limits = { browserWaitMs: 2 * 60 * 1000, styleReadMs: 60 * 1000 };
// Never mask a failed identity or decode check with lower-quality audio.
const INVALID_EXPORT_CODES = new Set(['SUNO_AUDIO_INVALID', 'SUNO_AUDIO_WRONG_SONG', 'SUNO_AUDIO_UNVERIFIED']);

// Export the song through the signed-in PortOS Browser, the same export the
// autopilot uses, so a private or unpublished song in the user's own Suno
// library imports too. Resolves the page HTML it saw (for title and lyrics).
async function exportThroughBrowser(songId, outPath, signal, allowUnlock) {
  const { generateSunoSong } = await import('./musicVideo/autonomous/autonomousSuno.js');
  // Its own signal: a cancel or the wait budget running out stops it, and a
  // queued export sees the aborted signal when its turn comes and exits.
  const exportAbort = new AbortController();
  const stop = () => exportAbort.abort();
  if (signal.aborted) stop();
  signal.addEventListener('abort', stop, { once: true });
  let timer;
  let html = '';
  const exported = generateSunoSong({}, {
    songIds: [songId], allowUnlock, signal: exportAbort.signal, timeoutMs: BROWSER_EXPORT_TIMEOUT_MS,
    onSongPage: (pageHtml) => { html = pageHtml; },
    // Keep the export out of the library until it passes this import's checks,
    // and never let an export that finishes after its leg gave up overwrite
    // what the next route wrote.
    importAudio: async (path) => {
      if (!exportAbort.signal.aborted) await copyFile(path, outPath);
      return { filename: null, sizeBytes: 0 };
    },
  });
  exported.catch(() => {});
  try {
    await Promise.race([exported, new Promise((_, reject) => {
      exportAbort.signal.addEventListener('abort', () => reject(new Error(signal.aborted
        ? 'cancelled'
        : `the PortOS Browser did not finish the export within ${Math.round(limits.browserWaitMs / 1000)}s`)), { once: true });
      if (exportAbort.signal.aborted) reject(new Error('cancelled'));
      timer = setTimeout(stop, limits.browserWaitMs);
    })]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  return html;
}

// Prefer the signed-in page's style when it states the excluded styles.
const mergeStyle = (song, signedIn) => (signedIn.excludedStylesKnown
  ? signedIn.style || song.style : song.style || signedIn.style);

/**
 * Fill in what the anonymous page left out about a song's style. Suno keeps a
 * song's excluded styles out of the page it serves to anonymous visitors, so
 * when the page says nothing about them the signed-in PortOS Browser reads the
 * owner's view. Best effort: a signed-out or busy browser keeps the anonymous
 * style.
 */
async function withSignedInStyle(song, songId, signal) {
  if (song.excludedStylesKnown) return song;
  const abort = new AbortController();
  const stop = () => abort.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, limits.styleReadMs);
  try {
    const { readSunoSongPage } = await import('./musicVideo/autonomous/autonomousSuno.js');
    const read = readSunoSongPage(songId, { signal: abort.signal });
    read.catch(() => {});
    const html = await Promise.race([read, new Promise((_, reject) => {
      abort.signal.addEventListener('abort', () => reject(new Error('the PortOS Browser did not read the song page in time')), { once: true });
    })]);
    const signedIn = parseSunoSongPage(html, songId);
    return { ...song, style: mergeStyle(song, signedIn), excludedStylesKnown: signedIn.excludedStylesKnown };
  } catch (err) {
    console.warn(`⚠️ Suno style ${songId.slice(0, 8)}: kept the public style (${err?.message || err})`);
    return song;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * The full Suno style of a song link, excluded styles included, for refreshing
 * a song that was imported before they were captured. Throws 400 for a link
 * that isn't a Suno song and 404 when Suno shows no style for it.
 */
export async function readSunoSongStyle(url) {
  if (!isSunoSongUrl(url)) throw new ServerError(SUNO_URL_INVALID_MESSAGE, { status: 400, code: 'SUNO_URL_INVALID' });
  const songId = await resolveSunoSongId(url.trim());
  const song = await withSignedInStyle(parseSunoSongPage(await fetchSunoSongPage(songId) || '', songId), songId);
  if (!song.style) throw new ServerError('Suno shows no style for that song', { status: 404, code: 'SUNO_STYLE_NOT_FOUND' });
  return { style: song.style, excludedStylesKnown: song.excludedStylesKnown };
}

// Take the audio from the song's public video, which stays downloadable
// without signing in even when Suno withholds the audio file.
async function audioFromPublicVideo(songId, dir, outPath, signal, onExtracting) {
  const video = await fetchPublicBinary(sunoCdnVideoUrl(songId), {
    timeoutMs: AUDIO_TIMEOUT_MS, headers: HEADERS, maxBytes: VIDEO_MAX_BYTES, throwOnUnsafe: false,
  });
  if (signal.aborted) return;
  if (!video?.buffer?.byteLength || !isVideoResponse(video.contentType)) throw new Error('its public video was refused too');
  onExtracting();
  const videoPath = join(dir, 'song.mp4');
  await writeFile(videoPath, video.buffer);
  await extractAudio(videoPath, outPath, signal);
}

// The take on this track that still holds the song's audio, preferring the one
// already playing. A render without an id or a file cannot be selected.
function matchingSunoRender(track, songId) {
  const id = normalizeSunoSongId(songId);
  if (!id || !track) return null;
  const renders = Array.isArray(track.renders) ? track.renders : [];
  const matches = renders.filter((render) => render?.id && render.audioFilename && normalizeSunoSongId(render.sunoSongId) === id);
  if (matches.length === 0) return null;
  return matches.find((render) => render.audioFilename === track.audioFilename) || matches[matches.length - 1];
}

// A live track whose render history still names this Suno song, or null.
function liveTrackForSunoSong(tracks, songId) {
  if (!normalizeSunoSongId(songId)) return null;
  for (const track of Array.isArray(tracks) ? tracks : []) {
    if (!track || track.deleted === true) continue;
    if (matchingSunoRender(track, songId)) return track;
  }
  return null;
}

// One import of a song at a time. Two links resolving together would otherwise
// both miss the library and each create a track.
const songImportTails = new Map();

function acquireSunoSongImport(songId) {
  const previous = songImportTails.get(songId) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  songImportTails.set(songId, gate);
  return previous.then(() => () => {
    release();
    if (songImportTails.get(songId) === gate) songImportTails.delete(songId);
  });
}

// Hand back the track with the matching take playing. Selecting it is a write
// only when the track is currently on a different file.
function trackReadyForSunoSong(trackId, songId) {
  return mutateTrackRenders(trackId, (track) => {
    const render = matchingSunoRender(track, songId);
    if (!render || render.audioFilename === track.audioFilename) return null;
    const patch = selectRenderPatch(track, render.id);
    return patch ? { patch } : null;
  });
}

// jobId -> { clients, lastPayload, status, canceled }
const importJobs = trackedRenderMap('track-suno-import', { noun: 'Suno track import' });

export const attachSunoImportSseClient = (jobId, res) => attachSse(importJobs, jobId, res);

export const __testing = { importJobs, limits };

/** Cancel an in-flight import, or report a conflict for a retained finished job. */
export function cancelSunoImport(jobId) {
  const job = importJobs.get(jobId);
  if (!job) return false;
  if (job.canceled || job.status !== 'running') return CANCEL_ALREADY_TERMINAL;
  job.canceled = true;
  job.abort.abort(); // stops an audio extraction in flight
  return true;
}

/**
 * Kick off a Suno song import. Throws 400 for a URL that isn't a Suno song
 * link; everything after that runs detached and reports over SSE.
 */
export async function startSunoImport(url, { trackId } = {}) {
  if (!isSunoSongUrl(url)) throw new ServerError(SUNO_URL_INVALID_MESSAGE, { status: 400, code: 'SUNO_URL_INVALID' });
  if (trackId) await requireTrack(trackId);

  const jobId = randomUUID();
  const job = { id: jobId, status: 'running', clients: [], canceled: false, abort: new AbortController() };
  importJobs.set(jobId, job);
  console.log(`🎶 Suno import ${shortId(jobId)} — host=${URL.parse(url)?.hostname}`);

  (async () => {
    let dir = null;
    const abortIfCanceled = () => {
      if (!job.canceled) return false;
      console.log(`🛑 Suno import ${shortId(jobId)} cancelled`);
      broadcastSse(job, { type: 'canceled' });
      return true;
    };
    try {
      broadcastSse(job, { type: 'progress', percent: 5, stage: 'reading' });
      const songId = await resolveSunoSongId(url.trim());
      if (abortIfCanceled()) return;
      const releaseSong = await acquireSunoSongImport(songId);
      try {
        if (abortIfCanceled()) return;
        // Match before any download. Takes imported before the id was recorded carry none.
        const library = await listTracks();
        // The chosen track first, so its own take answers when another holds the song too.
        const existing = liveTrackForSunoSong([...library.filter((t) => t.id === trackId), ...library], songId);
        if (abortIfCanceled()) return;
        // Importing a take leaves every track's playing take alone.
        const trackToReuse = existing && !trackId ? await trackReadyForSunoSong(existing.id, songId) : existing;
        if (abortIfCanceled()) return;
        const reusedRender = matchingSunoRender(trackToReuse, songId);
        if (reusedRender) {
          console.log(`⏭️ Suno import ${shortId(jobId)} already in the library — track=${shortId(trackToReuse.id)}`);
          broadcastSse(job, { type: 'complete', trackId: trackToReuse.id, track: trackToReuse, renderId: reusedRender.id, source: 'suno', reused: true });
          return;
        }
        // The page only adds metadata; a page Suno won't serve still imports the audio.
        const html = await fetchSunoSongPage(songId);
        if (abortIfCanceled()) return;

        broadcastSse(job, { type: 'progress', percent: 20, stage: 'downloading' });
        let song = parseSunoSongPage(html || '', songId);
        dir = await mkdtemp(join(tmpdir(), 'portos-sunoimport-'));
        let tempPath = join(dir, 'song.wav');
        broadcastSse(job, { type: 'progress', percent: 30, stage: 'exporting' });
        const exported = await exportThroughBrowser(songId, tempPath, job.abort.signal, !song.title)
          .then((page) => ({ page }), (error) => ({ error }));
        if (abortIfCanceled()) return;
        if (!exported.error) {
          const signedIn = parseSunoSongPage(exported.page, songId);
          song = { ...song, title: song.title || signedIn.title, lyrics: song.lyrics || signedIn.lyrics,
            style: mergeStyle(song, signedIn), excludedStylesKnown: song.excludedStylesKnown || Boolean(signedIn.title || signedIn.style) };
        } else {
          const failure = exported.error;
          if (INVALID_EXPORT_CODES.has(failure.code)) throw failure;
          // Keep public-only links usable. A late browser export can only write song.wav.
          broadcastSse(job, { type: 'progress', percent: 50, stage: 'downloading' });
          const audio = await fetchSongAudio([song.audioUrl, sunoCdnAudioUrl(songId)]);
          if (abortIfCanceled()) return;
          if (audio) {
            tempPath = join(dir, `song.${/mp4|m4a|aac/i.test(audio.contentType) ? 'm4a' : 'mp3'}`);
            await writeFile(tempPath, audio.buffer);
          } else {
            tempPath = join(dir, 'song.m4a');
            await audioFromPublicVideo(songId, dir, tempPath, job.abort.signal, () => {
              broadcastSse(job, { type: 'progress', percent: 70, stage: 'extracting' });
            }).catch((err) => {
              if (!job.abort.signal.aborted) throw new Error(`Suno would not hand over this song's audio. For a private or unpublished song, sign in to Suno in the PortOS Browser and try again (${failure.message}; ${err.message})`);
            });
            if (abortIfCanceled()) return;
          }
        }

        // Read the signed-in style only if the export left it unknown.
        song = await withSignedInStyle(song, songId, job.abort.signal);
        if (abortIfCanceled()) return;
        broadcastSse(job, { type: 'progress', percent: 90, stage: 'importing' });
        const title = song.title || 'Suno song';
        const ext = extname(tempPath);
        // Probe before the library import so a file ffprobe can't read never lands there.
        const durationSec = await probeVideoDuration(tempPath).catch(() => null);
        if (!durationSec) throw new Error('The file Suno sent back is not playable audio');
        const { filename } = await importUploadedTrack(tempPath, `${title}${ext}`);
        const take = {
          audioFilename: filename, durationSec, source: RENDER_SOURCES.SUNO,
          prompt: song.style, authoredPrompt: song.style, lyrics: song.lyrics,
          sunoSongId: songId, ...(song.title ? { title: song.title } : {}),
        };
        let landed;
        if (trackId) landed = await appendImportedTake(trackId, take);
        else {
          const track = await createTrack({ title, lyrics: song.lyrics, prompt: song.style, audioFilename: filename, durationSec, renders: [take] });
          const takeCandidate = await suggestTakeTarget(track).catch(() => null);
          landed = { track, renderId: track.renders?.[0]?.id, ...(takeCandidate ? { takeCandidate } : {}) };
        }

        console.log(`🎶 Suno import ${shortId(jobId)} complete — track=${shortId(landed.track.id)}`);
        broadcastSse(job, { type: 'complete', trackId: landed.track.id, ...landed, source: 'suno' });
      } finally {
        releaseSong();
      }
    } catch (err) {
      console.error(`❌ Suno import ${shortId(jobId)} failed: ${err?.message || err}`);
      broadcastSse(job, { type: 'error', error: err?.message || String(err) });
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      job.status = 'done';
      closeJobAfterDelay(importJobs, jobId);
    }
  })();

  return { jobId };
}
