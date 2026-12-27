/**
 * On-demand installer and readiness probe for the headless Blender
 * MakeHuman / MPFB2 high-fidelity humanoid avatar backend (#27027).
 *
 * Licensing & supply-chain boundary:
 * - MPFB2 plugin code (GPL-3.0-or-later / AGPL-3.0) is NEVER bundled in PortOS.
 *   It is downloaded on demand from a pinned immutable commit SHA with SHA-256
 *   verification before extraction or import, staged atomically, and invoked
 *   strictly out-of-process inside PortOS's headless Blender rigging runtime (`bpy`).
 * - MakeHuman Community base mesh, morph targets, system assets, and starter packs
 *   listed below are verified **CC0-1.0 Universal (Public Domain)** from
 *   https://static.makehumancommunity.org/assets/assetpacks/ with pinned SHA-256
 *   digests so exported GLB avatars are license-clean (CC0-1.0).
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { execFile } from '../../lib/childProcess.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { listZipEntries, readZipEntry } from '../../lib/humanoidAvatars/npzReader.js';
import { getRiggingReadiness } from '../rigging/readiness.js';
import { resolveRiggingPython } from '../rigging/runtime.js';

export const MPFB2_VERSION = '2.0.18';
export const MPFB2_COMMIT_SHA = 'd0a32e57a7f915cb2f2b95410e2117648c7bbb7e';
export const MPFB2_LICENSE_LABEL = 'CC0-1.0 (MakeHuman/MPFB2 export)';

export const MPFB2_ADDON_ARCHIVE = Object.freeze({
  version: MPFB2_VERSION,
  commitSha: MPFB2_COMMIT_SHA,
  url: `https://github.com/makehumancommunity/mpfb2/archive/${MPFB2_COMMIT_SHA}.zip`,
  prefix: `mpfb2-${MPFB2_COMMIT_SHA}/src/mpfb/`,
  sha256: 'b50c69cea33cce250ca49d838079904da7fb84a21943f3cb7fc5a9bb3e0165f8',
  license: 'GPL-3.0-or-later (out-of-process Blender addon)',
});

/**
 * Curated MakeHuman Community asset packs verified as CC0-1.0 on
 * https://static.makehumancommunity.org/assets/assetpacks/ with pinned SHA-256 digests.
 */
export const MPFB2_CC0_ASSET_PACKS = Object.freeze([
  Object.freeze({
    id: 'makehuman_system_assets',
    label: 'MakeHuman System Assets (eyes, teeth, brows, base hair & clothes)',
    url: 'https://files.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
    sha256: 'b542127a8e25547c7c29c19f2d1d2adb9a664c80396ecd694095dbc8028a0107',
    license: 'CC0-1.0',
    required: true,
  }),
  Object.freeze({
    id: 'hair01',
    label: 'CC0 Starter Hair Pack (hair01)',
    url: 'https://files.makehumancommunity.org/asset_packs/hair01/hair01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/hair01/hair01_cc0.zip',
    sha256: '49445d69848a313ec41a9970f6a0fe4bcf925c9f1c6ef40a76f119c2e07940c9',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'shirts01',
    label: 'CC0 Starter Tops Pack (shirts01)',
    url: 'https://files.makehumancommunity.org/asset_packs/shirts01/shirts01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/shirts01/shirts01_cc0.zip',
    sha256: 'a5a723b0e84a109bb190fcfeac7f1de4138d875da3e30fe5b3340eac9f38bcd3',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'pants01',
    label: 'CC0 Starter Bottoms Pack (pants01)',
    url: 'https://files.makehumancommunity.org/asset_packs/pants01/pants01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/pants01/pants01_cc0.zip',
    sha256: 'e4e0ec60db34f279be291a83cfd7b342a7c5cf09bb7676682a5f39f4f6ac4ad9',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'shoes01',
    label: 'CC0 Starter Footwear Pack (shoes01)',
    url: 'https://files.makehumancommunity.org/asset_packs/shoes01/shoes01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/shoes01/shoes01_cc0.zip',
    sha256: 'ded3f70428505eabbf1f6d7b5f61196a7366ef20757103d276ad0ed336c35ada',
    license: 'CC0-1.0',
    required: false,
  }),
]);

export const MPFB2_SETUP_COMMAND = 'POST /api/humanoid-avatars/mpfb2/install';

const installLocks = new Map();

export function defaultMpfb2Dir() {
  if (process.env.PORTOS_MPFB2_DIR) return process.env.PORTOS_MPFB2_DIR;
  return join(PATHS.data, 'humanoid-avatars', 'mpfb2');
}

export function mpfb2Paths(mpfb2Dir = defaultMpfb2Dir()) {
  return {
    rootDir: mpfb2Dir,
    addonDir: join(mpfb2Dir, 'addon'),
    addonInit: join(mpfb2Dir, 'addon', 'mpfb', '__init__.py'),
    userDataDir: join(mpfb2Dir, 'user_data'),
    assetsDataDir: join(mpfb2Dir, 'user_data', 'data'),
    manifestPath: join(mpfb2Dir, 'manifest.json'),
  };
}

/**
 * Synchronous disk presence check for MPFB2 addon + manifest.
 */
export function isMpfb2InstalledSync({ mpfb2Dir = defaultMpfb2Dir(), existsSyncImpl = existsSync } = {}) {
  const paths = mpfb2Paths(mpfb2Dir);
  return Boolean(existsSyncImpl(paths.addonInit) && existsSyncImpl(paths.manifestPath));
}

/**
 * Fast synchronous check for whether both the Blender rigging python binary and
 * MPFB2 addon/assets are present on disk.
 */
export function isMpfb2AvailableSync({
  mpfb2Dir = defaultMpfb2Dir(),
  existsSyncImpl = existsSync,
  resolvePythonImpl = resolveRiggingPython,
} = {}) {
  if (!isMpfb2InstalledSync({ mpfb2Dir, existsSyncImpl })) return false;
  return Boolean(resolvePythonImpl({ exists: existsSyncImpl }));
}

async function readManifestSafe(manifestPath) {
  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const MPFB2_IMPORT_PROBE_SOURCE = [
  'import importlib, json, os, sys',
  'addon_dir = os.path.abspath(sys.argv[1])',
  'try:',
  '    import bpy',
  '    import addon_utils',
  '    bpy.ops.wm.read_factory_settings(use_empty=True)',
  '    repos = bpy.context.preferences.extensions.repos',
  '    repo = repos.get("portos_mpfb") or repos.new(name="portos_mpfb", module="portos_mpfb", custom_directory=addon_dir)',
  '    repo.custom_directory = addon_dir',
  '    repo.use_custom_directory = True',
  '    repo.enabled = True',
  '    addon_utils.extensions_refresh(ensure_wheels=False)',
  '    mod = addon_utils.enable("bl_ext.portos_mpfb.mpfb", default_set=True, persistent=False)',
  '    if mod is None:',
  '        mod = importlib.import_module("bl_ext.portos_mpfb.mpfb")',
  '    ctx = getattr(mod, "MPFB_CONTEXTUAL_INFORMATION", None)',
  '    if not isinstance(ctx, dict) or "SERVICES" not in ctx:',
  '        raise RuntimeError("MPFB_CONTEXTUAL_INFORMATION was not initialized by extension enable")',
  '    services = ctx["SERVICES"]',
  '    _macro = services["TargetService"].get_default_macro_info_dict()',
  '    if not isinstance(_macro, dict) or not isinstance(_macro.get("race"), dict):',
  '        raise RuntimeError("Unexpected MPFB2 macro dict shape")',
  '    print("PORTOS_MPFB2_PROBE:" + json.dumps({"ok": True, "blender": getattr(bpy.app, "version_string", None), "package": ctx.get("__package__")}))',
  'except BaseException as exc:',
  '    print("PORTOS_MPFB2_PROBE:" + json.dumps({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}))',
].join('\n');

const IMPORT_PROBE_CACHE_TTL_MS = 60_000;
const importProbeCache = new Map();
const importProbeInflight = new Map();
let importProbeCacheEpoch = 0;

/** Clear cached MPFB2 import probe results (called after install and in tests). */
export function invalidateMpfb2ImportCache() {
  importProbeCacheEpoch += 1;
  importProbeCache.clear();
  importProbeInflight.clear();
}

function awaitSharedProbe(entry, signal) {
  signal?.throwIfAborted();
  entry.waiters += 1;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.controller.abort();
      rejectPromise(signal.reason);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    entry.job.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolvePromise(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        rejectPromise(err);
      },
    );
  });
}

async function runMpfb2ImportProbe({ python, addonDir, execFileImpl, timeoutMs, signal }) {
  signal?.throwIfAborted();
  const stdout = await new Promise((resolvePromise) => {
    execFileImpl(
      python,
      ['-c', MPFB2_IMPORT_PROBE_SOURCE, addonDir],
      { timeout: timeoutMs, ...(signal ? { signal } : {}) },
      (err, out) => resolvePromise(err ? null : String(out ?? '')),
    );
  }).catch(() => null);
  signal?.throwIfAborted();
  if (stdout === null) return { ok: false, error: 'MPFB2 import probe did not complete' };
  try {
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tagged = [...lines].reverse().find((l) => l.startsWith('PORTOS_MPFB2_PROBE:'));
    const jsonText = tagged ? tagged.slice('PORTOS_MPFB2_PROBE:'.length) : (lines[lines.length - 1] || 'null');
    const parsed = JSON.parse(jsonText);
    if (parsed && parsed.ok === true) return { ok: true, blender: parsed.blender || null };
    return { ok: false, error: typeof parsed?.error === 'string' ? parsed.error.slice(0, 300) : 'MPFB2 import failed' };
  } catch {
    return { ok: false, error: 'MPFB2 import probe returned invalid JSON' };
  }
}

export async function probeMpfb2Import({
  python,
  addonDir,
  execFileImpl = execFile,
  timeoutMs = 30000,
  refresh = false,
  now = Date.now,
  signal,
} = {}) {
  signal?.throwIfAborted();
  if (!python || !addonDir) return { ok: false, error: 'Missing Python interpreter or MPFB2 addon path' };

  const cacheKey = `${python}\0${resolve(addonDir)}`;
  if (!refresh) {
    const existing = importProbeInflight.get(cacheKey);
    if (existing && !existing.controller.signal.aborted) {
      return awaitSharedProbe(existing, signal);
    }
    const cached = importProbeCache.get(cacheKey);
    if (cached && now() - cached.at < IMPORT_PROBE_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const epoch = importProbeCacheEpoch;
  const controller = new AbortController();
  const probeSignal = controller.signal;
  const entry = { controller, waiters: 0, job: null };

  entry.job = runMpfb2ImportProbe({ python, addonDir, execFileImpl, timeoutMs, signal: probeSignal })
    .then((result) => {
      if (!probeSignal.aborted && epoch === importProbeCacheEpoch && importProbeInflight.get(cacheKey) === entry) {
        importProbeCache.set(cacheKey, { at: now(), value: result });
      }
      return result;
    })
    .finally(() => {
      if (importProbeInflight.get(cacheKey) === entry) {
        importProbeInflight.delete(cacheKey);
      }
    });

  importProbeInflight.set(cacheKey, entry);
  return awaitSharedProbe(entry, signal);
}

/**
 * Full readiness probe combining PortOS's headless Blender rigging runtime check
 * with MPFB2 addon + CC0 base asset verification.
 */
export async function probeMpfb2Readiness({
  mpfb2Dir = defaultMpfb2Dir(),
  getRiggingReadinessImpl = getRiggingReadiness,
  existsSyncImpl = existsSync,
  probeImportImpl = probeMpfb2Import,
  skipImportProbe = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const paths = mpfb2Paths(mpfb2Dir);
  const addonInstalled = Boolean(existsSyncImpl(paths.addonInit));
  const manifest = await readManifestSafe(paths.manifestPath);
  const installedPacks = Array.isArray(manifest?.packs)
    ? manifest.packs.filter((p) => p?.installed).map((p) => p.id)
    : [];
  const assetsInstalled = Boolean(
    manifest && (installedPacks.includes('makehuman_system_assets') || existsSyncImpl(paths.assetsDataDir)),
  );

  const rigging = await getRiggingReadinessImpl();
  const blender = {
    ready: Boolean(rigging?.ready),
    reason: rigging?.reason ?? null,
    version: rigging?.version ?? null,
    python: rigging?.python ?? null,
    detail: rigging?.detail ?? '',
  };

  const base = {
    blender,
    addon: {
      installed: addonInstalled,
      version: manifest?.mpfb2Version || (addonInstalled ? MPFB2_VERSION : null),
      commitSha: manifest?.commitSha || null,
      path: paths.addonDir,
    },
    assets: {
      installed: assetsInstalled,
      packs: installedPacks,
      availablePacks: MPFB2_CC0_ASSET_PACKS.map((p) => ({
        id: p.id,
        label: p.label,
        license: p.license,
        required: p.required,
        installed: installedPacks.includes(p.id),
      })),
      path: paths.assetsDataDir,
    },
    license: MPFB2_LICENSE_LABEL,
    setupCommand: MPFB2_SETUP_COMMAND,
  };

  if (!blender.ready) {
    return {
      ...base,
      ready: false,
      reason: 'rigging-runtime-unavailable',
      detail: blender.detail || 'Headless Blender rigging runtime (bpy) is not installed. Enable it in Settings > Features.',
    };
  }
  if (!addonInstalled) {
    return {
      ...base,
      ready: false,
      reason: 'mpfb2-not-installed',
      detail: `MPFB2 v${MPFB2_VERSION} addon is not installed yet. Run ${MPFB2_SETUP_COMMAND} or click Install MPFB2 in the Avatar Editor.`,
    };
  }
  if (!assetsInstalled) {
    return {
      ...base,
      ready: false,
      reason: 'mpfb2-assets-missing',
      detail: `MakeHuman CC0 base assets are missing. Re-run ${MPFB2_SETUP_COMMAND}.`,
    };
  }

  if (!skipImportProbe) {
    signal?.throwIfAborted();
    const importProbe = await probeImportImpl({
      python: blender.python,
      addonDir: paths.addonDir,
      signal,
    });
    signal?.throwIfAborted();
    if (!importProbe.ok) {
      return {
        ...base,
        ready: false,
        reason: 'mpfb2-import-failed',
        detail: `Blender imported bpy, but MPFB2 failed to load: ${importProbe.error || 'unknown error'}.`,
      };
    }
  }

  return {
    ...base,
    ready: true,
    reason: null,
    detail: `MPFB2 v${base.addon.version || MPFB2_VERSION} ready with Blender ${blender.version || '(version unreported)'} and ${installedPacks.length} CC0 asset pack(s).`,
  };
}

/**
 * Resolve a ZIP entry target path safely inside `destDir`, rejecting zip-slip traversal.
 */
export function safeZipTargetPath(destDir, entryName) {
  const clean = String(entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.endsWith('/') || clean.includes('\0')) return null;
  const segments = clean.split('/');
  if (segments.some((s) => s === '..' || s === '.')) {
    throw new Error(`Refusing unsafe ZIP entry path: ${entryName}`);
  }
  const rootResolved = resolve(destDir);
  const target = resolve(rootResolved, clean);
  if (!target.startsWith(`${rootResolved}${sep}`)) {
    throw new Error(`ZIP entry escapes destination directory: ${entryName}`);
  }
  return target;
}

/**
 * Extract a ZIP archive on disk into `destDir` using PortOS's pure-Node ZIP reader.
 * If `stripPrefix` is provided, only entries starting with `stripPrefix` are extracted
 * with that prefix stripped.
 */
export async function extractZipArchive(zipPath, destDir, { stripPrefix = '', signal } = {}) {
  signal?.throwIfAborted();
  const entries = await listZipEntries(zipPath);
  signal?.throwIfAborted();
  await ensureDir(destDir);
  let extracted = 0;

  for (const [name] of entries) {
    signal?.throwIfAborted();
    if (name.endsWith('/')) continue;
    let relPath = name;
    if (stripPrefix) {
      if (!name.startsWith(stripPrefix)) continue;
      relPath = name.slice(stripPrefix.length);
    }
    const targetPath = safeZipTargetPath(destDir, relPath);
    if (!targetPath) continue;
    await mkdir(dirname(targetPath), { recursive: true });
    const data = await readZipEntry(zipPath, name, entries);
    signal?.throwIfAborted();
    await writeFile(targetPath, data, signal ? { signal } : undefined);
    extracted += 1;
  }

  return extracted;
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 'REQUEST_ABORTED');
}

/**
 * Download an archive from candidate URLs and verify its SHA-256 digest BEFORE
 * writing to `destPath`. Rejects on missing or mismatched digest.
 */
export async function downloadAndVerifyArchive(urls, destPath, expectedSha256, fetchImpl = fetch, signal) {
  signal?.throwIfAborted();
  if (!expectedSha256 || typeof expectedSha256 !== 'string') {
    throw new Error(`Pinned SHA-256 digest is required before downloading ${Array.isArray(urls) ? urls[0] : urls}`);
  }
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  const candidates = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  let lastError = null;

  for (const url of candidates) {
    signal?.throwIfAborted();
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'PortOS-HumanoidAvatars/1.0' },
        redirect: 'follow',
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} downloading ${url}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      signal?.throwIfAborted();
      const actualSha256 = createHash('sha256').update(buf).digest('hex');
      if (actualSha256 !== normalizedExpected) {
        const err = new Error(
          `SHA-256 digest mismatch for ${url}: expected ${normalizedExpected}, got ${actualSha256}`,
        );
        err.code = 'MPFB2_DIGEST_MISMATCH';
        throw err;
      }
      signal?.throwIfAborted();
      const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, buf);
      await rename(tmpPath, destPath);
      return { url, bytes: buf.byteLength, sha256: actualSha256 };
    } catch (err) {
      if (isAbortError(err, signal) || err?.code === 'MPFB2_DIGEST_MISMATCH') throw err;
      lastError = err;
    }
  }
  throw lastError || new Error(`Failed to download ${candidates[0] || 'asset'}`);
}

function awaitSharedInstall(entry, signal) {
  signal?.throwIfAborted();
  entry.waiters += 1;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.controller.abort();
      rejectPromise(signal.reason);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    entry.job.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolvePromise(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        rejectPromise(err);
      },
    );
  });
}

async function moveIfExists(fromPath, toPath, renameImpl = rename) {
  if (!existsSync(fromPath)) return false;
  await renameImpl(fromPath, toPath);
  return true;
}

/**
 * On-demand installer for MPFB2 addon + MakeHuman CC0 asset packs.
 *
 * Security & atomicity guarantees:
 * 1. Every archive (MPFB2 commit zip and CC0 asset packs) is verified against its
 *    pinned SHA-256 digest BEFORE any file is extracted or imported.
 * 2. The entire install is staged into a temporary directory first. If Blender is
 *    ready and `!skipImportProbe`, the staged addon is import-probed before promotion.
 * 3. Only after staging and verification succeed are the live `addon`, `user_data`,
 *    and `manifest.json` swapped into place; any failure preserves a previously
 *    verified installation intact.
 */
export async function installMpfb2Runtime({
  mpfb2Dir = defaultMpfb2Dir(),
  includeStarterPacks = true,
  fetchImpl = fetch,
  extractZipImpl = extractZipArchive,
  getRiggingReadinessImpl = getRiggingReadiness,
  probeImportImpl = probeMpfb2Import,
  skipImportProbe = false,
  addonArchive = MPFB2_ADDON_ARCHIVE,
  assetPacks = MPFB2_CC0_ASSET_PACKS,
  renameImpl = rename,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const resolvedDir = resolve(mpfb2Dir);
  while (installLocks.has(resolvedDir)) {
    const existing = installLocks.get(resolvedDir);
    if (!existing.controller.signal.aborted) {
      return awaitSharedInstall(existing, signal);
    }
    await existing.job.catch(() => {});
    signal?.throwIfAborted();
  }

  const controller = new AbortController();
  const installSignal = controller.signal;
  const entry = { controller, waiters: 0, job: null };

  entry.job = (async () => {
    installSignal.throwIfAborted();
    const paths = mpfb2Paths(resolvedDir);
    await ensureDir(resolvedDir);

    const suffix = `${process.pid}-${Date.now()}`;
    const stagingDir = join(resolvedDir, `.staging-${suffix}`);
    const backupDir = join(resolvedDir, `.backup-${suffix}`);
    const downloadsDir = join(stagingDir, 'downloads');
    const stagedAddonDir = join(stagingDir, 'addon');
    const stagedAddonDest = join(stagedAddonDir, 'mpfb');
    const stagedUserDataDir = join(stagingDir, 'user_data');
    const stagedAssetsDataDir = join(stagedUserDataDir, 'data');
    const stagedManifestPath = join(stagingDir, 'manifest.json');

    try {
      await ensureDir(downloadsDir);
      await ensureDir(stagedAddonDir);
      await ensureDir(stagedAssetsDataDir);

      // 1. Download & verify MPFB2 pinned commit archive BEFORE extraction
      const addonZip = join(downloadsDir, `mpfb2-${addonArchive.version}.zip`);
      const addonDl = await downloadAndVerifyArchive(
        addonArchive.url,
        addonZip,
        addonArchive.sha256,
        fetchImpl,
        installSignal,
      );
      installSignal.throwIfAborted();
      const addonFiles = await extractZipImpl(addonZip, stagedAddonDest, {
        stripPrefix: addonArchive.prefix,
        signal: installSignal,
      });
      installSignal.throwIfAborted();
      if (addonFiles === 0) {
        throw new Error(`MPFB2 archive did not contain expected prefix "${addonArchive.prefix}"`);
      }

      // 2. Download & verify CC0 asset packs BEFORE extraction
      const packsToInstall = assetPacks.filter((p) => p.required || includeStarterPacks);
      const packResults = [];

      for (const pack of packsToInstall) {
        installSignal.throwIfAborted();
        const packZip = join(downloadsDir, `${pack.id}.zip`);
        try {
          const dl = await downloadAndVerifyArchive(
            [pack.url, pack.fallbackUrl],
            packZip,
            pack.sha256,
            fetchImpl,
            installSignal,
          );
          installSignal.throwIfAborted();
          const fileCount = await extractZipImpl(packZip, stagedAssetsDataDir, { signal: installSignal });
          installSignal.throwIfAborted();
          packResults.push({
            id: pack.id,
            label: pack.label,
            license: pack.license,
            required: pack.required,
            installed: fileCount > 0,
            fileCount,
            bytes: dl.bytes,
            sha256: dl.sha256,
            sourceUrl: dl.url,
          });
        } catch (err) {
          if (isAbortError(err, installSignal)) throw err;
          if (pack.required || err?.code === 'MPFB2_DIGEST_MISMATCH') {
            throw new Error(`Failed to install CC0 pack "${pack.id}": ${err?.message || err}`);
          }
          packResults.push({
            id: pack.id,
            label: pack.label,
            license: pack.license,
            required: false,
            installed: false,
            error: err?.message || String(err),
          });
        }
      }

      // 3. If Blender is ready, verify staged addon imports cleanly BEFORE publishing
      installSignal.throwIfAborted();
      const rigging = await getRiggingReadinessImpl();
      installSignal.throwIfAborted();
      if (rigging?.ready && rigging.python && !skipImportProbe) {
        const probe = await probeImportImpl({
          python: rigging.python,
          addonDir: stagedAddonDir,
          signal: installSignal,
        });
        installSignal.throwIfAborted();
        if (!probe.ok) {
          throw new Error(`Staged MPFB2 addon failed import probe: ${probe.error || 'unknown error'}`);
        }
      }

      const manifest = {
        mpfb2Version: addonArchive.version,
        commitSha: addonArchive.commitSha || MPFB2_COMMIT_SHA,
        addonSha256: addonDl.sha256,
        license: MPFB2_LICENSE_LABEL,
        installedAt: new Date().toISOString(),
        addonFiles,
        packs: packResults,
      };
      await writeFile(stagedManifestPath, JSON.stringify(manifest, null, 2));

      // Commit boundary: aborting up to this point leaves live installation untouched.
      installSignal.throwIfAborted();

      // 4. Transactionally swap staged install into live paths.
      // Every backup move and promotion move is recorded individually so any failure
      // (including a failure on the 2nd or 3rd backup rename) rolls back cleanly, and
      // `backupDir` is NEVER deleted unless publication succeeded or restoration is confirmed.
      await ensureDir(backupDir);
      const swapEntries = [
        { live: paths.addonDir, backup: join(backupDir, 'addon'), staged: stagedAddonDir },
        { live: paths.userDataDir, backup: join(backupDir, 'user_data'), staged: stagedUserDataDir },
        { live: paths.manifestPath, backup: join(backupDir, 'manifest.json'), staged: stagedManifestPath },
      ];
      const backedUp = [];
      const promoted = [];
      let published = false;
      let backupConfirmedClean = false;

      try {
        for (const entry of swapEntries) {
          if (await moveIfExists(entry.live, entry.backup, renameImpl)) {
            backedUp.push(entry);
          }
        }
        for (const entry of swapEntries) {
          await renameImpl(entry.staged, entry.live);
          promoted.push(entry);
        }
        published = true;
      } catch (swapErr) {
        const restoreErrors = [];
        for (const entry of [...promoted].reverse()) {
          try {
            if (existsSync(entry.live)) await renameImpl(entry.live, entry.staged);
          } catch (undoErr) {
            restoreErrors.push(undoErr);
          }
        }
        for (const entry of [...backedUp].reverse()) {
          try {
            if (existsSync(entry.backup)) await renameImpl(entry.backup, entry.live);
          } catch (restoreErr) {
            restoreErrors.push(restoreErr);
          }
        }
        backupConfirmedClean = restoreErrors.length === 0;
        throw swapErr;
      } finally {
        if (published || backupConfirmedClean) {
          await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      invalidateMpfb2ImportCache();

      const status = await probeMpfb2Readiness({
        mpfb2Dir: resolvedDir,
        getRiggingReadinessImpl,
        probeImportImpl,
        skipImportProbe,
      });

      return {
        installed: true,
        mpfb2Dir: resolvedDir,
        manifest,
        status,
      };
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  })().finally(() => {
    if (installLocks.get(resolvedDir) === entry) {
      installLocks.delete(resolvedDir);
    }
  });

  installLocks.set(resolvedDir, entry);
  return awaitSharedInstall(entry, signal);
}
