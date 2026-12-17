/**
 * Warm Laya-MLX worker lifecycle.
 *
 * The regressions these pin leave every score correct: a second model load for
 * two concurrent first callers, replies crossed between callers, a wedged
 * process that is never replaced, a model that stays resident forever, and a
 * worker spawned at import time.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LAYA_IDLE_UNLOAD_MS, LAYA_MAX_QUEUED_REQUESTS, LAYA_MAX_REPLY_CHARS, LAYA_REQUEST_TIMEOUT_MS, LAYA_START_TIMEOUT_MS } from '../lib/layaMlx.js';

const spawn = vi.fn();
// `hostShutdown.js` reaches `fileCore.js`, which needs the rest of the wrapper.
vi.mock('../lib/childProcess.js', async (importOriginal) => ({ ...(await importOriginal()), spawn }));

/** A spawned worker that never exits on its own. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: { write: vi.fn(), on: vi.fn() },
    stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
    stderr: { resume: vi.fn() },
    kill: vi.fn(function kill(signal) {
      this.signalCode = signal;
      this.emit('close', null, signal);
    }),
    say(value) { this.stdout.emit('data', `${typeof value === 'string' ? value : JSON.stringify(value)}\n`); },
    sent(index = -1) { return JSON.parse(this.stdin.write.mock.calls.at(index)[0]); },
    /** Reply to the request most recently written, as the Python side does. */
    answer(body = { answers: {} }) { this.say({ id: this.sent().id, ...body }); },
  });
  return child;
}

const target = vi.fn(async () => ({ ok: true, command: '/example/venv/bin/python3', args: ['run_laya_mlx.py', 'serve', '/example/model'], options: { env: { HF_HUB_OFFLINE: '1' } } }));
const payload = (premise = 'Synthetic premise.') => ({ premise, questions: [{ id: 'decision', instructions: 'Pick one.', options: ['a', 'b'] }] });

let worker;
let layaMlxEvents;
let shutdown;
const notifications = vi.fn();

/** Let the awaits between a request and its spawn or write settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** Start one request and bring its worker to ready. */
async function warm(child = fakeChild()) {
  spawn.mockReturnValueOnce(child);
  const first = worker.requestLayaWorker(target, payload());
  await settle();
  child.say({ ready: true });
  await settle();
  child.answer();
  await first;
  return child;
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  worker = await import('./layaMlxWorker.js');
  ({ layaMlxEvents } = await import('./layaMlxEvents.js'));
  shutdown = await import('../lib/hostShutdown.js');
  layaMlxEvents.on('updated', notifications);
});

afterEach(() => {
  worker.stopLayaWorker();
  layaMlxEvents.removeAllListeners();
  shutdown.resetHostShutdownFlagForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('no cold bootstrap', () => {
  it('spawns nothing on import and reports no resident model', () => {
    expect(spawn).not.toHaveBeenCalled();
    expect(worker.isLayaWorkerResident()).toBe(false);
    expect(worker.isLayaWorkerBusy()).toBe(false);
    expect(worker.stopLayaWorker()).toBe(false);
  });
});

describe('starting and serving', () => {
  it('starts one worker for two concurrent first callers and answers them in order', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const first = worker.requestLayaWorker(target, payload('first premise'));
    const second = worker.requestLayaWorker(target, payload('second premise'));
    await settle();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(target).toHaveBeenCalledTimes(1);
    // Nothing is written until the model has loaded.
    expect(child.stdin.write).not.toHaveBeenCalled();
    child.say({ ready: true });
    await settle();
    // One in flight: the second request waits for the first reply.
    expect(child.stdin.write).toHaveBeenCalledTimes(1);
    expect(child.sent()).toMatchObject({ premise: 'first premise' });
    child.answer({ answers: { decision: 'one' } });
    expect(await first).toEqual({ ok: true, reply: { id: child.sent(0).id, answers: { decision: 'one' } } });
    await settle();
    expect(child.stdin.write).toHaveBeenCalledTimes(2);
    expect(child.sent()).toMatchObject({ premise: 'second premise' });
    child.answer({ answers: { decision: 'two' } });
    expect(await second).toMatchObject({ ok: true, reply: { answers: { decision: 'two' } } });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(worker.isLayaWorkerResident()).toBe(true);
  });

  it('spawns with piped stdio and the given environment, and keeps the premise out of argv', async () => {
    const child = await warm();
    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe('/example/venv/bin/python3');
    expect(args).toEqual(['run_laya_mlx.py', 'serve', '/example/model']);
    expect(JSON.stringify(args)).not.toContain('Synthetic premise');
    expect(options).toEqual({ env: { HF_HUB_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    // stderr is drained unread: a dependency exception can quote the premise.
    expect(child.stderr.resume).toHaveBeenCalledOnce();
  });

  it('reuses a resident worker without consulting readiness again', async () => {
    const child = await warm();
    target.mockClear();
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    child.answer();
    expect(await next).toMatchObject({ ok: true });
    expect(target).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('reassembles a reply split across chunks', async () => {
    const child = await warm();
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    const line = `${JSON.stringify({ id: child.sent().id, answers: { decision: 'whole' } })}\n`;
    child.stdout.emit('data', line.slice(0, 9));
    child.stdout.emit('data', line.slice(9));
    expect(await next).toMatchObject({ ok: true, reply: { answers: { decision: 'whole' } } });
  });

  it('reports why the runtime cannot run without spawning', async () => {
    target.mockResolvedValueOnce({ ok: false, code: 'laya-not-ready' });
    expect(await worker.requestLayaWorker(target, payload())).toEqual({ ok: false, code: 'laya-not-ready' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('reports laya-start-failed when the worker dies or says something else before ready', async () => {
    const dead = fakeChild();
    spawn.mockReturnValueOnce(dead);
    const first = worker.requestLayaWorker(target, payload());
    await settle();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dead.exitCode = 1;
    dead.emit('close', 1);
    expect(await first).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(console.error).toHaveBeenCalledExactlyOnceWith('❌ JSON-line worker: Laya-MLX worker exited with code 1');

    const chatty = fakeChild();
    spawn.mockReturnValueOnce(chatty);
    const second = worker.requestLayaWorker(target, payload());
    await settle();
    chatty.say('Traceback (most recent call last)');
    expect(await second).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(chatty.kill).toHaveBeenCalledWith('SIGTERM');
    expect(worker.isLayaWorkerResident()).toBe(false);
  });

  it('kills a worker that never becomes ready', async () => {
    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const first = worker.requestLayaWorker(target, payload());
    await settle();
    await vi.advanceTimersByTimeAsync(LAYA_START_TIMEOUT_MS);
    expect(await first).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reports laya-start-failed when the process cannot be spawned at all', async () => {
    spawn.mockImplementationOnce(() => { throw new Error('spawn EINVAL /example/private/path'); });
    expect(await worker.requestLayaWorker(target, payload())).toEqual({ ok: false, code: 'laya-start-failed' });
  });
});

describe('failures while serving', () => {
  it('kills a hung request, and the next request starts a fresh worker', async () => {
    const hung = await warm();
    const stuck = worker.requestLayaWorker(target, payload('stuck'));
    const waiting = worker.requestLayaWorker(target, payload('waiting'));
    await settle();
    const fresh = fakeChild();
    spawn.mockReturnValueOnce(fresh);
    await vi.advanceTimersByTimeAsync(LAYA_REQUEST_TIMEOUT_MS);
    expect(await stuck).toEqual({ ok: false, code: 'laya-timeout' });
    expect(hung.kill).toHaveBeenCalledWith('SIGTERM');
    // The queued request is not failed with it: it gets a new worker.
    expect(spawn).toHaveBeenCalledTimes(2);
    fresh.say({ ready: true });
    await settle();
    expect(fresh.sent()).toMatchObject({ premise: 'waiting' });
    fresh.answer();
    expect(await waiting).toMatchObject({ ok: true });
  });

  it('honours a per-request timeout', async () => {
    const child = await warm();
    const quick = worker.requestLayaWorker(target, payload(), { timeoutMs: 50 });
    await settle();
    await vi.advanceTimersByTimeAsync(50);
    expect(await quick).toEqual({ ok: false, code: 'laya-timeout' });
    expect(child.kill).toHaveBeenCalled();
  });

  it('fails the request in flight when the worker dies, without logging a clean signal exit', async () => {
    const child = await warm();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    child.signalCode = 'SIGKILL';
    child.emit('close', null, 'SIGKILL');
    expect(await next).toEqual({ ok: false, code: 'laya-scoring-failed' });
    expect(console.error).not.toHaveBeenCalled();
    expect(worker.isLayaWorkerResident()).toBe(false);
  });

  it.each([
    ['a reply for a different request', child => child.say({ id: 'not-the-request', answers: {} })],
    ['a reply that is not JSON', child => child.say('Traceback: private text')],
    ['a reply that is not an object', child => child.say('[1,2]')],
  ])('treats %s as a protocol break and replaces the worker', async (_label, speak) => {
    const child = await warm();
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    speak(child);
    expect(await next).toEqual({ ok: false, code: 'laya-response-invalid' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(worker.isLayaWorkerResident()).toBe(false);
  });

  it('discards a worker that speaks unprompted or never ends its line', async () => {
    const unprompted = await warm();
    unprompted.say({ id: 'nobody-asked' });
    expect(unprompted.kill).toHaveBeenCalledWith('SIGTERM');

    const endless = await warm();
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    endless.stdout.emit('data', 'x'.repeat(LAYA_MAX_REPLY_CHARS + 1));
    expect(await next).toEqual({ ok: false, code: 'laya-scoring-failed' });
    expect(endless.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('cancellation', () => {
  it('refuses an already-aborted request and removes a queued one without sending it', async () => {
    const child = await warm();
    expect(await worker.requestLayaWorker(target, payload(), { signal: AbortSignal.abort() })).toEqual({ ok: false, code: 'laya-cancelled' });
    const controller = new AbortController();
    const inFlight = worker.requestLayaWorker(target, payload('in flight'));
    const queued = worker.requestLayaWorker(target, payload('queued'), { signal: controller.signal });
    await settle();
    controller.abort();
    expect(await queued).toEqual({ ok: false, code: 'laya-cancelled' });
    child.answer();
    await inFlight;
    await settle();
    expect(child.stdin.write.mock.calls.map(([line]) => JSON.parse(line).premise)).not.toContain('queued');
    expect(worker.isLayaWorkerBusy()).toBe(false);
  });

  it('resolves an aborted in-flight caller at once, keeps the worker, and discards the late reply', async () => {
    const child = await warm();
    const controller = new AbortController();
    const abandoned = worker.requestLayaWorker(target, payload('abandoned'), { signal: controller.signal });
    const next = worker.requestLayaWorker(target, payload('next'));
    await settle();
    controller.abort();
    expect(await abandoned).toEqual({ ok: false, code: 'laya-cancelled' });
    expect(child.kill).not.toHaveBeenCalled();
    // The next request still waits for the abandoned reply, so replies cannot cross.
    expect(child.sent()).toMatchObject({ premise: 'abandoned' });
    child.answer({ answers: { decision: 'late' } });
    await settle();
    expect(child.sent()).toMatchObject({ premise: 'next' });
    child.answer({ answers: { decision: 'mine' } });
    expect(await next).toMatchObject({ ok: true, reply: { answers: { decision: 'mine' } } });
  });
});

describe('unloading', () => {
  it('reaps the worker after the idle window, and only after it', async () => {
    const child = await warm();
    await vi.advanceTimersByTimeAsync(LAYA_IDLE_UNLOAD_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(worker.isLayaWorkerResident()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(worker.isLayaWorkerResident()).toBe(false);
    expect(console.log).toHaveBeenCalledWith('💤 Laya-MLX worker unloaded after idle timeout');
  });

  it('restarts the idle window on each request', async () => {
    const child = await warm();
    await vi.advanceTimersByTimeAsync(LAYA_IDLE_UNLOAD_MS - 1);
    const next = worker.requestLayaWorker(target, payload());
    await settle();
    child.answer();
    await next;
    await vi.advanceTimersByTimeAsync(LAYA_IDLE_UNLOAD_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('unloads on request, reports the residency change once, and starts fresh afterwards', async () => {
    const child = await warm();
    notifications.mockClear();
    expect(worker.stopLayaWorker()).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(worker.isLayaWorkerResident()).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(worker.stopLayaWorker()).toBe(false);
    await warm();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('stops a worker that is still loading, and fails the request that was waiting for it', async () => {
    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const first = worker.requestLayaWorker(target, payload());
    await settle();
    expect(worker.stopLayaWorker()).toBe(true);
    expect(await first).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('does not spawn when a stop lands while readiness is still being checked', async () => {
    const pending = Promise.withResolvers();
    target.mockReturnValueOnce(pending.promise);
    const first = worker.requestLayaWorker(target, payload());
    await settle();
    worker.stopLayaWorker();
    pending.resolve({ ok: true, command: '/example/python3', args: [], options: {} });
    expect(await first).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('host boundaries', () => {
  it('starts nothing once host shutdown begins, for pending or new requests', async () => {
    const pending = Promise.withResolvers();
    target.mockReturnValueOnce(pending.promise);
    const first = worker.requestLayaWorker(target, payload());
    await settle();
    shutdown.markHostShuttingDown();
    pending.resolve({ ok: true, command: '/example/python3', args: [], options: {} });
    expect(await first).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(await worker.requestLayaWorker(target, payload())).toEqual({ ok: false, code: 'laya-start-failed' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses on an isolated server without consulting readiness', async () => {
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    expect(await worker.requestLayaWorker(target, payload())).toMatchObject({ ok: false, code: 'laya-unavailable', reason: expect.stringContaining('isolated server') });
    expect(worker.stopLayaWorker()).toBe(false);
    expect(target).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses work beyond the queue bound instead of holding it', async () => {
    const child = fakeChild();
    spawn.mockReturnValue(child);
    const held = [worker.requestLayaWorker(target, payload('in flight'))];
    for (let index = 0; index < LAYA_MAX_QUEUED_REQUESTS; index += 1) held.push(worker.requestLayaWorker(target, payload()));
    expect(await worker.requestLayaWorker(target, payload())).toEqual({ ok: false, code: 'laya-queue-full' });
    expect(worker.isLayaWorkerBusy()).toBe(true);
    // Drain so nothing outlives the test.
    await settle();
    child.say({ ready: true });
    for (let index = 0; index < held.length; index += 1) {
      await settle();
      child.answer();
    }
    await Promise.all(held);
  });
});
