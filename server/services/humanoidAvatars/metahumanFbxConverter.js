/**
 * Converts a user-exported MetaHuman .fbx file into a self-contained .glb via
 * PortOS's existing headless Blender rigging runtime (`bpy`).
 *
 * All runtime hooks (`resolvePython`, `runWorker`) are injectable so unit
 * tests run without Blender installed.
 */

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { MAX_VOICE_RIG_BYTES } from '../../lib/voice/riggedAvatar.js';
import { resolveRiggingPython } from '../rigging/runtime.js';
import { runRiggingWorker } from '../rigging/workerProcess.js';

const WORKER_SCRIPT = join(import.meta.dirname, 'metahumanConvertWorker.py');
const FBX_CONVERT_TIMEOUT_MS = 5 * 60 * 1000;

export async function convertMetaHumanFbxToGlb(
  fbxPath,
  {
    allowExternalTextures = false,
    allowedRoot = null,
    resolvePython = resolveRiggingPython,
    runWorker = runRiggingWorker,
    tempRoot = tmpdir(),
    signal,
  } = {},
) {
  signal?.throwIfAborted();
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
    signal?.throwIfAborted();
    await writeFile(
      jobFile,
      JSON.stringify({
        inputFbx: fbxPath,
        outputGlb,
        allowExternalTextures: Boolean(allowExternalTextures),
        allowedRoot: allowedRoot || dirname(fbxPath),
      }, null, 2),
      signal ? { signal } : undefined,
    );
    const result = await runWorker({
      python,
      script: WORKER_SCRIPT,
      jobFile,
      timeoutMs: FBX_CONVERT_TIMEOUT_MS,
      signal,
    });
    signal?.throwIfAborted();
    if (result.code !== 0) {
      throw new ServerError(
        `Blender failed to convert MetaHuman FBX to GLB: ${(result.tail || 'unknown error').slice(-400)}`,
        { status: 422, code: 'FBX_CONVERSION_FAILED' },
      );
    }
    const info = await stat(outputGlb);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_VOICE_RIG_BYTES) {
      throw new ServerError(
        'Converted MetaHuman GLB is empty or exceeds the 128 MiB size limit.',
        { status: 422, code: 'CONVERTED_GLB_TOO_LARGE' },
      );
    }
    return new Uint8Array(await readFile(outputGlb, signal ? { signal } : undefined));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
