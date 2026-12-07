import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const mocks = vi.hoisted(() => ({
  listFoundations: vi.fn(),
  packageCandidate: vi.fn(),
  promoteFoundation: vi.fn(),
  recordFoundation: vi.fn(),
  withdrawFoundation: vi.fn(),
  deleteFoundation: vi.fn(),
  getProjectionStatus: vi.fn(),
  getStatus: vi.fn(),
  project: vi.fn(),
  connectResident: vi.fn(),
  reclaimOwner: vi.fn(),
  hasHostControl: vi.fn(() => true),
  updateConfig: vi.fn(),
  describeControllerDefinitions: vi.fn(),
  listControllers: vi.fn(),
  getControllerInstall: vi.fn(),
  installController: vi.fn(),
  retireController: vi.fn(),
  armController: vi.fn(),
  updateControllerConfig: vi.fn(),
}));

vi.mock('../services/eidoverse/eidoverseWorld.js', () => ({
  getEidoverseWorldProjectionStatus: mocks.getProjectionStatus,
  getEidoverseWorldStatus: mocks.getStatus,
  projectEidoverseWorld: mocks.project,
  updateEidoverseWorldConfig: mocks.updateConfig,
}));

vi.mock('../services/eidoverse/eidoverseResidentEnrollment.js', () => ({ connectEidoverseResident: mocks.connectResident }));
vi.mock('../services/eidoverse/eidoverseManagedIdentity.js', () => ({ reclaimEidoverseWorldOwner: mocks.reclaimOwner }));
vi.mock('../services/authGate.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { ServerError } = await import('../lib/errorHandler.js');
  return {
    ...actual,
    requestHasHostControl: (...args) => mocks.hasHostControl(...args),
    assertHostControl: (req) => {
      if (!mocks.hasHostControl(req)) {
        throw new ServerError('Host control required', { status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
      }
    },
  };
});

vi.mock('../services/eidoverse/eidoverseFoundationLedger.js', () => ({
  listEidoverseFoundations: mocks.listFoundations,
  packageEidoverseFoundationCandidate: mocks.packageCandidate,
  promoteEidoverseFoundation: mocks.promoteFoundation,
  recordEidoverseFoundation: mocks.recordFoundation,
  withdrawEidoverseFoundation: mocks.withdrawFoundation,
  deleteEidoverseFoundation: mocks.deleteFoundation,
}));

vi.mock('../services/instanceIdentity.js', () => ({ ensureInstanceId: () => Promise.resolve('instance-aaaa') }));

vi.mock('../services/eidoverse/eidoverseControllerRegistry.js', () => ({
  describeControllerDefinitions: mocks.describeControllerDefinitions,
}));

// `summarizeControllerInstall` stays the REAL, pure projection from
// `lib/eidoverseControllers.js` — it is the one thing #7488 requires the route
// not re-implement, so doubling it here would hide the exact drift the issue
// is guarding against.
vi.mock('../services/eidoverse/eidoverseControllerRuntime.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listEidoverseControllers: mocks.listControllers,
    getEidoverseControllerInstall: mocks.getControllerInstall,
    installEidoverseController: mocks.installController,
    retireEidoverseController: mocks.retireController,
    setEidoverseControllerArmed: mocks.armController,
    updateEidoverseControllerConfig: mocks.updateControllerConfig,
  };
});

const { default: eidoverseWorldRoutes } = await import('./eidoverseWorldRoutes.js');

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/eidoverse/world', eidoverseWorldRoutes);
  app.use(errorMiddleware);
  return app;
};

describe('Eidoverse world routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasHostControl.mockReturnValue(true);
    mocks.getStatus.mockResolvedValue({ world: 'portos', identity: { name: 'example-user' } });
    mocks.getProjectionStatus.mockResolvedValue({
      design: { reconciliation: { status: 'applying', checkpoint: 'applying-live' } },
      projection: { lastRunAt: '2026-01-01T00:00:00.000Z' },
    });
    mocks.updateConfig.mockResolvedValue({ world: 'portos', human: { name: 'example-user' } });
    mocks.project.mockResolvedValue({ success: true, summary: { operationCount: 0 } });
  });

  it('only accepts a world selector at the enrollment endpoint', async () => {
    const app = makeApp();
    mocks.connectResident.mockResolvedValue({ success: true, world: 'portos', name: 'Orchard', roleGranted: false });
    const bad = await request(app).post('/api/eidoverse/world/resident/connect').send({ world: 'portos', role: 'owner' });
    expect(bad.status).toBe(400);
    expect(mocks.connectResident).not.toHaveBeenCalled();
    const good = await request(app).post('/api/eidoverse/world/resident/connect').send({ world: 'portos' });
    expect(good.status).toBe(200);
    expect(good.body).toEqual({ success: true, world: 'portos', name: 'Orchard', roleGranted: false });
    expect(mocks.connectResident).toHaveBeenCalledWith('portos');
  });

  describe('POST /api/eidoverse/world/reclaim-owner', () => {
    it('refuses without host control before invoking reclaim', async () => {
      mocks.hasHostControl.mockReturnValue(false);
      const res = await request(makeApp()).post('/api/eidoverse/world/reclaim-owner').send({});

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
      expect(mocks.reclaimOwner).not.toHaveBeenCalled();
    });

    it('rejects unexpected body fields with 400', async () => {
      const res = await request(makeApp()).post('/api/eidoverse/world/reclaim-owner').send({ account: 'local:other' });

      expect(res.status).toBe(400);
      expect(mocks.reclaimOwner).not.toHaveBeenCalled();
    });

    it('reclaims ownership for an authorized host-control request', async () => {
      mocks.reclaimOwner.mockResolvedValueOnce({
        status: 'reclaimed',
        world: 'portos',
        importedName: 'Ada',
        willRelease: false,
        grant: { status: 'granted' },
      });
      const res = await request(makeApp()).post('/api/eidoverse/world/reclaim-owner').send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        status: 'reclaimed',
        world: 'portos',
        importedName: 'Ada',
        willRelease: false,
        grant: { status: 'granted' },
      });
      expect(mocks.reclaimOwner).toHaveBeenCalledOnce();
    });

    it('surfaces a runtime refusal reason verbatim with 409', async () => {
      const runtimeReason = 'Current identity already wrote an entry in portos';
      mocks.reclaimOwner.mockResolvedValueOnce({ status: 'refused', reason: runtimeReason });
      const res = await request(makeApp()).post('/api/eidoverse/world/reclaim-owner').send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EIDOVERSE_OWNER_RECLAIM_REFUSED');
      expect(res.body.error).toBe(runtimeReason);
      expect(res.body.context).toEqual({ reason: runtimeReason });
    });

    it('returns 409 unavailable when the pinned runtime lacks the managed-identity verb', async () => {
      const updateHint = 'Update Eidoverse Worlds to reclaim imported ownership automatically.';
      mocks.reclaimOwner.mockResolvedValueOnce({ status: 'unavailable', reason: updateHint });
      const res = await request(makeApp()).post('/api/eidoverse/world/reclaim-owner').send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('EIDOVERSE_OWNER_RECLAIM_UNAVAILABLE');
      expect(res.body.error).toBe(updateHint);
    });
  });

  it('returns private world status from the service boundary', async () => {
    const res = await request(makeApp()).get('/api/eidoverse/world/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ world: 'portos', identity: { name: 'example-user' } });
    expect(mocks.getStatus).toHaveBeenCalledOnce();
  });

  it('returns lightweight persisted projection progress', async () => {
    const res = await request(makeApp()).get('/api/eidoverse/world/projection/status');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      design: { reconciliation: { checkpoint: 'applying-live' } },
    });
    expect(mocks.getProjectionStatus).toHaveBeenCalledOnce();
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('accepts explicit opaque-key aliases and rejects raw identities and unbounded text', async () => {
    const key = 'app-0123456789ab';
    const valid = await request(makeApp()).put('/api/eidoverse/world/config').send({ labelAliases: { [key]: '  Example observatory  ' } });
    expect(valid.status).toBe(200);
    expect(mocks.updateConfig).toHaveBeenLastCalledWith({ labelAliases: { [key]: 'Example observatory' } });
    const clear = await request(makeApp()).put('/api/eidoverse/world/config').send({ labelAliases: {} });
    expect(clear.status).toBe(200);
    mocks.updateConfig.mockClear();
    for (const labelAliases of [
      { 'Example private app': 'Alias' }, { [key]: 'x'.repeat(73) }, { [key]: '' }, { [key]: 'line\nbreak' },
      Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`app-${i.toString(16).padStart(12, '0')}`, 'Alias'])),
    ]) {
      const rejected = await request(makeApp()).put('/api/eidoverse/world/config').send({ labelAliases });
      expect(rejected.status).toBe(400);
    }
    expect(mocks.updateConfig).not.toHaveBeenCalled();
  });

  it('validates scoped reset and asset-refresh actions', async () => {
    const district = await request(makeApp()).put('/api/eidoverse/world/config').send({
      reset: { scope: 'district', districtId: 'apps' },
    });
    const assets = await request(makeApp()).put('/api/eidoverse/world/config').send({ refreshAssets: true });
    const invalid = await request(makeApp()).put('/api/eidoverse/world/config').send({ reset: { scope: 'district' } });
    const custom = await request(makeApp()).put('/api/eidoverse/world/config').send({
      reset: { scope: 'district', districtId: 'example-unknown-district' },
    });
    const malformed = await request(makeApp()).put('/api/eidoverse/world/config').send({
      reset: { scope: 'district', districtId: 'Example Unknown District' },
    });

    expect(district.status).toBe(200);
    expect(assets.status).toBe(200);
    expect(mocks.updateConfig).toHaveBeenCalledWith({ reset: { scope: 'district', districtId: 'apps' } });
    expect(mocks.updateConfig).toHaveBeenCalledWith({ reset: { scope: 'district', districtId: 'example-unknown-district' } });
    expect(mocks.updateConfig).toHaveBeenCalledWith({ refreshAssets: true });
    expect(invalid.status).toBe(400);
    expect(custom.status).toBe(200);
    expect(malformed.status).toBe(400);
  });

  it('accepts explicit install-local asset overrides without making them portable defaults', async () => {
    const payload = {
      assetOverrides: {
        app: 'store/example-local-asset',
        desk: 'store/example-desk',
        barrel: 'store/example-barrel',
        tree: 'store/example-tree',
        operations: 'eidoverse/assets/models/example-legacy-operations.glb',
      },
    };
    const response = await request(makeApp()).put('/api/eidoverse/world/config').send(payload);

    expect(response.status).toBe(200);
    expect(mocks.updateConfig).toHaveBeenCalledWith(payload);
  });

  // #7455 — the promote path's HTTP boundary. What matters here is that the
  // ownership layer and the assay verdict are NOT things a caller can assert.
  it('records a foundation without letting the caller name its ownership layer', async () => {
    const authored = {
      id: 'tide-beacon',
      kind: 'controller',
      title: 'Tide Beacon',
      summary: 'A beacon that keeps pulsing between mind wakes.',
      body: { controller: { definitionId: 'ambient-beacon', config: {} } },
    };
    mocks.recordFoundation.mockResolvedValue({ ...authored, layer: 'vernacular' });

    const accepted = await request(makeApp()).post('/api/eidoverse/world/foundations').send(authored);
    const claimed = await request(makeApp()).post('/api/eidoverse/world/foundations').send({ ...authored, layer: 'baseline' });

    expect(accepted.status).toBe(200);
    expect(mocks.recordFoundation).toHaveBeenCalledWith(expect.objectContaining({ id: 'tide-beacon' }), { originInstanceId: 'instance-aaaa' });
    expect(claimed.status).toBe(400);
    expect(mocks.recordFoundation).toHaveBeenCalledTimes(1);
  });

  it('returns a promote refusal as a verdict, not as a request error', async () => {
    mocks.packageCandidate.mockResolvedValue({ outcome: 'refused', candidate: null, assay: { pass: false }, reasons: ['the agent-free resilience assay failed'], findings: [] });

    const response = await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/candidate');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: 'refused' });
    expect(response.body.reasons[0]).toContain('resilience assay failed');
  });

  it('404s a promote or read for a foundation this install never authored', async () => {
    mocks.packageCandidate.mockResolvedValue({ outcome: 'unknown-foundation', candidate: null, assay: null, reasons: ['no foundation'], findings: [] });
    mocks.promoteFoundation.mockResolvedValue({ outcome: 'unknown-foundation', promoted: false, foundation: null, candidate: null, assay: null, reasons: ['no foundation'], findings: [] });

    expect((await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/candidate')).status).toBe(404);
    expect((await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/promote')).status).toBe(404);
    expect((await request(makeApp()).post('/api/eidoverse/world/foundations/Not An Id/promote')).status).toBe(400);
  });
it('reports a promote refusal as a verdict and never moves the layer itself', async () => {
    mocks.promoteFoundation.mockResolvedValue({
      outcome: 'refused', promoted: false, foundation: null, candidate: null, assay: { pass: true },
      reasons: ['already part of the shared baseline'], findings: [],
    });

    const response = await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/promote');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: 'refused', promoted: false });
    // The route delegates the decision whole — it must not read the id and
    // flip a layer of its own, which would bypass every gate in the service.
    expect(mocks.promoteFoundation).toHaveBeenCalledWith('tide-beacon');
  });

  // #7632 — withdrawal and deletion, the directions promotion never had.
  it('reports a withdrawal as a verdict and delegates the decision whole', async () => {
    mocks.withdrawFoundation.mockResolvedValue({
      outcome: 'withdrawn', foundation: { id: 'tide-beacon', layer: 'vernacular', promotedAt: null }, reasons: [],
    });

    const response = await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/withdraw');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ outcome: 'withdrawn', foundation: { layer: 'vernacular' } });
    expect(mocks.withdrawFoundation).toHaveBeenCalledWith('tide-beacon');
  });

  it('reports a refused withdrawal as a 200 verdict, and an unknown id as a 404', async () => {
    mocks.withdrawFoundation.mockResolvedValueOnce({ outcome: 'refused', foundation: null, reasons: ['inherited copy'] });
    expect((await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/withdraw')).status).toBe(200);

    mocks.withdrawFoundation.mockResolvedValueOnce({ outcome: 'unknown-foundation', foundation: null, reasons: ['no foundation'] });
    expect((await request(makeApp()).post('/api/eidoverse/world/foundations/tide-beacon/withdraw')).status).toBe(404);
  });

  it('deletes a local record by bare id and an inherited copy by its origin', async () => {
    mocks.deleteFoundation.mockResolvedValue({ outcome: 'deleted', foundation: { id: 'tide-beacon' }, withdrawn: true });

    expect((await request(makeApp()).delete('/api/eidoverse/world/foundations/tide-beacon')).status).toBe(200);
    // A bare id means LOCAL work; the inherited copy needs its origin named,
    // because the two id spaces legitimately overlap.
    expect(mocks.deleteFoundation).toHaveBeenLastCalledWith('tide-beacon', { originInstanceId: null });

    await request(makeApp()).delete('/api/eidoverse/world/foundations/tide-beacon?originInstanceId=instance-aaaa');
    expect(mocks.deleteFoundation).toHaveBeenLastCalledWith('tide-beacon', { originInstanceId: 'instance-aaaa' });
  });

  it('refuses a repeated originInstanceId on foundation deletion before the ledger is reached', async () => {
    const path = '/api/eidoverse/world/foundations/tide-beacon';
    const query = '?originInstanceId=instance-aaaa&originInstanceId=instance-bbbb';
    expect((await request(makeApp()).delete(path + query)).status).toBe(400);
    expect(mocks.deleteFoundation).not.toHaveBeenCalled();
  });

  it('rejects a malformed origin before it can be assembled into a storage key', async () => {
    const res = await request(makeApp()).delete('/api/eidoverse/world/foundations/tide-beacon?originInstanceId=not%20an%20id');

    expect(res.status).toBe(400);
    expect(mocks.deleteFoundation).not.toHaveBeenCalled();
  });

  it('no longer serves an assay-contribution list to bind a foundation to (#7625)', async () => {
    // The route existed so an author could pick an id that would satisfy the
    // promote gate. Naming one WAS satisfying it, which is the hole #7625
    // closed by deriving the sandbox from the body; there is nothing to bind to
    // now, and a lingering endpoint would keep advertising that there is.
    expect((await request(makeApp()).get('/api/eidoverse/world/contributions')).status).toBe(404);
  });

  // --- Controllers: the install surface beside the mind tool (#7488) -------
  describe('controllers', () => {
    const install = (overrides = {}) => ({
      id: 'tide-beacon',
      controllerId: 'resource-tick',
      tickIntervalMs: 300000,
      placement: { districtId: null, anchorEntityId: null },
      config: {},
      deliverEffects: false,
      armed: true,
      note: null,
      installedBy: 'user',
      installedAt: '2026-03-04T05:06:07.000Z',
      updatedAt: '2026-03-04T05:06:07.000Z',
      state: { count: 0 },
      tick: 0,
      nextTickAt: '2026-03-04T05:11:07.000Z',
      lastTickAt: null,
      lastOutcome: null,
      recentEffects: [],
      consecutiveFailures: 0,
      disarmedReason: null,
      ...overrides,
    });

    it('reads the shipped registry and the install list from the same projection the mind tool uses', async () => {
      mocks.describeControllerDefinitions.mockResolvedValue([{ id: 'resource-tick', title: 'Resource tick', summary: 'Ticks a counter.', exampleConfig: {} }]);
      mocks.listControllers.mockResolvedValue({ counts: { total: 1, armed: 1, delivering: 0 }, installs: [install()] });

      const response = await request(makeApp()).get('/api/eidoverse/world/controllers');

      expect(response.status).toBe(200);
      expect(response.body.available).toEqual([{ id: 'resource-tick', title: 'Resource tick', summary: 'Ticks a counter.', exampleConfig: {} }]);
      expect(response.body.counts).toEqual({ total: 1, armed: 1, delivering: 0 });
      expect(response.body.installs).toEqual([expect.objectContaining({ id: 'tide-beacon', armed: true })]);
      // The list projection is state-free — only an install just authored gets it.
      expect(response.body.installs[0].state).toBeUndefined();
    });

    it('refuses an install naming a controller id this version does not ship, with the reason beside the request', async () => {
      mocks.installController.mockResolvedValue({ outcome: 'refused', install: null, reasons: ['no controller is registered under "ghost-controller"'] });

      const response = await request(makeApp()).post('/api/eidoverse/world/controllers').send({ id: 'tide-beacon', controllerId: 'ghost-controller' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ outcome: 'refused', install: null });
      expect(response.body.reasons[0]).toContain('ghost-controller');
      expect(mocks.installController).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'tide-beacon', controllerId: 'ghost-controller' }),
        { installedBy: 'user' },
      );
    });

    it('refuses a bad config with its field-level reason before the service is asked to resolve a definition', async () => {
      const response = await request(makeApp()).post('/api/eidoverse/world/controllers').send({ id: 'tide-beacon', controllerId: 'resource-tick', config: 'not-an-object' });

      expect(response.status).toBe(400);
      expect(mocks.installController).not.toHaveBeenCalled();
    });

    it('installs and returns state only on a successful install, through the shared projection', async () => {
      mocks.installController.mockResolvedValue({ outcome: 'installed', install: install(), reasons: [] });

      const response = await request(makeApp()).post('/api/eidoverse/world/controllers').send({ id: 'tide-beacon', controllerId: 'resource-tick' });

      expect(response.status).toBe(200);
      expect(response.body.outcome).toBe('installed');
      expect(response.body.install).toMatchObject({ id: 'tide-beacon', controllerId: 'resource-tick' });
      expect(response.body.install.state).toEqual({ count: 0 });
    });

    // #7629: the panel's Config block always rendered `{}` because the list
    // projection never carries `config`/`state` — this is the INSPECT that
    // does, on its own route.
    it('inspects one install with config and state, and 404s an unknown install id', async () => {
      mocks.getControllerInstall.mockResolvedValueOnce(install({ config: { label: 'tide' }, state: { count: 4 } }));
      mocks.getControllerInstall.mockResolvedValueOnce(null);

      const found = await request(makeApp()).get('/api/eidoverse/world/controllers/tide-beacon');
      const unknown = await request(makeApp()).get('/api/eidoverse/world/controllers/ghost-install');

      expect(found.status).toBe(200);
      expect(found.body).toMatchObject({ id: 'tide-beacon', config: { label: 'tide' }, state: { count: 4 } });
      expect(unknown.status).toBe(404);
    });

    it('changes config through the config-only route while state stays whatever the service returned, and 404s an unknown install id', async () => {
      mocks.updateControllerConfig.mockResolvedValueOnce({ outcome: 'updated', install: install({ config: { label: 'quay' }, state: { count: 4 } }), reasons: [] });
      mocks.updateControllerConfig.mockResolvedValueOnce({ outcome: 'unknown-install', install: null, reasons: ['no controller is installed under "ghost-install"'] });

      const updated = await request(makeApp()).patch('/api/eidoverse/world/controllers/tide-beacon/config').send({ config: { label: 'quay' } });
      const unknown = await request(makeApp()).patch('/api/eidoverse/world/controllers/ghost-install/config').send({ config: {} });

      expect(updated.status).toBe(200);
      expect(updated.body.install).toMatchObject({ config: { label: 'quay' }, state: { count: 4 } });
      expect(mocks.updateControllerConfig).toHaveBeenCalledWith('tide-beacon', { label: 'quay' });
      expect(unknown.status).toBe(404);
    });

    it('refuses a config update whose body is not a JSON object before the service is asked to resolve a definition', async () => {
      const response = await request(makeApp()).patch('/api/eidoverse/world/controllers/tide-beacon/config').send({ config: 'not-an-object' });

      expect(response.status).toBe(400);
      expect(mocks.updateControllerConfig).not.toHaveBeenCalled();
    });

    it('arms and disarms an install by id, and 404s an unknown install id', async () => {
      mocks.armController.mockResolvedValueOnce({ outcome: 'updated', install: install({ armed: false }), reasons: [] });
      mocks.armController.mockResolvedValueOnce({ outcome: 'unknown-install', install: null, reasons: ['no controller is installed under "ghost-install"'] });

      const armed = await request(makeApp()).patch('/api/eidoverse/world/controllers/tide-beacon').send({ armed: false });
      const unknown = await request(makeApp()).patch('/api/eidoverse/world/controllers/ghost-install').send({ armed: true });

      expect(armed.status).toBe(200);
      expect(armed.body.install).toMatchObject({ armed: false });
      expect(mocks.armController).toHaveBeenCalledWith('tide-beacon', false);
      expect(unknown.status).toBe(404);
    });

    it('renders a supervisor-disarmed reason verbatim through the arm response', async () => {
      mocks.armController.mockResolvedValue({ outcome: 'updated', install: install({ armed: false, disarmedReason: 'failed 3 consecutive ticks: step() threw' }), reasons: [] });

      const response = await request(makeApp()).patch('/api/eidoverse/world/controllers/tide-beacon').send({ armed: false });

      expect(response.body.install.disarmedReason).toBe('failed 3 consecutive ticks: step() threw');
    });

    it('retires an install by id and 404s an unknown install id', async () => {
      mocks.retireController.mockResolvedValueOnce({ outcome: 'retired', install: install(), reasons: [] });
      mocks.retireController.mockResolvedValueOnce({ outcome: 'unknown-install', install: null, reasons: ['no controller is installed under "ghost-install"'] });

      const retired = await request(makeApp()).delete('/api/eidoverse/world/controllers/tide-beacon');
      const unknown = await request(makeApp()).delete('/api/eidoverse/world/controllers/ghost-install');

      expect(retired.status).toBe(200);
      expect(retired.body.outcome).toBe('retired');
      expect(mocks.retireController).toHaveBeenCalledWith('tide-beacon');
      expect(unknown.status).toBe(404);
    });
  });
});
