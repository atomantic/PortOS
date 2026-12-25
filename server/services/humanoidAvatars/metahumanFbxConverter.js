/**
 * Converts a user-exported MetaHuman .fbx file into a self-contained .glb via
 * PortOS's existing headless Blender rigging runtime (`bpy`).
 *
 * All runtime hooks (`resolvePython`, `runWorker`) are injectable so unit
 * tests run without Blender installed.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveRiggingPython } from '../rigging/runtime.js';
import { runRiggingWorker } from '../rigging/workerProcess.js';

const WORKER_SCRIPT = join(import.meta.dirname, 'metahumanConvertWorker.py');
const FBX_CONVERT_TIMEOUT_MS = 5 * 60 * 1000;

export async function convertMetaHumanFbxToGlb(
  fbxPath,
  {
    resolvePython = resolveRiggingPython,
    runWorker = runRiggingWorker,
    tempRoot = tmpdir(),
  } = {},
) {
  const python = resolvePython();
  if (!python) {
    throw new ServerError(
      'Blender rigging runtime is not installed. Install it in Settings › Features to import .fbx directly, or export your MetaHuman as .glb from Blender and upload that.',
      { status: 503, code: 'BLENDER_RUNTIME_UNAVAILABLE' },
    );
  }

  const workDir = await mkdtemp(join(tempRoot, 'portos-metahuman-fbx-'));
  const jobFile = join(workDir, 'job.json');
  const outputGlb = join(workDir, 'converted.glb');

  try {
    await writeFile(jobFile, JSON.stringify({ inputFbx: fbxPath, outputGlb }, null, 2));
    const result = await runWorker({
      python,
      script: WORKER_SCRIPT,
      jobFile,
      timeoutMs: FBX_CONVERT_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new ServerError(
        `Blender failed to convert MetaHuman FBX to GLB: ${(result.tail || 'unknown error').slice(-400)}`,
        { status: 422, code: 'FBX_CONVERSION_FAILED' },
      );
    }
    return new Uint8Array(await readFile(outputGlb));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
