import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listMindCommissions: vi.fn(),
  readMindCommission: vi.fn(),
  readMindCommissionOptions: vi.fn(),
  createMindCommission: vi.fn(),
  updateMindCommission: vi.fn(),
  runMindCommission: vi.fn(),
  deleteMindCommission: vi.fn(),
  loadState: vi.fn(),
  saveState: vi.fn(),
}));

vi.mock('../../persistent/persistentMindCommissions.js', () => ({
  listMindCommissions: mocks.listMindCommissions,
  readMindCommission: mocks.readMindCommission,
  readMindCommissionOptions: mocks.readMindCommissionOptions,
  createMindCommission: mocks.createMindCommission,
  updateMindCommission: mocks.updateMindCommission,
  runMindCommission: mocks.runMindCommission,
  deleteMindCommission: mocks.deleteMindCommission,
}));

vi.mock('../cosState.js', () => ({
  loadState: mocks.loadState,
  saveState: mocks.saveState,
  withStateLock: (fn) => fn(),
}));

import {
  __testing,
  buildPersistentMindToolPrompt,
  executeCosToolCall,
  getCosToolCatalog,
} from '../cosToolRegistry.js';

const COMMISSION_TOOL_NAMES = [
  'commissions.list',
  'commissions.read',
  'commissions.options',
  'commissions.create',
  'commissions.update',
  'commissions.run',
  'commissions.delete',
];

describe('commissionTools via cosToolRegistry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __testing.toolCalls.clear();
    __testing.toolCallFingerprints.clear();
    mocks.loadState.mockResolvedValue({ persistentMind: { toolActivation: { leases: {}, lastAgedTurnId: null } } });
    mocks.saveState.mockResolvedValue(undefined);
    mocks.listMindCommissions.mockResolvedValue({ total: 0, items: [], link: '/creative-commission' });
    mocks.readMindCommission.mockResolvedValue({ ok: true, id: 'commission-1', name: 'Analog Documentary' });
    mocks.readMindCommissionOptions.mockResolvedValue({ allowedImageModes: ['local'], allowedVideoModes: ['local'] });
    mocks.createMindCommission.mockResolvedValue({ ok: true, id: 'commission-1', name: 'Analog Documentary' });
    mocks.updateMindCommission.mockResolvedValue({ ok: true, id: 'commission-1', enabled: false });
    mocks.runMindCommission.mockResolvedValue({ ok: true, id: 'commission-1', status: 'started', projectId: 'proj-1' });
    mocks.deleteMindCommission.mockResolvedValue({ ok: true, id: 'commission-1', deleted: true });
  });

  it('registers all 7 tools in the commissions family and gates them default-off to mind scope', () => {
    const ungranted = getCosToolCatalog({ scope: 'mind', capabilities: {} });
    const ungrantedCommissionTools = ungranted.tools.filter((tool) => tool.family === 'commissions');
    expect(ungrantedCommissionTools.map((tool) => tool.name)).toEqual(COMMISSION_TOOL_NAMES);
    expect(ungrantedCommissionTools.every((tool) => tool.granted === false)).toBe(true);

    const granted = getCosToolCatalog({ scope: 'mind', capabilities: { manageCreativeCommissions: true } });
    expect(granted.tools.filter((tool) => tool.family === 'commissions').every((tool) => tool.granted === true)).toBe(true);

    const agentCatalog = getCosToolCatalog({ scope: 'agent', capabilities: { manageCreativeCommissions: true } });
    expect(agentCatalog.tools.filter((tool) => tool.name.startsWith('commissions.'))).toEqual([]);
  });

  it('exposes commissions as a discoverable family until activated via tools.activate', async () => {
    const baseline = await buildPersistentMindToolPrompt({ manageCreativeCommissions: true });
    expect(baseline).toContain('- commissions (7):');
    expect(baseline).not.toContain('"name":"commissions.create"');

    const expanded = await buildPersistentMindToolPrompt({ manageCreativeCommissions: true }, [], {
      activatedFamilies: ['commissions'],
    });
    for (const name of COMMISSION_TOOL_NAMES) {
      expect(expanded).toContain(`"name":"${name}"`);
    }
  });

  it('refuses calls without manageCreativeCommissions or outside mind scope', async () => {
    await expect(executeCosToolCall({
      call: { requestId: 'req-denied-1', name: 'commissions.list', arguments: {} },
      authority: { scope: 'mind', capabilities: { createTasks: true, readPortos: true } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED', status: 403 });

    await expect(executeCosToolCall({
      call: { requestId: 'req-scope-1', name: 'commissions.list', arguments: {} },
      authority: { scope: 'agent', capabilities: { manageCreativeCommissions: true } },
    })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED', status: 403 });
  });

  it('validates arguments through JSON Schema and dispatches every commission tool', async () => {
    const authority = { scope: 'mind', capabilities: { manageCreativeCommissions: true } };

    // Unknown property rejected at JSON Schema validation boundary
    await expect(executeCosToolCall({
      call: { requestId: 'req-bad-1', name: 'commissions.list', arguments: { unexpected: true } },
      authority,
    })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR', status: 400 });

    const cases = [
      { requestId: 'c-list', name: 'commissions.list', arguments: { limit: 5 }, mock: mocks.listMindCommissions },
      { requestId: 'c-read', name: 'commissions.read', arguments: { id: 'commission-1' }, mock: mocks.readMindCommission },
      { requestId: 'c-opts', name: 'commissions.options', arguments: {}, mock: mocks.readMindCommissionOptions },
      {
        requestId: 'c-create',
        name: 'commissions.create',
        arguments: {
          name: 'Analog Documentary',
          targetAbility: 'video',
          brief: { intent: 'Observational 16mm clips' },
          schedule: { kind: 'DAILY', atLocalTime: '08:00' },
          generation: { videoMode: 'local', videoModelId: 'ltx-2-5' },
        },
        mock: mocks.createMindCommission,
      },
      {
        requestId: 'c-update',
        name: 'commissions.update',
        arguments: { id: 'commission-1', enabled: false },
        mock: mocks.updateMindCommission,
      },
      { requestId: 'c-run', name: 'commissions.run', arguments: { id: 'commission-1' }, mock: mocks.runMindCommission },
      { requestId: 'c-del', name: 'commissions.delete', arguments: { id: 'commission-1' }, mock: mocks.deleteMindCommission },
    ];

    for (const testCase of cases) {
      const response = await executeCosToolCall({
        call: { requestId: testCase.requestId, name: testCase.name, arguments: testCase.arguments },
        authority,
      });
      expect(response.state).toBe('completed');
      expect(testCase.mock).toHaveBeenCalledTimes(1);
    }
  });
});
