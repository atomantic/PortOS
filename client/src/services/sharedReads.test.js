import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { listMediaHolds, resumeMediaHold } from './apiMediaJobs.js';
import { getGpuQuietHours, resumeGpu } from './apiSystem.js';
import { getAssignableInstances } from './apiInstances.js';
import { getMorseProgress } from './apiMeatspace.js';

const ok = () => ({ ok: true, status: 200, json: async () => ({}) });
let pending;

beforeEach(() => {
  pending = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => pending.push(resolve))));
});
afterEach(async () => {
  pending.forEach((resolve) => resolve(ok()));
  await new Promise((resolve) => setTimeout(resolve));
  vi.unstubAllGlobals();
});

describe.each([
  ['media holds', (options) => listMediaHolds(options)],
  ['GPU quiet hours', (options) => getGpuQuietHours(options)],
  ['assignable instances', (options) => getAssignableInstances(options)],
  ['Morse progress', (options) => getMorseProgress(30, options)],
])('%s read', (_name, read) => {
  it('is shared by concurrent callers, survives one abort and refetches after settling', async () => {
    const controller = new AbortController();
    const aborted = read({ silent: true, signal: controller.signal });
    const kept = read({ silent: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].signal).toBeUndefined();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    pending[0](ok());
    await expect(kept).resolves.toEqual({});
    read({ silent: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ['holds resume', () => listMediaHolds(), () => resumeMediaHold('h1')],
  ['quiet-hours write', () => getGpuQuietHours(), () => resumeGpu()],
])('does not join a read that started before a %s', async (_name, read, write) => {
  read();
  const written = write();
  read();
  expect(fetch).toHaveBeenCalledTimes(3);
  pending[1](ok());
  await written;
  read();
  expect(fetch).toHaveBeenCalledTimes(4);
});
