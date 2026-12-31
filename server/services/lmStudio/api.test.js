import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let api;
let pending;

const answer = (index) => pending[index].resolve(Response.json({ data: [] }));
const refuse = (index) => pending[index].reject(new Error('ECONNREFUSED'));

beforeEach(async () => {
  vi.resetModules();
  pending = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve, reject) => pending.push({ resolve, reject }))));
  api = await import('./api.js');
});
afterEach(() => vi.unstubAllGlobals());

describe('LM Studio availability probe', () => {
  it('shares one request between concurrent callers and counts its failure once', async () => {
    const checks = [api.checkLMStudioAvailable(true), api.checkLMStudioAvailable()];
    expect(pending).toHaveLength(1);
    refuse(0);

    expect(await Promise.all(checks)).toEqual([false, false]);
    expect((await api.getStatus()).consecutiveErrors).toBe(1);
  });

  it('does not let a probe from before a cache reset record its outcome', async () => {
    const before = api.checkLMStudioAvailable(true);
    api.resetCache();
    const after = api.checkLMStudioAvailable(true);
    expect(pending).toHaveLength(2);
    refuse(1);
    expect(await after).toBe(false);
    answer(0);

    expect(await before).toBe(true);
    expect(await api.checkLMStudioAvailable()).toBe(false);
  });
});
