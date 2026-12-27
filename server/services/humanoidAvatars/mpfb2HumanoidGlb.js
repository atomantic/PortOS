/**
 * Headless Blender MakeHuman / MPFB2 humanoid avatar builder (#27027).
 *
 * Orchestrates the out-of-process Python worker (`mpfb2Worker.py`) inside
 * PortOS's Blender rigging runtime (`bpy`), returning the exact same canonical
 * build payload as `buildProceduralHumanoidGlb` and `buildMhrHumanoidGlb`.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRiggingWorker } from '../rigging/workerProcess.js';
import { registerAvatarBackend } from '../../lib/humanoidAvatars/avatarBackendRegistry.js';
import { MIXAMO_JOINT_ORDER } from '../../lib/humanoidAvatars/humanoidGlbBuilder.js';
import { normalizeAvatarSpec } from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { buildMpfb2JobSpec } from '../../lib/humanoidAvatars/mpfb2SpecMapper.js';
import { RIG_MOUTH_TARGETS } from '../../lib/voice/riggedAvatar.js';
import {
  defaultMpfb2Dir,
  isMpfb2AvailableSync,
  MPFB2_LICENSE_LABEL,
  mpfb2Paths,
  probeMpfb2Readiness,
} from './mpfb2Runtime.js';

export const MPFB2_WORKER_SCRIPT = join(import.meta.dirname, 'mpfb2Worker.py');
export const MPFB2_BUILD_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Build a CC0 rigged humanoid avatar GLB using MakeHuman / MPFB2 in headless Blender.
 */
export async function buildMpfb2HumanoidGlb(rawSpec, options = {}) {
  options.signal?.throwIfAborted();
  const spec = normalizeAvatarSpec(rawSpec);
  const mpfb2Dir = options.mpfb2Dir || defaultMpfb2Dir();
  const probeReadinessImpl = options.probeReadinessImpl || probeMpfb2Readiness;
  const runWorkerImpl = options.runWorkerImpl || runRiggingWorker;
  const tempRoot = options.tempDirRoot || tmpdir();

  const readiness = await probeReadinessImpl({
    mpfb2Dir,
    skipImportProbe: Boolean(options.skipImportProbe),
    signal: options.signal,
  });
  options.signal?.throwIfAborted();

  if (!readiness.ready || !readiness.blender?.python) {
    const err = new Error(readiness.detail || 'MPFB2 headless Blender backend is not available.');
    err.code = 'AVATAR_BACKEND_UNAVAILABLE';
    err.status = 503;
    err.readiness = readiness;
    throw err;
  }

  const paths = mpfb2Paths(mpfb2Dir);
  const workDir = await mkdtemp(join(tempRoot, 'portos-mpfb2-'));
  const jobFile = join(workDir, 'job.json');
  const reportPath = join(workDir, 'report.json');
  const outputGlbPath = join(workDir, 'avatar.glb');

  try {
    options.signal?.throwIfAborted();
    const job = buildMpfb2JobSpec(spec, {
      addonDir: paths.addonDir,
      userDataDir: paths.userDataDir,
      outputGlbPath,
      reportPath,
    });
    await writeFile(jobFile, JSON.stringify(job, null, 2), options.signal ? { signal: options.signal } : undefined);

    const { code, tail } = await runWorkerImpl({
      python: readiness.blender.python,
      script: MPFB2_WORKER_SCRIPT,
      jobFile,
      timeoutMs: options.timeoutMs || MPFB2_BUILD_TIMEOUT_MS,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();

    let report = null;
    try {
      report = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      // Missing report is handled below.
    }

    if (code !== 0 || !report?.ok) {
      const reason = report?.error || tail || `MPFB2 worker exited with code ${code}`;
      const err = new Error(`MPFB2 avatar build failed: ${reason}`);
      err.code = 'MPFB2_BUILD_FAILED';
      err.status = 502;
      err.workerExitCode = code;
      err.report = report;
      throw err;
    }

    const glb = await readFile(outputGlbPath, options.signal ? { signal: options.signal } : undefined);
    if (glb.byteLength < 12 || glb.subarray(0, 4).toString('ascii') !== 'glTF') {
      const err = new Error('MPFB2 worker did not produce a valid binary glTF (.glb) file.');
      err.code = 'MPFB2_INVALID_GLB';
      err.status = 502;
      throw err;
    }

    const heightM = spec.body.heightCm / 100;
    return {
      glb,
      byteLength: glb.byteLength,
      backendUsed: 'mpfb2',
      license: MPFB2_LICENSE_LABEL,
      skeleton: 'mixamo',
      boneCount: Number.isFinite(report.boneCount) ? report.boneCount : MIXAMO_JOINT_ORDER.length,
      morphCount: Number.isFinite(report.morphCount) ? report.morphCount : RIG_MOUTH_TARGETS.length,
      morphCoverage: report.morphCoverage || null,
      portraitCamera: report.portraitCamera || { height: 0.42, target: [0, Math.round(heightM * 0.91 * 10000) / 10000, 0] },
      warnings: Array.isArray(report.warnings) ? report.warnings : [],
      attachedAssets: Array.isArray(report.attachedAssets) ? report.attachedAssets : [],
      spec,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

registerAvatarBackend('mpfb2', {
  label: 'MakeHuman / MPFB2 (Blender CC0)',
  license: MPFB2_LICENSE_LABEL,
  available: (options) => isMpfb2AvailableSync(options),
  description: 'Headless Blender MakeHuman/MPFB2 backend exporting CC0-1.0 rigged GLBs (#27027).',
  build: (spec, options) => buildMpfb2HumanoidGlb(spec, options),
});
