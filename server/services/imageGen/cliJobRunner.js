/**
 * Gallery lifecycle for the CLI image adapters, on the media-neutral child-process
 * core in `lib/cliMediaJobRunner.js`. Adapters supply invocation, output
 * discovery, and provider metadata.
 */

import { join } from 'node:path';
import { finishedImageAdmission } from '../../lib/backupPublicationWait.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { cliExitFailure, cliProcessExited, createCliMediaJobRunner, harvestStagedFile } from '../../lib/cliMediaJobRunner.js';
import { atomicWrite, copyFileGuarded, PATHS, unlinkGuarded } from '../../lib/fileUtils.js';
import { autoCleanGeneratedImage } from '../../lib/image/imageClean.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { getNavPageForPath } from '../../lib/navManifest.js';
import { renderTimingFields } from '../../lib/renderTiming.js';
import { broadcastSse, closeJobAfterDelay, dispatchTerminalEvent } from '../../lib/sseUtils.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { checkFabrication } from './fabricationGuard.js';
import { rejectDegenerateFrame } from './frameGuard.js';
import { imageDeliveryShortfall } from '../../lib/video/deliveryShortfall.js';

const VERSION_RE = /(\d+\.\d+\.\d+)/;
const HARNESSES_PATH = '/ai/harnesses';
const SETTINGS_ACTION = Object.freeze({ label: 'Open Media Gen Settings', target: 'settings' });

function formatCliProbeError(label, error) {
  const raw = error?.message || String(error);
  const code = error?.code || (/\bENOENT\b/i.test(raw) ? 'ENOENT' : /\bEACCES\b/i.test(raw) ? 'EACCES' : null);
  if (code === 'ENOENT') {
    const harnessesBreadcrumb = getNavPageForPath(HARNESSES_PATH)?.breadcrumb || 'the harnesses page';
    return {
      reason: `${label} is not installed on this machine. Install it under ${harnessesBreadcrumb}, or choose another provider.`,
      technicalDetail: raw,
      action: { label: `Open ${harnessesBreadcrumb}`, path: HARNESSES_PATH },
    };
  }
  if (code === 'EACCES') {
    return {
      reason: `${label} could not be run because permission was denied. Check its permissions or path in Media Gen Settings.`,
      technicalDetail: raw,
      action: SETTINGS_ACTION,
    };
  }
  return {
    reason: `${label} could not be started on this machine. Check its path in Media Gen Settings.`,
    technicalDetail: raw,
    action: SETTINGS_ACTION,
  };
}

export async function checkCliVersionConnection({ bin, mode, label, modelPrefix, versionRegex, env }) {
  const { command, args } = prepareCliSpawn(bin, ['--version']);
  const result = await bufferedSpawn(command, args, { timeoutMs: 15_000, shell: false, ...(env ? { env } : {}) });
  if (result.error) {
    const { reason, technicalDetail, action } = formatCliProbeError(label, result.error);
    console.log(`ℹ️ Image gen ${mode} probe failed: ${technicalDetail}`);
    return { connected: false, mode, reason, technicalDetail, ...(action ? { action } : {}) };
  }
  if (result.timedOut) {
    const technicalDetail = `${command} --version timed out after 15s`;
    console.log(`ℹ️ Image gen ${mode} probe timed out: ${technicalDetail}`);
    return {
      connected: false,
      mode,
      reason: `${label} took too long to respond. Try refreshing or check its configuration in Media Gen Settings.`,
      technicalDetail,
      action: SETTINGS_ACTION,
    };
  }
  if (result.code !== 0) {
    const outputSnippet = `${result.stderr || ''}${result.stdout || ''}`.trim().split(/\r?\n/)[0];
    const technicalDetail = `${command} --version exited with code ${result.code}${outputSnippet ? `: ${outputSnippet}` : ''}`;
    console.log(`ℹ️ Image gen ${mode} probe exited non-zero: ${technicalDetail}`);
    return {
      connected: false,
      mode,
      reason: `${label} reported an error during the readiness check. Check its configuration in Media Gen Settings.`,
      technicalDetail,
      action: SETTINGS_ACTION,
    };
  }

  const output = `${result.stdout}${result.stderr}`;
  const version = (versionRegex && output.match(versionRegex)) || output.match(VERSION_RE);
  return { connected: true, mode, model: version ? `${modelPrefix} ${version[1]}` : modelPrefix };
}

// A nonempty file can appear before its signature is fully written; the shared
// harvest keeps polling until the bytes identify a supported format.
export async function harvestStagedImage(stagingPath, timeoutMs) {
  const { found, invalid, detected } = await harvestStagedFile(stagingPath, timeoutMs, detectImageFormat);
  return found ? { found, invalid, format: detected.format } : { found, invalid };
}

export function createCliImageJobRunner({ mode, provider, logName = provider, defaultBin, timeoutMs, failedPayloadExtras }) {
  const core = createCliMediaJobRunner({
    name: mode, label: `${mode} image generation`, logName, events: imageGenEvents, timeoutMs,
    failedPayload: (jobId, reason, proc, job) => ({
      mode, generationId: jobId, error: reason,
      ...failedPayloadExtras?.(job),
      inputProcessSettled: !proc || !proc.pid || cliProcessExited(proc),
    }),
  });
  const { jobs, activeJobs, preparations, finalizeJobFailure, removeScratchDirectory } = core;

  const registerJob = async ({ meta, renderStartedAtMs, scratchDir, referenceEventFields }) => {
    const { id: jobId } = meta;
    const job = { ...meta, clients: [], status: 'running', renderStartedAtMs };
    const previousJob = jobs.get(jobId);
    const previousActive = activeJobs.get(jobId);
    try {
      jobs.set(jobId, job);
      activeJobs.set(jobId, { ...meta, generationId: jobId, totalSteps: 1, step: 0, progress: 0, currentImage: null });
      console.log(`🎨 Generating image [${jobId.slice(0, 8)}] ${mode}`);
      imageGenEvents.emit('started', { generationId: jobId, totalSteps: 1, ...referenceEventFields });
      broadcastSse(job, { type: 'status', message: `Spawning ${mode}…` });
      return job;
    } catch (err) {
      if (previousJob) jobs.set(jobId, previousJob);
      else jobs.delete(jobId);
      if (previousActive) activeJobs.set(jobId, previousActive);
      else activeJobs.delete(jobId);
      await removeScratchDirectory(scratchDir);
      throw err;
    }
  };

  const discoverStagedImage = async ({ stagingPath, harvestTimeoutMs, scratchDir, toolName, noImageReason, stdoutTail }) => {
    const harvested = await harvestStagedImage(stagingPath, harvestTimeoutMs);
    if (!harvested.found) {
      const prefix = harvested.invalid ? `${provider} wrote a non-image file at the directed path. ` : '';
      return { error: `${prefix}${noImageReason(stdoutTail)}` };
    }
    // A valid signature alone does not prove the agent used the image tool.
    const fabricated = await checkFabrication(scratchDir, toolName);
    if (fabricated) return { error: `${fabricated} ${noImageReason(stdoutTail)}` };
    return { path: stagingPath, format: harvested.format };
  };

  const publishStagedImage = async (job, image, { meta, cleanC2PA, denoise, conformAspect, recordUsage }) => {
    const { id: jobId, filename } = meta;
    const outputPath = join(PATHS.images, filename);
    const sidecar = join(PATHS.images, `${jobId}.metadata.json`);
    try {
      if (image.buffer) {
        await atomicWrite(outputPath, image.buffer);
      } else if (image.format === 'png') {
        await copyFileGuarded(image.path, outputPath);
      } else {
        const { default: sharp } = await import('sharp');
        await atomicWrite(outputPath, await sharp(image.path).png().toBuffer());
      }
      const emptyFrame = await rejectDegenerateFrame(outputPath);
      if (emptyFrame) return emptyFrame;

      const aspectConformed = await conformAspect?.(outputPath, meta.width, meta.height);
      if (aspectConformed) console.log(`✂️ Conformed ${mode} frame [${jobId.slice(0, 8)}] ${aspectConformed.from} → ${aspectConformed.to}`);
      const cropShortfall = imageDeliveryShortfall(aspectConformed);
      const renderMeta = {
        ...meta, ...image.sidecarFields, ...(aspectConformed ? { aspectConformed } : {}),
        // What was asked beside what the crop left (#24585); the take card shows the crop.
        ...(cropShortfall ? { requested: { width: meta.width, height: meta.height }, deliveryShortfall: cropShortfall } : {}),
        ...renderTimingFields(job.renderStartedAtMs),
      };
      await atomicWrite(sidecar, renderMeta);
      await autoCleanGeneratedImage({ cleanC2PA, denoise, pngPath: outputPath, sidecarPath: sidecar, mode });
      try {
        await recordUsage?.(renderMeta);
      } catch (err) {
        console.error(`❌ Failed to record ${provider} image usage [${jobId.slice(0, 8)}]: ${err.message}`);
      }
      return null;
    } catch (err) {
      await Promise.all([outputPath, sidecar].map(path => unlinkGuarded(path).catch(() => {})));
      throw err;
    }
  };

  async function run(job, { bin = defaultBin, args, scratchDir, prepareAttempt, ...publication }) {
    const { id: jobId, filename } = job;
    const { referenceEventFields } = publication;
    let proc = null;
    let extraCleanup;

    // Keep the scratch settlement owned before the terminal event can release
    // the queue's admission. Successful events still run within the backup
    // lease so gallery listeners can acquire their own publication leases.
    const finish = async ({ image, error, canceled }) => {
      if (job.status !== 'running') return;
      try {
        if (image) {
          // Once the gallery commit starts, the exited child can no longer accept cancellation.
          core.release(jobId, proc);
          error = await publishStagedImage(job, image, publication);
        }
      } catch (err) {
        error = `${provider} post-exit handler failed: ${err?.message || err}`;
      } finally {
        void removeScratchDirectory(scratchDir, extraCleanup);
      }
      if (canceled || job.canceled) return finalizeJobFailure.canceled(job, jobId, proc);
      if (error) return finalizeJobFailure(job, jobId, proc, error);

      job.status = 'complete';
      activeJobs.delete(jobId);
      console.log(`✅ Image generated [${jobId.slice(0, 8)}]: ${filename} (${mode})`);
      const result = { filename, path: `/data/images/${filename}` };
      dispatchTerminalEvent(
        jobId,
        () => broadcastSse(job, { type: 'complete', result }),
        () => imageGenEvents.emit('completed', { mode, generationId: jobId, inputProcessSettled: true, ...result, ...referenceEventFields }),
      );
      closeJobAfterDelay(jobs, jobId);
    };

    if (preparations.take(jobId)) return finish({ canceled: true });
    // Each discovery returns an image, an error, or a retry. Retries share the
    // job and scratch directory but start with fresh child state.
    for (let attempt = 0; ; attempt += 1) {
      if (job.canceled) return finish({ canceled: true });
      let invocation;
      let exited;
      try {
        invocation = prepareAttempt();
        extraCleanup = invocation.cleanup ?? extraCleanup;
        ({ proc, exited } = core.launch(job, {
          bin, args: invocation.args ?? args, cwd: scratchDir,
          env: invocation.env, stdin: invocation.stdin, onStderr: invocation.onStderr,
          onStdout: (chunk) => {
            try {
              invocation.onStdout?.(chunk, { stop: () => core.stop(jobId, proc) });
            } catch (err) {
              console.error(`❌ Image gen: ${provider} stdout handler failed: ${err.message}`);
              core.stop(jobId, proc);
            }
            broadcastSse(job, { type: 'status', message: 'Running…' });
          },
        }));
      } catch (err) {
        return finish({ error: `Failed to spawn ${bin}: ${err?.message || err}` });
      }
      const exit = await exited;
      if (job.canceled) return finish({ canceled: true });
      const failure = cliExitFailure(exit, { bin, provider });
      if (failure) {
        const hint = invocation.describeFailure?.(exit.stdoutTail, exit.stderrTail);
        return finish({ error: hint ? `${hint}${/max turns reached/i.test(failure) ? ' Max turns reached.' : ''}` : failure });
      }
      const { stdoutTail, stderrTail } = exit;

      const retry = await withBackupAssetPublication(async () => {
        if (job.canceled) return finish({ canceled: true });
        let image;
        try {
          image = await invocation.discover({ attempt, stdoutTail, stderrTail });
        } catch (err) {
          return finish({ error: `${provider} post-exit handler failed: ${err?.message || err}` });
        }
        if (job.canceled) return finish({ canceled: true });
        if (image.retry) return true;
        return finish(image.error ? { error: image.error } : { image });
      }, finishedImageAdmission(imageGenEvents, jobId)).catch(err => finish({ error: `${provider} publication admission failed: ${err?.message || err}` }));
      if (!retry) return;
    }
  }

  return {
    preparations,
    getActiveJob: core.getActiveJob,
    getActiveJobs: core.getActiveJobs,
    attachSseClient: core.attachSseClient,
    cancel: core.cancel, cancelAll: core.cancelAll, registerJob, removeScratchDirectory, discoverStagedImage,
    run: (...args) => {
      run(...args).catch(err => console.error(`❌ image gen: ${provider} image run failed: ${err.message}`));
    },
  };
}
