/**
 * Shared stateful runtime controller factory for dedicated offline Python ML services.
 *
 * Encapsulates per-service isolated virtualenv discovery, 60-second cached package
 * probing with SIGTERM timeout diagnostics, single-flight locked runtime installation,
 * Hugging Face snapshot downloads, and cancellation handles. Each service instantiates
 * its own controller so caches, virtualenvs, and install lifecycles remain isolated.
 */

import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { ensureDir, PATHS } from '../lib/fileUtils.js';
import { findCachedRepoFiles } from '../lib/hfCache.js';
import {
  buildOfflinePythonEnv,
  buildRuntimeProbeScript,
  emitInstallEvent,
  offlineVenvPaths,
} from '../lib/setupScript/offlinePythonRuntime.js';
import { safeChildProcessOptions } from '../lib/processEnv.js';
import { diagnosePythonRuntimeText } from '../lib/pythonRuntimeDiagnosis.js';
import { createVenv, detectVenvBasePythonSync, installLockedRuntime, isBasePythonSupported } from '../lib/pythonSetup.js';
import { downloadHfRepo } from './hfDownload.js';

const execFileAsync = promisify(execFile);
const RUNTIME_PROBE_CACHE_TTL_MS = 60_000;
const defaultFailure = (code, extra = {}) => ({ ok: false, code, ...extra });

/**
 * Create an isolated offline Python runtime controller for one ML service.
 */
export function createOfflinePythonRuntime({
  venvName,
  timeoutMs,
  imports,
  packages,
  subject,
  repairLabel,
  timeoutAction,
  model,
  lockProfile = 'guard-runtime',
  initialStage = 'python',
  makeFailure = defaultFailure,
  codes,
  messages,
  beforeInstall,
  mapDownloadErrorCode,
  verifyInstall,
  onInstallFinally,
}) {
  const paths = offlineVenvPaths(venvName, { dataDir: PATHS.data });
  const probeScript = buildRuntimeProbeScript(imports, packages);

  let cachedRuntime = null;
  let runtimeIssue = null;
  let installInFlight = null;
  let installKill = null;
  let lastInstallFailure = null;

  const setupIssue = (text, fallback = 'runtime-check-failed') => diagnosePythonRuntimeText(text, {
    subject,
    repairLabel,
    imports,
    fallback,
  });

  function availablePython() {
    if (existsSync(paths.pythonPath)) return paths.pythonPath;
    if (existsSync(paths.fallbackPythonPath)) return paths.fallbackPythonPath;
    return null;
  }

  function invalidateCache() {
    cachedRuntime = null;
  }

  // A run that used the probed runtime proves it, so its verdict restarts the freshness window.
  function markRuntimeVerified() {
    if (cachedRuntime?.ready) cachedRuntime.checkedAt = Date.now();
  }

  async function isRuntimeReady(pythonPath, { reuseFailure = false } = {}) {
    if (!pythonPath) {
      runtimeIssue = null;
      return false;
    }
    const cached = cachedRuntime?.pythonPath === pythonPath
      && Date.now() - cachedRuntime.checkedAt < RUNTIME_PROBE_CACHE_TTL_MS
      ? cachedRuntime
      : null;
    if (cached?.ready) return true;
    // A failed probe is retried on every read so a repair shows at once. A caller that
    // only reports state reuses the recent verdict, and its `runtimeIssue`, instead.
    if (cached && reuseFailure) return false;
    runtimeIssue = null;
    const importsReady = await execFileAsync(
      pythonPath,
      ['-c', probeScript],
      safeChildProcessOptions({
        env: buildOfflinePythonEnv(),
        timeout: timeoutMs,
        maxBuffer: 4_000,
      }),
    ).then(({ stdout }) => stdout.trim().split(/\r?\n/).pop() === '{"ready":true}')
      .catch((error) => {
        runtimeIssue = error?.killed && error?.signal === 'SIGTERM'
          ? {
              code: 'runtime-probe-timeout',
              message: `The ${subject} package check exceeded its time limit.`,
              action: timeoutAction,
            }
          : setupIssue(error?.stderr || error?.message);
        return false;
      });
    if (!importsReady && !runtimeIssue) {
      runtimeIssue = {
        code: 'package-version-mismatch',
        message: `Installed ${subject} package versions do not match the pinned runtime.`,
        action: `Repair ${repairLabel} to install the expected versions.`,
      };
    }
    cachedRuntime = { pythonPath, checkedAt: Date.now(), ready: importsReady };
    return importsReady;
  }

  function install({ onEvent } = {}) {
    if (installInFlight) return installInFlight;
    lastInstallFailure = null;
    let activeStage = initialStage;
    const failInstall = (code, diagnostic = setupIssue('', code)) => {
      lastInstallFailure = { ...diagnostic, stage: activeStage };
      return makeFailure(code, { diagnostic: lastInstallFailure });
    };
    installInFlight = (async () => {
      const cachedFiles = await findCachedRepoFiles(model.repository, model.requiredFiles, {
        revision: model.revision,
      });
      if (typeof beforeInstall === 'function') {
        const precheckFailure = await beforeInstall({ cachedFiles, failInstall });
        if (precheckFailure) return precheckFailure;
      }

      activeStage = 'python';
      const basePython = detectVenvBasePythonSync();
      if (!await isBasePythonSupported(basePython, { env: buildOfflinePythonEnv() })) {
        return failInstall(codes.pythonUnavailable);
      }

      activeStage = 'venv';
      await ensureDir(dirname(paths.venvDir));
      emitInstallEvent(onEvent, 'stage', messages.venvStage, 'venv');
      const clear = existsSync(paths.pythonPath)
        && !await isBasePythonSupported(paths.pythonPath, { env: buildOfflinePythonEnv() });
      const pythonPath = await createVenv(basePython, paths.venvDir, { clear });
      cachedRuntime = null;

      activeStage = 'packages';
      let packageIssue = null;
      emitInstallEvent(onEvent, 'stage', messages.packagesStart, 'packages');
      const packageRun = installLockedRuntime(pythonPath, lockProfile, ({ type, message }) => {
        const issue = setupIssue(message);
        if (issue.code !== 'runtime-check-failed' && !packageIssue) {
          packageIssue = issue;
          emitInstallEvent(onEvent, 'stage', `${issue.message} ${issue.action}`, 'packages');
        }
        if (type === 'complete') emitInstallEvent(onEvent, 'stage', messages.packagesReady, 'packages');
        else if (type === 'error') emitInstallEvent(onEvent, 'error', messages.packagesError, 'packages');
        else if (message && /install|uninstall/i.test(message)) emitInstallEvent(onEvent, 'stage', messages.packagesProgress, 'packages');
      }, { preferUv: true });
      installKill = packageRun.kill;
      const packageResult = await packageRun.promise;
      installKill = null;
      if (!packageResult?.ok) {
        return failInstall(codes.runtimeInstallFailed, {
          ...(packageIssue || setupIssue('', 'package-install-failed')),
          ...(Number.isInteger(packageResult?.code) ? { exitCode: packageResult.code } : {}),
        });
      }

      activeStage = 'model';
      if (!cachedFiles) {
        emitInstallEvent(onEvent, 'stage', messages.modelStart, 'model');
        const download = downloadHfRepo({
          repo: model.repository,
          revision: model.revision,
          only: [...model.requiredFiles],
          pythonPath,
          onEvent: (event) => {
            if (event?.type === 'error') emitInstallEvent(onEvent, 'error', messages.modelError, 'model');
            else if (event?.type === 'progress') emitInstallEvent(onEvent, 'progress', event.stage || messages.modelProgressFallback, 'model');
            else if (event?.type === 'complete') emitInstallEvent(onEvent, 'stage', messages.modelComplete, 'model');
          },
        });
        installKill = download.kill;
        const downloadResult = await download.promise;
        installKill = null;
        if (!downloadResult?.ok) {
          const code = typeof mapDownloadErrorCode === 'function'
            ? mapDownloadErrorCode(downloadResult)
            : codes.modelDownloadFailed;
          return failInstall(code, setupIssue(downloadResult?.errorMessage, 'model-download-failed'));
        }
      }

      activeStage = 'verification';
      const verified = typeof verifyInstall === 'function'
        ? await verifyInstall({
            pythonPath,
            failInstall,
            getRuntimeIssue: () => runtimeIssue,
            invalidateCache,
          })
        : { ok: true };
      if (!verified?.ok) return verified;
      emitInstallEvent(onEvent, 'complete', messages.installComplete);
      return verified;
    })()
      .catch((error) => failInstall(codes.installFailed, setupIssue(error?.stderr || error?.message)))
      .finally(() => {
        installKill = null;
        installInFlight = null;
        onInstallFinally?.();
      });
    return installInFlight;
  }

  function cancelInstall() {
    if (typeof installKill === 'function') installKill();
  }

  return {
    paths,
    availablePython,
    isRuntimeReady,
    install,
    cancelInstall,
    invalidateCache,
    markRuntimeVerified,
    isInstallInFlight: () => installInFlight !== null,
    getRuntimeIssue: () => runtimeIssue,
    getLastInstallFailure: () => lastInstallFailure,
  };
}
