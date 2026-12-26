/**
 * On-demand installer and readiness probe for the headless Blender
 * MakeHuman / MPFB2 high-fidelity humanoid avatar backend (#27027).
 *
 * Licensing boundary:
 * - MPFB2 plugin code (GPL-3.0-or-later / AGPL-3.0) is NEVER bundled in PortOS.
 *   It is downloaded on demand into the PortOS data directory and invoked strictly
 *   out-of-process inside PortOS's headless Blender rigging runtime (`bpy`).
 * - MakeHuman Community base mesh, morph targets, system assets, and starter packs
 *   listed below are verified **CC0-1.0 Universal (Public Domain)** from
 *   https://static.makehumancommunity.org/assets/assetpacks/ so exported GLB
 *   avatars are license-clean (CC0-1.0).
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { execFile } from '../childProcess.js';
import { ensureDir, PATHS } from '../fileUtils.js';
import { listZipEntries, readZipEntry } from './npzReader.js';
import { getRiggingReadiness } from '../../services/rigging/readiness.js';
import { resolveRiggingPython } from '../../services/rigging/runtime.js';

export const MPFB2_VERSION = '2.0.18';
export const MPFB2_LICENSE_LABEL = 'CC0-1.0 (MakeHuman/MPFB2 export)';

export const MPFB2_ADDON_ARCHIVE = Object.freeze({
  version: MPFB2_VERSION,
  url: `https://github.com/makehumancommunity/mpfb2/archive/refs/tags/v${MPFB2_VERSION}.zip`,
  prefix: `mpfb2-${MPFB2_VERSION}/src/mpfb/`,
  license: 'GPL-3.0-or-later (out-of-process Blender addon)',
});

/**
 * Curated MakeHuman Community asset packs verified as CC0-1.0 on
 * https://static.makehumancommunity.org/assets/assetpacks/
 */
export const MPFB2_CC0_ASSET_PACKS = Object.freeze([
  Object.freeze({
    id: 'makehuman_system_assets',
    label: 'MakeHuman System Assets (eyes, teeth, brows, base hair & clothes)',
    url: 'https://files.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip',
    license: 'CC0-1.0',
    required: true,
  }),
  Object.freeze({
    id: 'hair01',
    label: 'CC0 Starter Hair Pack (hair01)',
    url: 'https://files.makehumancommunity.org/asset_packs/hair01/hair01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/hair01/hair01_cc0.zip',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'shirts01',
    label: 'CC0 Starter Tops Pack (shirts01)',
    url: 'https://files.makehumancommunity.org/asset_packs/shirts01/shirts01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/shirts01/shirts01_cc0.zip',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'pants01',
    label: 'CC0 Starter Bottoms Pack (pants01)',
    url: 'https://files.makehumancommunity.org/asset_packs/pants01/pants01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/pants01/pants01_cc0.zip',
    license: 'CC0-1.0',
    required: false,
  }),
  Object.freeze({
    id: 'shoes01',
    label: 'CC0 Starter Footwear Pack (shoes01)',
    url: 'https://files.makehumancommunity.org/asset_packs/shoes01/shoes01_cc0.zip',
    fallbackUrl: 'https://files1.makehumancommunity.org/asset_packs/shoes01/shoes01_cc0.zip',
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
 * Synchronous disk presence check for fast `auto` backend resolution.
 * Does not spawn Python; full import verification is done by `probeMpfb2Readiness`.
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
  'import json, sys',
  'addon_dir = sys.argv[1]',
  'if addon_dir not in sys.path:',
  '    sys.path.insert(0, addon_dir)',
  'try:',
  '    import bpy',
  '    import mpfb',
  '    print(json.dumps({"ok": True, "blender": getattr(bpy.app, "version_string", None)}))',
  'except BaseException as exc:',
  '    print(json.dumps({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}))',
].join('\n');

export async function probeMpfb2Import({
  python,
  addonDir,
  execFileImpl = execFile,
  timeoutMs = 30000,
} = {}) {
  if (!python || !addonDir) return { ok: false, error: 'Missing Python interpreter or MPFB2 addon path' };
  const stdout = await new Promise((resolvePromise) => {
    execFileImpl(python, ['-c', MPFB2_IMPORT_PROBE_SOURCE, addonDir], { timeout: timeoutMs }, (err, out) =>
      resolvePromise(err ? null : String(out ?? '')),
    );
  }).catch(() => null);
  if (stdout === null) return { ok: false, error: 'MPFB2 import probe did not complete' };
  try {
    const parsed = JSON.parse(stdout.trim() || 'null');
    if (parsed && parsed.ok === true) return { ok: true, blender: parsed.blender || null };
    return { ok: false, error: typeof parsed?.error === 'string' ? parsed.error.slice(0, 300) : 'MPFB2 import failed' };
  } catch {
    return { ok: false, error: 'MPFB2 import probe returned invalid JSON' };
  }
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
} = {}) {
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
      detail: `MakeHuman CC0 base assets are missing in ${paths.assetsDataDir}. Re-run ${MPFB2_SETUP_COMMAND}.`,
    };
  }

  if (!skipImportProbe) {
    const importProbe = await probeImportImpl({
      python: blender.python,
      addonDir: paths.addonDir,
    });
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
export async function extractZipArchive(zipPath, destDir, { stripPrefix = '' } = {}) {
  const entries = await listZipEntries(zipPath);
  await ensureDir(destDir);
  let extracted = 0;

  for (const [name] of entries) {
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
    await writeFile(targetPath, data);
    extracted += 1;
  }

  return extracted;
}

async function downloadToFile(urls, destPath, fetchImpl = fetch) {
  const candidates = (Array.isArray(urls) ? urls : [urls]).filter(Boolean);
  let lastError = null;
  for (const url of candidates) {
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'PortOS-HumanoidAvatars/1.0' },
        redirect: 'follow',
      });
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} downloading ${url}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmpPath, buf);
      await rename(tmpPath, destPath);
      return { url, bytes: buf.byteLength };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`Failed to download ${candidates[0] || 'asset'}`);
}

/**
 * On-demand installer for MPFB2 addon + MakeHuman CC0 asset packs.
 * Downloads into `mpfb2Dir` (never into the repo), keeping AGPL/GPL addon code
 * strictly out-of-process.
 */
export async function installMpfb2Runtime({
  mpfb2Dir = defaultMpfb2Dir(),
  includeStarterPacks = true,
  fetchImpl = fetch,
  extractZipImpl = extractZipArchive,
  getRiggingReadinessImpl = getRiggingReadiness,
  probeImportImpl = probeMpfb2Import,
  skipImportProbe = false,
} = {}) {
  const resolvedDir = resolve(mpfb2Dir);
  if (installLocks.has(resolvedDir)) {
    return installLocks.get(resolvedDir);
  }

  const job = (async () => {
    const paths = mpfb2Paths(resolvedDir);
    const downloadsDir = join(resolvedDir, '.downloads');
    await ensureDir(downloadsDir);
    await ensureDir(paths.addonDir);
    await ensureDir(paths.assetsDataDir);

    const addonZip = join(downloadsDir, `mpfb2-${MPFB2_VERSION}.zip`);
    await downloadToFile(MPFB2_ADDON_ARCHIVE.url, addonZip, fetchImpl);
    const addonDest = join(paths.addonDir, 'mpfb');
    const addonFiles = await extractZipImpl(addonZip, addonDest, { stripPrefix: MPFB2_ADDON_ARCHIVE.prefix });
    if (addonFiles === 0) {
      throw new Error(`MPFB2 archive did not contain expected prefix "${MPFB2_ADDON_ARCHIVE.prefix}"`);
    }

    const packsToInstall = MPFB2_CC0_ASSET_PACKS.filter((p) => p.required || includeStarterPacks);
    const packResults = [];

    for (const pack of packsToInstall) {
      const packZip = join(downloadsDir, `${pack.id}.zip`);
      try {
        const dl = await downloadToFile([pack.url, pack.fallbackUrl], packZip, fetchImpl);
        const fileCount = await extractZipImpl(packZip, paths.assetsDataDir);
        packResults.push({
          id: pack.id,
          label: pack.label,
          license: pack.license,
          required: pack.required,
          installed: fileCount > 0,
          fileCount,
          bytes: dl.bytes,
          sourceUrl: dl.url,
        });
      } catch (err) {
        if (pack.required) {
          throw new Error(`Failed to install required CC0 pack "${pack.id}": ${err?.message || err}`);
        }
        packResults.push({
          id: pack.id,
          label: pack.label,
          license: pack.license,
          required: false,
          installed: false,
          error: err?.message || String(err),
        });
      } finally {
        await rm(packZip, { force: true }).catch(() => {});
      }
    }

    await rm(addonZip, { force: true }).catch(() => {});
    await rm(downloadsDir, { recursive: true, force: true }).catch(() => {});

    const manifest = {
      mpfb2Version: MPFB2_VERSION,
      license: MPFB2_LICENSE_LABEL,
      installedAt: new Date().toISOString(),
      addonFiles,
      packs: packResults,
    };
    const tmpManifest = `${paths.manifestPath}.${process.pid}.tmp`;
    await writeFile(tmpManifest, JSON.stringify(manifest, null, 2));
    await rename(tmpManifest, paths.manifestPath);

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
  })().finally(() => {
    installLocks.delete(resolvedDir);
  });

  installLocks.set(resolvedDir, job);
  return job;
}
