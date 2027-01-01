/**
 * Track import from a Suno song link — the Suno sibling of the YouTube import
 * (trackYoutubeImport.js). Reads the song page for its title, lyrics and style,
 * downloads the song's audio from Suno, lands it in the shared music library
 * (data/music/), and creates a Track carrying that metadata.
 *
 * Same job contract as the YouTube import so the client drives both through one
 * slot: kickoff returns a jobId at once, the work runs detached, and progress
 * streams over SSE. Progress frames carry `{ percent, message }`, the message
 * being the line to show. Terminal frames: `{ type: 'complete', trackId, track, renderId, source, reused?, takeCandidate? }`,
 * `{ type: 'error', error }`, or `{ type: 'canceled' }`. With a `trackId` the song
 * becomes a new take of that track instead of a new track.
 */

import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { awaitWithAbort, withAbortTimeout } from '../lib/abortTimeout.js';
import { CANCEL_ALREADY_TERMINAL } from '../lib/cancelResponse.js';
import { ServerError } from '../lib/errorHandler.js';
import { FFMPEG_MISSING_MESSAGE } from '../lib/ffmpeg/missing.js';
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
async function fetchSongAudio(urls, signal) {
  for (const url of [...new Set(urls.filter(Boolean))]) {
    const res = await fetchPublicBinary(url, {
      timeoutMs: AUDIO_TIMEOUT_MS, headers: HEADERS, maxBytes: MUSIC_UPLOAD_MAX_BYTES, throwOnUnsafe: false, signal,
    });
    if (res?.buffer?.byteLength && isAudioResponse(res.contentType)) return res;
  }
  return null;
}

// Copy the video's audio track out (Suno's is AAC); transcode only if a copy fails.
async function extractAudio(videoPath, outPath, signal) {
  const bin = await findFfmpeg();
  if (!bin) throw new Error(`Suno only offers this song as a video. ${FFMPEG_MISSING_MESSAGE}`);
  for (const codec of [['-c:a', 'copy'], ['-c:a', 'aac', '-b:a', '256k']]) {
    const res = await runFfmpegProcess({ bin, signal, args: ['-y', '-i', videoPath, '-vn', '-map', '0:a:0', ...codec, outPath] });
    if (res.ok || signal?.aborted) return;
    console.warn(`⚠️ Suno audio extract (${codec[1]}) failed: ${res.reason}`);
  }
  throw new Error('Could not take the audio out of the video Suno offers for this song');
}

// How long this import lets a browser step hang before it stops there: a
// signed-out page can show no menu and no redirect, so only time ends that
// wait. Where Suno itself works (`patient` below) the export's own deadline
// applies (autonomousSuno.js).
const STEP_TIMEOUT_MS = 20_000;
// Opening a tab and loading Suno's page is slow on a busy machine.
const OPEN_TIMEOUT_MS = 60_000;
// A public link has another route to its audio, so it does not queue for long.
const PUBLIC_QUEUE_TIMEOUT_MS = 2 * 60 * 1000;
const STYLE_READ_TIMEOUT_MS = 60 * 1000;

const OPENING = 'Opening the song in the PortOS Browser';
const ASKING = 'Asking Suno for the WAV. Leave its tab in front for a moment';
const PREPARING = 'Suno is preparing the WAV. This can take a few minutes';
const CHECKING = 'Checking the WAV';
// Each step of the browser export (generateSunoSong's `onStage`): the line the
// page shows meanwhile, and what to say when the import stopped there.
// `patient: 'private'` waits without a limit only when the song has no other route.
const BROWSER_STEPS = {
  'browser-queue': { percent: 10, message: 'Waiting for the PortOS Browser to finish other work', stopped: 'the PortOS Browser was still busy with other work', patient: 'private', timeoutMs: PUBLIC_QUEUE_TIMEOUT_MS },
  'connect-browser': { percent: 15, message: OPENING, stopped: 'the PortOS Browser did not answer', timeoutMs: OPEN_TIMEOUT_MS },
  'open-song': { percent: 20, message: OPENING, stopped: "the song's Suno page did not open", timeoutMs: OPEN_TIMEOUT_MS },
  'read-page': { percent: 20, message: OPENING, stopped: "the song's Suno page did not load", timeoutMs: OPEN_TIMEOUT_MS },
  'find-song-menu': { percent: 25, message: OPENING, stopped: "the song's own menu did not appear on its Suno page" },
  'check-song': { percent: 25, message: OPENING, stopped: "the song's Suno page did not answer" },
  generating: { percent: 25, message: 'Suno is still making this song', stopped: 'Suno did not finish making it', patient: true },
  'open-options': { percent: 30, message: ASKING, stopped: "the song's own menu did not open on its Suno page" },
  'open-download': { percent: 30, message: ASKING, stopped: "the song's menu on Suno offered no Download" },
  dialog: { percent: 30, message: ASKING, stopped: "Suno's Download dialog could not be set to WAV" },
  'check-unlock': { percent: 30, message: ASKING, stopped: 'Suno asks for a download unlock, which a public link never spends' },
  'start-download': { percent: 35, message: PREPARING, stopped: 'Suno did not offer the finished WAV', patient: 'private' },
  'wait-download': { percent: 40, message: PREPARING, stopped: 'the WAV did not arrive from Suno', patient: true },
  'save-download': { percent: 45, message: CHECKING, stopped: 'the WAV could not be saved', patient: true },
  'check-download': { percent: 45, message: CHECKING, stopped: 'the PortOS Browser could not finish the download', patient: true },
  'validate-audio': { percent: 45, message: CHECKING, stopped: 'the WAV could not be checked', patient: true },
  'identify-audio': { percent: 45, message: CHECKING, stopped: 'the WAV could not be checked', patient: true },
};
const browserStep = (name) => BROWSER_STEPS[name] || BROWSER_STEPS.dialog;

// Never mask a failed identity or decode check with lower-quality audio.
const INVALID_EXPORT_CODES = new Set(['SUNO_AUDIO_INVALID', 'SUNO_AUDIO_WRONG_SONG', 'SUNO_AUDIO_UNVERIFIED']);

/**
 * Export the song through the signed-in PortOS Browser, the same export the
 * autopilot uses, so a private or unpublished song in the user's own Suno
 * library imports too. Resolves `{ page, failure }`: the page HTML it saw (for
 * the title, lyrics and style, also after a failed export) and, when no WAV was
 * written to `outPath`, the step it stopped at and the error.
 */
async function exportThroughBrowser(songId, outPath, { signal, isPublic, onStep }) {
  const { generateSunoSong } = await import('./musicVideo/autonomous/autonomousSuno.js');
  // Its own signal: a cancel or a step that hangs stops it, and a queued
  // export sees the aborted signal when its turn comes and exits.
  const exportAbort = new AbortController();
  const cancel = () => exportAbort.abort(signal.reason);
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel, { once: true });
  let page = '';
  let step;
  let timer;
  const enter = (name) => {
    if (exportAbort.signal.aborted) return;
    step = name;
    clearTimeout(timer);
    const { patient, timeoutMs = STEP_TIMEOUT_MS } = browserStep(name);
    if (patient !== true && !(patient === 'private' && !isPublic)) {
      timer = setTimeout(() => exportAbort.abort(Object.assign(new Error('step timed out'), { code: 'SUNO_IMPORT_STEP_TIMEOUT' })), timeoutMs);
    }
    onStep(browserStep(name));
  };
  enter('browser-queue');
  try {
    await awaitWithAbort(generateSunoSong({}, {
      songIds: [songId], linked: true, allowUnlock: !isPublic, signal: exportAbort.signal, onStage: enter,
      onSongPage: (html) => { page = html; },
      // Keep the export out of the library until it passes this import's checks,
      // and never let an export that finishes after its leg gave up overwrite
      // what the next route wrote.
      importAudio: async (path) => {
        if (!exportAbort.signal.aborted) await copyFile(path, outPath);
        return { filename: null, sizeBytes: 0 };
      },
    }), exportAbort.signal);
    return { page, failure: null };
  } catch (error) {
    return { page, failure: { step, error } };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

// What the user reads when neither the browser nor the public routes gave the audio.
function notImportedMessage({ step, error }) {
  if (error.code === 'PORTOS_BROWSER_UNAVAILABLE') return `Suno gives out this song's audio only to your account. ${error.message}`;
  if (error.code === 'PUBLISH_LOGIN_REQUIRED') {
    return "The PortOS Browser is signed out of Suno, and Suno gives out this song's audio only to your account. Sign in to Suno in the PortOS Browser, then import the song again.";
  }
  return `The song was not imported: ${browserStep(step).stopped}. Try again, or download the WAV on Suno and upload it.`;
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
async function withSignedInStyle(song, songId) {
  if (song.excludedStylesKnown) return song;
  try {
    const { readSunoSongPage } = await import('./musicVideo/autonomous/autonomousSuno.js');
    const html = await withAbortTimeout(STYLE_READ_TIMEOUT_MS, (signal) => awaitWithAbort(readSunoSongPage(songId, { signal }), signal));
    const signedIn = parseSunoSongPage(html, songId);
    return { ...song, style: mergeStyle(song, signedIn), excludedStylesKnown: signedIn.excludedStylesKnown };
  } catch (err) {
    console.log(`⏭️ Suno style: kept the public style (${err?.code || err?.name || 'unknown'})`);
    return song;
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
// without signing in even when Suno withholds the audio file. Resolves false
// when Suno refuses the video too.
async function audioFromPublicVideo(songId, dir, outPath, signal, onExtracting) {
  const video = await fetchPublicBinary(sunoCdnVideoUrl(songId), {
    timeoutMs: AUDIO_TIMEOUT_MS, headers: HEADERS, maxBytes: VIDEO_MAX_BYTES, throwOnUnsafe: false, signal,
  });
  signal.throwIfAborted();
  if (!video?.buffer?.byteLength || !isVideoResponse(video.contentType)) return false;
  onExtracting();
  const videoPath = join(dir, 'song.mp4');
  await writeFile(videoPath, video.buffer);
  await extractAudio(videoPath, outPath, signal);
  return true;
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
  const { promise: gate, resolve: release } = Promise.withResolvers();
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

/** Cancel an in-flight import, or report a conflict for a retained finished job. */
export function cancelSunoImport(jobId) {
  const job = importJobs.get(jobId);
  if (!job) return false;
  if (job.canceled || job.status !== 'running') return CANCEL_ALREADY_TERMINAL;
  job.canceled = true;
  job.abort.abort(); // ends the step in flight, also a wait for the browser or for Suno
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
    const { signal } = job.abort;
    const progress = (percent, message) => broadcastSse(job, { type: 'progress', percent, message });
    try {
      progress(5, 'Reading the song on Suno');
      const songId = await awaitWithAbort(resolveSunoSongId(url.trim()), signal);
      if (songImportTails.has(songId)) progress(5, 'Waiting for another import of this song');
      const turn = acquireSunoSongImport(songId);
      const releaseSong = await awaitWithAbort(turn, signal).catch((err) => {
        void turn.then((release) => release()); // a cancelled wait still gives its turn to the next import
        throw err;
      });
      try {
        // Match before any download. Takes imported before the id was recorded carry none.
        const library = await listTracks();
        // The chosen track first, so its own take answers when another holds the song too.
        const existing = liveTrackForSunoSong([...library.filter((t) => t.id === trackId), ...library], songId);
        signal.throwIfAborted();
        // Importing a take leaves every track's playing take alone.
        const trackToReuse = existing && !trackId ? await trackReadyForSunoSong(existing.id, songId) : existing;
        signal.throwIfAborted();
        const reusedRender = matchingSunoRender(trackToReuse, songId);
        if (reusedRender) {
          console.log(`⏭️ Suno import ${shortId(jobId)} already in the library — track=${shortId(trackToReuse.id)}`);
          broadcastSse(job, { type: 'complete', trackId: trackToReuse.id, track: trackToReuse, renderId: reusedRender.id, source: 'suno', reused: true });
          return;
        }
        // The page only adds metadata; a page Suno won't serve still imports the audio.
        const html = await awaitWithAbort(fetchSunoSongPage(songId), signal);
        let song = parseSunoSongPage(html || '', songId);
        dir = await mkdtemp(join(tmpdir(), 'portos-sunoimport-'));
        let tempPath = join(dir, 'song.wav');
        const { page, failure } = await exportThroughBrowser(songId, tempPath, {
          signal, isPublic: Boolean(song.title), onStep: ({ percent, message }) => progress(percent, message),
        });
        signal.throwIfAborted();
        // The signed-in page carries a private song's text, and the excluded styles Suno hides from visitors.
        const signedIn = parseSunoSongPage(page, songId);
        song = { ...song, title: song.title || signedIn.title, lyrics: song.lyrics || signedIn.lyrics, style: mergeStyle(song, signedIn) };
        if (failure) {
          // Never the error's own text: a page error can carry the song's link.
          console.log(`⏭️ Suno import ${shortId(jobId)}: no WAV, stopped at ${failure.step} (${failure.error.context?.reason || failure.error.code || failure.error.name})`);
          if (INVALID_EXPORT_CODES.has(failure.error.code)) throw failure.error;
          // Keep public-only links usable. A late browser export can only write song.wav.
          progress(50, 'Getting the public audio');
          const audio = await fetchSongAudio([song.audioUrl, sunoCdnAudioUrl(songId)], signal);
          signal.throwIfAborted();
          if (audio) {
            tempPath = join(dir, `song.${/mp4|m4a|aac/i.test(audio.contentType) ? 'm4a' : 'mp3'}`);
            await writeFile(tempPath, audio.buffer);
          } else {
            tempPath = join(dir, 'song.m4a');
            const found = await audioFromPublicVideo(songId, dir, tempPath, signal, () => progress(70, "Taking the audio out of the song's public video"));
            if (!found) throw Object.assign(new Error(notImportedMessage(failure)), { livePath: failure.error.context?.livePath });
          }
        }
        signal.throwIfAborted();
        progress(90, 'Adding the song to the library');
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
      if (job.canceled) {
        console.log(`🛑 Suno import ${shortId(jobId)} cancelled`);
        broadcastSse(job, { type: 'canceled' });
        return;
      }
      console.error(`❌ Suno import ${shortId(jobId)} failed: ${err?.message || err}`);
      broadcastSse(job, { type: 'error', error: err?.message || String(err), ...(err?.livePath && { livePath: err.livePath }) });
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      job.status = 'done';
      closeJobAfterDelay(importJobs, jobId);
    }
  })();

  return { jobId };
}
