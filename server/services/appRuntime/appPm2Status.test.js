import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apps: [], processes: [] }));

vi.mock('../apps.js', () => ({ getAllApps: vi.fn(async () => mocks.apps) }));
vi.mock('../pm2.js', () => ({ listProcessesStrict: vi.fn(async () => mocks.processes) }));
vi.mock('../appDeployer.js', () => ({ hasDeployScript: vi.fn(async () => false) }));
vi.mock('../xcodeScripts.js', () => ({ checkScripts: vi.fn(async () => ({ missing: [], present: [] })) }));
vi.mock('../streamingDetect.js', () => ({ parseEcosystemFromPath: vi.fn(async () => ({ processes: [] })) }));

import { enrichAppsMetadata, enrichAppsWithPm2Status, INTERACTIVE_PM2_READ_TIMEOUT_MS } from '../appListEnrichment.js';
import { hasDeployScript } from '../appDeployer.js';
import { checkScripts } from '../xcodeScripts.js';
import { getAppStatuses, getAppStatusSummary } from '../appProcessStatus.js';
import { listProcessesStrict } from '../pm2.js';
import { deriveOverallStatus, readPm2HomeMaps } from './appPm2Status.js';

const NAMES = ['api', 'worker'];
const app = { id: 'example', name: 'Example', type: 'express', repoPath: '/tmp/example', pm2ProcessNames: NAMES };

// One table of PM2 process-status sets; every derivation site must agree.
const CASES = [
  { label: 'a crashed process', statuses: ['errored'], expected: 'error' },
  { label: 'a crash beside an online sibling', statuses: ['online', 'errored'], expected: 'online' },
  { label: 'all online', statuses: ['online', 'online'], expected: 'online' },
  { label: 'one online, one stopped', statuses: ['online', 'stopped'], expected: 'online' },
  { label: 'stopped', statuses: ['stopped', 'not_found'], expected: 'stopped' },
  { label: 'never launched', statuses: [], expected: 'not_started' },
  { label: 'a transitional state', statuses: ['launching', 'not_found'], expected: 'unknown' },
  { label: 'a crash PM2 reports as waiting restart', statuses: [{ status: 'waiting restart', restartEvidence: { kind: 'errored' } }], expected: 'error' },
];

const processesFor = (statuses) => statuses.map((status, i) => ({ name: NAMES[i], ...(typeof status === 'string' ? { status } : status) }));

beforeEach(() => {
  mocks.apps = [app];
  mocks.processes = [];
});

describe('overall app status derivation', () => {
  it.each(CASES)('derives $expected for $label identically at every call site', async ({ statuses, expected }) => {
    mocks.processes = processesFor(statuses);

    const procMap = new Map(mocks.processes.map(p => [p.name, p]));
    expect(deriveOverallStatus(app, procMap, false)).toBe(expected);
    expect((await enrichAppsWithPm2Status([app]))[0].overallStatus).toBe(expected);
    expect((await getAppStatuses())[0].overallStatus).toBe(expected);
  });

  it('maps a failed PM2 read to unknown + degraded, never to a confident state', async () => {
    mocks.processes = null;

    expect(deriveOverallStatus(app, new Map(), true)).toBe('unknown');
    expect(await enrichAppsWithPm2Status([app])).toEqual([expect.objectContaining({ overallStatus: 'unknown', degraded: true })]);
    expect(await getAppStatuses()).toEqual([expect.objectContaining({ overallStatus: 'unknown', degraded: true })]);
  });

  it('keeps an app with no PM2 process names not_started and non-PM2 apps n/a', async () => {
    const noNames = { ...app, pm2ProcessNames: [] };
    const native = { id: 'native', name: 'Native', type: 'xcode', repoPath: '/tmp/native' };
    mocks.apps = [noNames, native];
    mocks.processes = [];

    const [enrichedNames, enrichedNative] = await enrichAppsWithPm2Status(mocks.apps);
    expect(enrichedNames.overallStatus).toBe('not_started');
    expect(enrichedNative.overallStatus).toBe('n/a');
    const statuses = await getAppStatuses();
    expect(statuses.map(s => s.overallStatus)).toEqual(['not_started', 'n/a']);
  });

  it('does not report a transient PM2 state as a failed read in the summary', async () => {
    mocks.processes = processesFor(['launching']);

    await expect(getAppStatusSummary()).resolves.toMatchObject({ error: 0, unknown: 0, degraded: false });
  });

  it('counts errored apps under their own summary key without renaming the others', async () => {
    mocks.processes = processesFor(['errored']);

    await expect(getAppStatusSummary()).resolves.toEqual({
      total: 1, online: 0, stopped: 0, notStarted: 0, error: 1, unknown: 0, degraded: false, unmanaged: 0,
    });
  });

  it('preserves the default PM2 read budget when enrichAppsWithPm2Status is called without options', async () => {
    listProcessesStrict.mockClear();
    mocks.processes = [{ name: 'api', status: 'online' }];

    const enriched = await enrichAppsWithPm2Status([app]);
    expect(listProcessesStrict).toHaveBeenCalledWith(null);
    expect(enriched[0].overallStatus).toBe('online');
  });

  it('threads an explicit interactive PM2 read timeout budget from enrichAppsWithPm2Status', async () => {
    listProcessesStrict.mockClear();
    mocks.processes = null;

    const enriched = await enrichAppsWithPm2Status([app], { timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS });
    expect(INTERACTIVE_PM2_READ_TIMEOUT_MS).toBeLessThanOrEqual(4_000);
    expect(listProcessesStrict).toHaveBeenCalledWith(null, { timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS });
    expect(enriched).toEqual([expect.objectContaining({ overallStatus: 'unknown', degraded: true })]);
  });

  it('reads distinct pm2Home entries concurrently in readPm2HomeMaps', async () => {
    const resolvers = new Map();
    listProcessesStrict.mockImplementation((home) => new Promise((resolve) => {
      resolvers.set(home, resolve);
    }));

    const pending = readPm2HomeMaps([
      app,
      { ...app, id: 'custom-a', pm2Home: '/tmp/pm2-a' },
      { ...app, id: 'custom-b', pm2Home: '/tmp/pm2-b' },
    ], { timeoutMs: 3_500 });

    // All three distinct homes should be in-flight simultaneously rather than awaited sequentially.
    expect([...resolvers.keys()]).toEqual([null, '/tmp/pm2-a', '/tmp/pm2-b']);
    resolvers.get(null)([{ name: 'api', status: 'online' }]);
    resolvers.get('/tmp/pm2-a')(null);
    resolvers.get('/tmp/pm2-b')([]);

    const { procMaps, failedHomes } = await pending;
    expect(procMaps.get(null).get('api')).toEqual({ name: 'api', status: 'online' });
    expect(failedHomes.has('/tmp/pm2-a')).toBe(true);
    expect(failedHomes.has('/tmp/pm2-b')).toBe(false);
    expect(procMaps.get('/tmp/pm2-b').size).toBe(0);
    listProcessesStrict.mockImplementation(async () => mocks.processes);
  });

  it('skips hasDeployScript and checkScripts when includeScripts is false', async () => {
    hasDeployScript.mockClear();
    checkScripts.mockClear();
    mocks.processes = [{ name: 'api', status: 'online' }];
    const native = { id: 'native', name: 'Native', type: 'xcode', repoPath: '/tmp/native' };

    const enriched = await enrichAppsWithPm2Status([app, native], { includeScripts: false });

    expect(hasDeployScript).not.toHaveBeenCalled();
    expect(checkScripts).not.toHaveBeenCalled();
    expect(enriched[0].overallStatus).toBe('online');
    expect(enriched[1].overallStatus).toBe('n/a');
    expect(enriched[0]).not.toHaveProperty('hasDeployScript');
    expect(enriched[0]).not.toHaveProperty('xcodeScripts');
  });

  it('bounds concurrent app enrichment to 16 in-flight apps in enrichAppsMetadata and enrichAppsWithPm2Status', async () => {
    const batch = Array.from({ length: 40 }, (_, i) => ({
      id: `native-${i}`,
      name: `Native ${i}`,
      type: 'xcode',
      repoPath: `/tmp/native-${i}`,
    }));

    const measureMaxInFlight = async (runner) => {
      let inFlight = 0;
      let maxInFlight = 0;
      checkScripts.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight -= 1;
        return { missing: [], present: [] };
      });
      const result = await runner();
      expect(result.map(item => item.id)).toEqual(batch.map(item => item.id));
      return maxInFlight;
    };

    try {
      const metadataPeak = await measureMaxInFlight(() => enrichAppsMetadata(batch));
      expect(metadataPeak).toBeGreaterThan(1);
      expect(metadataPeak).toBeLessThanOrEqual(16);

      const statusPeak = await measureMaxInFlight(() => enrichAppsWithPm2Status(batch));
      expect(statusPeak).toBeGreaterThan(1);
      expect(statusPeak).toBeLessThanOrEqual(16);
    } finally {
      checkScripts.mockImplementation(async () => ({ missing: [], present: [] }));
    }
  });
});
