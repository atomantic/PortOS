/**
 * Machine-wide admission for unfiltered local Vitest runs: at most `max(1, cpus / 4)` run at once across every checkout and worktree of the machine.
 *
 * Slots are `portos-test-slot-<i>.lock` files in a per-user directory under /tmp (shared by every checkout and worktree) locked with macOS
 * `lockf` on an inherited descriptor, so the kernel frees a slot when its holder dies. A wait is bounded and falls back to an
 * unqueued run with a log line; hosted CI, focused runs, watch mode, nested runs and hosts without `lockf` never queue.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const LOCKF = '/usr/bin/lockf';
const LOCKF_BUSY = 75; // EX_TEMPFAIL: a nonblocking probe found a holder.
const RETRY_MS = 1000;
export const DEFAULT_WAIT_LIMIT_MS = 45 * 60 * 1000;
/** Set in a holder's environment so a nested test run it spawns does not queue behind its own slot. */
export const HELD_ENV = 'PORTOS_TEST_SLOT_HELD';
export const FILE_SELECTION_ENV = 'PORTOS_TEST_ADMISSION_FILE_SELECTION';

export function admissionSlotCount(cpus = availableParallelism()) {
  return Math.max(1, Math.floor(cpus / 4));
}

function waitLimitMs(env) {
  const raw = env.PORTOS_TEST_SLOT_WAIT_MS;
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_WAIT_LIMIT_MS;
}

/** The reason this run takes no slot, or null when it should queue. */
export function admissionSkipReason({ env = process.env, platform = process.platform, filtered = false, watch = false, hasLockf = existsSync(LOCKF) } = {}) {
  if (env.CI) return 'hosted CI';
  if (env[HELD_ENV]) return 'nested run';
  if (filtered) return 'focused run';
  if (watch) return 'watch mode';
  if (platform !== 'darwin' || !hasLockf) return 'no lockf';
  return null;
}

/**
 * One directory per OS user for the whole machine, so every checkout and linked worktree shares the slots. It is a fixed path rather
 * than the git common directory because this module loads from Vitest's global setup, whose import closure the test memo requires
 * to read no path built at run time.
 */
export const SLOT_DIR = `/tmp/portos-test-slots-${process.getuid?.() ?? 'user'}`;

function lockfStatus(lockf, fd) {
  return new Promise((resolveStatus, reject) => {
    const child = spawn(lockf, ['-s', '-t', '0', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    child.once('error', reject);
    child.once('close', resolveStatus);
  });
}

/** One pass over the slots; returns the locked descriptor of the first free one, or null when all are held. */
async function tryAnySlot(dir, slots, lockf) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let slot = 0; slot < slots; slot++) {
    const fd = openSync(join(dir, `portos-test-slot-${slot}.lock`), 'a', 0o600);
    let status;
    try {
      status = await lockfStatus(lockf, fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    if (status === 0) return { fd, slot };
    closeSync(fd);
    if (status !== LOCKF_BUSY) throw new Error(`lockf exit ${status ?? 'unknown'}`);
  }
  return null;
}

/**
 * Wait for a free slot. Returns `{ release, slot, waitedMs }`, or null when no slot is taken (skipped, deadline passed, or lock
 * machinery unusable); the caller then runs unqueued. Never throws: admission is a courtesy, not a gate.
 */
export async function acquireLocalTestSlot({
  env = process.env, name = 'tests', filtered = false, watch = false,
  slots = admissionSlotCount(), dir = SLOT_DIR, sleep = delay, now = Date.now, log = console.log,
  hasLockf, platform, lockf = LOCKF,
} = {}) {
  if (admissionSkipReason({ env, filtered, watch, ...(hasLockf === undefined ? {} : { hasLockf }), ...(platform === undefined ? {} : { platform }) }) || !dir) return null;
  const started = now();
  const limit = waitLimitMs(env);
  let announced = false;
  for (;;) {
    let held;
    try {
      held = await tryAnySlot(dir, slots, lockf);
    } catch (error) {
      log(`⚠️ ${name}: shared local test slots unavailable (${error.message}); running unqueued.`);
      return null;
    }
    if (held) {
      const waitedMs = now() - started;
      if (announced) log(`▶️ ${name} waited ${(waitedMs / 1000).toFixed(1)}s for a shared local test slot (${held.slot + 1}/${slots}).`);
      let open = true;
      return { slot: held.slot, waitedMs, release: () => { if (open) { open = false; closeSync(held.fd); } } };
    }
    if (now() - started >= limit) {
      log(`⚠️ ${name}: no shared local test slot free after ${Math.round(limit / 1000)}s (${slots} in use by other runs); running unqueued. Raise PORTOS_TEST_SLOT_WAIT_MS to wait longer.`);
      return null;
    }
    if (!announced) {
      announced = true;
      log(`⏳ ${name} waiting for a shared local test slot (all ${slots} in use by other runs on this machine); gives up and runs unqueued after ${Math.round(limit / 60000 * 10) / 10} min (set PORTOS_TEST_SLOT_WAIT_MS to change).`);
    }
    // The blocking lockf FD mode spins on macOS; sleep between nonblocking probes instead.
    await sleep(RETRY_MS);
  }
}
