import { afterAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), {
  dataRoot: () => join(lazyTempDataRoot('observed-app-ops-'), 'data'),
}));

import { __resetAppOperations, claimAppOperation, claimRepoOperation, endAppOperation, endRepoOperation, listActiveAppOperations, runAppOperation } from './appOperations.js';
import { maintenance } from '../lib/maintenanceAdmission.js';

afterAll(cleanupTempDataRoots);

describe('observed app work', () => {
  it('distinguishes an execution promise from a retained claim or finished handoff', async () => {
    const io = { except: () => ({ emit: vi.fn() }) };
    const { operation } = claimAppOperation(io, { id: 'example', name: 'Example', repoPath: '/example/app' }, 'update');
    expect(listActiveAppOperations()).toHaveLength(1);
    expect(listActiveAppOperations({ onlyRunning: true })).toEqual([]);
    let finish;
    const work = runAppOperation(operation, () => new Promise(resolve => { finish = resolve; }));
    try {
      expect(listActiveAppOperations({ onlyRunning: true })).toHaveLength(1);
      finish(); await work;
      expect(listActiveAppOperations({ onlyRunning: true })).toEqual([]);
      expect(listActiveAppOperations()).toHaveLength(1);
    } finally { finish?.(); await work; endAppOperation(io, 'example'); }
    await vi.waitFor(() => expect(maintenance.operations()).toEqual([]));
  });

  it('keeps repo-only reservations out of listActiveAppOperations and clears them on reset', () => {
    const first = claimRepoOperation('/example/repo-only', 'standardize');
    expect(first.ok).toBe(true);
    expect(listActiveAppOperations()).toEqual([]);
    expect(claimRepoOperation('/example/repo-only/', 'standardize').ok).toBe(false);

    // Wrong expected token does not evict the live reservation.
    endRepoOperation(first.resource, { repoOnly: true });
    expect(claimRepoOperation('/example/repo-only', 'standardize').ok).toBe(false);

    __resetAppOperations();
    const afterReset = claimRepoOperation('/example/repo-only', 'standardize');
    expect(afterReset.ok).toBe(true);
    endRepoOperation(afterReset.resource, afterReset.operation);
    expect(claimRepoOperation('/example/repo-only', 'standardize').ok).toBe(true);
    __resetAppOperations();
  });
});
