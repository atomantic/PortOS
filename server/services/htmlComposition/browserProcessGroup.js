import { promisify } from 'node:util';
import { execFile } from '../../lib/childProcess.js';
import { isSettledProcessState } from '../../lib/processSettledState.js';

const execFileAsync = promisify(execFile);

// A zombie, or a process BSD ps flags `E` (already inside kernel exit), runs no
// more user code: it cannot start a write or act on a signal. Linux ps has no
// `E` flag. A syscall already in flight may still land, so profile removal retries.
const isZombie = state => state.startsWith('Z');
const isExiting = state => !isZombie(state) && isSettledProcessState(state);

// Only numeric identity/state are read: command lines can contain private data.
async function liveMembers(pgid, timeout) {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], {
    timeout, maxBuffer: 4 * 1024 * 1024,
  });
  const rows = stdout.trim().split('\n').map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) throw new Error('Composition browser group observation failed');
    return { pid: Number(match[1]), group: Number(match[2]), state: match[3] };
  });
  if (!rows.some(row => row.pid === process.pid)) throw new Error('Composition browser group observation incomplete');
  return rows.filter(row => row.group === pgid && !isZombie(row.state) && !isExiting(row.state));
}

const safeSignal = signal => ['SIGTERM', 'SIGKILL'].includes(signal) ? signal : 'other';
const safePhase = phase => ['shutdown', 'drain'].includes(phase) ? phase : 'other';
const safeCode = code => ['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(code) ? code : 'other';

// BSD ps may print uid_t values as signed integers; Node exposes them unsigned.
const observedUid = value => {
  const uid = Number(value);
  if (!Number.isSafeInteger(uid) || uid < -2147483648 || uid > 4294967295) throw new Error('Invalid process credential observation');
  return uid < 0 ? uid + 4294967296 : uid;
};

const PROCESS_STATES = { R: 'runnable', S: 'sleeping', D: 'uninterruptible', Z: 'zombie', T: 'stopped', t: 'traced', X: 'dead', I: 'idle' };
const validGroup = pgid => Number.isSafeInteger(pgid) && pgid > 1 && pgid !== process.pid;

// Diagnostic only: a non-atomic sample never grants signaling or removal
// authority. Publish relationships and bounded counts, never OS identities,
// command lines, paths, or raw ps output. The retained child events remain
// the reaping boundary even when this sample finds no leader.
export async function observeBrowserProcessGroup(pgid, timeout) {
  if (!validGroup(pgid)) return 'unavailable';
  try {
    const { stdout } = await execFileAsync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'uid=', '-o', 'ruid=', '-o', 'stat='], {
      timeout, maxBuffer: 4 * 1024 * 1024,
    });
    const rows = stdout.trim().split('\n').map(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s*$/.exec(line);
      if (!match) throw new Error('Invalid process observation');
      return { pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]),
        uid: observedUid(match[4]), ruid: observedUid(match[5]),
        state: isExiting(match[6]) ? 'exiting' : PROCESS_STATES[match[6][0]] ?? 'other' };
    });
    if (!rows.some(row => row.pid === process.pid)) return 'unavailable';
    const leader = rows.find(row => row.pid === pgid);
    const members = rows.filter(row => row.group === pgid);
    const states = Object.fromEntries([...Object.values(PROCESS_STATES), 'exiting', 'other'].map(state => [state, 0]));
    for (const member of members) states[member.state]++;
    const count = value => Math.min(999, value);
    const relationship = (value, expected) => !leader ? 'absent' : value === expected ? 'same' : 'other';
    return `leader:${leader?.state ?? 'absent'}|parent:${relationship(leader?.parent, process.pid)}`
      + `|group:${relationship(leader?.group, pgid)}|uid:${relationship(leader?.uid, process.geteuid?.())}`
      + `|ruid:${relationship(leader?.ruid, process.getuid?.())}`
      + `|live:${count(members.length - states.zombie - states.exiting)}|zombies:${count(states.zombie)}`
      + `|foreignUid:${count(members.filter(row => row.uid !== process.geteuid?.()).length)}`
      + `|states:${Object.entries(states).filter(([, n]) => n).map(([state, n]) => `${state}:${count(n)}`).join('+') || 'empty'}`
      + `|capped:${members.length > 999}`;
  } catch { return 'unavailable'; }
}

export function signalBrowserProcessGroup(pgid, signal, state, phase) {
  if (state.error !== 'none') return;
  const key = signal === 'SIGTERM' ? 'term' : 'kill';
  try {
    process.kill(-pgid, signal);
    state[key] = 'accepted';
  } catch (error) {
    state[key] = error?.code === 'ESRCH' ? 'absent' : 'threw';
    if (error?.code !== 'ESRCH') {
      state.error = safeCode(error?.code);
      state.failedSignal = signal;
      state.failedPhase = phase;
    }
  }
}

// Only a group tied to the retained direct child's observed exit is eligible.
// A live leader at the departed PID means reuse and must not be signaled. The
// caller may still hold an open stdio handle whose `close` event is delayed by
// descendants, so `exit` is the required reaping boundary.
// macOS refuses a group signal with EPERM once every member is exiting or a
// zombie, which on a loaded host can outlast the deadline (#18434). So EPERM is a
// real refusal only if a later observation still finds a live member.
// A stalled event loop can burn the whole deadline without one conclusive look,
// so only a listing started after it, with the full budget again, convicts.
export async function drainBrowserProcessGroup(pgid, deadline, graceMs, state = { error: 'none' }) {
  const failure = (code, message) => {
    const signalError = state.error === 'none' ? 'none' : safeCode(state.error);
    const signal = state.error === 'none' ? 'none' : safeSignal(state.failedSignal);
    const phase = state.error === 'none' ? 'none' : safePhase(state.failedPhase);
    return Object.assign(new Error(`${message} (groupSignalError=${signalError}, groupFailedSignal=${signal}, groupFailedPhase=${phase})`), { code });
  };
  const deadlineFailure = () => failure('GROUP_DRAIN_DEADLINE', 'Composition browser group cleanup exceeded its deadline');
  if (!validGroup(pgid)) {
    throw failure('GROUP_IDENTITY_UNAVAILABLE', 'Composition browser group identity unavailable');
  }
  const termRefused = () => state.error === 'EPERM' && state.failedSignal === 'SIGTERM';
  let termAt = termRefused() ? performance.now() : undefined;
  let killed = false;
  let refusalConfirmed = false;
  const budget = Math.max(1, Math.floor(deadline - performance.now()));
  while (true) {
    const remaining = Math.floor(deadline - performance.now());
    const lastLook = remaining <= 0;
    let members;
    try { members = await liveMembers(pgid, lastLook ? budget : remaining); }
    catch (error) {
      if (lastLook) throw deadlineFailure();
      // A timed-out listing observed nothing. Its timer can fire just ahead of the deadline.
      if (error?.killed || performance.now() >= deadline) continue;
      throw failure('GROUP_OBSERVATION_FAILED', 'Composition browser group observation failed');
    }
    if (!members.length) {
      if (state.error !== 'none' && (refusalConfirmed || state.error !== 'EPERM')) {
        const signal = safeSignal(state.failedSignal);
        const phase = safePhase(state.failedPhase);
        console.warn(`⚠️ Composition browser group quiesced after signal failure (code=${safeCode(state.error)}, signal=${signal}, phase=${phase})`);
      }
      return;
    }
    if (members.some(row => row.pid === pgid)) {
      throw failure('GROUP_IDENTITY_CHANGED', 'Composition browser group identity changed');
    }
    refusalConfirmed = state.error !== 'none';
    // A survivor of the last look is killed before failing, whatever grace is left.
    const signal = termAt === undefined && !lastLook ? 'SIGTERM'
      : !killed && (lastLook || performance.now() - termAt >= graceMs) ? 'SIGKILL' : null;
    const recoveringTermRefusal = signal === 'SIGKILL' && termRefused();
    if (signal && (state.error === 'none' || recoveringTermRefusal)) {
      if (recoveringTermRefusal) {
        // A fresh live-member observation permits one escalation after a TERM refusal.
        Object.assign(state, { error: 'none', failedSignal: 'none', failedPhase: 'none' });
        refusalConfirmed = false;
      }
      signalBrowserProcessGroup(pgid, signal, state, 'drain');
      if (termAt === undefined) termAt = performance.now();
      else killed = true;
    }
    if (lastLook) throw deadlineFailure();
    await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - performance.now()))));
  }
}
