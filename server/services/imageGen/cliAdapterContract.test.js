// The lifecycle the Codex, Grok and agy image adapters share lives in
// cliJobRunner.js, so it is asserted once here over every adapter rather than
// once per adapter suite. Each row supplies only how to start a job, where its
// scratch dir lives and which spawn argument can be made to throw. The adapters'
// own prompt, argument, harvest and catalog cases stay in their suites.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter, once } from 'node:events';
import { ChildProcess } from '../../lib/childProcess.js';
import { firstSseFrame, flush, makeFakeChild, scratchEntries, sseClient } from './cliAdapter.test.fixture.js';

const admissionFault = vi.hoisted(() => ({ error: null }));
vi.mock('../../lib/backupSnapshotBoundary.js', async original => {
  const actual = await original();
  return { ...actual, withBackupAssetPublication: (...args) => {
    if (admissionFault.error) return Promise.reject(admissionFault.error);
    return actual.withBackupAssetPublication(...args);
  } };
});

const realOs = await vi.importActual('node:os');
const TEST_ROOT = join(realOs.tmpdir(), `portos-cli-contract-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_ROOT, 'data-images');
const FAKE_DATA_DIR = join(TEST_ROOT, 'data');
const FAKE_TMP_DIR = join(TEST_ROOT, 'tmp');
const dirs = vi.hoisted(() => ({ tmp: '' }));
dirs.tmp = FAKE_TMP_DIR;
// Rooting os.tmpdir() (scratch dirs) and homedir (~/.codex) under the test root
// keeps every adapter's scratch observable without racing sibling suites.
vi.mock('node:os', async () => {
  const actual = await vi.importActual('node:os');
  return { ...actual, tmpdir: () => dirs.tmp, homedir: () => dirs.tmp };
});

const spawnCalls = [];
vi.mock('../../lib/childProcess.js', async importOriginal => {
  const actual = await importOriginal();
  const { makeFakeChild: fakeChild } = await import('./cliAdapter.test.fixture.js');
  return {
    ...actual,
    spawn: vi.fn((bin, args, options) => {
      const child = fakeChild(actual.ChildProcess);
      spawnCalls.push({ bin, args, cwd: options?.cwd, child });
      return child;
    }),
  };
});

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  actual.PATHS.images = FAKE_IMAGES_DIR;
  actual.PATHS.data = FAKE_DATA_DIR;
  return {
    ...actual,
    ensureDir: vi.fn(async dir => mkdir(dir, { recursive: true })),
    rmGuarded: vi.fn(actual.rmGuarded),
  };
});
// A test-rooted maintenance journal, so cleanup-failure ownership is observable.
const fixture = vi.hoisted(() => ({ admission: null }));
vi.mock('../../lib/maintenanceAdmission.js', async importOriginal => ({
  ...await importOriginal(),
  maintenance: new Proxy({}, { get: (_target, property) => fixture.admission[property] }),
}));

vi.mock('../grokMediaUsage.js', () => ({ recordGrokImageUsage: vi.fn(async () => {}) }));
vi.mock('../agyMediaUsage.js', () => ({ recordAgyImageUsage: vi.fn(async () => {}) }));
// No local CLI probes: the tool catalog and model catalog are fixed.
const catalogProbe = vi.hoisted(() => ({ detect: vi.fn() }));
vi.mock('../../lib/bufferedSpawn.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    bufferedSpawn: vi.fn(async (bin, args, options) => args.includes('inspect') ? ({
      success: true, stderr: '',
      stdout: JSON.stringify({ cwd: options.cwd, projectRoot: null, hooks: [], mcpServers: [], plugins: [], lspServers: [] }),
    }) : actual.bufferedSpawn(bin, args, options)),
  };
});
vi.mock('./grokCatalog.js', async importOriginal => ({ ...await importOriginal(), detectGrokCatalog: catalogProbe.detect }));
vi.mock('../provider/providers.js', () => ({
  getProviderById: async id => (id === 'antigravity-cli' ? { id, models: [] } : null),
}));
const { GROK_CATALOGS } = await import('./grokCatalog.js');

const codex = await import('./codex.js');
const grok = await import('./grok.js');
const agy = await import('./agy.js');
const { imageGenEvents } = await import('../imageGenEvents.js');
const { spawn } = await import('../../lib/childProcess.js');
const { spawn: realSpawn } = await vi.importActual('../../lib/childProcess.js');
const { SSE_CLEANUP_DELAY_MS } = await import('../../lib/sseUtils.js');
const { createMaintenanceAdmission } = await import('../../lib/maintenanceAdmission.js');
const { rmGuarded } = await import('../../lib/fileUtils.js');
const realFiles = await vi.importActual('../../lib/fileUtils.js');

const ADAPTERS = [
  { name: 'codex', adapter: codex, scratchPrefix: 'portos-codex-image-', binParam: 'codexPath', nullByteReason: /without null bytes/ },
  { name: 'grok', adapter: grok, scratchPrefix: 'portos-grok-', binParam: 'grokPath', nullByteReason: /Failed to spawn/ },
  { name: 'agy', adapter: agy, scratchPrefix: 'portos-agy-', binParam: 'agyPath', nullByteReason: /Failed to spawn/ },
];

// Settles when the adapter has removed its scratch dir. Waiting for the removal itself, not for a
// polling limit, keeps these cases independent of how slow the disk is.
let scratchRemoved;

beforeEach(async () => {
  spawnCalls.length = 0;
  catalogProbe.detect.mockReset().mockResolvedValue(GROK_CATALOGS.unified);
  imageGenEvents.removeAllListeners();
  for (const { adapter } of ADAPTERS) adapter._internals.setHarvestTimeoutForTests(10);
  vi.stubEnv('CODEX_HOME', join(FAKE_TMP_DIR, '.codex'));
  vi.stubEnv('GROK_HOME', FAKE_TMP_DIR);
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
  await mkdir(FAKE_DATA_DIR, { recursive: true });
  await mkdir(FAKE_TMP_DIR, { recursive: true });
  fixture.admission = createMaintenanceAdmission(FAKE_DATA_DIR);
  const removal = Promise.withResolvers();
  scratchRemoved = removal.promise;
  rmGuarded.mockReset().mockImplementation(async (...args) => {
    await realFiles.rmGuarded(...args);
    removal.resolve();
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const { adapter } of ADAPTERS) adapter._internals.setHarvestTimeoutForTests();
  await rm(TEST_ROOT, { recursive: true, force: true }).catch(() => {});
});

describe.each(ADAPTERS)('$name CLI image adapter — shared job lifecycle', ({ name, adapter, scratchPrefix, binParam, nullByteReason }) => {
  const scratch = () => scratchEntries(FAKE_TMP_DIR, scratchPrefix);
  const promptFileIn = (args = []) => {
    const flag = args.indexOf('--prompt-file');
    const path = flag === -1 ? null : args[flag + 1];
    return path && path !== '/dev/stdin' ? path : null;
  };

  it('refuses unowned reviewed snapshot metadata before spawning', async () => {
    await mkdir(FAKE_IMAGES_DIR, { recursive: true });
    await writeFile(join(FAKE_IMAGES_DIR, 'reviewed.png'), 'synthetic image');
    await expect(adapter.generateImage({ prompt: 'edit', referenceImagePaths: ['reviewed.png'], reviewedReferenceSnapshot: { jobId: 'unowned' } }))
      .rejects.toMatchObject({ code: 'REVIEWED_REFERENCE_CHANGED' });
    expect(spawnCalls).toHaveLength(0);
  });

  it('cancels during preparation before starting a render', async () => {
    const failed = once(imageGenEvents, 'failed');
    const completed = vi.fn();
    imageGenEvents.on('completed', completed);
    const jobId = `preamble-cancel-imageGen-${name}`;
    const pending = adapter.generateImage({ prompt: 'a quiet gate', jobId });
    expect(adapter.cancel(jobId)).toBe('pending');
    await pending;
    expect(await failed).toEqual([expect.objectContaining({ generationId: jobId, error: 'Canceled' })]);
    expect(completed).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(0);
    expect(adapter.cancel(jobId)).toBe(false);
  });

  it('settles admission rejection from the actual close event and clears the active slot', async () => {
    const job = await adapter.generateImage({ prompt: 'admission failure' });
    const child = spawnCalls[0].child;
    const failed = new Promise(resolve => imageGenEvents.once('failed', resolve));
    admissionFault.error = new Error('injected publication admission refusal');
    try {
      child.emit('close', 0, null);
      expect((await failed).error).toContain('injected publication admission refusal');
      expect(adapter.getActiveJob()).toBeNull();
      const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn(), end: vi.fn() });
      expect(adapter.attachSseClient(job.jobId, response)).toBe(true);
      expect(response.write.mock.calls[0][0]).toContain('injected publication admission refusal');
      await scratchRemoved;
      expect(existsSync(spawnCalls[0].cwd)).toBe(false);
      response.emit('close');
    } finally { admissionFault.error = null; }
  });

  describe('launch refusal settlement (#10749)', () => {
    it.each([
      // Node validates argv synchronously and throws before any child exists.
      ['a real Node argument refusal', { [binParam]: `${name}\0probe` }, (seen) => spawn.mockImplementationOnce((bin, args, options) => {
        seen.args = args;
        return realSpawn(bin, args, options);
      }), nullByteReason],
      ['a synthetic launch refusal', {}, (seen) => spawn.mockImplementationOnce((bin, args) => {
        seen.args = args;
        throw new Error('synthetic launch refusal');
      }), /synthetic launch refusal/],
    ])('settles %s once and removes its scratch dir and prompt file', async (_label, params, arrange, reason) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const failed = vi.fn();
      imageGenEvents.on('failed', failed);
      const seen = {};
      arrange(seen);
      const job = await adapter.generateImage({ prompt: 'synthetic', ...params });
      await scratchRemoved;
      expect(scratch()).toEqual([]);

      expect(spawnCalls).toHaveLength(0);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0]).toMatchObject({ mode: name, generationId: job.jobId, error: expect.stringMatching(reason) });
      // The staged Grok prompt must not outlive the refusal.
      const promptFile = promptFileIn(seen.args);
      if (promptFile) expect(existsSync(promptFile)).toBe(false);
      expect(adapter.getActiveJob()).toBeNull();
      expect(adapter.cancel(job.jobId)).toBe(false);
      const client = sseClient();
      expect(adapter.attachSseClient(job.jobId, client)).toBe(true);
      expect(firstSseFrame(client)).toMatchObject({ type: 'error', error: expect.stringMatching(reason) });
      client.emit('close');

      vi.advanceTimersByTime(SSE_CLEANUP_DELAY_MS);
      expect(adapter.attachSseClient(job.jobId, sseClient())).toBe(false);
    });

    it('retains an unsettled maintenance blocker when the refused launch cannot remove its scratch dir', async () => {
      const jobId = `${name}-launch-refusal-cleanup`;
      rmGuarded.mockRejectedValueOnce(Object.assign(new Error('Cleanup denied'), { code: 'EACCES' }));
      // Reported once the render is marked, which writes the maintenance journal first.
      const cleanupReported = Promise.withResolvers();
      const errorLog = vi.spyOn(console, 'error').mockImplementation((line) => {
        if (line.includes('scratch cleanup failed: Cleanup denied')) cleanupReported.resolve();
      });
      spawn.mockImplementationOnce(() => { throw new Error('synthetic launch refusal'); });
      const failed = vi.fn();
      imageGenEvents.on('failed', failed);
      const permit = fixture.admission.admit('image', jobId);
      await permit.run(() => adapter.generateImage({ jobId, prompt: 'synthetic' }));
      fixture.admission.begin({ reason: 'Drain renderer', owner: 'Operator' });
      await cleanupReported.promise;
      errorLog.mockRestore();
      await permit.finish();
      expect(failed).toHaveBeenCalledTimes(1);
      expect(fixture.admission.status()).toMatchObject({
        state: 'draining', blockers: expect.arrayContaining([expect.objectContaining({ resource: jobId, unsettled: true })]),
      });
    });

    it('terminates a live child whose setup fails and releases resources only after it physically closes', async () => {
      spawn.mockImplementationOnce((bin, args, options) => {
        const child = makeFakeChild(ChildProcess);
        child.stdout.on = () => { throw new Error('synthetic stream setup failure'); };
        spawnCalls.push({ bin, args, cwd: options?.cwd, child });
        return child;
      });
      const failed = vi.fn();
      imageGenEvents.on('failed', failed);
      const job = await adapter.generateImage({ prompt: 'synthetic' });
      const { child, cwd } = spawnCalls[0];
      child.pid = 4242;

      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      // A live-child error is not exit; the close that follows settles exactly once.
      child.emit('error', new Error('signal delivery failed'));
      await flush();
      expect(failed).not.toHaveBeenCalled();
      expect(existsSync(cwd)).toBe(true);
      expect(adapter.getActiveJob()).toMatchObject({ generationId: job.jobId });

      child.exitCode = 0;
      child.emit('close', 0, null);
      child.emit('close', 0, null);
      await scratchRemoved;
      expect(existsSync(cwd)).toBe(false);
      await flush();
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0].error).toMatch(/launch setup failed: synthetic stream setup failure/);
      expect(adapter.getActiveJob()).toBeNull();
      expect(adapter.cancel(job.jobId)).toBe(false);
    });
  });
});
