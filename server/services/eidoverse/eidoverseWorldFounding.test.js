import { describe, expect, it, vi } from 'vitest';
import { foundManagedWorld } from './eidoverseWorldFounding.js';

const app = { repoPath: '/fixture/worlds', startCommands: ['/fixture/bun --preload p.js server/server.ts'] };
const target = { app, world: 'fixture-yard', account: 'agent:token:portos-resident/0123456789abcdef0123456789abcdef' };

const harness = (overrides = {}) => {
  const order = [];
  const deps = {
    stop: vi.fn(async () => { order.push('stop'); return true; }),
    found: vi.fn(async () => { order.push('found'); }),
    restart: vi.fn(async () => { order.push('restart'); return { success: true }; }),
    waitReady: vi.fn(async () => { order.push('ready'); }),
    ...overrides,
  };
  return { order, deps };
};

describe('foundManagedWorld', () => {
  it('stops the runtime, founds the world for the resident, then restarts and waits for it', async () => {
    const { order, deps } = harness();
    await foundManagedWorld(target, deps);
    expect(order).toEqual(['stop', 'found', 'restart', 'ready']);
    expect(deps.found).toHaveBeenCalledWith(app, 'fixture-yard', target.account);
  });

  it('restarts the runtime and reports the failure when founding fails', async () => {
    const { order, deps } = harness({ found: vi.fn(async () => { throw new Error('already holds a world'); }) });
    await expect(foundManagedWorld(target, deps)).rejects.toThrow('already holds a world');
    expect(order).toEqual(['stop', 'restart', 'ready']);
  });

  it('never runs the CLI against a runtime it could not stop', async () => {
    const { deps } = harness({ stop: vi.fn(async () => false) });
    await expect(foundManagedWorld(target, deps)).rejects.toThrow('could not stop');
    expect(deps.found).not.toHaveBeenCalled();
    expect(deps.restart).toHaveBeenCalledWith(app);
  });

  it('reports a runtime that does not restart', async () => {
    const { deps } = harness({ restart: vi.fn(async () => ({ success: false })) });
    await expect(foundManagedWorld(target, deps)).rejects.toThrow('could not restart');
    expect(deps.waitReady).not.toHaveBeenCalled();
  });
});
