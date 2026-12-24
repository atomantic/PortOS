/**
 * Frame-exact MP4 export for a generated Code Animation (#9078).
 *
 * Real-time recording (MediaRecorder in the user's tab) drops frames whenever
 * renderFrame(t) takes longer than 1/fps. This export instead hands the stored
 * HTML to the HTML-composition renderer, which seeks every frame's time in the
 * managed browser, screenshots it, and encodes H.264/BT.709 through the media
 * queue — so a slow frame costs wall time, never a frame.
 *
 * The bridge is a shim injected before the page's own scripts: it defines
 * `portosComposition` from ANIMATION_META + renderFrame, stops the page's own
 * requestAnimationFrame clock, and hides everything but the film canvas.
 */

import { maintenance } from '../../lib/maintenanceAdmission.js';

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS } from '../../lib/paths.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { injectPreviewHead } from '../../lib/htmlPreviewHead.js';
import { isTopLevelEntryName, makePathResolver } from '../../lib/pathSafety.js';
import { UPLOAD_AUDIO_EXTENSIONS } from '../../lib/mimeTypes.js';
import { getCodeAnimationJobRecord, isCodeAnimationJobId, readCodeAnimationHtml } from './jobStore.js';
import { CODE_ANIMATION_SONG_GLOBAL } from './prompt.js';
import { importsThree, injectThreeImportMap, threeStagedFiles } from './threeVendor.js';

// The frames the composition renderer accepts (htmlCompositionContractSchema).
export const EXPORT_FRAME_SIZES = Object.freeze(['1920x1080', '1080x1920', '1080x1080', '1280x720']);
// The composition renderer's duration cap; longer films export their first 120s.
export const EXPORT_MAX_DURATION_SEC = 120;
export const EXPORT_DIRECTORY_ROOT = 'code-animation-exports';
// A staged export older than this has long since been snapshotted by its render.
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;
// Upper bound on waiting for a visible page's paint; only stops a wedged page hanging a seek.
const PAINT_GUARD_MS = 10_000;
const resolveAudioUpload = makePathResolver(() => PATHS.uploads, { extensions: UPLOAD_AUDIO_EXTENSIONS });

// Remove this animation's earlier stagings, keeping any a queued render may
// not have snapshotted yet.
async function sweepStaleStagings(parent) {
  const { listJobs } = await import('../mediaJobQueue/index.js');
  const referenced = new Set(listJobs().filter(job => ['queued', 'running'].includes(job.status))
    .map(job => job.params?.directory).filter(Boolean).map(directory => join(PATHS.data, directory)));
  const entries = await readdir(parent).catch(() => []);
  const cutoff = Date.now() - STALE_STAGING_MS;
  for (const name of entries) {
    const path = join(parent, name);
    const info = await stat(path).catch(() => null);
    if (!referenced.has(path) && info && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
  }
}

const scriptLiteral = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * The shim script, run before any page script. `song` is the measured beat
 * grid of the attached Music-library track (or null), exposed as
 * window.ANIMATION_SONG (CODE_ANIMATION_SONG_GLOBAL) so audio-reactive films can stay a function of t.
 */
export function buildExportShim({ maxDurationSec = EXPORT_MAX_DURATION_SEC, song = null } = {}) {
  return `(() => {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  ${song ? `window[${scriptLiteral(CODE_ANIMATION_SONG_GLOBAL)}] = ${scriptLiteral(song)};` : ''}
  // The renderer owns the clock: the page's own rAF loop never runs.
  window.requestAnimationFrame = () => 0;
  window.cancelAnimationFrame = () => {};
  let film = null;
  const findFilm = () => [...document.querySelectorAll('canvas')].sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
  const hideAllButFilm = () => {
    if (film) return;
    film = findFilm();
    if (!film) return;
    film.setAttribute('data-portos-film', '');
    const style = document.createElement('style');
    style.textContent = 'html,body{background:#000!important;margin:0!important;overflow:hidden!important}'
      + 'body *{visibility:hidden!important}'
      + 'canvas[data-portos-film]{visibility:visible!important;position:fixed!important;left:0!important;top:0!important;'
      + 'width:100vw!important;height:100vh!important;transform:none!important;margin:0!important;z-index:2147483647!important}';
    document.head.appendChild(style);
  };
  addEventListener('load', hideAllButFilm, { once: true });
  Object.defineProperty(globalThis, 'portosComposition', { configurable: false, get() {
    if (typeof window.renderFrame !== 'function') {
      throw new Error('This animation does not define window.renderFrame(t), so it cannot export frame-exact — use Record (real-time) instead');
    }
    const meta = window.ANIMATION_META || {};
    hideAllButFilm();
    if (!film) throw new Error('This animation has no <canvas> to export');
    const fps = Number(meta.fps);
    return {
      // Whole frames only: the renderer refuses a fractional frame count.
      durationSec: Math.floor(Math.min(Number(meta.duration), ${Number(maxDurationSec)}) * fps) / fps,
      fps,
      width: Number(meta.width),
      height: Number(meta.height),
      // Each seek resolves once the new frame has been presented, so the
      // screenshot holds frame t. A rAF callback runs BEFORE its frame paints, so
      // wait for two: the second only fires after the first frame committed. A
      // visible target's rAF always fires, so wait for it (the long guard only
      // stops a wedged page hanging the seek); a wall-clock race here let a
      // loaded host screenshot a stale surface and sample a moving film as
      // frozen (#23894). A headed managed browser renders into a hidden,
      // background target where rAF never fires: settle on a macrotask there;
      // the renderer's capture forces the frame.
      seek: async (t) => {
        await window.renderFrame(t);
        const frame = () => new Promise((resolve) => nativeRaf(() => resolve()));
        if (document.visibilityState !== 'visible') {
          await new Promise((resolve) => { nativeRaf(() => resolve()); setTimeout(resolve, 50); });
          return;
        }
        await Promise.race([
          frame().then(frame),
          new Promise((resolve) => setTimeout(resolve, ${PAINT_GUARD_MS})),
        ]);
      },
    };
  } });
})();`;
}

/** The stored HTML with the shim inserted as the first script of the document. */
export function injectExportShim(html, shim) {
  return injectPreviewHead(html, `<script>${shim}</script>`);
}

function exportAudioOf(job) {
  if (!job.audioUrl) return {};
  const match = /^\/(data\/music|api\/uploads)\/([^/]+)$/.exec(job.audioUrl);
  let name;
  try { name = match ? decodeURIComponent(match[2]) : null; } catch { /* Invalid stored URL. */ }
  if (!isTopLevelEntryName(name)) {
    throw new ServerError('The animation\'s audio must be a Music-library track or uploaded audio file', { status: 400, code: 'AUDIO_NOT_FOUND' });
  }
  return { [match[1] === 'data/music' ? 'musicTrack' : 'audioUpload']: name };
}

/**
 * Validate a completed job, stage its HTML + shim under data/, and enqueue the
 * composition render. Returns the queued media job plus any export notes.
 */
export async function startCodeAnimationExport(id, deps = {}) {
  return maintenance.run('export-preparation', id, () => startAdmittedExport(id, deps));
}

async function startAdmittedExport(id, deps) {
  const {
    enqueueJob,
    beatGrid = async (track, source = 'music') => {
      const [{ resolveMusicTrackPath }, { getBeatGrid }] = await Promise.all([import('../pipeline/audioMux.js'), import('../../lib/beatGrid.js')]);
      const path = source === 'upload' ? resolveAudioUpload(track) : await resolveMusicTrackPath(track);
      if (!path) throw new ServerError('The animation\'s soundtrack is missing or is not a supported audio file', { status: 400, code: 'AUDIO_NOT_FOUND' });
      return getBeatGrid(path).catch(() => null);
    },
  } = deps;
  const record = isCodeAnimationJobId(id) ? await getCodeAnimationJobRecord(id) : null;
  // A soundtrack generated after the animation is the audio the export muxes.
  const job = record ? await (await import('./soundtrackTrack.js')).withGeneratedSoundtrack(record) : null;
  if (!job) throw new ServerError('Code Animation job not found', { status: 404, code: 'NOT_FOUND' });
  if (job.status !== 'completed') throw new ServerError('Only a completed animation can be exported', { status: 409, code: 'NOT_COMPLETED' });
  const { width, height, durationSeconds } = job.frame || {};
  if (!EXPORT_FRAME_SIZES.includes(`${width}x${height}`)) {
    throw new ServerError(`Frame-exact export supports ${EXPORT_FRAME_SIZES.join(', ')}; this animation is ${width}x${height} — use Record (real-time) instead`, { status: 400, code: 'EXPORT_SIZE_UNSUPPORTED' });
  }
  const html = await readCodeAnimationHtml(id);
  const audio = exportAudioOf(job);
  const notes = [];
  if (!job.audioUrl && job.input?.soundtrack === 'procedural') {
    notes.push('Procedural Web Audio is not rendered offline; the frame-exact export is silent. Attach a Music-library track to include audio.');
  }
  if (!job.audioUrl && !job.input?.audio && job.input?.soundtrack === 'none') {
    notes.push('No soundtrack was requested; the export is intentionally silent.');
  }
  if (durationSeconds > EXPORT_MAX_DURATION_SEC) notes.push(`The export is capped at ${EXPORT_MAX_DURATION_SEC}s; this animation runs ${durationSeconds}s.`);
  const song = audio.musicTrack ? await beatGrid(audio.musicTrack)
    : audio.audioUpload ? await beatGrid(audio.audioUpload, 'upload') : null;
  // A three.js film imports `three` by bare name; the host's import map plus the
  // hashed vendored modules beside it are the only code the render may load.
  const three = importsThree(html);
  const page = three ? injectThreeImportMap(html) : html;
  const queued = await queueCodeAnimationComposition({
    group: id,
    html: injectExportShim(page, buildExportShim({ song })),
    stagedFiles: three ? threeStagedFiles : undefined,
    audio,
    enqueueJob,
  });
  console.log(`🎬 Code animation ${id.slice(0, 8)} frame-exact export queued as ${queued.jobId}`);
  return { ...queued, notes };
}

/** Stage one immutable composition per job, since the renderer snapshots on start. */
export async function queueCodeAnimationComposition({ group, html, stagedFiles, audio, enqueueJob }) {
  const enqueue = enqueueJob ?? (await import('../mediaJobQueue/index.js')).enqueueJob;
  const directory = `${EXPORT_DIRECTORY_ROOT}/${group}/${randomUUID()}`;
  const dir = join(PATHS.data, directory);
  await sweepStaleStagings(join(PATHS.data, EXPORT_DIRECTORY_ROOT, group));
  try {
    await mkdir(dir, { recursive: true });
    await atomicWrite(join(dir, 'index.html'), html);
    if (stagedFiles) {
      for (const { rel, data } of await stagedFiles()) await atomicWrite(join(dir, rel), data);
    }
    return await enqueue({ kind: 'html-composition', params: { directory, ...audio } });
  } catch (error) {
    // Nothing references this staging yet (the enqueue failed or never ran).
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
