import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-operator-reads-authority-') }));
afterAll(cleanupTempDataRoots);

// Private reads on operator mounts (#23783): a remote password-free caller is refused
// before the service runs, while a local operator and a delegated agent session still read.
// The first service boundary of each router is doubled.
const auth = vi.hoisted(() => ({ enabled: false }));
const effects = vi.hoisted(() => ({
  userActions: vi.fn(async () => []),
  humanActions: vi.fn(async () => []),
  listBuckets: vi.fn(async () => []),
  listCommissions: vi.fn(async () => []),
  getCommission: vi.fn(async () => ({})),
  describeLocalWriter: vi.fn(async () => ({})),
}));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: new EventEmitter(),
  getSettings: vi.fn(async () => ({})),
}));
vi.mock('../services/userActions.js', () => ({ listUserActions: effects.userActions }));
vi.mock('../services/humanActions.js', () => ({ listHumanActions: effects.humanActions, scheduleHumanActionPlan: vi.fn() }));
vi.mock('../services/sharing/buckets.js', () => ({ listBuckets: effects.listBuckets }));
// Music commissions quote Digital Twin taste, listening history and the user's reaction notes (#26473).
vi.mock('../services/creativeCommissions/store.js', () => ({
  ERR_NOT_FOUND: 'NOT_FOUND', ERR_VALIDATION: 'VALIDATION_ERROR',
  listCommissions: effects.listCommissions, getCommission: effects.getCommission,
  withNextRunProblem: async (rec) => rec,
}));
vi.mock('../services/creativeSketches/sketchWriter.js', () => ({ describeLocalWriter: effects.describeLocalWriter }));
vi.mock('../services/review.js', () => ({ reviewEvents: { emit: vi.fn() } }));
vi.mock('../services/sharing/watcher.js', () => ({ getBucketWatch: vi.fn(() => ({})) }));

const userActions = ['get', '/api/user-actions', undefined, effects.userActions, 200];
const humanActions = ['get', '/api/human-actions', undefined, effects.humanActions, 200];
const sharingBuckets = ['get', '/api/sharing/buckets', undefined, effects.listBuckets, 200];
const commissionReads = [
  ['get', '/api/creative-commission', undefined, effects.listCommissions, 200],
  ['get', '/api/creative-commission/example-commission', undefined, effects.getCommission, 200],
  ['get', '/api/creative-commission/sketch-writer', undefined, effects.describeLocalWriter, 200],
];

const mounts = [
  ['/api/creative-commission', (await import('./creativeCommissions.js')).default],
  ['/api/user-actions', (await import('./userActions.js')).default],
  ['/api/human-actions', (await import('./humanActions.js')).default],
  ['/api/sharing', (await import('./sharing.js')).default],
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('operator-mounted private reads behind the host-control gate (#23783)', () => {
  for (const workflow of [userActions, humanActions, sharingBuckets, ...commissionReads]) {
    it(`refuses a remote password-free read of ${workflow[1]} before it runs`, async () => {
      await expectRemoteRefusal(mounts, workflow);
    });
  }

  it('still answers a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [userActions, humanActions, sharingBuckets, ...commissionReads] });
  });
});
