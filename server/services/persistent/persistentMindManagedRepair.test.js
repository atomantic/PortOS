import { beforeEach, expect, it, vi } from 'vitest';
import { loadState } from '../cos/cosState.js';
import { repairPinnedMkserveEngineCache } from '../mkserveRuntimeManager.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { executeMindManagedMkserveRepair } from './persistentMindManagedRepair.js';

vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn() }));
vi.mock('../mkserveRuntimeManager.js', () => ({ repairPinnedMkserveEngineCache: vi.fn() }));
vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { admit: vi.fn(), assertOpen: vi.fn() } }));
vi.mock('../../lib/domainAutonomy.js', () => ({ getDomainMode: config => config.testDomainMode }));

let state, turn, journal;
beforeEach(() => {
  vi.resetAllMocks();
  turn = { turnId: 'test-turn', wake: { kind: 'self' }, recordCapabilityEvent: vi.fn() };
  state = { paused: false, config: { testDomainMode: 'execute',
    persistentMindCapabilities: { readPortos: true, repairManagedMkserve: true },
    persistentMindProfile: { enabled: true },
    persistentMindMaintainer: { enabled: true, appIds: ['portos-default'] },
  } };
  loadState.mockImplementation(() => state);
  journal = { id: 'repair-permit', run: fn => fn(), isCurrent: vi.fn(() => true), finish: vi.fn(() => true) };
  maintenance.admit.mockReturnValue(journal);
  repairPinnedMkserveEngineCache.mockImplementation(async ({ authorize, operationId }) => {
    await authorize();
    return { changed: true, operationId, state: 'engine-cache-restored', runtimeVerified: false };
  });
});

it.each([
  ['repair grant', () => { delete state.config.persistentMindCapabilities.repairManagedMkserve; }],
  ['read grant', () => { delete state.config.persistentMindCapabilities.readPortos; }],
  ['operator role', () => { state.config.persistentMindMaintainer.enabled = false; }],
  ['PortOS in role scope', () => { state.config.persistentMindMaintainer.appIds = ['other-app']; }],
  ['PortOS in allowed apps', () => { state.config.persistentMindCapabilities.allowedAppIds = ['other-app']; }],
  ['Execute autonomy', () => { state.config.testDomainMode = 'dry-run'; }],
  ['Mind enabled', () => { state.config.persistentMindProfile.enabled = false; }],
  ['CoS unpaused', () => { state.paused = true; }],
  ['operator wake', () => { turn.wake.kind = 'message'; }],
])('refuses repair without %s', async (_label, remove) => {
  remove();
  await expect(executeMindManagedMkserveRepair(turn)).rejects.toMatchObject({ code: 'MIND_MANAGED_REPAIR_DENIED' });
  expect(maintenance.admit).not.toHaveBeenCalled();
  expect(repairPinnedMkserveEngineCache).not.toHaveBeenCalled();
});

it('registers one bounded repair with shared maintenance and returns the verified result', async () => {
  await expect(executeMindManagedMkserveRepair(turn)).resolves.toMatchObject({ runtime: 'mkserve', operationId: journal.id, changed: true });
  expect(maintenance.admit).toHaveBeenCalledWith('mind-managed-runtime-repair', 'mkserve', expect.objectContaining({ refuseIf: expect.any(Function) }));
  const refuseIf = maintenance.admit.mock.calls[0][2].refuseIf;
  expect(refuseIf([{ kind: 'mind-managed-runtime-repair', resource: 'mkserve', unsettled: true }])).toContain('recovery');
  expect(journal.finish).toHaveBeenCalledOnce();
  expect(turn.recordCapabilityEvent).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
    managedRepair: expect.objectContaining({ operationId: journal.id, runtimeVerified: false }),
  }) }));
});

it('rechecks the actual live grant under the runtime operation and settles a refusal', async () => {
  repairPinnedMkserveEngineCache.mockImplementationOnce(async ({ authorize }) => {
    state.config.persistentMindCapabilities.repairManagedMkserve = false;
    await authorize();
  });
  await expect(executeMindManagedMkserveRepair(turn)).rejects.toMatchObject({ code: 'MIND_MANAGED_REPAIR_DENIED' });
  expect(journal.finish).toHaveBeenCalledOnce();
  expect(turn.recordCapabilityEvent).not.toHaveBeenCalled();
});
