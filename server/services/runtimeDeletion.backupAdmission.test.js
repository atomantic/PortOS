import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile, utimes, access } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
const { tempRoot, makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'runtime-deletion-' });
const seam = vi.hoisted(() => ({ beforeRemove: null, beforeWrite: null }));
vi.mock('../lib/fileUtils.js', async original => {
  const actual = await original();
  return {
    ...makeProxy(actual),
    atomicWrite: async (...args) => { await seam.beforeWrite?.(args[0]); return actual.atomicWrite(...args); },
    rmGuarded: async (...args) => { await seam.beforeRemove?.(args[0]); return actual.rmGuarded(...args); },
  };
});
vi.mock('./apps.js', () => ({ getAppById: async () => null }));
vi.mock('./provider/providerStatus.js', () => ({ initProviderStatus: async () => {} }));
vi.mock('./cos/cosRunnerClient.js', () => ({ isRunnerAvailable: async () => false, isRunnerReachable: async () => false,
  initCosRunnerConnection() {}, onCosRunnerEvent() {} }));
vi.mock('./agent/agentManagement.js', () => ({ cleanupOrphanedAgents: async () => {} }));
vi.mock('./agent/agentOrchestrator.js', () => ({ spawnAgentForTask: async () => {} }));
vi.mock('./agent/agentLifecycle.js', () => ({ handleAgentCompletion: async () => {} }));
vi.mock('./agent/agentRunTracking.js', () => ({ completeAgentRun: async () => {} }));
const { createFeatureAgent, deleteFeatureAgent } = await import('./featureAgents.js');
const { initSpawner } = await import('./subAgentSpawner.js');
const { acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
const { PATHS } = await import('../lib/fileUtils.js');
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
afterAll(cleanup);

it('drains feature-agent row removal write without blocking backup cuts on directory cleanup', async () => {
  const agent = await createFeatureAgent({ name: 'Example', appId: 'example' });
  const faFile = join(tempRoot, 'cos', 'feature-agents.json');
  const dir = join(tempRoot, 'cos', 'feature-agents', agent.id); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'recording.txt'), 'example recording');

  const writeReached = deferred(); const finishWrite = deferred();
  const rmReached = deferred(); const finishRm = deferred();
  seam.beforeWrite = async path => { if (path === faFile) { writeReached.resolve(); await finishWrite.promise; } };
  seam.beforeRemove = async path => { if (path === dir) { rmReached.resolve(); await finishRm.promise; } };

  const deletion = deleteFeatureAgent(agent.id);
  await writeReached.promise;

  // Backup cut drains the active feature-agents.json write lease.
  let acquiredDuringWrite = false;
  const cut = acquireBackupSnapshotCut().then(release => { acquiredDuringWrite = true; return release; });
  try {
    await turn();
    expect(acquiredDuringWrite).toBe(false);
  } finally {
    finishWrite.resolve();
  }

  // Once the store write finishes, the backup cut proceeds even while rmGuarded is still blocked.
  await rmReached.promise;
  const release = await cut;
  try {
    expect(JSON.parse(await readFile(faFile, 'utf8')).agents).toEqual([]);
  } finally {
    release();
    finishRm.resolve();
    seam.beforeWrite = null;
    seam.beforeRemove = null;
  }

  await deletion;
  await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('defers startup recording pruning until the active backup cut finishes', async () => {
  const dir = join(PATHS.runs, 'old-run'); await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'metadata.json'), JSON.stringify({ id: 'old-run', outputSize: 7 }));
  await writeFile(join(dir, 'output.txt'), 'example');
  const old = new Date(Date.now() - 40 * 24 * 3600000); await utimes(dir, old, old);
  const release = await acquireBackupSnapshotCut();
  let settled = false;
  const init = initSpawner().then(() => { settled = true; });
  try {
    await turn(); await turn();
    expect(settled).toBe(false);
    expect(await readFile(join(dir, 'output.txt'), 'utf8')).toBe('example');
  } finally { release(); }
  await init;
  await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});
