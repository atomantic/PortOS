import { afterAll, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ root: null, beforeWrite: null, providerFinish: null, providerReached: null }));
state.root = await mkdtemp(join(tmpdir(), 'loop-recording-publication-'));
const provider = { id: 'example', name: 'Example', defaultModel: 'example-model' };
vi.mock('../lib/fileUtils.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, data: state.root }, atomicWrite: async (path, data) => {
    await state.beforeWrite?.(path, data); return actual.atomicWrite(path, data);
  } };
});
vi.mock('./runner.js', () => ({ createRun: async () => ({ metadata: { id: 'example-run' }, provider }) }));
vi.mock('./provider/providers.js', () => ({ getActiveProvider: async () => provider, listSelectableProviders: async () => [provider] }));
vi.mock('./promptRunner.js', () => ({
  assertProvider() {}, resolveProviderAndModel: async () => ({ provider }),
  runPromptThroughProvider: async ({ onData }) => {
    state.providerReached(); await state.providerFinish;
    onData('example result'); return { text: 'example result', model: 'example-model' };
  },
}));
const { createLoop, triggerLoop, stopLoop, getLoop, deleteLoop, loopEvents } = await import('./loops.js');
const { acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
afterAll(async () => { await rm(state.root, { recursive: true, force: true }); });

it('allows backup during the model run, then drains the loop result through iteration metadata', async () => {
  const providerReached = deferred(); const providerFinish = deferred();
  state.providerReached = providerReached.resolve; state.providerFinish = providerFinish.promise;
  const loop = await createLoop({ prompt: 'example', interval: '1h', runImmediately: false });
  const reached = deferred(); const finish = deferred();
  const completed = new Promise(resolve => loopEvents.once('iteration:complete', resolve));
  try {
    await triggerLoop(loop.id); await providerReached.promise;
    const releaseDuringModel = await acquireBackupSnapshotCut(); releaseDuringModel();
    state.beforeWrite = async (path, data) => {
      if (path.endsWith('loops.json') && data[0]?.iterationCount === 1) { reached.resolve(); await finish.promise; }
    };
    providerFinish.resolve(); await reached.promise;
    let acquired = false;
    const cut = acquireBackupSnapshotCut().then(release => { acquired = true; return release; });
    try { await turn(); expect(acquired).toBe(false); } finally { finish.resolve(); }
    await completed;
    const release = await cut;
    try {
      expect(await readdir(state.root)).not.toContain('loops');
      const loops = JSON.parse(await readFile(join(state.root, 'loops.json'), 'utf8'));
      expect(loops[0]).toMatchObject({
        iterationCount: 1, lastExitCode: 0, history: [{
          iteration: 1, exitCode: 0, success: true, summary: 'example result', provider: 'Example',
        }],
      });
    } finally { release(); }
  } finally { state.beforeWrite = null; await stopLoop(loop.id); }
  expect(await getLoop(loop.id)).toMatchObject({
    status: 'stopped', isRunning: false, history: [{ iteration: 1, summary: 'example result' }],
  });
  await deleteLoop(loop.id);
});

it('deletes only the selected loop’s retired output files', async () => {
  const selected = await createLoop({ prompt: 'example', interval: '1h', runImmediately: false });
  const other = await createLoop({ prompt: 'other example', interval: '1h', runImmediately: false });
  const dir = join(state.root, 'loops');
  try {
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(join(dir, `${selected.id}-1.txt`), 'obsolete output'),
      writeFile(join(dir, `${selected.id}-2.txt`), 'obsolete output'),
      writeFile(join(dir, `${other.id}-1.txt`), 'other loop output'),
      writeFile(join(dir, `${selected.id}-notes.txt`), 'other file'),
    ]);

    await deleteLoop(selected.id);
    expect(await getLoop(selected.id)).toBeNull();
    expect(await getLoop(other.id)).toMatchObject({ id: other.id, isRunning: true });
    expect((await readdir(dir)).sort()).toEqual([`${other.id}-1.txt`, `${selected.id}-notes.txt`].sort());
  } finally {
    await deleteLoop(other.id);
    await deleteLoop(selected.id);
  }
});
