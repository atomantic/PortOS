import { usageBackfillEvents } from './usageBackfillEvents.js';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';

vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn(),
  PATHS: { runs: '/example/runs' },
  readJSONFile: vi.fn().mockResolvedValue(null)
}));

vi.mock('./usage.js', () => ({
  applyHistoricalUsageCorrections: vi.fn().mockResolvedValue({
    corrected: 1,
    correctedRunIds: ['run-example-1']
  }),
  getReconciledUsageRunIds: vi.fn().mockReturnValue(['run-live']),
  getSiblingReconciledUsageRunIds: vi.fn().mockReturnValue(['run-siblings-done'])
}));

vi.mock('../provider/providers.js', () => ({
  listProviders: vi.fn().mockResolvedValue([
    { id: 'grok-cli', type: 'cli', command: 'grok', enabled: true, defaultModel: 'example-grok-model' }
  ])
}));

vi.mock('../grokUsageBackfill.js', () => ({
  applyGrokUsageRepair: vi.fn(async () => ({
    added: 0, turns: 0, images: 0, videos: 0, backedUp: false, note: null, backupDir: null,
  })),
}));

vi.mock('../agyUsageBackfill.js', () => ({
  applyAgyUsageRepair: vi.fn(async () => ({
    added: 0, images: 0, backedUp: false, note: null, backupDir: null,
  })),
}));

vi.mock('../codexSpeedRepair.js', () => ({
  applyCodexSpeedRepair: vi.fn(async () => ({
    added: 0, sessions: 0, backedUp: false, note: null, backupDir: '/tmp/codex-speed-backup',
  })),
}));

const {
  __resetHistoricalUsageBackfillForTests,
  getHistoricalUsageBackfillStatus,
  startHistoricalUsageBackfill,
  stopHistoricalUsageBackfill
} = await import('./usageBackfill.js');
const { applyGrokUsageRepair } = await import('../grokUsageBackfill.js');
const { applyAgyUsageRepair } = await import('../agyUsageBackfill.js');
const { applyCodexSpeedRepair } = await import('../codexSpeedRepair.js');
const { listProviders } = await import('../provider/providers.js');

class FakeWorker extends EventEmitter {
  static instances = [];

  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    FakeWorker.instances.push(this);
  }

  unref() {}
  terminate() { this.emit('exit', 1); return Promise.resolve(1); }
}

beforeEach(() => {
  usageBackfillEvents.removeAllListeners();
  FakeWorker.instances = [];
  __resetHistoricalUsageBackfillForTests();
  resetHostShutdownFlagForTests();
  applyGrokUsageRepair.mockReset();
  applyGrokUsageRepair.mockResolvedValue({
    added: 0, turns: 0, images: 0, videos: 0, backedUp: false, note: null, backupDir: null,
  });
  applyCodexSpeedRepair.mockReset();
  applyCodexSpeedRepair.mockResolvedValue({
    added: 0, sessions: 0, backedUp: false, note: null, backupDir: '/tmp/codex-speed-backup',
  });
});

describe('historical usage backfill job', () => {
  it('runs scanning off-thread and exposes progress through status', async () => {
    const updates = [];
    usageBackfillEvents.on('updated', () => updates.push(getHistoricalUsageBackfillStatus()));
    const started = await startHistoricalUsageBackfill({
      runsDir: '/example/runs',
      home: '/example/home',
      WorkerClass: FakeWorker
    });
    expect(started.status).toBe('running');
    expect(updates).toHaveLength(1);
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(worker.options.workerData).toMatchObject({
      runsDir: '/example/runs',
      home: '/example/home',
      reconciledRunIds: ['run-live'],
      // The sibling pass has its own marker so it can run on a run whose own
      // transcript was reconciled long ago (#5831).
      siblingReconciledRunIds: ['run-siblings-done']
    });
    // The provider list is resolved on THIS thread: the worker never has an
    // initialized toolkit, so a worker-side lookup would find no provider to
    // attribute a nested session to.
    expect(worker.options.workerData.providers).toHaveLength(1);

    worker.emit('message', { type: 'progress', progress: { processed: 2, total: 5, found: 1 } });
    await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({
      status: 'running',
      processed: 2,
      total: 5,
      found: 1
    }));

    expect(updates.at(-1)).toMatchObject({ status: 'running', processed: 2 });
    const { applyHistoricalUsageCorrections } = await import('./usage.js');
    let finishWrite;
    applyHistoricalUsageCorrections.mockImplementationOnce(() => new Promise(resolve => { finishWrite = resolve; }));
    worker.emit('message', {
      type: 'complete',
      result: {
        processed: 5,
        total: 5,
        corrections: [{ runId: 'run-example-1', metadataPath: '/example/metadata.json' }]
      }
    });
    const terminate = vi.spyOn(worker, 'terminate');
    worker.emit('exit', 0);
    await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
    expect(updates.at(-1).status).toBe('running');
    const stopped = vi.fn();
    const stopping = stopHistoricalUsageBackfill().then(stopped);
    await new Promise(resolve => setImmediate(resolve));
    expect(terminate).not.toHaveBeenCalled();
    expect(stopped).not.toHaveBeenCalled();
    finishWrite({ corrected: 1, correctedRunIds: ['run-example-1'] });
    await stopping;
    expect(getHistoricalUsageBackfillStatus()).toMatchObject({
      status: 'complete',
      corrected: 1,
      processed: 5,
      total: 5
    });
    expect(updates.at(-1)).toMatchObject({ status: 'complete', corrected: 1 });
  });
});

it('notifies clients when the worker fails', async () => {
  const updated = vi.fn();
  usageBackfillEvents.on('updated', updated);
  await startHistoricalUsageBackfill({ WorkerClass: FakeWorker, providers: [] });
  updated.mockClear();
  FakeWorker.instances[0].emit('error', new Error('Example worker failure'));
  FakeWorker.instances[0].emit('exit', 1);
  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({
    status: 'error',
    error: 'Example worker failure',
    grok: { added: 0 },
  }));
  expect(updated).toHaveBeenCalledWith({});
  expect(applyGrokUsageRepair).toHaveBeenCalledTimes(1);
  expect(applyCodexSpeedRepair).toHaveBeenCalledTimes(1);
  expect(applyAgyUsageRepair).toHaveBeenCalledTimes(1);
});

it.each([1, 0])('reports exit code %i when the worker leaves without a result and allows a retry', async (code) => {
  const updates = vi.fn();
  usageBackfillEvents.on('updated', updates);
  const options = { WorkerClass: FakeWorker, providers: [] };
  const first = await startHistoricalUsageBackfill(options);
  FakeWorker.instances[0].emit('exit', code);

  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({
    status: 'error',
    error: expect.stringContaining(`code ${code}`),
    completedAt: expect.any(String),
    grok: { added: 0 },
    codex: { added: 0 },
    agy: { added: 0 },
  }));
  expect(updates).toHaveBeenCalledTimes(2);
  expect(applyGrokUsageRepair).toHaveBeenCalledTimes(1);
  expect(applyCodexSpeedRepair).toHaveBeenCalledTimes(1);
  expect(applyAgyUsageRepair).toHaveBeenCalledTimes(1);

  const second = await startHistoricalUsageBackfill(options);
  expect(second.status).toBe('running');
  expect(second.id).not.toBe(first.id);
  expect(FakeWorker.instances).toHaveLength(2);
});

it('terminates the active worker during shutdown without starting ledger repairs', async () => {
  const options = { WorkerClass: FakeWorker, providers: [] };
  await startHistoricalUsageBackfill(options);
  const terminate = vi.spyOn(FakeWorker.instances[0], 'terminate');
  markHostShuttingDown();
  await stopHistoricalUsageBackfill();
  await stopHistoricalUsageBackfill();
  expect(terminate).toHaveBeenCalledOnce();
  expect(await startHistoricalUsageBackfill(options)).toMatchObject({
    status: 'error',
    error: expect.stringContaining('server shutdown'),
    completedAt: expect.any(String),
  });
  expect(FakeWorker.instances).toHaveLength(1);
  expect(applyGrokUsageRepair).not.toHaveBeenCalled();
  expect(applyCodexSpeedRepair).not.toHaveBeenCalled();
  expect(applyAgyUsageRepair).not.toHaveBeenCalled();
});

it('does not spawn a worker for a request still in preflight when shutdown starts', async () => {
  let finishProviderLookup;
  listProviders.mockImplementationOnce(() => new Promise(resolve => { finishProviderLookup = resolve; }));
  const starting = startHistoricalUsageBackfill({ WorkerClass: FakeWorker });
  markHostShuttingDown();
  await stopHistoricalUsageBackfill();
  finishProviderLookup([]);
  expect(await starting).toMatchObject({
    status: 'error',
    error: expect.stringContaining('server shutdown'),
  });
  expect(FakeWorker.instances).toHaveLength(0);
});

it('recovers when the worker constructor throws', async () => {
  const BrokenWorker = function () { throw new Error('synthetic worker startup failure'); };
  const failed = await startHistoricalUsageBackfill({ WorkerClass: BrokenWorker, providers: [] });
  expect(failed).toMatchObject({
    status: 'error',
    error: 'synthetic worker startup failure',
  });
  expect(await startHistoricalUsageBackfill({ WorkerClass: FakeWorker, providers: [] }))
    .toMatchObject({ status: 'running' });
});

it('puts the Grok repair on the reconcile result and runs it once', async () => {
  applyGrokUsageRepair.mockResolvedValue({
    added: 3,
    turns: 1,
    images: 2,
    videos: 0,
    backedUp: true,
    note: 'Long-context premiums were not added because no Grok usage scan has run yet.',
    backupDir: '/tmp/grok-usage-backup',
  });
  await startHistoricalUsageBackfill({ WorkerClass: FakeWorker, providers: [] });
  FakeWorker.instances[0].emit('message', {
    type: 'complete',
    result: { processed: 1, total: 1, corrections: [] },
  });
  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({
    status: 'complete',
    corrected: 1,
    grok: {
      added: 3,
      turns: 1,
      images: 2,
      videos: 0,
      backedUp: true,
      note: 'Long-context premiums were not added because no Grok usage scan has run yet.',
    },
  }));
  expect(getHistoricalUsageBackfillStatus().grok.backupDir).toBeUndefined();
  expect(getHistoricalUsageBackfillStatus().grok.fast).toBe(0);
  expect(getHistoricalUsageBackfillStatus().codex).toMatchObject({ added: 0, sessions: 0, backedUp: false });
  expect(getHistoricalUsageBackfillStatus().codex.backupDir).toBeUndefined();
  expect(applyGrokUsageRepair).toHaveBeenCalledTimes(1);
  expect(applyCodexSpeedRepair).toHaveBeenCalledTimes(1);
  expect(applyAgyUsageRepair).toHaveBeenCalledTimes(1);
});

it('keeps a transcript failure from dropping a Grok repair that already landed', async () => {
  applyGrokUsageRepair.mockResolvedValue({
    added: 1, turns: 0, images: 1, videos: 0, backedUp: true, note: null, backupDir: '/tmp/backup',
  });
  await startHistoricalUsageBackfill({ WorkerClass: FakeWorker, providers: [] });
  FakeWorker.instances[0].emit('error', new Error('Example worker failure'));
  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({
    status: 'error',
    error: 'Example worker failure',
    grok: { added: 1, images: 1, backedUp: true },
  }));
});

it('keeps worker claims retryable when applying its accounting batch fails', async () => {
  const { applyHistoricalUsageCorrections } = await import('./usage.js');
  const { __resetUsageClaims, snapshotUsageClaims } = await import('./usageReconciler.js');
  __resetUsageClaims();
  applyHistoricalUsageCorrections.mockRejectedValueOnce(new Error('synthetic usage write failure'));
  await startHistoricalUsageBackfill({ home: '/example/home', WorkerClass: FakeWorker, providers: [] });
  const claimsSnapshot = { claimedMessages: [['/synthetic/transcript', 'message', Date.now()]], codexHighWater: [] };
  FakeWorker.instances.at(-1).emit('message', { type: 'complete', result: { corrections: [], claimsSnapshot } });
  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus()).toMatchObject({ status: 'error', error: 'synthetic usage write failure' }));
  expect(snapshotUsageClaims().claimedMessages).toEqual([]);
  await startHistoricalUsageBackfill({ home: '/example/home', WorkerClass: FakeWorker, providers: [] });
  FakeWorker.instances.at(-1).emit('message', { type: 'complete', result: { corrections: [], claimsSnapshot } });
  await vi.waitFor(() => expect(getHistoricalUsageBackfillStatus().status).toBe('complete'));
  expect(snapshotUsageClaims().claimedMessages).toEqual(claimsSnapshot.claimedMessages);
  __resetUsageClaims();
});
