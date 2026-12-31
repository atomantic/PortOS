import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let connection;
let pending;

const answer = (index) => pending[index].resolve(Response.json({ version: '1' }));
const refuse = (index) => pending[index].reject(new Error('ECONNREFUSED'));

beforeEach(async () => {
  vi.resetModules();
  pending = [];
  vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve, reject) => pending.push({ resolve, reject }))));
  connection = await import('./ollamaConnection.js');
});
afterEach(() => vi.unstubAllGlobals());

describe('Ollama availability probe', () => {
  it('shares one request between concurrent callers and counts its failure once', async () => {
    const checks = [connection.checkOllamaAvailable(true), connection.checkOllamaAvailable()];
    expect(pending).toHaveLength(1);
    refuse(0);

    expect(await Promise.all(checks)).toEqual([false, false]);
    expect(connection.getAvailabilityErrors().consecutiveErrors).toBe(1);
  });

  it('does not let a probe from before a reset record its outcome', async () => {
    const before = connection.checkOllamaAvailable(true);
    connection.resetAvailabilityCache();
    const after = connection.checkOllamaAvailable(true);
    expect(pending).toHaveLength(2);
    answer(1);
    expect(await after).toBe(true);
    refuse(0);

    expect(await before).toBe(false);
    expect(await connection.checkOllamaAvailable()).toBe(true);
    expect(connection.getAvailabilityErrors().consecutiveErrors).toBe(0);
  });

  it('does not answer a wait for a state change from a request already in flight', async () => {
    const earlier = connection.checkOllamaAvailable(true);
    const waiting = connection.waitForAvailability(false, 1000);
    expect(pending).toHaveLength(2);
    refuse(1);
    answer(0);

    expect(await waiting).toBe(true);
    expect(await earlier).toBe(true);
    expect(await connection.checkOllamaAvailable()).toBe(false);
  });
});
