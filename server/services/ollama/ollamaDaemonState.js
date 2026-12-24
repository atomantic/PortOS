/** Track the local Ollama daemon identity and its applied launch environment. */

import { execFile } from '../../lib/childProcess.js'
import { promisify } from 'node:util'
import { softwareInstallerEnv } from '../../lib/processEnv.js'
import { resolveOllamaContextLength } from '../../lib/ollamaContext.js'

const runFile = promisify(execFile)
export const runDaemonCommand = (cmd, args, options) => runFile(cmd, args, { ...options, env: softwareInstallerEnv() })

const PROCESS_IDENTITY_TIMEOUT_MS = 2_000

// What PortOS knows about the Ollama daemon that is up RIGHT NOW. Every field
// describes ONE live process, so the whole record is written by `recordDaemon`
// and dropped by `forgetDaemon` — "which env" and "which process" can never
// describe two different daemons.
//
// `known` is the record's only sentinel, and the one thing a reader tests before
// trusting the rest: "do we know the launch env this daemon holds?".
// `recordDaemon` is the sole writer, so it cannot drift from `envSignature`.
//
// - `envSignature` — the FULL launch env the live daemon was started with, so a
//   second request for the same tuning is a no-op instead of another restart. A
//   sweep measures every model under one tuning; without this it would stop,
//   start, and cold-load the daemon once per model, and every first sample would
//   time a fresh page-in rather than the model. `''` is a real value ("this
//   daemon holds nothing"), which is why the sentinel is `known` rather than a
//   null signature.
// - `contextLength` — the OLLAMA_CONTEXT_LENGTH PortOS handed this daemon. It is
//   what stops `ensureContextWindow` from restarting in a loop: Ollama is free to
//   load a model at less than the requested window (it fits the KV cache to
//   VRAM), and re-reading a smaller `/api/ps` value as "not applied yet" would
//   bounce the daemon before every single agent spawn. Once a window has been
//   handed over, that request is done.
// - `identity` — PID set for the daemon that received that handoff. See
//   `daemonStillLatched` for why a missing identity is "no evidence".
let daemon = { known: false, envSignature: null, contextLength: null, identity: null }

// The launch env PortOS has put in front of Ollama and has NOT taken back yet.
// Deliberately OUTSIDE `daemon` because it outlives it: `daemon` answers "does
// the daemon that is up right now hold this env?", so losing sight of the daemon
// drops it, while this answers "what has PortOS put in front of Ollama that has
// not been cleared yet?" — which a clear needs even when the daemon it was
// applied to is gone. Only a NAMED env replaces it; nothing clears it.
// `null` = PortOS has recorded no env. The clear list is this object's KEYS,
// read off it rather than tracked separately where the two could disagree.
let appliedEnv = null

// The outstanding assessment tuning: `{ baselineEnv }` while one is active,
// where `baselineEnv` is the launch env the daemon carried BEFORE it went on;
// `null` when none is outstanding. Read through `activeBaselineEnv`.
//
// The baseline an untuned assessment restores is what THIS INSTALL runs by
// default, not an empty environment — `ensureContextWindow` puts the user's
// configured agent context window on the same `OLLAMA_CONTEXT_LENGTH` a tuning
// uses, and stripping it in the name of measuring "backend defaults" would
// silently undo a setting the user chose on the LLMs page. Same rule as
// `llamaServerManager`'s `preTuningConfig`, for the same reason.
//
// Named `activeTuning`, not `tuning`, so `restartWithEnv`'s `{ tuning }` option
// cannot shadow it — a shadowed assignment there would silently write the
// parameter instead of the module's record.
let activeTuning = null

export const envSignature = (env) => Object.entries(env || {})
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([k, v]) => `${k}=${v}`)
  .join(',')

/**
 * Record what PortOS knows about the daemon that is up right now.
 *
 * `identity` is the process identity to latch against — a spawned child's PID,
 * or the probed identity of a service PortOS restarted.
 *
 * A `null` env means "a daemon is up, but PortOS cannot name its launch env":
 * the record stops being `known`, and `appliedEnv` is deliberately left alone.
 * Not knowing which daemon is up says nothing about whether the variables PortOS
 * exported are still in front of Ollama, and forgetting them would strand a
 * tuning nothing can clear.
 */
export function recordDaemon(env, identity) {
  daemon = {
    known: Boolean(env),
    envSignature: env ? envSignature(env) : null,
    // A restart that named no window leaves Ollama on its VRAM-based auto-pick,
    // which is not a window PortOS can claim — so the context latch is dropped
    // rather than crediting the new process with the old one's window.
    contextLength: resolveOllamaContextLength(null, env || {}),
    identity: identity || null
  }
  if (env) appliedEnv = { ...env }
}

/** The daemon we knew about is gone; whatever comes up next has to be re-checked. */
export const forgetDaemon = () => recordDaemon(null, null)

/** A copy of what PortOS has in front of Ollama, or `{}` when it has recorded none. */
export const appliedEnvCopy = () => (appliedEnv ? { ...appliedEnv } : {})

/**
 * The launch env an outstanding tuning displaced, or `fallback` when no tuning
 * is outstanding.
 *
 * The fallback belongs to the CALLER rather than to this function, because the
 * two sites ask different questions of the same record and one expression
 * cannot answer both: `restartWithEnv` asks "what is this tuning about to
 * displace?" (an unknown daemon displaces `{}` — PortOS knows of no env to put
 * back), while `clearLaunchEnv` asks "is there anything to undo at all?"
 * (`null` = nothing, and it returns without bouncing the daemon). What they must
 * NOT disagree on is that an active tuning's baseline wins, and that lives here.
 */
export const activeBaselineEnv = (fallback) => (activeTuning ? activeTuning.baselineEnv : fallback)

/** `null` clears the tuning; any env records it as the baseline to restore. */
export const setTuning = (baselineEnv) => { activeTuning = baselineEnv ? { baselineEnv } : null }

/**
 * Whether the daemon PortOS latched against is still the one answering.
 *
 * Availability alone cannot identify an Ollama process — an external restart can
 * become reachable before PortOS observes a failed probe — so only a CHANGED
 * process identity invalidates a latch. An unreadable identity is not evidence
 * of replacement, and an empty /api/ps response is normal after model eviction
 * and immediately after a restart, so model absence cannot invalidate it either.
 * Treating either as "no evidence" is what keeps an unavailable process probe
 * from creating a restart loop.
 *
 * A mismatch IS positive evidence the daemon was replaced behind PortOS's back,
 * so the record describing the old one is dropped here rather than at each of
 * the two call sites.
 */
export async function daemonStillLatched() {
  const currentIdentity = await getOllamaProcessIdentity()
  if (!daemon.identity || !currentIdentity || currentIdentity === daemon.identity) return true
  forgetDaemon()
  return false
}

/**
 * Identify the live Ollama server process without using model residency as a
 * proxy for daemon identity. `ps` is available on macOS/Linux; tasklist gives
 * us the equivalent PID set on Windows. A failed/unsupported probe returns
 * null, which is intentionally treated as no evidence by the context latch.
 */
export async function getOllamaProcessIdentity() {
  if (process.platform === 'win32') {
    const { stdout } = await runDaemonCommand(
      'tasklist',
      ['/FI', 'IMAGENAME eq ollama.exe', '/FO', 'CSV', '/NH'],
      { timeout: PROCESS_IDENTITY_TIMEOUT_MS },
    ).catch(() => ({ stdout: '' }))
    const pids = stdout.split('\n')
      .map((line) => {
        const fields = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1])
        return fields[1] ? Number(fields[1]) : null
      })
      .filter((pid) => Number.isInteger(pid) && pid > 0)
      .sort((a, b) => a - b)
    return pids.length ? pids.join(',') : null
  }

  const { stdout } = await runDaemonCommand(
    'ps',
    ['-Ao', 'pid=,command='],
    { timeout: PROCESS_IDENTITY_TIMEOUT_MS },
  ).catch(() => ({ stdout: '' }))
  const pids = stdout.split('\n')
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(.+)$/)
      return match && /\bollama(?:\.exe)?\s+serve\b/i.test(match[2]) ? Number(match[1]) : null
    })
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .sort((a, b) => a - b)
  return pids.length ? pids.join(',') : null
}

export const getAppliedContextLength = () => daemon.contextLength

export const knownDaemonEnv = () => (daemon.known ? appliedEnvCopy() : {})
export const daemonHasLaunchEnv = (env) => daemon.known && daemon.envSignature === envSignature(env)
