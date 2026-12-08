import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerError } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { callRoute, expectAuthorizedWorkflows, expectRemoteRefusal, hostControlApp } from '../test/helpers/hostControlTestHarness.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-eidoverse-reclaim-') }));
afterAll(cleanupTempDataRoots);

const auth = vi.hoisted(() => ({ enabled: false }));
const reclaim = vi.hoisted(() => vi.fn());
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/eidoverse/eidoverseOwnerReclaim.js', () => ({ reclaimEidoverseWorldOwner: reclaim }));
vi.mock('../services/eidoverse/eidoverseWorld.js', () => ({
  getEidoverseWorldProjectionStatus: vi.fn(),
  getEidoverseWorldStatus: vi.fn(),
  projectEidoverseWorld: vi.fn(),
  updateEidoverseWorldConfig: vi.fn(),
}));
vi.mock('../services/eidoverse/eidoverseResidentEnrollment.js', () => ({ connectEidoverseResident: vi.fn() }));
vi.mock('../services/eidoverse/eidoverseFoundationLedger.js', () => ({}));
vi.mock('../services/instanceIdentity.js', () => ({ ensureInstanceId: () => Promise.resolve('instance-aaaa') }));
vi.mock('../services/eidoverse/eidoverseControllerRegistry.js', () => ({ describeControllerDefinitions: vi.fn() }));
vi.mock('../services/eidoverse/eidoverseControllerRuntime.js', () => ({
  listEidoverseControllers: vi.fn(),
  getEidoverseControllerInstall: vi.fn(),
  installEidoverseController: vi.fn(),
  retireEidoverseController: vi.fn(),
  setEidoverseControllerArmed: vi.fn(),
  updateEidoverseControllerConfig: vi.fn(),
  summarizeControllerInstall: (install) => install,
}));

const path = '/api/eidoverse/world/reclaim-owner';
const mounts = [['/api/eidoverse/world', (await import('./eidoverseWorldRoutes.js')).default]];
const applied = { status: 'applied', importedName: 'Example Human', released: false, grant: { status: 'granted' } };

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
  reclaim.mockResolvedValue(applied);
});

describe('POST /api/eidoverse/world/reclaim-owner', () => {
  it('refuses a remote caller and runs the authorized reclaim with an empty body', async () => {
    await expectRemoteRefusal(mounts, ['post', path, {}, reclaim]);
    await expectAuthorizedWorkflows({
      auth, mounts, workflows: [['post', path, {}, reclaim, 200]],
    });
    expect(reclaim.mock.calls.every((args) => args.length === 0)).toBe(true);
    auth.enabled = false;
    const local = await callRoute(await hostControlApp('127.0.0.1', mounts), ['post', path, {}]);
    expect(local.status).toBe(200);
    expect(local.body).toEqual(applied);
    expect(JSON.stringify(local.body)).not.toContain('local:');
  });

  it('rejects an account in the body before the reclaim runs', async () => {
    const rejected = await callRoute(await hostControlApp('127.0.0.1', mounts), ['post', path, { account: 'local:example' }]);
    expect(rejected.status).toBe(400);
    expect(reclaim).not.toHaveBeenCalled();
  });

  it('returns the runtime refusal verbatim', async () => {
    const reason = 'The account\'s identity u-example has records of its own in "garden"';
    reclaim.mockRejectedValueOnce(new ServerError('Eidoverse owner reclaim refused (has-records)', {
      status: 409, code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED', responseMessage: reason,
    }));
    const refused = await callRoute(await hostControlApp('127.0.0.1', mounts), ['post', path, {}]);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: reason, code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED' });
  });
});
