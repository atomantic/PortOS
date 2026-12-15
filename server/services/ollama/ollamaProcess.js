/** Start, stop and inspect the local Ollama process and its platform service. */

import { spawn } from '../../lib/childProcess.js'
import { terminateWithEscalation } from '../../lib/bufferedSpawn.js'
import { sleep } from '../../lib/fileUtils.js'
import { softwareInstallerEnv } from '../../lib/processEnv.js'
import { commandExists } from '../../lib/commandExists.js'
import { resolveOllamaContextLength } from '../../lib/ollamaContext.js'
import { isLocalInstanceEndpoint } from '../../lib/localEndpoint.js'
import { localRuntimeKind } from '../../lib/modelPinMembership.js'
import { createSingleFlight } from '../../lib/singleFlight.js'
import {
  runDaemonCommand,
  envSignature,
  setTuning,
  recordDaemon,
} from './ollamaDaemonState.js';
import {
  checkOllamaAvailable,
  waitForAvailability,
  resetAvailabilityCache,
  getBaseUrl,
} from './ollamaConnection.js';

export const START_TIMEOUT_MS = 12_000
const STOP_TIMEOUT_MS = 8_000
const TERMINATE_GRACE_MS = 2_000
const TERMINATE_EXIT_WAIT_MS = 1_000
export const SERVICE_COMMAND_TIMEOUT_MS = 20_000

let managedProcess = null
// Starts never overlap: two racing launches of one daemon kill or orphan each other.
const startFlight = createSingleFlight({ exclusive: true })
const ensureFlight = createSingleFlight({ exclusive: true })
const terminateFlight = createSingleFlight()

// Whether brew/systemctl exists does not change under a running server, so the
// probe (a `brew --version` spawn) runs once per platform per process.
let serviceControllerProbe = null

export function getServiceController() {
  if (serviceControllerProbe?.platform !== process.platform) {
    serviceControllerProbe = { platform: process.platform, promise: probeServiceController() }
  }
  return serviceControllerProbe.promise
}

async function probeServiceController() {
  if (process.platform === 'darwin' && await commandExists('brew', ['--version'], { env: softwareInstallerEnv() })) {
    return {
      supported: true,
      manager: 'homebrew',
      start: ['brew', ['services', 'start', 'ollama']],
      stop: ['brew', ['services', 'stop', 'ollama']],
      restart: ['brew', ['services', 'restart', 'ollama']],
      list: ['brew', ['services', 'list']]
    }
  }
  if (process.platform === 'linux' && await commandExists('systemctl', ['--version'], { env: softwareInstallerEnv() })) {
    return {
      supported: true,
      manager: 'systemd',
      start: ['systemctl', ['enable', '--now', 'ollama']],
      stop: ['systemctl', ['disable', '--now', 'ollama']],
      active: ['systemctl', ['is-active', 'ollama']],
      enabled: ['systemctl', ['is-enabled', 'ollama']]
    }
  }
  return { supported: false, manager: null }
}

// `brew services list` costs ~0.45 s, and a service's state only changes when
// PortOS runs start/stop/restart (which invalidate this) or the user runs brew
// themselves, so a short TTL keeps the status endpoint cheap.
const SERVICE_STATUS_TTL_MS = 10_000
let serviceStatusCache = null // { at, value } | { inflight, generation }
let serviceStatusGeneration = 0

export function invalidateServiceStatus() {
  serviceStatusGeneration++
  serviceStatusCache = null
}

export function getServiceStatus() {
  const cached = serviceStatusCache
  if (cached) {
    if (cached.inflight) return cached.inflight
    if (Date.now() - cached.at < SERVICE_STATUS_TTL_MS) return Promise.resolve(cached.value)
  }
  const generation = serviceStatusGeneration
  const inflight = readServiceStatus().then((value) => {
    // A mutation that landed while this read was in flight makes it stale.
    if (generation === serviceStatusGeneration) serviceStatusCache = { at: Date.now(), value }
    return value
  }, (err) => {
    if (serviceStatusCache?.inflight === inflight) serviceStatusCache = null
    throw err
  })
  if (generation === serviceStatusGeneration) serviceStatusCache = { inflight }
  return inflight
}

async function readServiceStatus() {
  const controller = await getServiceController()
  if (!controller.supported) {
    return { supported: false, manager: null, running: false, runAtStartup: false, status: null }
  }

  if (controller.manager === 'homebrew') {
    const [cmd, args] = controller.list
    const { stdout } = await runDaemonCommand(cmd, args, { timeout: SERVICE_COMMAND_TIMEOUT_MS }).catch(() => ({ stdout: '' }))
    const line = stdout.split('\n').find((entry) => entry.trim().startsWith('ollama '))
    const serviceStatus = line?.trim().split(/\s+/)[1] || 'none'
    const running = serviceStatus === 'started'
    return {
      supported: true,
      manager: 'homebrew',
      running,
      runAtStartup: running,
      status: serviceStatus
    }
  }

  if (controller.manager === 'systemd') {
    const [activeCmd, activeArgs] = controller.active
    const [enabledCmd, enabledArgs] = controller.enabled
    const [{ stdout: activeOut }, { stdout: enabledOut }] = await Promise.all([
      runDaemonCommand(activeCmd, activeArgs, { timeout: SERVICE_COMMAND_TIMEOUT_MS }).catch(() => ({ stdout: '' })),
      runDaemonCommand(enabledCmd, enabledArgs, { timeout: SERVICE_COMMAND_TIMEOUT_MS }).catch(() => ({ stdout: '' })),
    ])
    const activeStatus = activeOut.trim() || 'inactive'
    const enabledStatus = enabledOut.trim() || 'disabled'
    const running = activeStatus === 'active'
    const runAtStartup = enabledStatus === 'enabled'
    return {
      supported: true,
      manager: 'systemd',
      running,
      runAtStartup,
      status: activeStatus,
      enabledStatus
    }
  }

  return { supported: false, manager: null, running: false, runAtStartup: false, status: null }
}

function rememberManagedProcess(child) {
  managedProcess = child
  child.on('exit', () => {
    if (managedProcess === child) managedProcess = null
  })
}

function managedProcessRunning(child, processGroup) {
  if (processGroup) {
    // Ollama runners can outlive the group leader. Wait for the group as well.
    try { return process.kill(-child.pid, 0) }
    catch (err) { if (err.code !== 'ESRCH') return true }
  }
  return child.exitCode == null && child.signalCode == null
}

async function terminateManagedProcess(child = managedProcess) {
  if (!child?.pid) return true
  return terminateFlight.run(child, async () => {
    if (child.exitCode != null || child.signalCode != null) return true
    const processGroup = process.platform !== 'win32'
    let cancelEscalation
    try {
      cancelEscalation = terminateWithEscalation(child, {
        graceMs: TERMINATE_GRACE_MS,
        label: 'Ollama server',
        processGroup,
      }, !processGroup)
      const deadline = performance.now() + TERMINATE_GRACE_MS + TERMINATE_EXIT_WAIT_MS
      while (managedProcessRunning(child, processGroup)) {
        if (performance.now() >= deadline) return false
        await sleep(100)
      }
      return true
    } catch (err) {
      console.error(`❌ Ollama server termination failed: ${err.message}`)
      return false
    } finally {
      cancelEscalation?.()
    }
  })
}

/**
 * Start the Ollama HTTP server via the local CLI.
 *
 * `env` carries every launch-time knob PortOS can hand the daemon —
 * `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_FLASH_ATTENTION`, `OLLAMA_KV_CACHE_TYPE`, … —
 * because the process environment is the ONLY lever that reaches them. Claude
 * Code and OpenCode talk to Ollama directly, and its OpenAI-compatible endpoint
 * drops unknown body fields, so PortOS cannot attach a per-request `num_ctx` the
 * way the toolkit runner does for `api` providers. There is deliberately no
 * second, context-only parameter: two spellings of one variable would need a
 * precedence rule, and the latches below would have to read both.
 *
 * Single-flight per launch env: concurrent callers asking for the same env
 * share one spawn and one result. Two racing `ollama serve` children left the
 * loser to fail its bind and exit, and its exit cleared the tracked child,
 * leaving the surviving daemon untracked and unstoppable on Windows. A caller
 * asking for a DIFFERENT env waits for the in-flight start, then runs its own,
 * which sees the daemon up and reports `alreadyRunning` exactly as a
 * sequential call would, instead of claiming a start under an env it never got.
 *
 * @param {{ env?: Record<string, string> }} [options]
 * @returns {Promise<{ success: boolean, running?: boolean, alreadyRunning?: boolean, pid?: number, error?: string }>}
 */
export function startServer({ env = null } = {}) {
  return startFlight.run(envSignature(env), () => spawnServer(env))
}

async function spawnServer(env) {
  if (await checkOllamaAvailable(true)) {
    return { success: true, running: true, alreadyRunning: true }
  }
  if (managedProcess?.pid) {
    return { success: false, running: false, error: 'The PortOS-managed Ollama process is still running but its API is unreachable.' }
  }

  const contextLength = resolveOllamaContextLength(null, env || {})
  let spawnError = null
  let notifySpawnFailure = null
  // `spawn()` reports a missing executable asynchronously. Waiting only for the
  // HTTP probe in that case turns an immediate ENOENT into a 12-second startup
  // timeout, obscuring the one useful diagnosis and needlessly delaying a
  // fallback. Keep the probe for a real daemon startup, but let a spawn failure
  // settle this attempt as soon as Node reports it.
  const spawnFailed = new Promise((resolve) => { notifySpawnFailure = resolve })
  const stderr = []
  const child = spawn('ollama', ['serve'], {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: softwareInstallerEnv({ ...process.env, ...env })
  })
  rememberManagedProcess(child)
  child.stderr?.on('data', (chunk) => {
    stderr.push(chunk.toString())
    if (stderr.join('').length > 2000) stderr.shift()
  })
  child.on('error', (err) => {
    spawnError = err
    notifySpawnFailure(err)
  })
  child.unref()

  const startup = await Promise.race([
    waitForAvailability(true, START_TIMEOUT_MS, () => spawnError !== null).then((running) => ({ running, error: null })),
    spawnFailed.then((error) => ({ running: false, error })),
  ])
  const running = startup.running
  if (running) {
    // A daemon PortOS just started carries exactly `env` and nothing else, so
    // there is no earlier tuning left to undo. `restartWithEnv` re-asserts its
    // own baseline after this returns — see the note there. Mirrors
    // `llamaServerManager`'s `startLlamaServer`.
    setTuning(null)
    recordDaemon(env, String(child.pid))
    const window = contextLength ? ` (context ${contextLength})` : ''
    console.log(`▶️ Started Ollama server (pid ${child.pid})${window}`)
    return { success: true, running: true, pid: child.pid }
  }

  const cleanedUp = spawnError !== null || await terminateManagedProcess(child)
  if (managedProcess === child && cleanedUp) managedProcess = null
  const detail = startup.error?.code === 'ENOENT'
    ? 'Ollama CLI is not installed or is not on PortOS\'s PATH. Install Ollama from https://ollama.com/download, then restart PortOS.'
    : spawnError?.message || stderr.join('').trim()
  return {
    success: false,
    running: false,
    error: `Ollama did not become reachable${detail ? `: ${detail}` : ''}${cleanedUp ? '' : '. PortOS could not terminate the spawned process.'}`
  }
}

/**
 * `brew services start` shells out to `launchctl bootstrap gui/<uid> …plist`,
 * which fails with `Bootstrap failed: 5: Input/output error` when a service is
 * already bootstrapped in that domain — a stale launchd registration left over
 * from a prior `ollama serve`, an interrupted start, or a Homebrew upgrade. The
 * job is loaded but `start` refuses to re-bootstrap it. Booting it out
 * (`brew services stop`, i.e. `launchctl bootout`) clears the registration so
 * the retry can bootstrap cleanly.
 */
function isBootstrapConflictError(message) {
  const m = String(message || '').toLowerCase()
  // "already loaded/bootstrapped" unambiguously means a stale registration.
  if (/already (?:loaded|bootstrapped)/.test(m)) return true
  // Otherwise require the failure to actually be about a launchctl *bootstrap*
  // before trusting the EIO / exit-5 signal — so an unrelated brew failure that
  // merely mentions "input/output error" (a disk EIO, a permissions error)
  // can't trip the bootout-and-retry recovery. The two real-world shapes both
  // name bootstrap: launchctl's own "Bootstrap failed: 5: Input/output error"
  // and brew's wrapper "…launchctl bootstrap … exited with 5".
  if (!/bootstrap/.test(m)) return false
  return /bootstrap failed: 5\b/.test(m) ||
    /\binput\/output error\b/.test(m) ||
    /exited with 5\b/.test(m) ||
    /\bbootstrap failed\b/.test(m)
}

async function runServiceStart(controller) {
  const [cmd, args] = controller.start
  return runDaemonCommand(cmd, args, { timeout: SERVICE_COMMAND_TIMEOUT_MS })
    .then(() => ({ success: true }))
    .catch((err) => ({ success: false, error: err.stderr?.trim() || err.stdout?.trim() || err.message }))
}

export async function startPersistentService() {
  const controller = await getServiceController()
  if (!controller.supported) {
    // `unsupported` marks an expected platform capability gap (Windows ships no
    // brew/systemd; so does a Linux box without systemd) rather than a failed
    // start attempt, so `ensureRunning` can fall back to a foreground
    // `ollama serve` quietly instead of warning on every boot.
    return { success: false, unsupported: true, running: await checkOllamaAvailable(true), error: 'No supported Ollama background service manager found.' }
  }

  resetAvailabilityCache()
  let result = await runServiceStart(controller)

  // Recover from a stale launchd registration: bootstrap reported the job is
  // already loaded, so boot it out and retry once. systemd's `enable --now` is
  // idempotent and never hits this, so the recovery is homebrew-only.
  if (!result.success && controller.manager === 'homebrew' && isBootstrapConflictError(result.error)) {
    console.warn(`♻️ Ollama service start hit a stale launchd registration (${result.error}); booting out and retrying`)
    const [stopCmd, stopArgs] = controller.stop
    await runDaemonCommand(stopCmd, stopArgs, { timeout: SERVICE_COMMAND_TIMEOUT_MS }).catch(() => {})
    result = await runServiceStart(controller)
  }

  const running = await waitForAvailability(true, START_TIMEOUT_MS)
  invalidateServiceStatus()
  const service = await getServiceStatus().catch(() => ({
    supported: true,
    manager: controller.manager,
    running,
    runAtStartup: running,
    status: running ? 'started' : 'unknown'
  }))

  if (result.success && running) {
    console.log(`▶️ Started Ollama via ${controller.manager} service`)
    return { success: true, running: true, persistent: true, service }
  }

  return {
    success: false,
    running,
    persistent: false,
    service,
    error: result.error || 'Ollama service started, but the API did not become reachable.'
  }
}

export async function stopPersistentService() {
  const controller = await getServiceController()
  if (!controller.supported) {
    // Mirrors startPersistentService — same capability gap, same flag, so a
    // caller can tell "nothing to stop on this platform" from a real failure.
    return { success: false, unsupported: true, running: await checkOllamaAvailable(true), error: 'No supported Ollama background service manager found.' }
  }

  const [cmd, args] = controller.stop
  const result = await runDaemonCommand(cmd, args, { timeout: SERVICE_COMMAND_TIMEOUT_MS })
    .then(() => ({ success: true }))
    .catch((err) => ({ success: false, error: err.stderr?.trim() || err.stdout?.trim() || err.message }))

  const stopped = await waitForAvailability(false, STOP_TIMEOUT_MS)
  if (stopped) resetAvailabilityCache()
  invalidateServiceStatus()
  const service = await getServiceStatus().catch(() => ({
    supported: true,
    manager: controller.manager,
    running: !stopped,
    runAtStartup: !stopped,
    status: stopped ? 'stopped' : 'unknown'
  }))

  if (result.success && stopped) {
    console.log(`⏹️ Stopped Ollama ${controller.manager} service`)
    return { success: true, running: false, persistent: false, service }
  }

  return {
    success: false,
    running: !stopped,
    persistent: service.runAtStartup,
    service,
    error: result.error || 'Ollama service stopped, but the API still appears reachable.'
  }
}

// Single-flight like `startServer`: concurrent `brew services start` calls
// trip the bootstrap-conflict recovery, whose bootout stops the daemon the
// other caller just started.
export function ensureRunning({ preferPersistent = false } = {}) {
  const persistent = Boolean(preferPersistent)
  return ensureFlight.run(persistent, () => bringUp(persistent))
}

async function bringUp(preferPersistent) {
  if (await checkOllamaAvailable(true)) {
    return { success: true, running: true, alreadyRunning: true, service: await getServiceStatus().catch(() => null) }
  }
  if (preferPersistent) {
    const serviceResult = await startPersistentService()
    if (serviceResult.success) return serviceResult
    // Only a real start FAILURE deserves a warning. `unsupported` just means
    // this platform has no service manager to try — the normal case on Windows,
    // where warning made every boot look broken. The `startServer()` fallback
    // below is the intended path there, not a degraded one.
    if (!serviceResult.unsupported) {
      console.warn(`⚠️ Failed to start Ollama as a background service: ${serviceResult.error}`)
    }
  }
  return startServer()
}

/**
 * Whether `provider` is backed by the daemon THIS instance manages. A provider with an
 * endpoint must resolve to a local one: a federated/tailnet "Ollama (Peer)" record is a
 * remote daemon, and treating it as local would try to launch `ollama serve` here.
 */
export function isOllamaProvider(provider) {
  const endpoint = provider?.endpoint
  if (endpoint && !isLocalInstanceEndpoint(endpoint)) return false
  if (localRuntimeKind(provider) === 'ollama') return true
  // A custom OLLAMA_URL / OLLAMA_HOST port is not the default 11434 the kind check knows.
  return Boolean(endpoint) && sameDaemonOrigin(endpoint, getBaseUrl())
}

function sameDaemonOrigin(endpoint, baseUrl) {
  const origin = (value) => {
    const parsed = safeUrl(String(value || '').replace(/\/v\d+\/?$/, ''))
    return parsed ? `${parsed.protocol}//${parsed.host}` : null
  }
  const a = origin(endpoint)
  return a !== null && a === origin(baseUrl)
}

function safeUrl(value) {
  try { return new URL(value) } catch { return null }
}

export async function ensureProviderReady(provider, options = {}) {
  if (!isOllamaProvider(provider)) return { success: true, skipped: true }
  return ensureRunning({ preferPersistent: options.preferPersistent !== false })
}

/**
 * Stop the Ollama HTTP server. Prefer the PortOS-managed process when we
 * started it; otherwise terminate the local `ollama` process by executable name.
 */
export async function stopServer() {
  const stopped = await stopOllamaProcess()
  // Whatever spawn-time env the daemon carried left with it, whichever of the
  // three ways it went down — so there is no longer a tuning to undo. (Anything
  // PortOS put in the launchd DOMAIN outlives the process and is tracked
  // separately, by `exportedLaunchdKeys`.) Done in one place rather than at each
  // success return, where a fourth stop path would silently miss it.
  if (stopped.success) setTuning(null)
  return stopped
}

async function stopOllamaProcess() {
  const reachable = await checkOllamaAvailable(true)
  if (!reachable && !managedProcess?.pid) {
    return { success: true, running: false, alreadyStopped: true }
  }

  if (reachable) {
    const service = await getServiceStatus().catch(() => null)
    if (service?.runAtStartup) {
      const stoppedService = await stopPersistentService()
      if (stoppedService.success || !(await checkOllamaAvailable(true))) return stoppedService
    }
  }

  if (!(await terminateManagedProcess())) {
    return { success: false, running: true, error: 'PortOS could not terminate the managed Ollama process.' }
  }
  if (await waitForAvailability(false, STOP_TIMEOUT_MS)) {
    resetAvailabilityCache()
    console.log('⏹️ Stopped PortOS-managed Ollama server')
    return { success: true, running: false }
  }

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const killed = await runDaemonCommand('pkill', ['-TERM', '-x', 'ollama'], { timeout: 5_000 })
      .then(() => true)
      .catch(() => false)
    if (killed && await waitForAvailability(false, STOP_TIMEOUT_MS)) {
      resetAvailabilityCache()
      console.log('⏹️ Stopped Ollama server')
      return { success: true, running: false }
    }
  }

  return {
    success: false,
    running: true,
    error: 'Ollama is running, but PortOS could not stop the local process automatically.'
  }
}
