/**
 * Depth maps for concept images (World Builder concept stage, #25619).
 *
 * `resolveDepthMap` is the one entry point a stage calls. With the project's
 * source set to `image-model` it first accepts the depth map the image model
 * rendered in the same job, if `checkDepthMap` agrees it lines up with the
 * image; otherwise, or with the source set to `local`, it estimates depth on
 * this machine with Depth Anything V2 Small. Either way the result on disk is a
 * 16-bit grayscale PNG at the image's exact size, near = white.
 *
 * The local runtime is optional: it is provisioned by `installDepthMap` (an
 * explicit setup action or the first local estimate), never at boot or by a
 * status read.
 */

import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import {
  DEPTH_MAP_CHECK,
  DEPTH_MAP_MODEL,
  DEPTH_MAP_PYTHON_IMPORTS,
  DEPTH_MAP_PYTHON_PACKAGES,
  DEPTH_MAP_REQUIRED_FILES,
  depthMapStageReadiness,
  depthModelInputSize,
  normalizeDepthMapSource,
} from '../../lib/image/depthMap.js';
import { assessSurfaceMap } from '../../lib/image/surfaceMapChecks.js';
import { PATHS } from '../../lib/fileUtils.js';
import { findCachedRepoFiles } from '../../lib/hfCache.js';
import { detectVenvBasePythonSync, isBasePythonSupported } from '../../lib/pythonSetup.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../../lib/runtimeEnv.js';
import { buildOfflinePythonEnv } from '../../lib/setupScript/offlinePythonRuntime.js';
import { parseSidecarResult, runSidecarProcess } from '../../lib/sidecarProcess.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { createOfflinePythonRuntime } from '../offlinePythonRuntime.js';

const RUNNER = join(PATHS.root, 'scripts', 'ml', 'run_depth_map.py');
const RUNTIME_PROBE_TIMEOUT_MS = 30_000;
// Stats are measured on a small copy: the checks are about shape, not detail.
const CHECK_SAMPLE_PX = 256;
const CLIP_HIGH = 253;
// A pixel whose channels differ by more than this is colored, not gray.
const COLOR_TOLERANCE = 24;
// A mask pixel within this distance of pure black or white counts as binary.
const MASK_LOW = 16;
const MASK_HIGH = 239;

const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

// Its own venv, installed from the shared `guard-runtime` lock, so repairing
// depth can never change another runtime's packages.
const runtime = createOfflinePythonRuntime({
  venvName: 'venv-depth-map',
  timeoutMs: RUNTIME_PROBE_TIMEOUT_MS,
  imports: DEPTH_MAP_PYTHON_IMPORTS,
  packages: DEPTH_MAP_PYTHON_PACKAGES,
  subject: 'depth',
  repairLabel: 'depth maps',
  timeoutAction: 'Let local workloads finish, then refresh depth map status.',
  model: { repository: DEPTH_MAP_MODEL.repository, revision: DEPTH_MAP_MODEL.revision, requiredFiles: DEPTH_MAP_REQUIRED_FILES },
  codes: {
    pythonUnavailable: 'depth-map-python-unavailable',
    runtimeInstallFailed: 'depth-map-runtime-install-failed',
    modelDownloadFailed: 'depth-map-model-download-failed',
    installIncomplete: 'depth-map-install-incomplete',
    installFailed: 'depth-map-install-failed',
  },
  messages: {
    venvStage: 'Preparing the dedicated depth map runtime…',
    packagesStart: 'Installing the fixed depth runtime packages…',
    packagesReady: 'Depth runtime packages are ready.',
    packagesError: 'Depth runtime package installation failed.',
    packagesProgress: 'Installing depth runtime packages…',
    modelStart: 'Downloading Depth Anything V2 Small…',
    modelError: 'Depth Anything V2 Small download failed.',
    modelProgressFallback: 'Downloading Depth Anything V2 Small…',
    modelComplete: 'Depth Anything V2 Small downloaded.',
    installComplete: 'Local depth maps are ready.',
  },
  // Ungated and Apache-2.0: no Hugging Face token stage.
  async verifyInstall({ failInstall, getRuntimeIssue }) {
    const status = await getDepthMapStatus();
    if (!status.ready) return failInstall('depth-map-install-incomplete', getRuntimeIssue() || undefined);
    return { ok: true, ...status };
  },
});

/** Observational status: imports packages to probe them, loads no model, downloads nothing. */
export async function getDepthMapStatus({ reuseProbe = false } = {}) {
  if (!usesInstallSidecars()) return { ...DEPTH_MAP_MODEL, ready: false, available: false, reason: ISOLATED_SIDECARS_REASON };
  const files = await findCachedRepoFiles(DEPTH_MAP_MODEL.repository, DEPTH_MAP_REQUIRED_FILES, { revision: DEPTH_MAP_MODEL.revision });
  const pythonPath = runtime.availablePython();
  const modelCached = Array.isArray(files);
  const venvReady = Boolean(pythonPath);
  const pythonAvailable = await isBasePythonSupported(detectVenvBasePythonSync(), { env: buildOfflinePythonEnv(), cache: reuseProbe });
  const runtimeReady = await runtime.isRuntimeReady(pythonPath, { reuseFailure: reuseProbe });
  const { stages, ready } = depthMapStageReadiness({ pythonAvailable, venvReady, runtimeReady, modelCached });
  const installationPresent = modelCached || venvReady || existsSync(runtime.paths.venvDir) || existsSync(runtime.paths.fallbackVenvDir);
  return {
    ...DEPTH_MAP_MODEL,
    available: true,
    modelCached,
    runtimeReady,
    pythonAvailable,
    venvReady,
    stages,
    ready,
    installing: runtime.isInstallInFlight(),
    runtimeIssue: runtime.getRuntimeIssue(),
    lastInstallFailure: runtime.getLastInstallFailure(),
    expectedPackages: [...DEPTH_MAP_PYTHON_PACKAGES],
    setupState: ready ? 'ready' : installationPresent ? 'incomplete' : 'not-installed',
  };
}

export function installDepthMap({ onEvent } = {}) {
  if (!usesInstallSidecars()) return Promise.resolve(failure('depth-map-unavailable', { reason: ISOLATED_SIDECARS_REASON }));
  return runtime.install({ onEvent });
}

export function cancelDepthMapInstall() {
  runtime.cancelInstall();
}

async function imageSize(path) {
  const { width, height, autoOrient } = await sharp(path).metadata();
  // EXIF-rotated sources are compared in the orientation they display in.
  return { width: autoOrient?.width || width, height: autoOrient?.height || height };
}

/**
 * Measure a candidate surface map (depth, normals or mask) for the assessors in
 * `lib/image/depthMap.js` and `lib/image/surfaceMapChecks.js`. Every value is
 * on the 0-255 scale except the fractions and `unitError`.
 */
export async function measureSurfaceMap(mapPath) {
  const meta = await sharp(mapPath).autoOrient().metadata();
  const { data, info } = await sharp(mapPath).autoOrient().removeAlpha().toColourspace('srgb')
    .resize(CHECK_SAMPLE_PX, CHECK_SAMPLE_PX, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true });
  const pixels = info.width * info.height;
  const sums = [0, 0, 0];
  let lumaSum = 0;
  let lumaSq = 0;
  let min = 255;
  let max = 0;
  let clipped = 0;
  let colored = 0;
  let binary = 0;
  let foreground = 0;
  let blueFacing = 0;
  let unitErrorSum = 0;
  for (let i = 0; i < pixels; i++) {
    const r = data[i * 3];
    const g = data[i * 3 + 1];
    const b = data[i * 3 + 2];
    sums[0] += r; sums[1] += g; sums[2] += b;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaSum += luma;
    lumaSq += luma * luma;
    if (luma < min) min = luma;
    if (luma > max) max = luma;
    if (luma >= CLIP_HIGH) clipped += 1;
    if (Math.max(r, g, b) - Math.min(r, g, b) > COLOR_TOLERANCE) colored += 1;
    if (luma <= MASK_LOW || luma >= MASK_HIGH) binary += 1;
    if (luma >= 128) foreground += 1;
    if (b > 128) blueFacing += 1;
    const x = r / 127.5 - 1;
    const y = g / 127.5 - 1;
    const z = b / 127.5 - 1;
    unitErrorSum += Math.abs(1 - Math.sqrt(x * x + y * y + z * z));
  }
  const mean = lumaSum / pixels;
  return {
    width: meta.autoOrient?.width || meta.width,
    height: meta.autoOrient?.height || meta.height,
    channelMeans: sums.map((sum) => sum / pixels),
    stdev: Math.sqrt(Math.max(0, lumaSq / pixels - mean * mean)),
    min,
    max,
    clippedFraction: clipped / pixels,
    colorFraction: colored / pixels,
    binaryFraction: binary / pixels,
    foregroundFraction: foreground / pixels,
    blueFacing: blueFacing / pixels,
    unitError: unitErrorSum / pixels,
  };
}

// Both planes on one small grid, for the depth check's content comparison.
async function sampleLumaPair(imagePath, mapPath, image) {
  const scale = Math.min(1, DEPTH_MAP_CHECK.detailSamplePx / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const plane = (path) => sharp(path).autoOrient().removeAlpha()
    .resize(width, height, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer();
  const [imageLuma, mapLuma] = await Promise.all([plane(imagePath), plane(mapPath)]);
  return { width, height, image: imageLuma, map: mapLuma };
}

/** Does a map of `type` line up with its image? `{ ok, reasons, stats }`. */
export async function checkSurfaceMap({ type, imagePath, mapPath }) {
  const [image, stats] = await Promise.all([imageSize(imagePath), measureSurfaceMap(mapPath).catch(() => null)]);
  // Pixels that will not decode skip the comparison; the other checks still report.
  const luma = type === 'depth' && stats ? await sampleLumaPair(imagePath, mapPath, image).catch(() => null) : null;
  return { ...assessSurfaceMap(type, { imageWidth: image.width, imageHeight: image.height, stats, luma }), stats };
}

/** Does a depth map the image model returned line up with its image? `{ ok, reasons, stats }`. */
export const checkDepthMap = ({ imagePath, depthPath }) => checkSurfaceMap({ type: 'depth', imagePath, mapPath: depthPath });

/** Write a checked image-model depth map as 16-bit grayscale at the image's exact size. */
async function writeNormalizedDepth({ depthPath, width, height, outPath }) {
  await sharp(depthPath).autoOrient().removeAlpha().resize(width, height, { fit: 'fill' })
    .toColourspace('grey16').png().toFile(outPath);
}

async function cachedModelDir() {
  const files = await findCachedRepoFiles(DEPTH_MAP_MODEL.repository, DEPTH_MAP_REQUIRED_FILES, { revision: DEPTH_MAP_MODEL.revision });
  return Array.isArray(files) && files[0] ? dirname(files[0]) : null;
}

/**
 * Estimate depth for `imagePath` on this machine and write `outPath`.
 * Installs the local runtime first when it is missing (the first enabled use).
 */
export async function estimateDepthLocal({ imagePath, outPath, signal, onStage, onEvent } = {}) {
  if (!usesInstallSidecars()) return failure('depth-map-unavailable', { reason: ISOLATED_SIDECARS_REASON });
  let pythonPath = runtime.availablePython();
  let modelDir = await cachedModelDir();
  if (!pythonPath || !modelDir || !await runtime.isRuntimeReady(pythonPath)) {
    const installed = await runtime.install({ onEvent });
    if (!installed?.ok) return installed;
    pythonPath = runtime.availablePython();
    modelDir = await cachedModelDir();
    if (!pythonPath || !modelDir) return failure('depth-map-install-incomplete');
  }

  const { width, height } = await imageSize(imagePath);
  const input = depthModelInputSize(width, height);
  const workDir = await mkdtemp(join(tmpdir(), 'portos-depth-'));
  try {
    const rawIn = join(workDir, 'input.rgb');
    const rawOut = join(workDir, 'depth.u16');
    const pixels = await sharp(imagePath).autoOrient().removeAlpha().toColourspace('srgb')
      .resize(input.width, input.height, { fit: 'fill', kernel: 'cubic' }).raw().toBuffer();
    await writeFile(rawIn, pixels);
    const cwd = dirname(pythonPath);
    const run = await runSidecarProcess({
      bin: pythonPath,
      args: [RUNNER, '--model-dir', modelDir,
        '--input', rawIn, '--input-width', String(input.width), '--input-height', String(input.height),
        '--output', rawOut, '--output-width', String(width), '--output-height', String(height)],
      env: withSpawnCwdEnv(buildOfflinePythonEnv(), cwd),
      signal,
      onStage,
    });
    if (!run.ok) return failure(run.canceled ? 'depth-map-canceled' : 'depth-map-estimate-failed', { reason: run.reason });
    const result = parseSidecarResult(run.stdout);
    if (!result?.ok) return failure('depth-map-estimate-failed', { reason: 'The depth runner returned no result.' });
    const raw = await readFile(rawOut);
    if (raw.length !== width * height * 2) return failure('depth-map-estimate-failed', { reason: 'The depth runner wrote a map of the wrong size.' });
    const samples = new Uint16Array(width * height);
    for (let i = 0; i < samples.length; i++) samples[i] = raw.readUInt16LE(i * 2);
    await sharp(samples, { raw: { width, height, channels: 1 } }).toColourspace('grey16').png().toFile(outPath);
    return { ok: true, path: outPath, width, height, device: result.device };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Produce the depth map for one concept image at `outPath`.
 *
 * `candidatePath` is the depth map the image model rendered in the same job,
 * when it rendered one. Returns `{ ok, path, source, provenance }`, where
 * `provenance` records which source won and, after a fallback, why the image
 * model's map was rejected.
 */
export async function resolveDepthMap({ imagePath, outPath, source, candidatePath, signal, onStage, onEvent }) {
  const chosen = normalizeDepthMapSource(source);
  let rejected = null;
  if (chosen === 'image-model' && candidatePath) {
    const check = await checkDepthMap({ imagePath, depthPath: candidatePath });
    if (check.ok) {
      const { width, height } = await imageSize(imagePath);
      await writeNormalizedDepth({ depthPath: candidatePath, width, height, outPath });
      return { ok: true, path: outPath, source: 'image-model', provenance: { source: 'image-model', requested: chosen, check: check.stats } };
    }
    rejected = check.reasons;
  } else if (chosen === 'image-model') {
    rejected = ['The image model returned no depth map.'];
  }
  const local = await estimateDepthLocal({ imagePath, outPath, signal, onStage, onEvent });
  if (!local.ok) return { ...local, rejected };
  return {
    ok: true,
    path: outPath,
    source: 'local',
    provenance: {
      source: 'local', requested: chosen, model: DEPTH_MAP_MODEL.repository, revision: DEPTH_MAP_MODEL.revision,
      device: local.device, ...(rejected ? { fallbackReasons: rejected } : {}),
    },
  };
}
