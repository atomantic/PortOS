import { describe, expect, it, vi } from 'vitest';
import { matchesPrivateListener, parsePrivateListeners, verifyPrivateListener } from './privateListener.js';

const HOST = '100.64.0.50';
const PORT = 5701;
const tree = [{ pid: 10, ppid: 1 }, { pid: 11, ppid: 10 }, { pid: 12, ppid: 11 }, { pid: 20, ppid: 1 }];

describe('private listener ownership', () => {
  it('only accepts exact owned socket and refuses wildcard, wrong process, or missing process evidence', () => {
    const exact = { pid: 12, host: HOST };
    expect(matchesPrivateListener([exact], tree, 10, HOST)).toBe(true);
    expect(matchesPrivateListener([exact, { pid: 10, host: '127.0.0.1' }], tree, 10, HOST)).toBe(true);
    expect(matchesPrivateListener([{ ...exact, pid: 20 }], tree, 10, HOST)).toBe(false);
    expect(matchesPrivateListener([exact, { pid: 10, host: '*' }], tree, 10, HOST)).toBe(false);
    expect(matchesPrivateListener([exact], tree.slice(1), 10, HOST)).toBe(false);
  });

  it('parses lsof records and Windows TCP listeners', () => {
    expect(parsePrivateListeners('p10\nn127.0.0.1:5701\np12\nn100.64.0.50:5701\n', PORT, 'darwin')).toEqual([
      { pid: 10, host: '127.0.0.1' }, { pid: 12, host: HOST },
    ]);
    expect(parsePrivateListeners('  TCP    100.64.0.50:5701 0.0.0.0:0 LISTENING 12\r\n', PORT, 'win32')).toEqual([{ pid: 12, host: HOST }]);
  });

  it('fails closed when listener inspection fails', async () => {
    expect(await verifyPrivateListener({ host: HOST, port: PORT, pid: 10 }, {
      command: vi.fn(async () => { throw new Error('unavailable'); }),
      snapshot: vi.fn(async () => tree),
    })).toBe(false);
  });
});

it('detects any owned wildcard or extra private port in the runner process tree', async () => {
  const { inspectOwnedPrivateListeners } = await import('./privateListener.js');
  const mock = output => ({ platform: 'darwin', command: vi.fn(async () => ({ stdout: output })), snapshot: vi.fn(async () => tree) });
  expect(await inspectOwnedPrivateListeners({ host: HOST, port: PORT, pid: 10 }, mock('p12\nn100.64.0.50:5701\n'))).toBe('ready');
  expect(await inspectOwnedPrivateListeners({ host: HOST, port: PORT, pid: 10 }, mock('p12\nn100.64.0.50:5701\nn*:5702\n'))).toBe('unsafe');
  expect(await inspectOwnedPrivateListeners({ host: HOST, port: PORT, pid: 10 }, mock('p12\nn100.64.0.50:5702\n'))).toBe('unsafe');
  expect(await inspectOwnedPrivateListeners({ host: HOST, port: PORT, pid: 10 }, mock('p12\nn127.0.0.1:5701\n'))).toBe('pending');
});
