import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const observation = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../lib/childProcess.js', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: observation.read }) };
});
const { drainBrowserProcessGroup, observeBrowserProcessGroup, signalBrowserProcessGroup } = await import('./browserProcessGroup.js');
const group = 12345;
const snapshot = (...rows) => ({ stdout: [`${process.pid} 1 S`, ...rows].join('\n') });
// Advance past the whole deadline so a regression reports its verdict instead of hanging.
const verdictOf = async (drain, deadline = 500) => {
  const verdict = drain.then(() => 'settled', error => error.message);
  await vi.advanceTimersByTimeAsync(deadline);
  return verdict;
};
let signal;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  signal = vi.spyOn(process, 'kill').mockReturnValue(true);
  observation.read.mockReset().mockResolvedValue(snapshot());
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// `E` is the BSD ps flag for a process already in kernel exit (macOS `?E`).
it.each([['zombie', ['Z']], ['exiting', ['?E', 'UEs']], ['exiting and zombie', ['?E', 'Z']]])('does not signal a group whose members are only %s', async (_, states) => {
  observation.read.mockResolvedValue(snapshot(...states.map((state, i) => `${23456 + i} ${group} ${state}`)));
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toBe('settled');
  expect(signal).not.toHaveBeenCalled();
  expect(observation.read).toHaveBeenCalledWith('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], expect.objectContaining({ timeout: 500 }));
});

it('requires observed quiescence after accepted signals and escalates surviving descendants', async () => {
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  let settled = false;
  const drain = drainBrowserProcessGroup(group, 500, 100).then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(100);
  expect(signal.mock.calls).toEqual([[-group, 'SIGTERM'], [-group, 'SIGKILL']]);
  expect(settled).toBe(false);
  observation.read.mockResolvedValue(snapshot(`23456 ${group} Z`));
  await vi.advanceTimersByTimeAsync(25);
  await drain;
  expect(settled).toBe(true);
});

it.each([
  ['reused leader', () => snapshot(`${group} ${group} S`), /identity changed/],
  ['malformed output', () => ({ stdout: 'invalid' }), /observation failed/],
  ['incomplete output', () => ({ stdout: '23456 1 S' }), /observation failed/],
])('refuses to signal on %s', async (_, result, error) => {
  observation.read.mockResolvedValue(result());
  await expect(drainBrowserProcessGroup(group, 500, 100)).rejects.toThrow(error);
  expect(signal).not.toHaveBeenCalled();
});

it('fails closed when process observation is unavailable without exposing output', async () => {
  observation.read.mockRejectedValue(new Error('/private/command'));
  await expect(drainBrowserProcessGroup(group, 500, 100)).rejects.toMatchObject({
    code: 'GROUP_OBSERVATION_FAILED',
    message: 'Composition browser group observation failed (groupSignalError=none, groupFailedSignal=none, groupFailedPhase=none)',
  });
  expect(signal).not.toHaveBeenCalled();
});

it('reports deadline exhaustion when the bounded process observation times out', async () => {
  observation.read.mockImplementation((_file, _args, { timeout }) => new Promise((_, reject) => {
    setTimeout(() => reject(Object.assign(new Error('/private/command'), { killed: true, signal: 'SIGTERM' })), timeout);
  }));
  const verdict = expect(drainBrowserProcessGroup(group, 100, 25)).rejects.toMatchObject({
    code: 'GROUP_DRAIN_DEADLINE',
    message: 'Composition browser group cleanup exceeded its deadline (groupSignalError=none, groupFailedSignal=none, groupFailedPhase=none)',
  });
  await vi.advanceTimersByTimeAsync(200);
  await verdict;
  expect(observation.read.mock.calls.map(([, , options]) => options.timeout)).toEqual([100, 100]);
  expect(signal).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

// A stalled server processes an old or timed-out listing only after the deadline.
const stalled = (result, ms = 600) => async () => {
  vi.advanceTimersByTime(ms);
  return result;
};

it.each([
  ['returns a stale live member', stalled(snapshot(`23456 ${group} S`))],
  ['times out', async () => { vi.advanceTimersByTime(600); throw Object.assign(new Error('/private'), { killed: true }); }],
])('settles a departed group when the first listing %s after the deadline', async (_, first) => {
  observation.read.mockImplementationOnce(first);
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toBe('settled');
  expect(observation.read).toHaveBeenCalledTimes(2);
  expect(observation.read.mock.calls[1][2].timeout).toBe(500);
});

it('takes the last listing when the first times out just ahead of the deadline', async () => {
  observation.read.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(499.5);
    throw Object.assign(new Error('/private'), { killed: true });
  });
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toBe('settled');
});

it('kills and fails a group that still has a live member after the deadline', async () => {
  observation.read.mockImplementationOnce(stalled(snapshot(`23456 ${group} S`)))
    .mockResolvedValue(snapshot(`23456 ${group} S`));
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toContain('exceeded its deadline');
  expect(signal.mock.calls).toEqual([[-group, 'SIGTERM'], [-group, 'SIGKILL']]);
});

it('fails the drain when the last listing fails', async () => {
  observation.read.mockImplementationOnce(stalled(snapshot(`23456 ${group} S`)))
    .mockRejectedValue(new Error('/private'));
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toContain('exceeded its deadline');
  expect(observation.read).toHaveBeenCalledTimes(2);
});

it('rejects within the retained deadline if accepted signals do not stop writers', async () => {
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  const verdict = expect(drainBrowserProcessGroup(group, 100, 25)).rejects.toThrow(/exceeded its deadline/);
  await vi.advanceTimersByTimeAsync(100);
  await verdict;
  expect(signal.mock.calls).toEqual([[-group, 'SIGTERM'], [-group, 'SIGKILL']]);
});

it.each([
  ['EPERM', 'EPERM', 'SIGKILL', [[-group, 'SIGTERM'], [-group, 'SIGKILL']]],
  ['/private/code', 'other', 'SIGTERM', [[-group, 'SIGTERM']]],
])('retains signal failure %s after any eligible escalation', async (code, expected, failedSignal, calls) => {
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  signal.mockImplementation(() => { throw Object.assign(new Error('/private/path'), { code }); });
  const verdict = expect(drainBrowserProcessGroup(group, 100, 25)).rejects.toThrow(`Composition browser group cleanup exceeded its deadline (groupSignalError=${expected}, groupFailedSignal=${failedSignal}, groupFailedPhase=drain)`);
  await vi.advanceTimersByTimeAsync(100);
  await verdict;
  expect(signal.mock.calls).toEqual(calls);
});

it.each(['SIGTERM', 'SIGKILL'])('requires observed quiescence after failed %s, preserving one safe diagnostic', async failedSignal => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  signal.mockImplementation((_, name) => {
    if (name === failedSignal) throw Object.assign(new Error('/private'), { code: 'EPERM' });
    return true;
  });
  let settled = false;
  const drain = drainBrowserProcessGroup(group, 500, 100).then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(failedSignal === 'SIGTERM' ? 75 : 175);
  expect(settled).toBe(false);
  expect(signal).toHaveBeenCalledTimes(failedSignal === 'SIGTERM' ? 1 : 2);
  observation.read.mockResolvedValue(snapshot(`23456 ${group} Z`));
  await vi.advanceTimersByTimeAsync(25);
  await drain;
  expect(warning).toHaveBeenCalledExactlyOnceWith(`⚠️ Composition browser group quiesced after signal failure (code=EPERM, signal=${failedSignal}, phase=drain)`);
});

// #18434: macOS refuses a group signal with EPERM once every member has entered
// kernel exit. Under load that exit can outlast the whole shutdown deadline.
it.each(['SIGTERM', 'SIGKILL'])('settles when %s is refused because the remaining members are exiting', async refused => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  signal.mockImplementation((_, name) => {
    if (name !== refused) return true;
    observation.read.mockResolvedValue(snapshot(`23456 ${group} ?E`));
    throw Object.assign(new Error('/private'), { code: 'EPERM' });
  });
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toBe('settled');
  expect(signal.mock.calls.at(-1)).toEqual([-group, refused]);
  expect(warning).not.toHaveBeenCalled();
});

it('settles a shutdown refusal quietly when no live member is observed afterwards', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const state = { error: 'none' };
  signal.mockImplementation(() => { throw Object.assign(new Error('/private'), { code: 'EPERM' }); });
  signalBrowserProcessGroup(group, 'SIGKILL', state, 'shutdown');
  observation.read.mockResolvedValue(snapshot(`23456 ${group} ?E`));
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 25, state))).toBe('settled');
  expect(warning).not.toHaveBeenCalled();
  expect(state).toMatchObject({ error: 'EPERM', failedSignal: 'SIGKILL', failedPhase: 'shutdown' });
});

it('still signals a live member beside exiting ones', async () => {
  observation.read.mockResolvedValueOnce(snapshot(`23456 ${group} ?E`, `34567 ${group} S`)).mockResolvedValue(snapshot(`23456 ${group} ?E`));
  expect(await verdictOf(drainBrowserProcessGroup(group, 500, 100))).toBe('settled');
  expect(signal).toHaveBeenCalledExactlyOnceWith(-group, 'SIGTERM');
});

it('keeps the shutdown refusal when the group quiesces before escalation is needed', async () => {
  const state = { error: 'none' };
  signal.mockImplementation(() => { throw Object.assign(new Error('/private'), { code: 'EPERM' }); });
  signalBrowserProcessGroup(group, 'SIGTERM', state, 'shutdown');
  signalBrowserProcessGroup(group, 'SIGKILL', state, 'shutdown');
  observation.read.mockResolvedValueOnce(snapshot(`23456 ${group} S`)).mockResolvedValue(snapshot());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const drain = drainBrowserProcessGroup(group, 500, 25, state);
  await vi.advanceTimersByTimeAsync(25);
  await drain;
  expect(signal).toHaveBeenCalledTimes(1);
  expect(state).toMatchObject({ error: 'EPERM', failedSignal: 'SIGTERM', failedPhase: 'shutdown' });
});

it('escalates after an initial shutdown TERM refusal and still waits for the owned group to quiesce', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const state = { error: 'none' };
  signal.mockImplementationOnce(() => { throw Object.assign(new Error('/private'), { code: 'EPERM' }); });
  signalBrowserProcessGroup(group, 'SIGTERM', state, 'shutdown');
  observation.read.mockResolvedValue(snapshot(`23456 ${group} S`));
  let settled = false;
  const drain = drainBrowserProcessGroup(group, 500, 100, state).then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(99);
  expect(signal).toHaveBeenCalledExactlyOnceWith(-group, 'SIGTERM');
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.mock.calls).toEqual([[-group, 'SIGTERM'], [-group, 'SIGKILL']]);
  expect(settled).toBe(false);
  observation.read.mockResolvedValue(snapshot());
  await vi.advanceTimersByTimeAsync(25);
  await drain;
  expect(state).toMatchObject({ kill: 'accepted', error: 'none', failedSignal: 'none', failedPhase: 'none' });
  expect(warning).not.toHaveBeenCalled();
});

it('refuses escalation after an initial shutdown TERM refusal when the leader identity changed', async () => {
  const state = { error: 'EPERM', failedSignal: 'SIGTERM', failedPhase: 'shutdown' };
  observation.read.mockResolvedValue(snapshot(`${group} ${group} S`));
  await expect(drainBrowserProcessGroup(group, 500, 100, state)).rejects.toMatchObject({ code: 'GROUP_IDENTITY_CHANGED' });
  expect(signal).not.toHaveBeenCalled();
});

it.each(['observation', 'reuse'])('retains inherited failure when %s becomes unsafe', async kind => {
  if (kind === 'observation') observation.read.mockRejectedValue(new Error('/private'));
  else observation.read.mockResolvedValue(snapshot(`${group} ${group} S`));
  await expect(drainBrowserProcessGroup(group, 500, 25, { error: '/private/code' })).rejects.toThrow('(groupSignalError=other, groupFailedSignal=other, groupFailedPhase=other)');
  expect(signal).not.toHaveBeenCalled();
});

it('reobserves after ESRCH instead of treating a signal result as quiescence', async () => {
  signal.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  observation.read.mockResolvedValueOnce(snapshot(`23456 ${group} S`)).mockResolvedValue(snapshot());
  const drain = drainBrowserProcessGroup(group, 500, 100);
  await vi.advanceTimersByTimeAsync(25);
  await drain;
  expect(observation.read).toHaveBeenCalledTimes(2);
});


it('redacts inherited fields in the successful-quiescence diagnostic', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await drainBrowserProcessGroup(group, 500, 25, { error: '/private/code', failedSignal: '/private/signal', failedPhase: '/private/phase' });
  expect(warning).toHaveBeenCalledExactlyOnceWith('⚠️ Composition browser group quiesced after signal failure (code=other, signal=other, phase=other)');
});

it.skipIf(process.platform === 'win32')('observes only bounded owned-group relationships, states and credential differences', async () => {
  const uid = process.geteuid();
  const ruid = process.getuid();
  observation.read.mockResolvedValue({ stdout: [
    `${process.pid} 1 1 ${uid} ${ruid} S`,
    `${group} ${process.pid} ${group} ${uid} ${ruid} S+`,
    `23456 ${group} ${group} ${uid + 1} ${ruid + 1} Z`,
    `34567 1 77777 ${uid + 1} ${ruid + 1} R`,
  ].join('\n') });
  expect(await observeBrowserProcessGroup(group, 500)).toBe('leader:sleeping|parent:same|group:same|uid:same|ruid:same|live:1|zombies:1|foreignUid:1|states:sleeping:1+zombie:1|capped:false');
  expect(signal).not.toHaveBeenCalled();
  expect(observation.read).toHaveBeenCalledExactlyOnceWith('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'uid=', '-o', 'ruid=', '-o', 'stat='], { timeout: 500, maxBuffer: 4 * 1024 * 1024 });
});

it.skipIf(process.platform === 'win32')('distinguishes an absent leader from a changed identity without granting signal authority', async () => {
  observation.read.mockResolvedValue({ stdout: `${process.pid} 1 1 1234 1234 S\n23456 1 ${group} 1234 1234 Z` });
  expect(await observeBrowserProcessGroup(group, 500)).toContain('leader:absent|parent:absent|group:absent|uid:absent|ruid:absent|live:0|zombies:1');
  observation.read.mockResolvedValue({ stdout: `${process.pid} 1 1 1234 1234 S\n${group} 1 77777 987654321 987654321 /private/state` });
  const result = await observeBrowserProcessGroup(group, 500);
  expect(result).toContain('leader:other|parent:other|group:other|uid:other|ruid:other|live:0|zombies:0');
  expect(result).not.toMatch(/private|987654321|12345|77777/);
  expect(signal).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('reports members in kernel exit as exiting rather than live', async () => {
  const uid = process.geteuid();
  const ruid = process.getuid();
  observation.read.mockResolvedValue({ stdout: [
    `${process.pid} 1 1 ${uid} ${ruid} S`,
    `${group} ${process.pid} ${group} ${uid} ${ruid} ?E`,
    `23456 ${group} ${group} ${uid} ${ruid} UE`,
    `34567 ${group} ${group} ${uid} ${ruid} S`,
  ].join('\n') });
  expect(await observeBrowserProcessGroup(group, 500)).toBe('leader:exiting|parent:same|group:same|uid:same|ruid:same|live:1|zombies:0|foreignUid:0|states:sleeping:1+exiting:2|capped:false');
});

it('keeps failed or incomplete diagnostic reads distinct from an empty group', async () => {
  observation.read.mockRejectedValueOnce(new Error('/private/command'));
  expect(await observeBrowserProcessGroup(group, 500)).toBe('unavailable');
  observation.read.mockResolvedValueOnce({ stdout: `23456 1 ${group} 1234 1234 S` });
  expect(await observeBrowserProcessGroup(group, 500)).toBe('unavailable');
  observation.read.mockResolvedValueOnce({ stdout: '/private/output' });
  expect(await observeBrowserProcessGroup(group, 500)).toBe('unavailable');
  expect(signal).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('keeps signed BSD UID rows observable and matches their unsigned Node credential identity', async () => {
  vi.spyOn(process, 'geteuid').mockReturnValue(4294967294);
  vi.spyOn(process, 'getuid').mockReturnValue(4294967294);
  observation.read.mockResolvedValue({ stdout: [
    `${process.pid} 1 1 -2 -2 S`,
    `${group} ${process.pid} ${group} -2 -2 S`,
    '23456 1 77777 -1 -1 R',
  ].join('\n') });
  expect(await observeBrowserProcessGroup(group, 500)).toBe('leader:sleeping|parent:same|group:same|uid:same|ruid:same|live:1|zombies:0|foreignUid:0|states:sleeping:1|capped:false');
  expect(signal).not.toHaveBeenCalled();
});
