import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apps: [], processes: [] }));

vi.mock('../apps.js', () => ({ getAllApps: vi.fn(async () => mocks.apps) }));
vi.mock('../pm2.js', () => ({ listProcessesStrict: vi.fn(async () => mocks.processes) }));
vi.mock('../appDeployer.js', () => ({ hasDeployScript: vi.fn(() => false) }));
vi.mock('../xcodeScripts.js', () => ({ checkScripts: vi.fn(() => ({ missing: [], present: [] })) }));
vi.mock('../streamingDetect.js', () => ({ parseEcosystemFromPath: vi.fn(async () => ({ processes: [] })) }));

import { enrichAppsWithPm2Status } from '../appListEnrichment.js';
import { getAppStatuses, getAppStatusSummary } from '../appProcessStatus.js';
import { deriveOverallStatus } from './appPm2Status.js';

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
});
