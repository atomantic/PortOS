/**
 * Whether the agent a task is about to launch can start Blender in its own sandbox, checked with a fixed synthetic run and remembered.
 *
 * The check prints one sentinel and nothing else: no scene, no asset, no
 * model call, and its only writable folder is a scratch directory removed
 * afterwards. A sandboxed route runs it through the harness's own sandbox
 * command, with the same mode the launch arguments carry and no change to any
 * permission. Blender outside that sandbox is checked first, so a failure names
 * which of the two is at fault.
 *
 * Runs when a 3D task is dispatched or the operator asks, never at boot. A
 * completed answer is kept in memory for as long as Blender, the harness, its
 * sandbox mode, its configuration file and the operating system are unchanged.
 */
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentSandbox, BLENDER_AGENT_PROBE_ARGS, blenderReadinessGuidance, blenderReadinessSummary, classifyBlenderRun, taskNeedsBlender,
} from '../../lib/blenderAgentReadiness.js';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { commandBasename, isClaudeCommand } from '../../lib/provider/providerModels.js';
import { buildSafeCliBaseEnv, findCommandOnPath } from '../../lib/processEnv.js';
import { buildVendorSpawnConfig } from '../../lib/provider/providerVendors.js';
import { isProcessProvider, isTuiProvider } from '../../lib/provider/providerTypes.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { buildTuiSpawnConfig } from '../agentTuiSpawning/spawnConfig.js';
import { BLENDER_CHECK_NEEDS_TRUSTED_LOCAL, readBlenderTool } from './toolState.js';

const PROBE_TIMEOUT_MS = 30_000;
const CACHE_MAX = 32;
// The run could end differently next time with nothing changed, so it answers once.
const TRANSIENT = new Set(['timed-out', 'canceled', 'launch-failed']);

// identity of the route and tools → readiness
const known = new Map();
// the same identity → { run, abort, waiting }
const running = new Map();

const fileIdentity = async (path) => {
  const info = path ? await stat(path).catch(() => null) : null;
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : null;
};

/** The Blender the operator selected, else the newest installed application; `null` when there is none. */
async function hostBlender() {
  const { getCodeAnimationExecution } = await import('../codeAnimation/execution.js');
  const selected = (await getCodeAnimationExecution()).tools.blender.executable;
  if (selected) return selected;
  const { getInstalledBlenderCandidates } = await import('../softwareInventory.js');
  const installed = (await getInstalledBlenderCandidates())[0]?.executable;
  return installed ? realpath(installed).catch(() => null) : null;
}

const launchOf = (provider, headless) => (headless
  ? buildVendorSpawnConfig(provider, { managedTask: true, effectiveModel: null })
  : buildTuiSpawnConfig(provider, null));

// What locates the harness and its configuration. No provider key or task credential reaches the check.
const ROUTE_ENV = ['PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const probeEnv = (provider) => ({
  ...buildSafeCliBaseEnv(process.env),
  ...Object.fromEntries(ROUTE_ENV.flatMap((key) => [process.env, provider.envVars ?? {}].filter((env) => env[key]).map((env) => [key, env[key]]))),
});

/** Claude Code's own Bash sandbox is a saved setting, not a flag; a file that cannot be read turns nothing on. */
async function claudeSandboxOn(env, cwd) {
  const files = [join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
    ...(cwd ? ['settings.json', 'settings.local.json'].map((name) => join(cwd, '.claude', name)) : [])];
  const settings = await Promise.all(files.map((file) => readFile(file, 'utf8').then(JSON.parse).catch(() => null)));
  return settings.some((value) => value?.sandbox?.enabled === true);
}

/** Everything that decides the answer. `headless` is how the task will really launch. */
async function resolveRoute(provider, { headless = !isTuiProvider(provider), cwd } = {}) {
  const launch = isProcessProvider(provider) ? launchOf(provider, headless) : { command: null, args: [] };
  const env = probeEnv(provider);
  const sandbox = isClaudeCommand(launch.command) && await claudeSandboxOn(env, cwd)
    ? { mode: 'unknown', forward: [] } : agentSandbox(launch.command, launch.args);
  const contained = !['none', 'unknown'].includes(sandbox.mode);
  const harness = contained ? findCommandOnPath(launch.command, { env }) : null;
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  const ignoresConfig = launch.args.includes('--ignore-user-config');
  const blender = await hostBlender();
  const identity = JSON.stringify([
    platform(), release(), blender, await fileIdentity(blender), sandbox,
    // An uncontained route is the host itself, whichever harness starts it.
    ...(contained ? [harness, await fileIdentity(harness), ignoresConfig || [codexHome, await fileIdentity(join(codexHome, 'config.toml'))],
      // Codex may trust one project folder and not another.
      sandbox.mode === 'config' ? cwd : null] : []),
  ]);
  return {
    blender, env, harness, sandbox, contained, ignoresConfig, cwd, identity,
    shown: { providerId: provider.id, harness: commandBasename(launch.command) || provider.id, mode: sandbox.mode, launch: headless ? 'headless' : 'terminal' },
  };
}

// The harness in the cached answer may have served another provider with the same sandbox.
const forRoute = (route, { outcome, ...rest }) => {
  const readiness = { ...rest, outcome, route: route.shown };
  return { ...readiness, summary: blenderReadinessSummary(readiness) };
};

async function check(route, signal, timeoutMs) {
  const started = Date.now();
  const answer = (status, run, host) => ({
    status, outcome: run.outcome, exitCode: run.exitCode ?? null, signal: run.signal ?? null,
    host: { outcome: host.outcome, version: host.version ?? null }, probedAt: new Date().toISOString(), durationMs: Date.now() - started,
  });
  if (!route.blender) {
    const missing = { outcome: 'not-installed' };
    return answer('unavailable', missing, missing);
  }
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'portos-blender-agent-')));
  try {
    const env = { ...route.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, ...(route.ignoresConfig && { CODEX_HOME: scratch }) };
    const launch = (command, args) => {
      const prepared = prepareCliSpawn(command, args, env);
      return bufferedSpawn(prepared.command, prepared.args, {
        cwd: scratch, env: withSpawnCwdEnv(env, scratch), shell: false, timeoutMs, killGraceMs: 2000, processGroup: true, signal,
      });
    };
    const host = classifyBlenderRun(await launch(route.blender, BLENDER_AGENT_PROBE_ARGS));
    if (host.outcome === 'canceled') return answer('unverified', host, host);
    if (host.outcome !== 'ready') return answer('unavailable', host, host);
    if (route.sandbox.mode === 'none') return answer('ready', host, host);
    if (!route.contained || !route.harness) return answer('unverified', { outcome: 'unverified' }, host);

    const inSandbox = (command, args) => launch(route.harness, ['sandbox', ...route.sandbox.forward,
      ...(route.sandbox.mode === 'config' ? (route.cwd ? ['-C', route.cwd] : []) : ['-c', `sandbox_mode="${route.sandbox.mode}"`]),
      '--', command, ...args]);
    const inside = classifyBlenderRun(await inSandbox(route.blender, BLENDER_AGENT_PROBE_ARGS));
    if (inside.outcome === 'ready') return answer('ready', inside, host);
    if (inside.outcome === 'canceled') return answer('unverified', inside, host);
    // A sandbox that cannot start anything says nothing about Blender.
    const control = await inSandbox(process.execPath, ['--version']);
    if (!control.success) return answer('unverified', { outcome: control.aborted ? 'canceled' : 'unverified' }, host);
    return answer('incompatible', inside, host);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error) => console.error(`❌ Blender agent check: scratch was not removed: ${error.message}`));
  }
}

function remember(identity, result) {
  known.delete(identity);
  if (TRANSIENT.has(result.outcome) || TRANSIENT.has(result.host.outcome)) return;
  known.set(identity, result);
  if (known.size > CACHE_MAX) known.delete(known.keys().next().value);
}

/** One run per identity. It stops when everyone waiting for it has gone. */
async function sharedCheck(route, signal, timeoutMs) {
  let entry = running.get(route.identity);
  if (!entry || entry.abort.signal.aborted) {
    const abort = new AbortController();
    entry = { abort, waiting: 0 };
    entry.run = check(route, abort.signal, timeoutMs).then((result) => {
      remember(route.identity, result);
      return result;
    }).finally(() => { if (running.get(route.identity) === entry) running.delete(route.identity); });
    running.set(route.identity, entry);
  }
  entry.waiting += 1;
  const leave = () => {
    entry.waiting -= 1;
    if (!entry.waiting) entry.abort.abort();
  };
  if (signal?.aborted) leave();
  else signal?.addEventListener('abort', leave, { once: true });
  try {
    return await entry.run;
  } finally {
    signal?.removeEventListener('abort', leave);
  }
}

/** What is already known for `provider`'s own launch, or null. Starts no process. */
export async function knownBlenderAgentReadiness(provider) {
  const route = await resolveRoute(provider);
  const result = known.get(route.identity);
  return result ? forRoute(route, result) : null;
}

/**
 * Blender readiness in `provider`'s execution context:
 * `{ status: ready|incompatible|unavailable|unverified, outcome, exitCode, signal, host, route, summary, probedAt, durationMs }`.
 * `refresh` checks again even when the answer is known.
 */
export async function checkBlenderAgentReadiness(provider, { headless, cwd, refresh = false, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const route = await resolveRoute(provider, { headless, cwd });
  const result = (!refresh && known.get(route.identity)) || await sharedCheck(route, signal, timeoutMs);
  return forRoute(route, result);
}

/**
 * For a task that will start Blender: its readiness and the section its prompt
 * gets. `null` for any other task. A check that cannot run is reported as
 * unknown; it never blocks the task.
 */
export async function prepareBlenderAgentPreflight({ task, provider, headless, cwd }) {
  if (!taskNeedsBlender(task)) return null;
  const readiness = await checkBlenderAgentReadiness(provider, { headless, cwd });
  const nativeCheck = await readBlenderTool(BLENDER_CHECK_NEEDS_TRUSTED_LOCAL);
  return { readiness, guidance: blenderReadinessGuidance(readiness, { nativeCheck }) };
}

/** Test seam: forget every answer. */
export function __resetBlenderAgentReadinessForTests() {
  known.clear();
  running.clear();
}
