import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-operator-reads-authority-') }));
afterAll(cleanupTempDataRoots);

// Private reads on operator mounts (#23850 family): a remote password-free caller is refused
// before the service runs, while a local operator and a delegated agent session still read.
// The first service boundary of each router is doubled.
const auth = vi.hoisted(() => ({ enabled: false }));
const effects = vi.hoisted(() => ({
  dailyDriver: vi.fn(async () => ({ today: '2026-12-17', firstVisitToday: false, handledToday: false })),
  userActions: vi.fn(async () => []),
  humanActions: vi.fn(async () => []),
  listBuckets: vi.fn(async () => []),
}));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/dailyDriver.js', () => ({ getAndRecordVisit: effects.dailyDriver }));
vi.mock('../services/userActions.js', () => ({ listUserActions: effects.userActions }));
vi.mock('../services/humanActions.js', () => ({ listHumanActions: effects.humanActions, scheduleHumanActionPlan: vi.fn() }));
vi.mock('../services/sharing/buckets.js', () => ({ listBuckets: effects.listBuckets }));
vi.mock('../services/sharing/watcher.js', () => ({ getBucketWatch: vi.fn(() => ({})) }));

const dailyDriver = ['get', '/api/daily-driver', undefined, effects.dailyDriver, 200];
const userActions = ['get', '/api/user-actions', undefined, effects.userActions, 200];
const humanActions = ['get', '/api/human-actions', undefined, effects.humanActions, 200];
const sharingBuckets = ['get', '/api/sharing/buckets', undefined, effects.listBuckets, 200];

const mounts = [
  ['/api/daily-driver', (await import('./dailyDriver.js')).default],
  ['/api/user-actions', (await import('./userActions.js')).default],
  ['/api/human-actions', (await import('./humanActions.js')).default],
  ['/api/sharing', (await import('./sharing.js')).default],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('operator-mounted private reads behind the host-control gate (#23850 family)', () => {
  for (const workflow of [dailyDriver, userActions, humanActions, sharingBuckets]) {
    it(`refuses a remote password-free read of ${workflow[1]} before it runs`, async () => {
      await expectRemoteRefusal(mounts, workflow);
    });
  }

  it('still answers a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [dailyDriver, userActions, humanActions, sharingBuckets] });
  });
});
