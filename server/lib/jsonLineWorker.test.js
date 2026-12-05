/**
 * The shared warm-worker lifecycle, for what a second instance adds.
 *
 * `services/layaMlxWorker.test.js` pins the lifecycle itself (single start,
 * ordering, timeouts, idle unload, shutdown) through the Laya instance. These
 * pin that instances are independent and that codes and log lines carry each
 * instance's own names.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.fn();
// `hostShutdown.js` reaches `fileCore.js`, which needs the rest of the wrapper.
vi.mock('./childProcess.js', async (importOriginal) => ({ ...(await importOriginal()), spawn }));

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: { write: vi.fn(), on: vi.fn() },
    stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
    stderr: { resume: vi.fn() },
    kill: vi.fn(function kill(signal) {
      this.signalCode = signal;
      this.emit('close', null, signal);
    }),
    say(value) { this.stdout.emit('data', `${JSON.stringify(value)}\n`); },
    sent() { return JSON.parse(this.stdin.write.mock.calls.at(-1)[0]); },
  });
}

const config = (overrides) => ({
  label: 'Example worker', codePrefix: 'example', idleUnloadMs: 1_000, startTimeoutMs: 500, requestTimeoutMs: 200,
  maxReplyChars: 1_000, maxQueuedRequests: 1, ...overrides,
});
const target = async () => ({ ok: true, command: '/example/python3', args: ['worker.py'], options: { env: {} } });
const settle = () => vi.advanceTimersByTimeAsync(0);

let createJsonLineWorker;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  ({ createJsonLineWorker } = await import('./jsonLineWorker.js'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('createJsonLineWorker', () => {
  it('starts nothing when a worker is created', () => {
    const worker = createJsonLineWorker(config());
    expect(spawn).not.toHaveBeenCalled();
    expect(worker.isResident()).toBe(false);
    expect(worker.isBusy()).toBe(false);
    expect(worker.stop()).toBe(false);
  });

  it('keeps two workers apart: each has its own process, queue and residency', async () => {
    const changes = { first: vi.fn(), second: vi.fn() };
    const first = createJsonLineWorker(config({ label: 'First worker', codePrefix: 'first', onResidencyChange: changes.first }));
    const second = createJsonLineWorker(config({ label: 'Second worker', codePrefix: 'second', onResidencyChange: changes.second }));
    const firstChild = fakeChild();
    spawn.mockReturnValueOnce(firstChild);
    const pending = first.request(target, { text: 'Synthetic text.' });
    await settle();
    firstChild.say({ ready: true });
    await settle();
    expect(first.isResident()).toBe(true);
    expect(second.isResident()).toBe(false);
    expect(second.isBusy()).toBe(false);
    expect(changes.first).toHaveBeenCalledOnce();
    expect(changes.second).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith('🧮 First worker ready');

    // Stopping the second leaves the first serving.
    expect(second.stop()).toBe(false);
    firstChild.say({ id: firstChild.sent().id, answer: 1 });
    await expect(pending).resolves.toEqual({ ok: true, reply: { id: firstChild.sent().id, answer: 1 } });
    expect(firstChild.kill).not.toHaveBeenCalled();

    // The first worker's queue being full does not refuse the second.
    const held = first.request(target, { text: 'one' });
    const queued = first.request(target, { text: 'two' });
    await expect(first.request(target, { text: 'three' })).resolves.toEqual({ ok: false, code: 'first-queue-full' });
    const secondChild = fakeChild();
    spawn.mockReturnValueOnce(secondChild);
    const other = second.request(target, { text: 'four' });
    await settle();
    secondChild.say({ ready: true });
    await settle();
    secondChild.say({ id: secondChild.sent().id });
    await expect(other).resolves.toMatchObject({ ok: true });
    first.stop();
    await expect(held).resolves.toEqual({ ok: false, code: 'first-scoring-failed' });
    second.stop();
    await queued;
  });

  it('names its own prefix in every failure code and its label in the idle unload', async () => {
    const worker = createJsonLineWorker(config());
    await expect(worker.request(async () => ({ ok: false, code: 'example-not-ready' }), {})).resolves.toEqual({ ok: false, code: 'example-not-ready' });
    await expect(worker.request(async () => null, {})).resolves.toEqual({ ok: false, code: 'example-start-failed' });
    const aborted = new AbortController();
    aborted.abort();
    await expect(worker.request(target, {}, { signal: aborted.signal })).resolves.toEqual({ ok: false, code: 'example-cancelled' });

    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const hung = worker.request(target, {});
    await settle();
    child.say({ ready: true });
    await settle();
    await vi.advanceTimersByTimeAsync(200);
    await expect(hung).resolves.toEqual({ ok: false, code: 'example-timeout' });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    const fresh = fakeChild();
    spawn.mockReturnValueOnce(fresh);
    const mismatched = worker.request(target, {});
    await settle();
    fresh.say({ ready: true });
    await settle();
    fresh.say({ id: 'someone-else' });
    await expect(mismatched).resolves.toEqual({ ok: false, code: 'example-response-invalid' });

    const idle = fakeChild();
    spawn.mockReturnValueOnce(idle);
    const served = worker.request(target, {});
    await settle();
    idle.say({ ready: true });
    await settle();
    idle.say({ id: idle.sent().id });
    await served;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(console.log).toHaveBeenCalledWith('💤 Example worker unloaded after idle timeout');
    expect(worker.isResident()).toBe(false);

    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    await expect(worker.request(target, {})).resolves.toMatchObject({ ok: false, code: 'example-unavailable', reason: expect.any(String) });
  });
});
