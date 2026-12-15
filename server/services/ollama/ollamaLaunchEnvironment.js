/** Track launch environment and temporary tuning for the local Ollama daemon. */

import { OLLAMA_CONTEXT_ENV_VAR, withOllamaContextEnv } from '../../lib/ollamaContext.js'
import {
  recordDaemon,
  getOllamaProcessIdentity,
  runDaemonCommand,
  activeBaselineEnv,
  knownDaemonEnv,
  daemonHasLaunchEnv,
  appliedEnvCopy,
  setTuning,
  daemonStillLatched,
} from './ollamaDaemonState.js';
import {
  SERVICE_COMMAND_TIMEOUT_MS,
  getServiceController,
  invalidateServiceStatus,
  START_TIMEOUT_MS,
  startServer,
  getServiceStatus,
  stopServer,
} from './ollamaProcess.js';
import { resetAvailabilityCache, waitForAvailability, checkOllamaAvailable } from './ollamaConnection.js';

// The subset of those names that went into the launchd DOMAIN via
// `launchctl setenv` (the homebrew launch-at-login path). Tracked separately
// because a domain variable outlives every daemon: every job started afterwards
// inherits it, so clearing means unsetting it BY NAME. Omitting it from the next
// start does nothing. Emptied only by a successful unset.
let exportedLaunchdKeys = []

/**
 * Restart a launch-at-login-registered Ollama carrying `env`, WITHOUT
 * un-registering it.
 *
 * macOS: `launchctl setenv` writes into the user's launchd domain, which every
 * job launched afterwards inherits — so setting the variables and then
 * `brew services restart ollama` carries them into a plist PortOS cannot edit
 * (Homebrew regenerates it from the formula on every start). The variables are
 * scoped to Ollama's behavior, so exporting them session-wide is harmless.
 *
 * Linux: the equivalent is a `systemctl edit ollama` drop-in, which needs root.
 * PortOS reports what to do rather than tearing the unit down to work around it.
 *
 * @param {{ manager: string }} service
 * @param {Record<string, string>} env - never empty; `restartWithEnv` routes an
 *   empty env to `clearLaunchEnv` instead, which UNSETS what was set.
 */
async function restartServiceWithEnv(service, env) {
  const entries = Object.entries(env || {})

  if (service.manager !== 'homebrew') {
    const lines = entries.map(([k, v]) => `Environment="${k}=${v}"`).join(' ')
    return {
      applied: false,
      reason: 'service-managed',
      error: `Ollama runs as a ${service.manager} service, which PortOS can't hand launch settings. ` +
        `Add them with: sudo systemctl edit ollama → [Service] ${lines}, then restart it.`
    }
  }

  for (const [key, value] of entries) {
    const setenv = await runLaunchctl(['setenv', key, String(value)])
    // A key PortOS did NOT manage to set is not PortOS's to unset — the name may
    // belong to a variable the user exported themselves. Only a successful
    // setenv makes it ours.
    if (!setenv.success) return { applied: false, reason: 'setenv-failed', error: setenv.error }
    // Recorded as we go, not after the restart: it is already in the domain, and
    // a bounce that fails later must not leave it untracked and unclearable.
    if (!exportedLaunchdKeys.includes(key)) exportedLaunchdKeys.push(key)
  }

  const bounced = await bounceService()
  if (!bounced.ok) return bounced.failure
  recordDaemon(env, await getOllamaProcessIdentity())
  console.log(`▶️ Restarted the Ollama ${service.manager} service with ${entries.map(([k, v]) => `${k}=${v}`).join(', ')}`)
  return { applied: true, reason: 'service-restarted' }
}

const runLaunchctl = (args) => runDaemonCommand('launchctl', args, { timeout: SERVICE_COMMAND_TIMEOUT_MS })
  .then(() => ({ success: true }))
  .catch((err) => ({ success: false, error: err.stderr?.trim() || err.message }))

/**
 * Take variables back OUT of the launchd domain, by name.
 *
 * Reached only for keys `restartServiceWithEnv` put there, so `launchctl` is
 * always the right tool — the domain exists on macOS and nowhere else.
 */
async function unsetLaunchdKeys(keys) {
  for (const key of keys) {
    const unsetenv = await runLaunchctl(['unsetenv', key])
    if (!unsetenv.success) return { success: false, error: unsetenv.error }
  }
  return { success: true }
}

/**
 * Restart the service controller's Ollama and wait for the API to come back.
 * `{ ok: false, failure }` carries the caller's return value verbatim, so the
 * set and clear paths above cannot drift on how a bounce failure is reported.
 */
async function bounceService() {
  const controller = await getServiceController()
  resetAvailabilityCache()
  const [cmd, args] = controller.restart
  const restarted = await runDaemonCommand(cmd, args, { timeout: SERVICE_COMMAND_TIMEOUT_MS })
    .then(() => ({ success: true }))
    .catch((err) => ({ success: false, error: err.stderr?.trim() || err.stdout?.trim() || err.message }))
  invalidateServiceStatus()
  if (!restarted.success) return { ok: false, failure: { applied: false, reason: 'restart-failed', error: restarted.error } }

  if (!(await waitForAvailability(true, START_TIMEOUT_MS))) {
    return {
      ok: false,
      failure: { applied: false, reason: 'restart-unreachable', error: 'Ollama restarted, but the API did not become reachable.' }
    }
  }
  return { ok: true }
}

/**
 * Restart the local Ollama daemon so it picks up `env` — the launch-time knobs
 * (`OLLAMA_FLASH_ATTENTION`, `OLLAMA_KV_CACHE_TYPE`, `OLLAMA_CONTEXT_LENGTH`, …)
 * that reach Ollama ONLY through its process environment.
 *
 * Ollama's OpenAI-compatible endpoint silently drops unknown body fields, so
 * there is no per-request spelling of any of these: a tuned measurement either
 * restarts the daemon or is measuring the previous configuration. This resolves
 * rather than throws, and reports `applied: false` with a reason when it could
 * not — the caller records that instead of filing the reading under a tuning
 * that never took effect.
 *
 * An EMPTY `env` is the opposite request: drop a tuning PortOS applied earlier
 * and put the daemon back on the env it had before. An untuned assessment needs
 * that — otherwise it samples the previous sweep's tuning and the reading is
 * filed as "Backend defaults". When no tuning is outstanding, nothing restarts.
 *
 * @param {Record<string, string>} env
 * @param {{ tuning?: boolean }} [options] `tuning: false` marks a restart that
 *   changes the install's REAL configuration (`ensureContextWindow` handing the
 *   daemon the user's agent context window) rather than a temporary assessment
 *   tuning. It is not undoable, and it becomes the baseline a later clear
 *   restores — without it, measuring "backend defaults" would strip a setting
 *   the user chose on the LLMs page.
 * @returns {Promise<{ applied: boolean|null, reason: string, error?: string }>}
 *   `applied: null` means nothing needed to change — not a refusal.
 */
export async function restartWithEnv(env, { tuning = true } = {}) {
  const entries = Object.entries(env || {})
  if (entries.length === 0) {
    return tuning ? clearLaunchEnv() : { applied: false, reason: 'nothing-to-apply' }
  }

  // A TUNING is temporary and has to be undoable, so the first one records the
  // env it displaces; a second must not overwrite that with the first one's.
  // An unknown daemon (`!daemon.known`) displaces `{}` — PortOS knows of no env
  // to put back — never a stale record of some earlier daemon's.
  const before = activeBaselineEnv(null)
  const captured = activeBaselineEnv(knownDaemonEnv())

  const result = await applyLaunchEnv(env, entries)
  // Asserted AFTER the restart, never before: `startServer`/`stopServer` drop
  // the baseline as a matter of course (a daemon PortOS just started is untuned
  // by construction), so anything written up front would be wiped mid-call.
  //
  // A restart that did not happen changed nothing, so the bookkeeping must not
  // move either.
  //
  // When a non-tuning restart (`tuning: false`, e.g. `ensureContextWindow`) occurs
  // while a tuning is active (`before !== null`), preserve the pre-tuning undo
  // baseline rather than clearing it, but update its context window so that a
  // later `clearLaunchEnv()` restores the untuned daemon with the new context
  // length rather than reverting it. If no tuning was active (`before === null`),
  // no tuning is outstanding afterwards either.
  if (result.applied === false) {
    setTuning(before)
  } else if (tuning) {
    setTuning(captured)
  } else if (before) {
    setTuning(withOllamaContextEnv(before, env[OLLAMA_CONTEXT_ENV_VAR]))
  } else {
    setTuning(null)
  }
  return result
}

// The restart itself, with `restartWithEnv` owning the baseline bookkeeping
// around it so no exit below has to remember to unwind it.
async function applyLaunchEnv(env, entries) {
  // The daemon that is up may already BE this tuning — a sweep measures every
  // model under one knob set, and restarting per model would cold-load each one
  // and time the page-in as if it were the model's throughput. Same evidence
  // rule as the context latch, and for the same reason — see
  // `daemonStillLatched`.
  if (daemonHasLaunchEnv(env) && await checkOllamaAvailable(true) && await daemonStillLatched()) {
    return { applied: true, reason: 'already-applied' }
  }

  // A key the PREVIOUS env exported into the launchd domain and this one does
  // not name is STILL set, and every job started afterwards inherits it — so the
  // daemon would come back carrying half the old configuration. Omitting a
  // variable is not clearing it. Done here rather than in the service path
  // alone, because a spawned daemon started while a service is registered
  // inherits the same domain.
  const stale = exportedLaunchdKeys.filter((key) => !(key in env))
  if (stale.length) {
    const cleared = await unsetLaunchdKeys(stale)
    if (!cleared.success) return { applied: false, reason: 'unsetenv-failed', error: cleared.error }
    exportedLaunchdKeys = exportedLaunchdKeys.filter((key) => key in env)
  }

  console.log(`🔧 Restarting Ollama with ${entries.map(([k, v]) => `${k}=${v}`).join(', ')}`)

  if (!(await checkOllamaAvailable(true))) {
    const started = await startServer({ env })
    return started.success
      ? { applied: true, reason: 'started' }
      : { applied: false, reason: 'start-failed', error: started.error }
  }

  // A daemon the user registered to launch at login must keep that registration:
  // `stopServer` would route through `brew services stop` / `systemctl disable`,
  // which un-registers it. Restart it in place instead.
  const service = await getServiceStatus().catch(() => null)
  if (service?.runAtStartup) return restartServiceWithEnv(service, env)

  const stopped = await stopServer()
  if (!stopped.success) return { applied: false, reason: 'stop-failed', error: stopped.error }
  const started = await startServer({ env })
  return started.success
    ? { applied: true, reason: 'restarted' }
    : { applied: false, reason: 'start-failed', error: started.error }
}

/**
 * Put the daemon back on the env it carried before PortOS tuned it.
 *
 * This is the half of the tuning contract that keeps a BASELINE measurement
 * honest. An untuned assessment records `tuningKey: ''` and renders as "Backend
 * defaults"; if the daemon is still carrying the last sweep's
 * `OLLAMA_FLASH_ATTENTION=1`, that label describes a configuration that never
 * ran, and `compareTunings` then ranks every real tuning against it.
 *
 * "Before PortOS tuned it" is the active tuning's baseline, NOT an empty
 * environment — see the note on `activeTuning`. Only when that baseline is
 * itself empty does this tear the launch env down to nothing.
 */
async function clearLaunchEnv() {
  // Variables PortOS exported are outstanding even when no tuning reached the
  // daemon — a `setenv` that landed before its restart failed. They sit in the
  // launchd domain, so the daemon that came up NEXT inherited them and is tuned
  // however this record reads. Taking them out is not enough: that daemon holds
  // them in its own process environment and has to be restarted too, which is
  // exactly what an empty baseline already means here.
  const baseline = activeBaselineEnv(exportedLaunchdKeys.length ? {} : null)
  // Nothing outstanding at all. `null` — not `false` — because no request was
  // refused: the daemon already serves the configuration being asked for.
  if (baseline === null) return { applied: null, reason: 'already-untuned' }

  const keys = [...new Set([...Object.keys(appliedEnvCopy()), ...exportedLaunchdKeys])]
  console.log(`🔧 Clearing the Ollama tuning PortOS applied (${keys.join(', ')})`)
  setTuning(null)

  // A non-empty baseline is just "restart under this env", which the normal
  // path already does — including taking the tuning's leftover launchd
  // variables back out of the domain. It is not an APPLICATION though: the run
  // asked for no tuning, so a success records `null`.
  if (Object.keys(baseline).length > 0) {
    const restored = await restartWithEnv(baseline, { tuning: false })
    if (restored.applied === false) {
      setTuning(baseline)
      return restored
    }
    return { ...restored, applied: null }
  }

  const exported = exportedLaunchdKeys
  // Domain variables come out FIRST, and regardless of whether a daemon is up:
  // they outlive the process that read them, so a login-launched Ollama would
  // otherwise come back tuned long after this run recorded "backend defaults".
  if (exported.length) {
    const unset = await unsetLaunchdKeys(exported)
    if (!unset.success) {
      setTuning(baseline)
      return { applied: false, reason: 'unsetenv-failed', error: unset.error }
    }
    exportedLaunchdKeys = []
  }

  const running = await checkOllamaAvailable(true)
  const service = await getServiceStatus().catch(() => null)

  // Nothing to restart. The domain is already clear and a daemon PortOS spawns
  // inherits the PortOS process environment, so whatever comes up next is
  // untuned either way.
  if (!running) {
    recordDaemon({}, null)
    return { applied: null, reason: 'not-running' }
  }

  // Every failure below leaves the daemon still tuned, so the baseline goes back
  // on the books for a later run to retry.
  const failed = (result) => {
    setTuning(baseline)
    return result
  }

  // A daemon the user registered to launch at login must keep that
  // registration: `stopServer` would un-register it. Restart it in place.
  if (service?.runAtStartup) {
    if (service.manager !== 'homebrew') {
      return failed({
        applied: false,
        reason: 'service-managed',
        error: `Ollama runs as a ${service.manager} service, which PortOS can't hand launch settings. ` +
          `Remove them with: sudo systemctl edit ollama → delete the Environment= lines for ${keys.join(', ')}, then restart it.`
      })
    }
    const bounced = await bounceService()
    if (!bounced.ok) return failed(bounced.failure)
    recordDaemon({}, await getOllamaProcessIdentity())
    console.log(`▶️ Ollama no longer carries ${keys.join(', ')}`)
    return { applied: null, reason: 'service-restarted-untuned' }
  }

  const stopped = await stopServer()
  if (!stopped.success) return failed({ applied: false, reason: 'stop-failed', error: stopped.error })
  // `env: {}`, not an omitted `env` — `startServer` records the env it launched
  // with, and an empty object is the positive statement "this daemon holds no
  // PortOS tuning". Omitting it records nothing, and the NEXT untuned run would
  // bounce the daemon again to clear a tuning that is already gone.
  const started = await startServer({ env: {} })
  return started.success
    ? { applied: null, reason: 'restarted-untuned' }
    : failed({ applied: false, reason: 'start-failed', error: started.error })
}
