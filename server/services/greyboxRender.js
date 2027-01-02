import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { PREVIEW_PAGE_CSP } from '../lib/generatedPreviewSandbox.js';
import { greyboxCaptureSettings } from '../lib/greybox/greyboxCapture.js';
import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { getGreyboxCapturePage } from './greyboxCapturePage.js';

const renderQueue = createKeyCachedQueue();

// Each call owns its scratch root and OS-jailed browser. Only these two static
// files and the supplied declarative scene can enter its disposable context.
export const renderGreyboxPng = (scene, shot) => renderQueue('browser', () => capture(scene, shot));

async function capture(scene, shot) {
  let result;
  await captureFrames([{ scene, shot }], async (png) => { result = png; });
  return result;
}

/** Stream fixed-time frames through one owned browser, awaiting each write. */
export const renderGreyboxFrames = (frames, onFrame, { signal } = {}) => renderQueue('browser', () => captureFrames(frames, onFrame, signal));

/**
 * The same for frames of a film shot's 3D blocking (`filmPrevizFrameAt`), each drawn at `width` by `height`.
 * `onStart()` runs when the browser is free and the drawing begins.
 */
export const renderPrevizFrames = (frames, onFrame, { width, height, signal, onStart }) => renderQueue('browser', () => {
  onStart?.();
  return captureFrames(frames, onFrame, signal, (frame) => ({ width, height, call: `capturePreviz(${JSON.stringify(frame)})` }));
});

const greyboxCall = ({ scene, shot }) => {
  const { width, height } = greyboxCaptureSettings(shot);
  return { width, height, call: `captureGreybox(${JSON.stringify(scene)}, ${JSON.stringify(shot)})` };
};

async function captureFrames(frames, onFrame, signal, callFor = greyboxCall) {
  signal?.throwIfAborted();
  const { html, script } = await getGreyboxCapturePage();
  const { openComposition } = await import('./htmlComposition/browser.js');
  const parent = join(PATHS.data, 'greybox-renders');
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, 'capture-'));
  let page;
  try {
    await writeFile(join(scratch, 'index.html'), html);
    await writeFile(join(scratch, 'viewer.js'), script);
    page = await openComposition(relative(PATHS.data, scratch), {
      ownedBrowser: true, isolation: 'required', contentSecurityPolicy: PREVIEW_PAGE_CSP,
      signal: signal || AbortSignal.timeout(45_000), lockLoopback: true,
    });
    let index = 0;
    for (const frame of frames) {
      signal?.throwIfAborted();
      const { width, height, call } = callFor(frame);
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const png = await page.evaluate(`globalThis.${call}`, 'greybox capture');
      if (typeof png !== 'string' || !png.startsWith('data:image/png;base64,') || png.length > 32 * 1024 * 1024) {
        throw new Error('Greybox viewer did not return a PNG');
      }
      await onFrame(png.slice('data:image/png;base64,'.length), index++);
    }
  } finally {
    // A failed owned close preserves its evidence and must not report success.
    try { await page?.close(); }
    // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
    catch (error) { maintenance.markCurrentUnsettled(); throw error; }
    finally { await rm(scratch, { recursive: true, force: true }); }
  }
}
