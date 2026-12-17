/** Read and start already-prepared vLLM Qwen Compose projects without provisioning. */

import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { localEndpointPort } from '../lib/localProviderRuntime.js';
import { PORTS } from '../lib/ports.js';
import {
  inspectVllmQwenProject,
  recordVllmProjectDir,
  vllmProjectDirIsSettled,
  vllmProjectSetupState,
  vllmStartBlockedReason,
  VLLM_PROJECT_DIR_ENV,
  VLLM_PROJECT_LEAF,
} from '../lib/vllmQwenProject.js';
import { ensureWslProjectDir } from './wslProjectPlacement.js';

const CONTROL_TIMEOUT_MS = 60_000;
export const VLLM_PROVISION_RETIRED = 'PortOS no longer builds or downloads the legacy HyperQwen stack. Use llama.cpp on demand, or connect an already-prepared vLLM runtime.';

export async function readVllmQwenSetupState() {
  return vllmProjectSetupState(await inspectVllmQwenProject());
}

/**
 * What the shared placement loop (`services/wslProjectPlacement.js`) needs for this stack.
 * Existing projects can be rediscovered inside the selected WSL distro.
 */
const VLLM_PLACEMENT = Object.freeze({
  envVar: VLLM_PROJECT_DIR_ENV,
  leaf: VLLM_PROJECT_LEAF,
  sizeHint: '~20 GB',
  afterInstall: 'point PortOS at your already-prepared project inside it',
});

/**
 * Settle where this project goes before anything is written to it.
 *
 * On Windows never the default `%USERPROFILE%\qwen-serving`: Docker Desktop's engine is a WSL2
 * VM, so a project on the Windows filesystem is reached over a 9p share and ~20 GB of weights
 * would cross it forever. See `services/wslProjectPlacement.js`.
 *
 * @param {{emit?: (line: string) => void}} [ctx]
 * @returns {Promise<string|null>} the refusal, or `null` once settled (same shape as
 *   `vllmStartBlockedReason`, read back through `inspectVllmQwenProject()`).
 */
export async function ensureVllmProjectDir({ emit } = {}) {
  return ensureWslProjectDir({
    ...VLLM_PLACEMENT,
    emit,
    isSettled: () => vllmProjectDirIsSettled(),
    record: (dir) => recordVllmProjectDir(dir),
  });
}

/**
 * Bring up an ALREADY-prepared project, and nothing else (see `lib/vllmQwenProject.js` for why
 * each refusal exists). No image build, no weight download.
 *
 * The compose file maps `"${PORT:-18020}:${PORT:-18020}"` and its healthcheck probes
 * `127.0.0.1:${PORT:-18020}/health`, both resolved from `docker compose`'s OWN caller
 * environment (shell env beats `.env`). `runStreamingCommand` inherits the PortOS server
 * environment, whose `PORT` (5555) collides with that name: unset `env` would remap the
 * container onto 5555 (an invalid bind) while the readiness probe, hardcoded to 18020, reports
 * ECONNREFUSED forever (#4821). So `PORT` is passed explicitly, derived from the endpoint the
 * checklist probes.
 *
 * @param {{emit: (line: string) => void, endpoint?: string, isCancelled: () => boolean}} ctx
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function startVllmQwenProject({ emit, endpoint, isCancelled }) {
  // A Windows host whose project was prepared inside WSL (another install, or by hand) has it at
  // a UNC path this PortOS was never told about; resolving it here
  // turns "cannot read a models directory" into a working start.
  const misplaced = await ensureVllmProjectDir({ emit });
  if (misplaced) return { success: false, error: misplaced };

  const project = await inspectVllmQwenProject();
  const blocked = vllmStartBlockedReason(project);
  if (blocked) return { success: false, error: blocked };
  if (isCancelled()) return { success: false, error: 'Cancelled before the container was started.' };
  const port = localEndpointPort(endpoint) || PORTS.VLLM_QWEN;
  emit(`Starting the vLLM container from ${project.dir} (${project.composeFile}).`);
  emit('The weights are ready. Starting the serving service with the local image.');
  return runStreamingCommand(
    'docker',
    ['compose', '--profile', 'single', 'up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'single'],
    emit,
    { timeoutMs: CONTROL_TIMEOUT_MS, cwd: project.dir, env: { PORT: String(port) }, isCancelled },
  );
}
