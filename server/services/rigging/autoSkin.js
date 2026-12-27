/**
 * Character rigging — auto-skin orchestration and the publication contract.
 *
 * Phase 1 (`runtime.js` / `readiness.js`) answers whether this host can run Blender at
 * all. This module is what actually rigs a generated mesh, and — more to the point —
 * what refuses to publish one that did not measure up. The gate itself is a pure
 * reducer in `autoSkinReport.js`; everything here is the plumbing around it.
 *
 * ## The publication contract
 *
 * A rig produces two files that are only meaningful as a PAIR: the GLB, and the JSON
 * report carrying the GLB's SHA-256. Both are written into a staging directory inside
 * the record's own render dir and then moved into place, and the ORDER and the MOVE
 * are both load-bearing:
 *
 *  - **GLB first, report last.** The report is the commit marker. A consumer treats
 *    the pair as usable only when the report exists AND its digest matches the GLB on
 *    disk, so a run interrupted between the two moves is *detectable* rather than
 *    silently loaded as a finished rig.
 *  - **No-replace moves.** `moveWithoutReplace` (`server/lib/noReplaceMove.js`) uses
 *    `link(2)`, which fails atomically on an existing destination. A name collision is
 *    an error, never an overwrite — and on a filesystem that cannot express that, the
 *    publish fails cleanly instead of degrading to a racy `rename`.
 *  - **Nothing published is mutated afterward.** Each run gets its own `rig/<rigId>/`
 *    directory, so a re-rig is a new directory rather than a rewrite of the last one.
 *    The single exception is the rollback below, which unlinks a GLB whose report never
 *    landed — that pair was never publishable in the first place.
 *  - **The source `model.glb` is never touched**, the same rule `sourceKeying.js`
 *    follows for the shared gallery file. The worker opens it read-only and exports to
 *    the staging dir.
 *
 * Child-process boundary outside the request lifecycle, so the worker's outcomes flow
 * through a resolved promise and a thrown `ServerError` at the orchestration layer —
 * never a throw from inside a spawn callback (AGENTS.md).
 */

import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { stat } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { readJSONFile, sha256File } from '../../lib/fileUtils.js';
import {
  describeAutoSkinFailure,
  reduceAutoSkinGate,
  resolveAutoSkinThresholds,
  summarizeAutoSkin,
  thresholdsForWorker,
} from './autoSkinReport.js';
import { requireRiggingInterpreter } from './readiness.js';
import { executeStagedWorkerRun, publishRigArtifacts, runModelRiggingLane } from './riggingPipeline.js';
import { buildHumanoidArmatureSpec } from '../../lib/rigging/skeletonMapping.js';

/** Per-record directory holding every rig run's published pair. */
export const RIG_DIR_NAME = 'rig';
/** Scratch root inside `rig/`. Excluded from backups — see `services/backup.js`. */
export const RIG_STAGING_DIR_NAME = '.staging';
export const RIGGED_GLB_NAME = 'character.rigged.glb';
export const RIG_REPORT_NAME = 'character.rig.json';

const WORKER_SCRIPT = join(import.meta.dirname, './autoSkinWorker.py');

/**
 * Every path one rig run touches, derived from the record id and the run id alone —
 * pure, so the publication tests can point it at a real temp dir.
 *
 * @param {{recordDir: string, rigId: string}} opts
 */
export function rigRunPaths({ recordDir, rigId }) {
  const rigRoot = join(recordDir, RIG_DIR_NAME);
  const publishDir = join(rigRoot, rigId);
  const stageDir = join(rigRoot, RIG_STAGING_DIR_NAME, rigId);
  return {
    rigRoot,
    publishDir,
    stageDir,
    inputGlb: join(recordDir, 'model.glb'),
    stagedGlb: join(stageDir, RIGGED_GLB_NAME),
    stagedReport: join(stageDir, RIG_REPORT_NAME),
    workerReport: join(stageDir, 'worker-report.json'),
    jobFile: join(stageDir, 'job.json'),
    publishedGlb: join(publishDir, RIGGED_GLB_NAME),
    publishedReport: join(publishDir, RIG_REPORT_NAME),
  };
}

/** The served URL for a published rig (static-mounted under `/data`). */
export const riggedAssetUrl = (modelId, rigId) => `/data/image-to-3d/${modelId}/${RIG_DIR_NAME}/${rigId}/${RIGGED_GLB_NAME}`;

export { publishRigArtifacts };

/**
 * Read a published rig, refusing anything that is not a matched pair.
 *
 * This is the consumer half of the contract: a report without its GLB, a GLB without
 * its report, or a digest that disagrees are all `{ ok: false }` with a named reason —
 * never a partially-loaded rig. Callers must not fall back to "well, the GLB is there".
 *
 * @param {{publishDir: string}} opts
 * @returns {Promise<{ok: boolean, reason?: string, report?: object, glbPath?: string}>}
 */
export async function readRiggedArtifact({ publishDir }) {
  const report = await readJSONFile(join(publishDir, RIG_REPORT_NAME), null, { logError: false });
  if (!report || typeof report.output_sha256 !== 'string') return { ok: false, reason: 'missing-report' };
  // The report names its own artifact, so one reader serves both the auto-skin and the
  // retarget lane. `basename` because the report is a file on disk: a report carrying a
  // traversing `output_file` must resolve inside the publish dir or not at all.
  const glbPath = join(publishDir, basename(String(report.output_file || RIGGED_GLB_NAME)));
  const exists = await stat(glbPath).then((info) => info.isFile(), () => false);
  if (!exists) return { ok: false, reason: 'missing-glb' };
  const digest = await sha256File(glbPath);
  if (digest !== report.output_sha256) return { ok: false, reason: 'digest-mismatch' };
  return { ok: true, report, glbPath };
}

const rigError = (message, code, extra = {}) => new ServerError(message, { status: 422, code, ...extra });

/**
 * Rig one mesh: stage, spawn, gate, publish. Every path is injectable so the whole
 * contract is exercisable against a real temp dir and a fake worker.
 *
 * @param {{modelId: string, recordDir: string, skeletonHint?: string, overrides?: object,
 *          readiness?: object, python?: string|null, spawnImpl?: Function, rigId?: string,
 *          timeoutMs?: number, signal?: AbortSignal, verify?: Function}} opts
 * @returns {Promise<{rigId: string, assetPath: string, reportPath: string, sha256: string,
 *   bytes: number, summary: object, report: object}>}
 */
export async function runAutoSkin({
  modelId,
  recordDir,
  skeletonHint = 'mixamo',
  overrides = {},
  readiness,
  python,
  spawnImpl,
  rigId = `rig-${randomUUID()}`,
  timeoutMs,
  signal,
  verify = readRiggedArtifact,
}) {
  const interpreter = await requireRiggingInterpreter({ readiness, python });

  const thresholds = resolveAutoSkinThresholds(overrides);
  const paths = rigRunPaths({ recordDir, rigId });
  const sourceExists = await stat(paths.inputGlb).then((info) => info.isFile(), () => false);
  if (!sourceExists) throw rigError('This model has no rendered mesh to rig yet.', 'RIGGING_NO_SOURCE_MESH');

  const { gate, published, report } = await executeStagedWorkerRun({
    paths, interpreter, script: WORKER_SCRIPT, spawnImpl, timeoutMs, signal, verify,
    buildJob: () => ({
      input_glb: paths.inputGlb,
      output_glb: paths.stagedGlb,
      report_path: paths.workerReport,
      thresholds: thresholdsForWorker(thresholds),
      armature: buildHumanoidArmatureSpec({ skeletonHint }),
    }),
    reduceGate: (workerReport) => reduceAutoSkinGate(workerReport, thresholds),
    describeGateFailure: describeAutoSkinFailure,
    gateErrorCode: 'RIGGING_GATE_FAILED',
    workerLabel: 'rigging',
    noOutputMessage: 'The rigging worker reported success but exported no mesh.',
    unverifiedMessage: (reason) => `The rig published but did not verify (${reason}).`,
  });
  console.log(`🦴 Rigged ${modelId} as ${rigId}: ${gate.metrics.boneCount} bones, `
    + `${gate.metrics.verticesAfterWeld} vertices, ${gate.metrics.nearestBoneCompleted} filled by nearest bone`);
  return {
    rigId,
    assetPath: riggedAssetUrl(modelId, rigId),
    reportPath: published.reportPath,
    sha256: published.sha256,
    bytes: published.bytes,
    summary: summarizeAutoSkin(gate.metrics),
    report,
  };
}

/**
 * Rig a stored image-to-3D record and persist the result on it. The record's `rig`
 * field is the user-visible evidence: on success the published pair plus the measured
 * summary, on failure the reason and the sentence naming the number that failed.
 *
 * @param {string} modelId
 * @param {{skeletonHint?: string, weldDistance?: number, unweightedCeiling?: number}} [options]
 * @param {object} [deps] Injectable seams (`run`, `now`) for tests.
 * @returns {Promise<object>} The updated record.
 */
export async function rigImageTo3dModel(modelId, options = {}, { run = runAutoSkin, now = () => new Date().toISOString() } = {}) {
  return runModelRiggingLane({
    modelId, lane: 'rig', inProgressStatus: 'rigging', publishedIdKey: 'rigId', now,
    validate: (model) => {
      if (model.status !== 'ready' || !model.assetPath) {
        throw rigError('Render this model before rigging it.', 'RIGGING_NO_SOURCE_MESH');
      }
    },
    execute: ({ recordDir, signal }) => run({
      modelId, recordDir, skeletonHint: options.skeletonHint, overrides: options, signal,
    }),
    buildReadyPatch: ({ result }) => ({
      rigId: result.rigId, assetPath: result.assetPath, sha256: result.sha256,
      bytes: result.bytes, summary: result.summary, skeletonHint: options.skeletonHint || 'mixamo',
    }),
  });
}
