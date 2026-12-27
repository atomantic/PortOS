/**
 * Shared staging, publication, and model-lane lifecycle helpers for character rigging.
 *
 * Keeps the safety-critical publication contract (GLB-first / report-last no-replace
 * moves, abort rollback before verification, `stageDir` cleanup) and model-lane
 * persistence contract (single-lane lock, `entered` guard, backup-leased ready commit,
 * last-good preservation on failure) in one place for `autoSkin.js` and `retarget.js`.
 */

import { basename, join } from 'node:path';
import { rm, stat } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { atomicWrite, ensureDir, PATHS, readJSONFile, sha256File } from '../../lib/fileUtils.js';
import { moveWithoutReplace } from '../../lib/noReplaceMove.js';
import { AUTO_SKIN_REPORT_VERSION } from './autoSkinReport.js';
import { acquireRigLane, releaseRigLane, throwIfCancelled } from './inFlight.js';
import { runRiggingWorker } from './workerProcess.js';
import { getModel, mutateModel } from '../imageTo3d/db.js';
import { failedAttemptPatch, isPublishedOnDisk } from '../imageTo3d/lastGoodResult.js';

const pipelineError = (message, code, extra = {}) => new ServerError(message, { status: 422, code, ...extra });

/**
 * Publish the staged pair: GLB first, report last, neither replacing anything.
 * If the report move fails after the GLB landed, unlink the GLB so retries never collide.
 */
export async function publishRigArtifacts({ paths, report }) {
  const [sha256, info] = await Promise.all([sha256File(paths.stagedGlb), stat(paths.stagedGlb)]);
  await atomicWrite(paths.stagedReport, JSON.stringify({
    ...report,
    report_version: AUTO_SKIN_REPORT_VERSION,
    output_file: basename(paths.publishedGlb),
    output_bytes: info.size,
    output_sha256: sha256,
  }, null, 2));

  await ensureDir(paths.publishDir);
  await moveWithoutReplace(paths.stagedGlb, paths.publishedGlb);
  await moveWithoutReplace(paths.stagedReport, paths.publishedReport).catch(async (error) => {
    await rm(paths.publishedGlb, { force: true }).catch(() => {});
    throw error;
  });
  return { glbPath: paths.publishedGlb, reportPath: paths.publishedReport, sha256, bytes: info.size };
}

/**
 * Run one staged rigging worker pass through gate check, publication, abort rollback,
 * read-back verification, and `finally` scratch cleanup.
 */
export async function executeStagedWorkerRun({
  paths, interpreter, script, buildJob, reduceGate, describeGateFailure, gateErrorCode,
  workerLabel, noOutputMessage, unverifiedMessage, formatReport = (report) => report,
  spawnImpl, timeoutMs, signal, verify,
}) {
  await ensureDir(paths.stageDir);
  try {
    const job = await buildJob();
    await atomicWrite(paths.jobFile, JSON.stringify(job, null, 2));

    const { code, tail } = await runRiggingWorker({
      python: interpreter, script, jobFile: paths.jobFile, spawnImpl, timeoutMs, signal,
    });
    throwIfCancelled(signal);
    const report = await readJSONFile(paths.workerReport, null, { logError: false });

    // A non-zero exit with a readable report is the expected gate failure; prefer it over exit code.
    const gate = report ? reduceGate(report) : null;
    if (gate && !gate.ok) {
      throw pipelineError(describeGateFailure(gate.reason, gate.metrics), gateErrorCode, {
        context: { reason: gate.reason, metrics: gate.metrics },
      });
    }
    if (code !== 0 || !report) {
      throw pipelineError(
        `The ${workerLabel} worker exited ${code} without a usable report.${tail ? ` Last output: ${tail.slice(-400)}` : ''}`,
        'RIGGING_WORKER_FAILED',
      );
    }
    const staged = await stat(paths.stagedGlb).then((info) => info.isFile(), () => false);
    if (!staged) throw pipelineError(noOutputMessage, 'RIGGING_NO_OUTPUT');

    const published = await publishRigArtifacts({ paths, report: formatReport(report) });
    if (signal?.aborted) {
      await rm(paths.publishDir, { recursive: true, force: true }).catch(() => {});
      throwIfCancelled(signal);
    }
    const verified = await verify({ publishDir: paths.publishDir });
    if (!verified.ok) throw pipelineError(unverifiedMessage(verified.reason), 'RIGGING_PUBLISH_UNVERIFIED');
    return { gate, published, report };
  } finally {
    await rm(paths.stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Run a model-level rigging/retarget lane with single-lane locking, `entered`-guarded
 * status transitions, backup-leased ready commit (#9982), and last-good rollback (#23656).
 */
export async function runModelRiggingLane({
  modelId, lane, field = lane, inProgressStatus, publishedIdKey,
  now = () => new Date().toISOString(), validate, execute, buildReadyPatch, firstAttemptFailureMeta,
}) {
  const model = await getModel(modelId);
  if (!model) throw new ServerError('Image-to-3D model not found', { status: 404, code: 'NOT_FOUND' });
  const validated = validate ? validate(model) : undefined;

  const signal = acquireRigLane(modelId, lane);
  const startedAt = now();
  // False until the in-progress write commits, so a failed write neither strands the lane nor marks `failed`.
  let entered = false;
  try {
    await mutateModel(modelId, (current) => ({
      ...current,
      [field]: { ...(current[field] || {}), status: inProgressStatus, startedAt, error: null, reason: null },
    }));
    entered = true;
    const result = await execute({ model, recordDir: join(PATHS.imageTo3d, modelId), signal, validated });
    // Take the backup lease only around the ready commit (#9982) so cuts never see a row without its files.
    return await withBackupAssetPublication(() => mutateModel(modelId, (current) => ({
      ...current,
      [field]: {
        status: 'ready',
        ...buildReadyPatch({ result, validated }),
        error: null,
        reason: null,
        startedAt,
        completedAt: now(),
      },
    })));
  } catch (error) {
    if (!entered) throw error;
    const prior = model[field];
    const published = Boolean(prior?.[publishedIdKey]) && await isPublishedOnDisk(prior?.assetPath);
    const attempt = {
      error: String(error?.message || error).slice(0, 2_000),
      reason: error?.context?.reason || error?.code || null,
      metrics: error?.context?.metrics || null,
      startedAt,
      completedAt: now(),
    };
    const failureOnly = firstAttemptFailureMeta ? firstAttemptFailureMeta(validated) : undefined;
    await mutateModel(modelId, (current) => ({
      ...current,
      [field]: { ...(current[field] || {}), ...failedAttemptPatch(published, attempt, failureOnly) },
    })).catch(() => {});
    throw error;
  } finally {
    releaseRigLane(modelId, lane);
  }
}
