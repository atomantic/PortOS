/**
 * On-demand downloader and in-memory loader for Meta's official Momentum Human
 * Rig (MHR) v1.2.2 release (Apache License 2.0).
 *
 * Source: https://github.com/facebookresearch/MHR/releases/tag/v1.2.2
 *
 * Downloads only the compact common rig archive (~241 KB) and LOD 2 mesh
 * archive (~16.8 MB) into the PortOS data directory on first use, verifies
 * SHA-256 digests against Meta's v1.2.2 release manifest, and reads only the
 * needed .npy arrays from rig.npz and lod2.npz (skipping the 383 MB neural
 * corrective blendshapes array).
 */

import { createHash } from 'node:crypto';
import { access, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir, PATHS } from '../fileUtils.js';
import { readNpzArrays, readZipEntry } from './npzReader.js';

const MHR_VERSION = 'v1.2.2';
const MHR_LOD = 2;
export const MHR_LICENSE_LABEL = 'Apache-2.0 (Meta MHR v1.2.2) + MIT (PortOS/Humanoit)';
export const MHR_DOWNLOAD_DISABLED = 'Meta MHR assets are not cached locally and automatic download is disabled';

const MHR_RELEASE_BASE = `https://github.com/facebookresearch/MHR/releases/download/${MHR_VERSION}`;

const MHR_RELEASE_ASSETS = Object.freeze({
  common: Object.freeze({
    filename: 'mhr-assets-v1-common.zip',
    url: `${MHR_RELEASE_BASE}/mhr-assets-v1-common.zip`,
    sha256: 'e8fa874ccdaa12a87ee830d5aac84581c68bde6dceb919836d75c39671c05724',
  }),
  lod2: Object.freeze({
    filename: 'mhr-assets-v1-lod2.zip',
    url: `${MHR_RELEASE_BASE}/mhr-assets-v1-lod2.zip`,
    sha256: '2a5558857474709532884a5915dafef7f3bbc5eb6931e6b7bd82c50ee1ececc9',
  }),
});

const downloadLocks = new Map();
const modelCache = new Map();

function defaultMhrAssetsDir() {
  if (process.env.MHR_ASSETS_DIR) return process.env.MHR_ASSETS_DIR;
  return join(PATHS.data, 'humanoid-avatars', `mhr-${MHR_VERSION}`);
}

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function downloadAndVerify(url, destPath, expectedSha256, fetchFn = fetch, signal) {
  signal?.throwIfAborted();
  const res = await fetchFn(url, {
    headers: { 'User-Agent': 'PortOS-HumanoidAvatars/1.0' },
    redirect: 'follow',
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`Failed to download MHR asset from ${url} (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  signal?.throwIfAborted();
  if (expectedSha256) {
    const actual = createHash('sha256').update(buf).digest('hex');
    if (actual !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
    }
  }
  signal?.throwIfAborted();
  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, buf);
  await rename(tmpPath, destPath);
  return destPath;
}

function awaitSharedJob(entry, signal) {
  signal?.throwIfAborted();
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.controller.abort();
      reject(signal.reason);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    entry.job.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

/**
 * Ensure rig.npz, lod2.npz, and LICENSE.txt exist in assetsDir.
 * Downloads from Meta's official v1.2.2 GitHub release on first use.
 */
async function ensureMhrAssets({
  assetsDir = defaultMhrAssetsDir(),
  allowDownload = true,
  fetchFn = fetch,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const rigPath = join(assetsDir, 'rig.npz');
  const lodPath = join(assetsDir, `lod${MHR_LOD}.npz`);
  const licensePath = join(assetsDir, 'LICENSE.txt');

  if ((await fileExists(rigPath)) && (await fileExists(lodPath))) {
    return { assetsDir, rigPath, lodPath, licensePath };
  }
  if (!allowDownload) {
    throw new Error(MHR_DOWNLOAD_DISABLED);
  }

  while (downloadLocks.has(assetsDir)) {
    const existing = downloadLocks.get(assetsDir);
    if (!existing.controller.signal.aborted) {
      return awaitSharedJob(existing, signal);
    }
    await existing.job.catch(() => {});
    signal?.throwIfAborted();
  }

  const controller = new AbortController();
  const jobSignal = controller.signal;
  const entry = { controller, waiters: 0, job: null };
  entry.job = (async () => {
    jobSignal.throwIfAborted();
    await ensureDir(assetsDir);
    const commonZip = join(assetsDir, MHR_RELEASE_ASSETS.common.filename);
    const lodZip = join(assetsDir, MHR_RELEASE_ASSETS.lod2.filename);

    try {
      if (!(await fileExists(rigPath))) {
        await downloadAndVerify(
          MHR_RELEASE_ASSETS.common.url,
          commonZip,
          MHR_RELEASE_ASSETS.common.sha256,
          fetchFn,
          jobSignal,
        );
        jobSignal.throwIfAborted();
        const rigBuf = await readZipEntry(commonZip, 'rig.npz');
        jobSignal.throwIfAborted();
        await writeFile(`${rigPath}.tmp`, rigBuf);
        await rename(`${rigPath}.tmp`, rigPath);
        if (!(await fileExists(licensePath))) {
          const licBuf = await readZipEntry(commonZip, 'LICENSE.txt');
          await writeFile(`${licensePath}.tmp`, licBuf);
          await rename(`${licensePath}.tmp`, licensePath);
        }
        await rm(commonZip, { force: true });
      }

      if (!(await fileExists(lodPath))) {
        await downloadAndVerify(
          MHR_RELEASE_ASSETS.lod2.url,
          lodZip,
          MHR_RELEASE_ASSETS.lod2.sha256,
          fetchFn,
          jobSignal,
        );
        jobSignal.throwIfAborted();
        const lodBuf = await readZipEntry(lodZip, `lod${MHR_LOD}.npz`);
        jobSignal.throwIfAborted();
        await writeFile(`${lodPath}.tmp`, lodBuf);
        await rename(`${lodPath}.tmp`, lodPath);
        await rm(lodZip, { force: true });
      }

      return { assetsDir, rigPath, lodPath, licensePath };
    } catch (err) {
      await rm(commonZip, { force: true }).catch(() => {});
      await rm(lodZip, { force: true }).catch(() => {});
      throw err;
    }
  })().finally(() => {
    if (downloadLocks.get(assetsDir) === entry) {
      downloadLocks.delete(assetsDir);
    }
  });

  downloadLocks.set(assetsDir, entry);
  return awaitSharedJob(entry, signal);
}

/**
 * Load and cache the parsed MHR rig + LOD 2 mesh arrays in memory (~18 MB).
 */
export async function loadMhrModel(options = {}) {
  options.signal?.throwIfAborted();
  const assetsDir = options.assetsDir || defaultMhrAssetsDir();
  if (modelCache.has(assetsDir)) return modelCache.get(assetsDir);

  const loadPromise = (async () => {
    const { rigPath, lodPath } = await ensureMhrAssets({ ...options, assetsDir });
    options.signal?.throwIfAborted();

    const [rig, mesh] = await Promise.all([
      readNpzArrays(rigPath, [
        'joint_names',
        'joint_parents',
        'joint_offsets',
        'joint_prerotations',
        'inverse_bind_pose',
        'parameter_names',
        'parameter_transform',
        'limit_parameter_index',
        'limit_min',
        'limit_max',
      ]),
      readNpzArrays(lodPath, [
        'base_shape',
        'faces',
        'texcoords',
        'texcoord_faces',
        'skin_indices',
        'skin_weights',
        'shape_vectors',
      ]),
    ]);

    // Convert dense (889 x 321) parameter_transform[:, :204] into compact sparse triplets
    const transform = rig.parameter_transform.data;
    const cols = rig.parameter_transform.shape[1];
    const rows = rig.parameter_transform.shape[0];
    const paramRows = [];
    const paramCols = [];
    const paramVals = [];
    for (let r = 0; r < rows; r++) {
      const base = r * cols;
      for (let c = 0; c < 204; c++) {
        const v = transform[base + c];
        if (v !== 0) {
          paramRows.push(r);
          paramCols.push(c);
          paramVals.push(v);
        }
      }
    }

    const limits = new Float32Array(204 * 2);
    for (let i = 0; i < 204; i++) {
      limits[i * 2] = -Infinity;
      limits[i * 2 + 1] = Infinity;
    }
    const limIdx = rig.limit_parameter_index.data;
    const limMin = rig.limit_min.data;
    const limMax = rig.limit_max.data;
    for (let i = 0; i < limIdx.length; i++) {
      const idx = limIdx[i];
      if (idx >= 0 && idx < 204) {
        limits[idx * 2] = limMin[i];
        limits[idx * 2 + 1] = limMax[i];
      }
    }

    const vertexCount = mesh.base_shape.shape[0];
    const faceCount = mesh.faces.shape[0];
    const shapeCount = mesh.shape_vectors.shape[0];

    return {
      version: MHR_VERSION,
      lod: MHR_LOD,
      vertexCount,
      faceCount,
      shapeCount,
      jointNames: rig.joint_names.data,
      parents: rig.joint_parents.data,
      offset: rig.joint_offsets.data,
      preRot: rig.joint_prerotations.data,
      inverse: rig.inverse_bind_pose.data,
      paramRow: new Uint16Array(paramRows),
      paramCol: new Uint16Array(paramCols),
      paramData: new Float32Array(paramVals),
      limits,
      base: mesh.base_shape.data,
      faces: new Uint32Array(mesh.faces.data),
      texcoords: mesh.texcoords.data,
      texcoordFaces: new Uint32Array(mesh.texcoord_faces.data),
      jointIds: new Uint8Array(mesh.skin_indices.data),
      weights: mesh.skin_weights.data,
      shapeVectors: mesh.shape_vectors.data,
    };
  })();

  modelCache.set(assetsDir, loadPromise);
  try {
    return await loadPromise;
  } catch (err) {
    modelCache.delete(assetsDir);
    throw err;
  }
}
