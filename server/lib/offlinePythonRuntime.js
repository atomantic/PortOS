/**
 * Pure offline Python environment, runtime probe script, install event, and virtualenv path helpers.
 *
 * Shared by PortOS's dedicated offline ML runtimes (`services/jev.js`, `services/modelAbuseGuard.js`,
 * and `services/modelAbuseGuardCandidate.js`) so subprocess environment hardening, package probe
 * generation, bounded install event emission, and virtualenv path layout never drift across services.
 *
 * Pure: no filesystem I/O, no subprocess execution, no mutable module state.
 */

import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export const MAX_INSTALL_EVENT_CHARS = 300;

export const OFFLINE_PYTHON_ENV_KEYS = Object.freeze([
  'PATH',
  'Path',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
]);

/**
 * Build a hardened offline subprocess environment for dedicated Python ML runners.
 *
 * Deliberately does not reuse the normal CLI environment builder: offline ML
 * subprocesses must receive no API keys, GitHub tokens, MCP/Codex variables,
 * provider settings, or arbitrary PYTHONPATH, and must never reach the network.
 */
export function buildOfflinePythonEnv(source = process.env) {
  const env = Object.fromEntries(OFFLINE_PYTHON_ENV_KEYS
    .filter((key) => source?.[key] != null)
    .map((key) => [key, String(source[key])]));
  return {
    ...env,
    PYTHONNOUSERSITE: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    TOKENIZERS_PARALLELISM: 'false',
    PYTHONWARNINGS: 'ignore',
  };
}

/**
 * Build the inline Python probe script that imports pinned modules and checks
 * installed package versions against their exact pinned specs.
 */
export function buildRuntimeProbeScript(imports, packages) {
  const importStatements = imports.map((name) => `import ${name}`).join('; ');
  const expected = Object.fromEntries(packages.map((spec) => spec.split('==')));
  return `${importStatements}; import importlib.metadata as metadata; expected = ${JSON.stringify(expected)}; ready = all(metadata.version(name).split('+')[0] == version for name, version in expected.items()); print('{"ready":true}' if ready else '{"ready":false}')`;
}

/**
 * Emit a bounded install progress/stage event when a listener is provided.
 */
export function emitInstallEvent(onEvent, event, message, stage) {
  if (typeof onEvent !== 'function') return;
  onEvent({
    event,
    message: String(message || '').slice(0, MAX_INSTALL_EVENT_CHARS),
    ...(stage ? { stage } : {}),
  });
}

/**
 * Resolve the Python interpreter path inside a virtualenv directory.
 */
export function venvPythonPath(venvDir, { win32 = platform() === 'win32' } = {}) {
  return win32
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python3');
}

/**
 * Resolve primary and legacy fallback virtualenv paths for a named offline runtime.
 */
export function offlineVenvPaths(venvName, { dataDir, homeDir = homedir(), win32 = platform() === 'win32' }) {
  const venvDir = join(dataDir, 'python', venvName);
  const fallbackVenvDir = join(homeDir, '.portos', venvName);
  return {
    venvDir,
    pythonPath: venvPythonPath(venvDir, { win32 }),
    fallbackVenvDir,
    fallbackPythonPath: venvPythonPath(fallbackVenvDir, { win32 }),
  };
}
