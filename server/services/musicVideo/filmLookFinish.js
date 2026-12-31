/**
 * Film-look finishing pass for footage renders.
 *
 * A composed or plain-cut music video is an ffmpeg encode, so the project's
 * film look (lib/film/filmLook.js) cannot be installed in a page the way a
 * composition-document render installs it (documentRenderInitScripts). This
 * pass gives those encoders the identical filter after the fact: the finished
 * MP4 plays full-frame in a one-video page in the composition browser, the
 * shared encoder seeks and captures it frame by frame (split across browsers
 * like a document render), and the render's own audio is copied back
 * untouched. Paid clips are never regenerated to change the feel, and the
 * grain, weave and flicker land on the same song frames the preview shows.
 * The pass changes only what the look changes: the render plays with its
 * levels as encoded (stageRender) over a black base (BLACK_BASE).
 * Chrome draws that filter on the CPU (seconds a frame), so the pass first
 * checks a frame of the WebGL2 port (lib/film/filmLookGpu.js) against it and uses
 * the GPU only when the two match and the GPU is faster.
 *
 * A steady title card (lib/musicVideo/musicVideoTitleCard.js) must not be in the picture
 * this pass filters: the look would weave, flicker and grain it. A renderer
 * that leaves it out hands it here (`titleCard`), and the card's own runtime
 * draws it over the look for each frame's song time.
 */

import { copyFile, link, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../../lib/paths.js';
import { ServerError } from '../../lib/errorHandler.js';
import { filmLookRuntimeSource, hasFilmLookDisplay, isFilmLookNeutral, normalizeFilmLook } from '../../lib/film/filmLook.js';
import { filmLookGpuRuntimeSource } from '../../lib/film/filmLookGpu.js';
import { shotTextCard } from '../../lib/film/shotText.js';
import { normalizeTitleCard, titleCardVisible, titleCardWindows } from '../../lib/musicVideo/musicVideoTitleCard.js';
import { shotCamera, shotFilmLook } from '../../lib/musicVideo/musicVideoFilmLook.js';
import { admitFilmLookWeb, encodeFilmLookWeb } from './filmLookWebEncoder.js';
import { requireFfmpeg } from '../../lib/ffmpeg/missing.js';

export const FILM_LOOK_FINISH_SCRATCH_DIR = 'music-video-film-look';

/** Boot recovery: no film-look pass survives a restart, so its staged source.mp4 scratch is stale. */
export const sweepFilmLookScratch = () => rm(join(PATHS.data, FILM_LOOK_FINISH_SCRATCH_DIR), { recursive: true, force: true });

/** Whether a footage render of `project` gets the finishing pass. */
export const filmLookFinishNeeded = (project, { shotLooks = false } = {}) => !isFilmLookNeutral(project?.filmLook)
  || (shotLooks && (project?.scenes || []).some(scene => scene.textEffect || shotFilmLook(project, scene)));

// Select on output frames, as the document preview does: latest-starting shot
// wins and gaps/endings use the project look. Consecutive equal looks share a pass.
function filmLookWindows(project, { fps, frames, offsetSec }) {
  const scenes = (project?.scenes || []).filter(scene => Number.isFinite(scene.startSec) && Number.isFinite(scene.endSec) && scene.endSec > scene.startSec)
    .slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).sort((a, b) => a.startSec - b.startSec);
  const boundary = sec => Math.max(0, Math.min(frames, Math.ceil((sec - offsetSec) * fps - 1e-6)));
  const edges = [...new Set([0, frames, ...scenes.flatMap(scene => [boundary(scene.startSec), boundary(scene.endSec)])])].sort((a, b) => a - b);
  const windows = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const start = edges[i], end = edges[i + 1], time = offsetSec + start / fps;
    const scene = scenes.findLast(candidate => candidate.startSec <= time + 1e-7);
    const look = shotFilmLook(project, scene && time < scene.endSec - 1e-7 ? scene : null);
    const previous = windows.at(-1);
    if (previous && JSON.stringify(previous.look) === JSON.stringify(look)) previous.end = end;
    else windows.push({ start, end, look });
  }
  return windows;
}

/**
 * The page the pass captures: the finished render full-frame, `seek(t)` on
 * song time (frame n of a window starting at `offsetSec` is drawn at song time
 * `offsetSec + n / fps`, which is render time `n / fps`). Pure.
 *
 * The look is drawn by the SVG filter the runtime init script installs, until
 * `__portosFilmLookFinish.useGpu(true)` hands it to the WebGL2 renderer
 * (lib/film/filmLookGpu.js): the SVG filter comes off, a canvas over the video
 * shows the same picture, and every seek redraws it for its song frame before
 * resolving.
 *
 * A title card the pass was handed is drawn by its runtime (a later init
 * script, wrapping this page's seek) on a canvas in the top layer, over the
 * SVG filter and the GPU canvas alike, so a page screenshot holds it. The
 * WebCodecs encoder reads the GPU canvas instead, so it flattens the card onto
 * that picture itself for the frames the card shows in.
 */
function filmLookFinishPage({ width, height, fps, durationSec, offsetSec = 0, sourceOffsetSec = offsetSec, look, src = 'media/source.mp4' }) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Film look</title>
<style>html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:#000}video{display:block;width:${width}px;height:${height}px;object-fit:fill}#film{display:none;position:fixed;left:0;top:0;width:${width}px;height:${height}px;z-index:1}</style>
</head><body><video id="source" src="${src}" muted playsinline preload="auto"></video><canvas id="film" width="${width}" height="${height}"></canvas><script src="film-gpu.js"></script><script src="app.js"></script></body></html>\n`;
  // Seek at the middle of a source frame, but wait for that frame's
  // presentation timestamp before drawing. A paused video's seeked event
  // alone can leave the probe's last picture on screen.
  const js = `(() => {
  const FPS = ${fps}, DURATION = ${durationSec}, OFFSET = ${offsetSec}, WIDTH = ${width}, HEIGHT = ${height};
  // Stay under the browser command deadline so the encoder can retry on a fresh page.
  const SEEK_TIMEOUT_MS = 25000;
  const video = document.getElementById('source');
  const loaded = new Promise((resolve, reject) => {
    if (video.readyState >= 2) { resolve(); return; }
    video.addEventListener('loadeddata', resolve, { once: true });
    video.addEventListener('error', () => reject(new Error('the render failed to load (' + (video.error && video.error.code || '?') + ')')), { once: true });
  });
  let confirmedTarget = null;
  function seekVideo(target) {
    if (confirmedTarget === target) return Promise.resolve();
    confirmedTarget = null;
    if (typeof video.requestVideoFrameCallback !== 'function' || typeof video.cancelVideoFrameCallback !== 'function') {
      throw new Error('The composition browser cannot confirm render frame presentation');
    }
    return new Promise((resolve, reject) => {
      let seeked = false;
      let presented = false;
      let callback = null;
      const expectedFrame = Math.floor(target * FPS);
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('render seek timed out waiting for frame presentation @ ' + target.toFixed(3) + 's'));
      }, SEEK_TIMEOUT_MS);
      const finish = () => {
        if (!seeked || !presented) return;
        cleanup();
        confirmedTarget = target;
        resolve();
      };
      const onSeeked = () => { seeked = true; finish(); };
      const fail = () => {
        cleanup();
        reject(new Error('render seek failed (' + (video.error && video.error.code || '?') + ')'));
      };
      function cleanup() {
        clearTimeout(timer);
        if (callback !== null) video.cancelVideoFrameCallback(callback);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', fail);
      }
      const onPresented = (_now, { mediaTime }) => {
        callback = null;
        // mediaTime is the frame's start, quantized to the source timescale.
        if (Math.round(mediaTime * FPS) !== expectedFrame) {
          callback = video.requestVideoFrameCallback(onPresented);
          return;
        }
        presented = true;
        finish();
      };
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', fail);
      callback = video.requestVideoFrameCallback(onPresented);
      video.currentTime = target;
    });
  }
  // The GPU renderer, once switched on. The song frame is the one the SVG
  // runtime derives from the same seek: round(t × fps).
  const LOOK = ${JSON.stringify(look ?? null)};
  const DISPLAY = ${hasFilmLookDisplay(look)};
  const canvas = document.getElementById('film');
  let gpu = null;
  const filmLook = () => globalThis.__portosFilmLook;
  globalThis.__portosFilmLookFinish = {
    async startEncoder() {
      if (!gpu || typeof VideoEncoder !== 'function') throw new Error('WebCodecs unavailable');
      const config = { codec: 'avc1.640028', width: WIDTH, height: HEIGHT, framerate: FPS,
        bitrateMode: 'quantizer', hardwareAcceleration: 'prefer-hardware', avc: { format: 'annexb' }, latencyMode: 'realtime' };
      const support = await VideoEncoder.isConfigSupported(config);
      if (!support.supported || support.config.bitrateMode !== 'quantizer') throw new Error('WebCodecs quantizer unavailable');
      let chunks = [], pendingBytes = 0, failure = null, submitted = 0, emitted = 0, wake = null;
      const maxPendingBytes = WIDTH * HEIGHT * 16 + 1048576;
      const encoder = new VideoEncoder({ output(chunk) {
        if (failure) return;
        const expected = Math.round(emitted * 1000000 / FPS);
        if (chunk.timestamp !== expected || (chunk.duration != null && Math.abs(chunk.duration - Math.round(1000000 / FPS)) > 1) || (emitted === 0 && chunk.type !== 'key')) failure = 'WebCodecs reordered frames';
        else if (pendingBytes + chunk.byteLength > maxPendingBytes) failure = 'WebCodecs output exceeded frame budget';
        if (failure) { wake?.(); return; }
        const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes); chunks.push(bytes); pendingBytes += bytes.length; emitted++;

      }, error(error) { failure = String(error); wake?.(); } });
      encoder.configure(config);
      const drain = async () => {
        if (failure) throw new Error(failure);
        const blob = new Blob(chunks); chunks = []; pendingBytes = 0;
        return await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]);
          reader.onerror = () => reject(new Error('WebCodecs output read failed')); reader.readAsDataURL(blob);
        });
      };
      // Frames without the card are read straight from the GPU canvas, exactly as a pass without one reads them.
      let flat = null;
      const picture = () => {
        const card = globalThis.__portosTitleCard && globalThis.__portosTitleCard.layer;
        if (!card) return canvas;
        if (!flat) { flat = document.createElement('canvas'); flat.width = WIDTH; flat.height = HEIGHT; }
        const flatten = flat.getContext('2d', { alpha: false });
        flatten.drawImage(canvas, 0, 0, WIDTH, HEIGHT);
        flatten.drawImage(card, 0, 0, WIDTH, HEIGHT);
        return flat;
      };
      this.frameEncoder = {
        async frame() {
          const frame = new VideoFrame(picture(), { timestamp: Math.round(submitted * 1000000 / FPS), duration: Math.round(1000000 / FPS) });
          try { encoder.encode(frame, { keyFrame: submitted === 0, avc: { quantizer: 18 } }); submitted++; }
          finally { frame.close(); }
          if (encoder.encodeQueueSize > 3) await new Promise((resolve) => {
            const done = () => { encoder.removeEventListener('dequeue', done); wake = null; resolve(); };
            wake = done; encoder.addEventListener('dequeue', done, { once: true });
            if (failure) done();
          });
          return drain();
        },
        async finish() {
          await encoder.flush();
          if (emitted !== submitted) throw new Error('WebCodecs lost frames');
          const data = await drain(); encoder.close(); return data;
        },
      };
    },
    gpuInfo() {
      const api = globalThis.__portosFilmLookGpu;
      return { available: !DISPLAY && Boolean(api && api.available()), display: DISPLAY };
    },
    useGpu(on) {
      if (on) {
        if (DISPLAY) return { on: false, error: 'Display effects use the browser compositor' };
        try {
          gpu = gpu || globalThis.__portosFilmLookGpu.create(canvas);
        } catch (error) {
          gpu = null;
          return { on: false, error: String(error && error.message || error).slice(0, 300) };
        }
        canvas.style.display = 'block';
        if (filmLook()) filmLook().apply(null);
        return { on: true, renderer: gpu.renderer };
      }
      canvas.style.display = 'none';
      if (gpu) { gpu.dispose(); gpu = null; }
      if (filmLook()) filmLook().apply(LOOK);
      return { on: false };
    },
  };
  // The title card lays itself out on the render's frame, whatever the viewport is when it first draws.
  globalThis.PORTOS_MV = { render: { width: WIDTH, height: HEIGHT } };
  globalThis.portosComposition = {
    durationSec: DURATION, fps: FPS, width: WIDTH, height: HEIGHT,
    async seek(t) {
      await loaded;
      const local = Math.max(0, t - ${sourceOffsetSec === offsetSec ? 'OFFSET' : sourceOffsetSec});
      const target = Math.min((Math.floor(local * FPS + 1e-6) + 0.5) / FPS, Math.max(0, video.duration - 1e-3));
      await seekVideo(target);
      const drawStarted = performance.now();
      if (gpu) gpu.render(video, LOOK, { frame: Math.max(0, Math.round((Number(t) || 0) * FPS)), width: WIDTH, height: HEIGHT });
      return { path: gpu ? 'gpu' : 'svg', drawMs: gpu ? performance.now() - drawStarted : 0 };
    },
  };
})();
`;
  return { 'index.html': html, 'app.js': js, 'film-gpu.js': filmLookGpuRuntimeSource() };
}

// The browser suite exercises the same page and encoder used by the pass.
export const _filmLookFinishTestHooks = Object.freeze({ filmLookFinishPage });

// Full-resolution PSNR (dB) of two same-sized PNG frames, RGB only.
async function framePsnr(a, b) {
  const sharp = (await import('sharp')).default;
  const [x, y] = await Promise.all([a, b].map((png) => sharp(png).removeAlpha().raw().toBuffer()));
  if (x.length !== y.length) return 0;
  let sum = 0;
  for (let i = 0; i < x.length; i++) { const d = x[i] - y[i]; sum += d * d; }
  return sum === 0 ? 99 : 10 * Math.log10((255 * 255 * x.length) / sum);
}

// The look is a filter on the page's root element, and a root filter's output
// lies over the browser's base color (white), not over the page's own
// background. The vignette's fall-off is partly transparent, so over white it
// washes the corners out instead of darkening them. A projected frame falls
// off to black: so does this page.
const BLACK_BASE = Object.freeze({ color: Object.freeze({ r: 0, g: 0, b: 0, a: 1 }) });

// Chrome color-manages a BT.709 video to the sRGB screen, which lifts its
// midtones, and the capture would bake that lift into the render (a look that
// changes no tone still measured +12/255 at middle gray). Labelled sRGB, the
// same code values are shown, filtered and captured as they are. Only the label
// changes: the stream is copied, never re-encoded.
const SRGB_LABEL = 'h264_metadata=colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1';
// The label names BT.709 primaries and matrix, so it goes only on a stream that already carries them:
// the H.264 every PortOS encoder writes. An untagged clip keeps the matrix its decoder picks for it.
const BT709_H264 = Object.freeze(['codec_name=h264', 'color_primaries=bt709', 'color_space=bt709', 'color_transfer=bt709']);

/**
 * Stage the finished render at `source` for the page to play: a BT.709 H.264
 * render labelled sRGB, any other stream as it is (it keeps the browser's own
 * conversion).
 */
async function stageRender({ ffmpeg, runFfmpegProcess, probeVideoCodecSignature, path, source, signal, label }) {
  const tags = String(await probeVideoCodecSignature(path) || '').split('|');
  if (BT709_H264.every((tag) => tags.includes(tag))) {
    const labelled = await runFfmpegProcess({
      bin: ffmpeg, signal,
      args: ['-hide_banner', '-loglevel', 'error', '-i', path, '-map', '0:v:0', '-c', 'copy', '-an', '-bsf:v', SRGB_LABEL, '-movflags', '+faststart', '-y', source],
    });
    if (labelled.ok) return;
    signal?.throwIfAborted();
    console.warn(`⚠️ film look: ${label}: the render could not be labelled sRGB for the pass (${labelled.reason}); its levels follow the browser's conversion`);
    await rm(source, { force: true });
  }
  // A hard link stages it without a copy on the same volume (the browser refuses symlinks); a copy stands in elsewhere.
  await link(path, source).catch(() => copyFile(path, source));
}

// The GPU must draw the picture the SVG filter draws before a render trusts it.
const FILM_LOOK_GPU_MIN_PSNR = 40;
const CHECK_SCREENSHOT = Object.freeze({ format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false });

/**
 * Decide, on the opened page, whether this pass draws its look on the GPU: only
 * when WebGL2 is there, a frame drawn both ways matches within
 * FILM_LOOK_GPU_MIN_PSNR, and the GPU frame is the cheaper one (a host whose
 * WebGL is a software rasterizer can be slower than Chrome's own filter).
 * Leaves the page on the chosen path; any failure keeps the SVG filter.
 * Reports whether it sought on this page so capture can start on a fresh one.
 */
async function chooseFilmLookPath(page, { width, height, fps, frames, offsetSec = 0 }) {
  let probed = false;
  const svg = async () => page.evaluate('globalThis.__portosFilmLookFinish.useGpu(false)').catch(() => {});
  try {
    const info = await page.evaluate('globalThis.__portosFilmLookFinish.gpuInfo()');
    if (info?.display) return { gpu: false, reason: 'the display look uses the browser compositor' };
    if (!info?.available) return { gpu: false, reason: 'WebGL2 is unavailable' };
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const frame = Math.floor(frames / 2);
    const at = (n) => offsetSec + n / fps;
    // The seek pays for the GPU draw and the capture for the SVG filter: time both.
    const timed = async (n) => {
      const started = performance.now();
      await page.evaluate(`globalThis.portosComposition.seek(${at(n)})`);
      const { data } = await page.send('Page.captureScreenshot', CHECK_SCREENSHOT);
      return { png: Buffer.from(data, 'base64'), ms: performance.now() - started };
    };
    probed = true;
    const reference = await timed(frame);
    const switched = await page.evaluate('globalThis.__portosFilmLookFinish.useGpu(true)');
    if (!switched?.on) { await svg(); return { gpu: false, probed, reason: `the GPU renderer failed to start (${switched?.error || 'unknown'})` }; }
    const drawn = await timed(frame);
    const psnr = await framePsnr(reference.png, drawn.png);
    // A second frame, past shader compilation, is what the render will pay.
    const next = await timed(Math.min(frames - 1, frame + 1));
    const result = { probed, psnr: Math.round(psnr * 10) / 10, svgMs: Math.round(reference.ms), gpuMs: Math.round(next.ms), renderer: switched.renderer };
    if (psnr < FILM_LOOK_GPU_MIN_PSNR) { await svg(); return { gpu: false, reason: `the GPU frame differs from the SVG filter (${result.psnr} dB)`, ...result }; }
    if (next.ms >= reference.ms) { await svg(); return { gpu: false, reason: `the GPU frame is not faster (${result.gpuMs} ms vs ${result.svgMs} ms)`, ...result }; }
    return { gpu: true, reason: 'matches the SVG filter', ...result };
  } catch (error) {
    await svg();
    return { gpu: false, probed, reason: `the GPU check failed (${String(error?.message || error).slice(0, 200)})` };
  }
}

/**
 * The song times, one per window, at which `card` shows inside a render that
 * starts at `offsetSec` and holds `durationSec`: the middle of the part of
 * each window the render (and `untilSec`) holds. Pure.
 */
function titleCardCheckTimes(card, { offsetSec, durationSec, untilSec }) {
  const end = Math.min(offsetSec + durationSec, Number.isFinite(untilSec) ? untilSec : Infinity);
  return titleCardWindows(card)
    .map((window) => [Math.max(window.startSec, offsetSec), Math.min(window.endSec, end)])
    .filter(([from, to]) => to > from)
    .map(([from, to]) => (from + to) / 2);
}

/**
 * Re-encode the finished render at `path` through the project's film look, in
 * place. Resolves `true` when the pass ran, `false` when the look is neutral
 * (the file is untouched). `look` (a shot's own look) replaces the project's;
 * `workers` caps the browsers a short window splits across. `offsetSec` is the
 * song time of the render's first frame (an excerpt's window or a shot's start)
 * so the grain lands on song frames. The look is drawn on the GPU when
 * `chooseFilmLookPath` finds that safe and faster (`useGpu: false` forces the
 * SVG filter), else by Chrome's SVG filter as the preview draws it.
 * `titleCard` is a card the render at `path` does NOT hold, drawn here over
 * the look on song time (always steady, whatever the card says: one under the
 * look belongs in the picture before this pass); `titleCardUntilSec` is the
 * song time it stops at, for a render that runs on past its song.
 * Rejects on failure or when `signal` aborts, leaving `path` as it was.
 */
export async function applyFilmLookFinish(options) {
  const { project, shotLooks = false, look, path, jobId, signal, onProgress, offsetSec = 0 } = options;
  const pinned = (project?.scenes || []).some(scene => scene.filmLook != null || shotCamera(project, scene)?.filmLook != null);
  if (!shotLooks || look !== undefined || !pinned) return finishFilmLookWindow(options);
  if (!filmLookFinishNeeded(project, { shotLooks: true })) return false;
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error('Invalid film look job id');
  const { findFfmpeg, installEncodedVideo, probeVideoGeometry, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const geometry = await probeVideoGeometry(path);
  if (!geometry) throw new ServerError('The rendered video could not be measured for its film look pass', { status: 500, code: 'FILM_LOOK_FINISH_PROBE' });
  const frames = Math.max(1, geometry.numFrames || Math.round(geometry.durationSec * geometry.fps));
  const windows = filmLookWindows(project, { fps: geometry.fps, frames, offsetSec });
  // A pinned look equal to the base still costs only one browser pass.
  if (windows.length === 1) return finishFilmLookWindow({ ...options, look: windows[0].look });
  const parts = windows.map((_, i) => `${path}.look-window-${i}.mp4`);
  const list = `${path}.look-windows.txt`, silent = `${path}.look-joined.mp4`, finished = `${path}.look-finished.mp4`;
  try {
    for (const [i, window] of windows.entries()) {
      signal?.throwIfAborted();
      await finishFilmLookWindow({ ...options, look: window.look, path: parts[i], sourcePath: path,
        jobId: `${jobId}-window-${i}`, sourceOffsetSec: offsetSec, offsetSec: offsetSec + window.start / geometry.fps,
        // All windows use one codec configuration for a stream-copy join.
        windowGeometry: { ...geometry, numFrames: window.end - window.start }, windowOnly: true, allowWeb: false,
        onProgress: fraction => onProgress?.((window.start + fraction * (window.end - window.start)) / frames * 0.95) });
    }
    await writeFile(list, parts.map(part => `file '${part.replaceAll("'", "'\\''")}'`).join('\n'));
    const joined = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-y', silent] });
    if (!joined.ok) throw new ServerError(`Film look join failed: ${joined.reason}`, { status: 500, code: 'FILM_LOOK_FINISH_MUX' });
    const mux = await runFfmpegProcess({ bin: ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', '-i', silent, '-i', path, '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-movflags', '+faststart', '-y', finished] });
    if (!mux.ok) throw new ServerError(`Film look mux failed: ${mux.reason}`, { status: 500, code: 'FILM_LOOK_FINISH_MUX' });
    signal?.throwIfAborted();
    const installed = await installEncodedVideo(finished, path, 'film look');
    if (!installed.ok) throw new ServerError(installed.reason, { status: 500, code: 'FILM_LOOK_FINISH_INSTALL' });
    onProgress?.(1);
    return true;
  } finally {
    for (const temporary of [...parts, list, silent, finished]) await rm(temporary, { force: true }).catch(() => {});
  }
}

async function finishFilmLookWindow({ project, look: lookInput, path, jobId, signal, onProgress, offsetSec = 0, sourceOffsetSec = offsetSec, sourcePath = path, windowGeometry = null, windowOnly = false, allowWeb = true, workers, useGpu, titleCard = null, titleCardUntilSec = null, label = 'Music-video film look' }) {
  const started = performance.now();
  const look = normalizeFilmLook(lookInput === undefined ? project?.filmLook : lookInput);
  const shotCards = (project?.scenes || []).filter(scene => scene.textEffect)
    .map(({ textEffect, startSec, endSec }) => shotTextCard(textEffect, startSec, endSec)).filter(Boolean);
  if (!shotCards.length && (!look || isFilmLookNeutral(look)) && !windowOnly && !titleCardVisible(normalizeTitleCard(titleCard))) return false;
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(jobId)) throw new Error('Invalid film look job id');
  const { findFfmpeg, installEncodedVideo, runFfmpegProcess, probeVideoCodecSignature, probeVideoGeometry } = await import('../../lib/ffmpeg.js');
  const { openComposition } = await import('../htmlComposition/browser.js');
  const { encodeComposition, encodeCompositionSegments } = await import('../htmlComposition/encode.js');
  const ffmpeg = requireFfmpeg(await findFfmpeg());
  const geometry = windowGeometry || await probeVideoGeometry(sourcePath);
  if (!geometry) throw new ServerError('The rendered video could not be measured for its film look pass', { status: 500, code: 'FILM_LOOK_FINISH_PROBE' });
  const { width, height, fps } = geometry;
  const frames = Math.max(1, geometry.numFrames || Math.round(geometry.durationSec * fps));
  const durationSec = frames / fps;
  const directory = `${FILM_LOOK_FINISH_SCRATCH_DIR}/${jobId}`;
  const scratch = join(PATHS.data, directory);
  const silent = `${path}.look.silent.mp4`;
  const finished = `${path}.look.mp4`;
  const given = normalizeTitleCard(titleCard);
  const card = titleCardVisible(given) ? { ...given, steady: true } : null;
  // Loaded only for a pass that draws a card: the runtime embeds the bundled faces.
  const initScripts = [filmLookRuntimeSource(look),
    ...(card || shotCards.length
      ? [(await import('./titleCardFonts.js')).titleCardRuntime(card, { untilSec: titleCardUntilSec, shotCards })]
      : [])];
  let page;
  try {
    await rm(scratch, { recursive: true, force: true });
    await mkdir(join(scratch, 'media'), { recursive: true });
    await stageRender({ ffmpeg, runFfmpegProcess, probeVideoCodecSignature, path: sourcePath, source: join(scratch, 'media', 'source.mp4'), signal, label: `${label} [${jobId.slice(0, 8)}]` });
    for (const [name, body] of Object.entries(filmLookFinishPage({ width, height, fps, durationSec, offsetSec, sourceOffsetSec, look }))) {
      await writeFile(join(scratch, name), body);
    }
    signal?.throwIfAborted();
    const openSvgPage = async (pageSignal) => {
      const opened = await openComposition(directory, {
        signal: pageSignal, streamMedia: true, ownedBrowser: true, initScripts, blobWorkers: shotCards.some(({ designCode }) => designCode),
      });
      await opened.send('Emulation.setDefaultBackgroundColorOverride', BLACK_BASE).catch(async (error) => {
        await opened.close().catch(() => {});
        throw error;
      });
      return opened;
    };
    page = await openSvgPage(signal);
    const h264 = await page.evaluate(`document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"')`);
    if (!h264) {
      throw new ServerError('The managed browser cannot decode H.264 video (a Chromium build without proprietary codecs) — point Dev Tools → Browser at Google Chrome', {
        status: 422, code: 'COMPOSITION_BROWSER_CODEC',
      });
    }
    const drawPath = useGpu === false ? { gpu: false, reason: 'turned off' } : await chooseFilmLookPath(page, { width, height, fps, frames, offsetSec });
    signal?.throwIfAborted();
    console.log(`🎞️ ${label} [${jobId.slice(0, 8)}]: ${drawPath.gpu ? 'GPU' : 'SVG'} film look — ${drawPath.reason}${drawPath.psnr == null ? '' : ` (check frame ${drawPath.psnr} dB, ${drawPath.gpuMs} ms GPU vs ${drawPath.svgMs} ms SVG${drawPath.renderer ? `, ${drawPath.renderer}` : ''})`}`);
    // Worker browsers take the same path; one whose GPU will not start keeps the SVG filter.
    const openPage = drawPath.gpu
      ? async (pageSignal) => {
        const opened = await openSvgPage(pageSignal);
        const switched = await opened.evaluate('globalThis.__portosFilmLookFinish.useGpu(true)').catch((error) => ({ on: false, error: error.message }));
        if (!switched?.on) console.warn(`⚠️ film look: ${label} [${jobId.slice(0, 8)}]: a worker browser kept the SVG film look (${switched?.error || 'GPU unavailable'})`);
        return opened;
      }
      : openSvgPage;
    const contract = { width, height, fps, durationSec };
    let useWeb = false;
    // A matching callback can precede the compositor replacing the probe's
    // pixels. Give the encoder a surface that has never shown a probe frame.
    let replacePage = drawPath.probed;
    try { page.check(); } catch {
      await page.close().catch(() => {});
      page = await openPage(signal);
      replacePage = false;
    }
    if (allowWeb && drawPath.gpu && frames >= 240) {
      // The check must see the frames the encoder flattens the card onto, not only frames without it.
      const cardWindow = { offsetSec, durationSec, untilSec: titleCardUntilSec };
      const checkTimes = (card ? [card] : shotCards).slice(0, 3).flatMap(title => titleCardCheckTimes(title, cardWindow));
      useWeb = await admitFilmLookWeb(page, contract, scratch, { signal, offsetSec, checkTimes }).catch((error) => {
        signal?.throwIfAborted();
        console.warn(`⚠️ film look: ${label} [${jobId.slice(0, 8)}]: WebCodecs check declined (${error.message})`);
        return false;
      });
      if (!useWeb) console.log(`🎞️ ${label} [${jobId.slice(0, 8)}]: WebCodecs quality or capability check declined; using PNG`);
      replacePage = true;
    }
    if (replacePage) {
      await page.close().catch(() => {});
      page = await openPage(signal);
    }
    let progress = 0;
    const run = encode => encodeCompositionSegments(page, contract, silent, {
      openPage, encode, signal, offsetSec, ...(workers ? { workers } : {}),
      onProgress: (fraction) => { progress = Math.max(progress, fraction * 0.95); onProgress?.(progress); },
      onRetry: ({ frame, attempt, segment, error }) => console.warn(`⚠️ film look: ${label} [${jobId.slice(0, 8)}] ${segment == null ? '' : `worker ${segment + 1} `}restarting its browser at song frame ${frame} (retry ${attempt}): ${error.message}`),
    });
    let encoded;
    if (useWeb) {
      try { encoded = await run(encodeFilmLookWeb); }
      catch (error) {
        signal?.throwIfAborted();
        console.warn(`⚠️ film look: ${label} [${jobId.slice(0, 8)}]: WebCodecs pass failed; restarting with PNG (${error.message})`);
        await page.close().catch(() => {});
        await rm(silent, { force: true }).catch(() => {});
        page = await openPage(signal);
        useWeb = false;
        encoded = await run(encodeComposition);
      }
    } else encoded = await run(encodeComposition);
    // A replaced first page was already closed after its failure.
    if (!encoded?.pageReplaced) {
      page.check();
      await page.close({ verify: true });
    }
    page = null;
    signal?.throwIfAborted();
    if (windowOnly) {
      const installed = await installEncodedVideo(silent, path, 'film look');
      if (!installed.ok) throw new ServerError(installed.reason, { status: 500, code: 'FILM_LOOK_FINISH_INSTALL' });
      onProgress?.(1);
      return true;
    }
    // The pass changes pixels only: the render's audio (master, sound bed, an
    // excerpt's trim) is copied back untouched.
    const mux = await runFfmpegProcess({
      bin: ffmpeg, signal,
      args: ['-hide_banner', '-loglevel', 'error', '-i', silent, '-i', path, '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-movflags', '+faststart', '-y', finished],
    });
    if (!mux.ok) {
      signal?.throwIfAborted();
      throw new ServerError(`Film look mux failed: ${mux.reason}`, { status: 500, code: 'FILM_LOOK_FINISH_MUX' });
    }
    const installed = await installEncodedVideo(finished, path, 'film look');
    if (!installed.ok) throw new ServerError(installed.reason, { status: 500, code: 'FILM_LOOK_FINISH_INSTALL' });
    onProgress?.(1);
    const timing = encoded?.timing;
    const perFrame = key => timing?.frames ? (timing[key] / timing.frames).toFixed(1) : 'unavailable';
    console.log(`🎞️ ${label} [${jobId.slice(0, 8)}]: ${look?.preset ?? 'none'}${card ? ' and a steady title card' : ''} over ${frames} frames at ${width}×${height}; wall ${((performance.now() - started) / 1000).toFixed(1)}s; workers ${encoded?.workers ?? 1}; GPU/SVG frames ${timing?.gpuFrames ?? 0}/${timing?.svgFrames ?? 0}; ms/frame seek ${perFrame('seekMs')}, GPU draw submission ${perFrame('drawMs')}, ${useWeb ? 'WebCodecs submission/flush and GPU wait' : 'capture (includes SVG draw/GPU wait)'} ${perFrame('captureMs')}, ${useWeb ? 'encode write/mux' : 'encode write/drain'} ${perFrame('encodeMs')}`);
    return true;
  } finally {
    if (page) await page.close().catch(() => {});
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
    await rm(silent, { force: true }).catch(() => {});
    await rm(finished, { force: true }).catch(() => {});
  }
}
