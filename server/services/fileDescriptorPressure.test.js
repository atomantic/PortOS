import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDarwinFileTable, unavailableFileTable } from '../lib/fileDescriptorPressure.js';
import { createFileDescriptorMonitor, FILE_DESCRIPTOR_SAMPLE_MS, shouldCollectDescriptorCensus } from './fileDescriptorPressure.js';

const reading = (n, max = 100_000) => parseDarwinFileTable(`${n}\n${max}`);
const counts = { rows: [{ pid: 123, name: 'worker', count: 90 }], scanned: 1, skipped: 0, partial: false };
const START = 1_800_000_000_000;

describe('file descriptor monitor', () => {
  let time, probe, census, saved, save, monitor;
  beforeEach(() => {
    time = START;
    probe = vi.fn().mockResolvedValue(reading(3000));
    census = vi.fn().mockResolvedValue(counts);
    saved = null;
    save = vi.fn(async record => { saved = structuredClone(record); });
    monitor = createFileDescriptorMonitor({
      probe, census, load: async () => saved ?? { version: 1, latest: null, lastKnown: null, episodeAt: null, observations: [], lastCensus: null },
      save, now: () => time, platform: 'darwin', onChange: vi.fn(),
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps early diagnostics separate from warning severity and never censuses critical/unavailable states', () => {
    expect(shouldCollectDescriptorCensus(reading(3000), null, time)).toBe(false);
    expect(shouldCollectDescriptorCensus(reading(20_000), null, time)).toBe(true);
    expect(shouldCollectDescriptorCensus(reading(50_000, 1_000_000), null, time)).toBe(true);
    expect(shouldCollectDescriptorCensus(reading(90_000), null, time)).toBe(false);
    expect(shouldCollectDescriptorCensus(unavailableFileTable('system-file-table-exhausted'), null, time)).toBe(false);
  });
  it('persists current and historical counts before a diagnostic census and rate-limits it', async () => {
    await monitor.sample();
    expect(saved.latest).toMatchObject({ severity: 'normal', used: '3000' });
    expect(census).not.toHaveBeenCalled();
    time += FILE_DESCRIPTOR_SAMPLE_MS;
    probe.mockResolvedValue(reading(20_000));
    census.mockImplementationOnce(async () => {
      expect(saved.latest.used).toBe('20000');
      return counts;
    });
    await monitor.sample();
    expect(census).toHaveBeenCalledOnce();
    expect(saved.lastCensus.rows).toEqual(counts.rows);
    time += FILE_DESCRIPTOR_SAMPLE_MS;
    await monitor.sample();
    expect(census).toHaveBeenCalledOnce();
    time += 10 * FILE_DESCRIPTOR_SAMPLE_MS;
    probe.mockResolvedValue(reading(95_000));
    await monitor.sample();
    expect(census).toHaveBeenCalledOnce();
    expect(saved.latest.severity).toBe('critical');
  });
  it('retains last measured aggregate and timestamp through exhaustion and stale observations', async () => {
    await monitor.sample();
    const known = saved.latest;
    time += FILE_DESCRIPTOR_SAMPLE_MS;
    probe.mockResolvedValue(unavailableFileTable('system-file-table-exhausted'));
    await monitor.sample();
    expect(await monitor.summary()).toMatchObject({ status: 'unavailable', severity: 'critical', reason: 'system-file-table-exhausted', lastKnown: known });
    expect(census).not.toHaveBeenCalled();
    time += 4 * FILE_DESCRIPTOR_SAMPLE_MS;
    expect(await monitor.summary()).toMatchObject({ status: 'stale', severity: 'unknown', lastKnown: known });
    // A new monitor (server restart) can still read its last on-disk aggregate.
    const reopened = createFileDescriptorMonitor({ load: async () => saved, now: () => time, platform: 'darwin' });
    expect(await reopened.summary()).toMatchObject({ status: 'stale', lastKnown: known });
  });
  it('coalesces concurrent samples and never probes from a status read', async () => {
    let finish;
    probe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const a = monitor.sample();
    const b = monitor.sample();
    expect(a).toBe(b);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await monitor.summary();
    finish(reading(3000));
    await a;
    expect(probe).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    await monitor.details();
    expect(probe).toHaveBeenCalledOnce();
  });
  it('retains five-minute normal history but persists latest each minute and prunes old observations', async () => {
    for (let i = 0; i < 7; i++) {
      await monitor.sample();
      time += FILE_DESCRIPTOR_SAMPLE_MS;
    }
    expect(save).toHaveBeenCalledTimes(7);
    expect(saved.observations).toHaveLength(2);
    expect(saved.latest.observedAt).toBe(START + 6 * FILE_DESCRIPTOR_SAMPLE_MS);
    time += 25 * 60 * 60_000;
    await monitor.sample();
    expect(saved.observations).toHaveLength(1);
  });
  it('reports persistence failure without discarding the previous on-disk observation', async () => {
    await monitor.sample();
    const lastDisk = saved;
    time += FILE_DESCRIPTOR_SAMPLE_MS;
    save.mockRejectedValueOnce(new Error('ENFILE'));
    probe.mockResolvedValue(unavailableFileTable('system-file-table-exhausted'));
    await monitor.sample();
    expect(saved).toEqual(lastDisk);
    expect(await monitor.details()).toMatchObject({ persistenceAvailable: false, current: { severity: 'critical', lastKnown: lastDisk.latest } });
  });
  it('does not treat unsupported platforms as healthy or attempt an OS probe on read', async () => {
    const unsupported = createFileDescriptorMonitor({ platform: 'win32', probe, load: async () => saved });
    expect(await unsupported.summary()).toMatchObject({ status: 'unsupported', severity: 'unknown' });
    expect(probe).not.toHaveBeenCalled();
  });
});
