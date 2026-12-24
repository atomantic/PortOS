/**
 * The macOS test slot shared by linked worktrees, served in arrival order.
 *
 * The `lockf` lock on `portos-pregate-test.lock` is the only grant. A run that cannot take it at once publishes a ticket beside
 * it and holds a lock on that ticket; only a run with no live ticket ahead of its own tries the slot. A ticket nobody locks
 * belongs to a dead run and is removed. The kernel drops both locks when their owner exits, so nothing here expires by time.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const LOCKF_BUSY = 75; // EX_TEMPFAIL: a nonblocking probe found a holder.
const RETRY_MS = 1000;
const PLACE_REPORT_MS = 60_000;
const TICKET_PREFIX = 'portos-pregate-test.ticket-';

/**
 * One nonblocking lock attempt on an inherited descriptor; the lock stays with `fd` until it is closed.
 * True when taken, false when another owner holds it or a signal stopped `lockf` before it could tell.
 */
async function tryLock(fd, owner) {
  const child = spawn('/usr/bin/lockf', ['-s', '-t', '0', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
  owner.onSignal = () => child.kill();
  let status;
  try {
    status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
  } finally {
    owner.onSignal = null;
  }
  if (status === 0) return true;
  if (status === LOCKF_BUSY || status === null) return false;
  throw new Error(`Cannot acquire the shared local test slot (lockf exit ${status}).`);
}

/** Count the live tickets that sort before `ownName` (all of them without one), removing dead ones. */
async function liveTicketsAhead(commonDir, ownName, owner) {
  let live = 0;
  const names = readdirSync(commonDir)
    .filter(name => name.startsWith(TICKET_PREFIX) && (!ownName || name < ownName));
  for (const name of names) {
    const path = join(commonDir, name);
    let fd;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    try {
      // Ticket names are never reused, so an unlocked one cannot have been replaced under this path.
      if (await tryLock(fd, owner)) rmSync(path, { force: true });
      else live += 1;
    } finally {
      closeSync(fd);
    }
  }
  return live;
}

/**
 * Publish a ticket that is already locked: it takes its visible name only after the lock, so no other run can
 * mistake it for a dead one. Returns null if a signal interrupted the lock.
 */
async function publishTicket(commonDir, name, owner) {
  const pending = join(commonDir, `.pending-${name}`);
  const path = join(commonDir, name);
  const fd = openSync(pending, 'wx', 0o600);
  let published = false;
  try {
    if (!await tryLock(fd, owner)) return null;
    renameSync(pending, path);
    published = true;
    return {
      name,
      release() {
        rmSync(path, { force: true });
        closeSync(fd);
      },
    };
  } finally {
    if (!published) {
      rmSync(pending, { force: true });
      closeSync(fd);
    }
  }
}

/**
 * Wait for the shared slot. Returns the descriptor that holds it (close it to release), or null when the owner
 * was signalled first.
 */
export async function acquireTestSlot(commonDir, owner, name) {
  const arrivedAt = Date.now();
  // Arrival time orders the queue; pid and a random part separate same-millisecond arrivals and reused pids.
  const ticketName = `${TICKET_PREFIX}${String(arrivedAt).padStart(15, '0')}-${process.pid}-${randomUUID()}`;
  // Keep one stable inode for all linked worktrees, including queued waiters.
  const fd = openSync(join(commonDir, 'portos-pregate-test.lock'), 'a', 0o600);
  let acquired = false;
  let ticket = null;
  let report = null;
  try {
    while (!owner.signal) {
      const ahead = await liveTicketsAhead(commonDir, ticket?.name, owner);
      const taken = !owner.signal && ahead === 0 && await tryLock(fd, owner);
      if (owner.signal) break;
      if (taken) {
        if (ticket) console.log(`▶️ ${name} waited ${((Date.now() - arrivedAt) / 1000).toFixed(1)}s for the shared local test slot.`);
        acquired = true;
        return fd;
      }
      if (!ticket) {
        ticket = await publishTicket(commonDir, ticketName, owner);
        // Count again at once: the place is only known against the published name.
        if (ticket) continue;
      } else {
        const place = ahead + 1;
        if (!report || (place !== report.place && Date.now() - report.at >= PLACE_REPORT_MS)) {
          console.log(`⏳ ${name} waiting for the shared local test slot (place ${place} in the queue).`);
          report = { place, at: Date.now() };
        }
      }
      // The blocking lockf FD mode spins on macOS. Sleep between nonblocking probes so queued gates yield the CPU.
      await delay(RETRY_MS);
    }
    return null;
  } finally {
    ticket?.release();
    if (!acquired) closeSync(fd);
  }
}
