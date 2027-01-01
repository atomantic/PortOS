import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OUTSIDE_TEXT_NOTICE } from '../voice/outsideTextNotice.js';

const mocks = vi.hoisted(() => ({
  root: { persistentMind: { toolActivation: { leases: {}, lastAgedTurnId: null } } },
  listWebsiteLogins: vi.fn(),
  fillWebsiteLogin: vi.fn(),
  requestTabHelp: vi.fn(),
  dispatch: vi.fn(),
  executeTasks: vi.fn(),
  cleanupMind: vi.fn(),
  protectMemory: vi.fn(),
  reviewMemory: vi.fn(),
  liveMindCapabilities: null,
  chooseName: vi.fn(),
  worldStatus: vi.fn(),
  worldProject: vi.fn(),
  worldAugment: vi.fn(),
  worldSay: vi.fn(),
  observeWorld: vi.fn(),
  listUserActions: vi.fn(),
  listArtists: vi.fn(),
  fileIssue: vi.fn(),
  listIssues: vi.fn(),
  adoptFoundation: vi.fn(),
  getFoundationByRef: vi.fn(),
  listFoundations: vi.fn(),
  promoteFoundation: vi.fn(),
  recordFoundation: vi.fn(),
  ensureInstanceId: vi.fn(),
  delegateSandbox: vi.fn(),
  interactRiddle: vi.fn(),
  decideAdHoc: vi.fn(),
  // Characterization handlers for the per-kind dispatch cases below.
  adapter: Object.fromEntries([
    'describeSandbox', 'auditFix', 'auditNext', 'auditRead', 'auditRecord', 'assertAuditAccess',
    'thinkingCatalog', 'requestThinking', 'localContextCatalog', 'adjustLocalContext', 'maintenanceContext',
    'recipeManagement', 'executeRecipe', 'getRecipeByName', 'resolveRecipeInvocation',
    'worldChat', 'inspectScene', 'destinations', 'visit', 'visitChat', 'leave',
    'listControllers', 'describeControllers', 'getControllerInstall', 'armController', 'installController', 'retireController',
  ].map((name) => [name, vi.fn()])),
}));

vi.mock('../adHocDecision.js', () => ({ decideAdHoc: (...args) => mocks.decideAdHoc(...args) }));
vi.mock('../portosMetrics/report.js', () => ({ getPortosMetricsReport: async () => ({ schema: 'portos.metrics', version: 1, post: { status: 'disabled' } }) }));
vi.mock('../persistent/persistentMindManagedApps.js', () => ({ readPersistentMindManagedApps: async () => [{ id: 'example', granted: true, forge: 'github' }] }));

vi.mock('../sandboxDelegation.js', () => ({
  delegateSandbox: (...args) => mocks.delegateSandbox(...args),
  describeSandboxDelegation: (...args) => mocks.adapter.describeSandbox(...args),
}));
vi.mock('../persistent/persistentMindProcessAudit.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertProcessAuditAccess: (...args) => mocks.adapter.assertAuditAccess(...args),
  recordProcessAuditFix: (...args) => mocks.adapter.auditFix(...args),
  nextProcessAuditBatch: (...args) => mocks.adapter.auditNext(...args),
  readProcessAuditExcerpt: (...args) => mocks.adapter.auditRead(...args),
  recordProcessAuditOutcome: (...args) => mocks.adapter.auditRecord(...args),
}));
vi.mock('../persistent/persistentMindThinkingRequests.js', () => ({
  getPersistentMindThinkingRequestCatalog: (...args) => mocks.adapter.thinkingCatalog(...args),
  requestPersistentMindThinkingPreset: (...args) => mocks.adapter.requestThinking(...args),
}));
vi.mock('../persistent/persistentMindLocalContext.js', () => ({
  getPersistentMindLocalContextCatalog: (...args) => mocks.adapter.localContextCatalog(...args),
  adjustPersistentMindLocalContext: (...args) => mocks.adapter.adjustLocalContext(...args),
}));
vi.mock('../persistent/persistentMindMaintenanceContext.js', () => ({
  readPersistentMindMaintenanceContext: (...args) => mocks.adapter.maintenanceContext(...args),
}));
vi.mock('../mindToolRecipeRuntime.js', async (importOriginal) => ({
  ...(await importOriginal()),
  currentMindAuthority: async (authority) => mocks.liveMindCapabilities ? { ...authority, capabilities: mocks.liveMindCapabilities } : authority,
  executeRecipeManagement: (...args) => mocks.adapter.recipeManagement(...args),
  executeRecipe: (...args) => mocks.adapter.executeRecipe(...args),
  resolveRecipeInvocation: (...args) => mocks.adapter.resolveRecipeInvocation(...args),
}));
vi.mock('../mindToolRecipes.js', () => ({ getRecipeByName: (...args) => mocks.adapter.getRecipeByName(...args) }));
vi.mock('../eidoverse/eidoverseTravel.js', () => ({
  listEidoverseDestinations: (...args) => mocks.adapter.destinations(...args),
  visitEidoversePeer: (...args) => mocks.adapter.visit(...args),
  eidoverseVisitChat: (...args) => mocks.adapter.visitChat(...args),
  leaveEidoversePeer: (...args) => mocks.adapter.leave(...args),
}));
vi.mock('../eidoverse/eidoverseControllerRegistry.js', () => ({
  describeControllerDefinitions: (...args) => mocks.adapter.describeControllers(...args),
}));

const specs = [
  {
    type: 'function',
    function: {
      name: 'brain_search',
      description: 'Search Brain records. Longer voice-only instructions are omitted.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'brain_capture',
      description: 'Capture a Brain record.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calendar_today',
      description: 'List today calendar events.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'time_now',
      description: 'Return the current time.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

vi.mock('../voice/tools.js', () => ({
  getToolSpecs: () => specs,
  getToolSpecsForIntent: () => ({ specs, activeGroups: new Set() }),
  dispatchTool: (...args) => mocks.dispatch(...args),
  isOutsideTextTool: (name) => ['brain_search', 'calendar_today'].includes(name),
}));
vi.mock('../persistent/persistentMindTaskCapability.js', () => ({
  executePersistentMindTaskRequests: (...args) => mocks.executeTasks(...args),
}));
vi.mock('../persistent/persistentMindIssueCapability.js', () => ({
  filePersistentMindIssue: (...args) => mocks.fileIssue(...args),
  listPersistentMindIssues: (...args) => mocks.listIssues(...args),
}));
vi.mock('../persistent/persistentMindContext.js', () => ({ reviewPersistentMindMemory: (...args) => mocks.reviewMemory(...args), choosePersistentMindName: (...args) => mocks.chooseName(...args), protectPersistentMindMemory: (...args) => mocks.protectMemory(...args) }));
vi.mock('../persistent/persistentMindMaintenance.js', () => ({
  cleanupPersistentMind: (...args) => mocks.cleanupMind(...args),
}));
vi.mock('../eidoverse/eidoverseObservationLedger.js', () => ({
  observeEidoverseWorld: (...args) => mocks.observeWorld(...args),
}));
vi.mock('../eidoverse/eidoverseWorld.js', () => ({
  getEidoverseWorldStatus: (...args) => mocks.worldStatus(...args),
  projectEidoverseWorld: (...args) => mocks.worldProject(...args),
  augmentEidoverseWorld: (...args) => mocks.worldAugment(...args),
  sayInEidoverseWorld: (...args) => mocks.worldSay(...args),
  readEidoverseWorldChat: (...args) => mocks.adapter.worldChat(...args),
  inspectEidoverseScene: (...args) => mocks.adapter.inspectScene(...args),
}));
vi.mock('../eidoverse/eidoverseControllerRuntime.js', async () => ({
  summarizeControllerInstall: (await import('../../lib/eidoverse/eidoverseControllers.js')).summarizeControllerInstall,
  interactEidoverseRiddleLedger: (...args) => mocks.interactRiddle(...args),
  listEidoverseControllers: (...args) => mocks.adapter.listControllers(...args),
  getEidoverseControllerInstall: (...args) => mocks.adapter.getControllerInstall(...args),
  setEidoverseControllerArmed: (...args) => mocks.adapter.armController(...args),
  installEidoverseController: (...args) => mocks.adapter.installController(...args),
  retireEidoverseController: (...args) => mocks.adapter.retireController(...args),
}));
vi.mock('../eidoverse/eidoverseFoundationLedger.js', () => ({
  adoptEidoverseFoundation: (...args) => mocks.adoptFoundation(...args),
  getEidoverseFoundationByRef: (...args) => mocks.getFoundationByRef(...args),
  listEidoverseFoundations: (...args) => mocks.listFoundations(...args),
  promoteEidoverseFoundation: (...args) => mocks.promoteFoundation(...args),
  recordEidoverseFoundation: (...args) => mocks.recordFoundation(...args),
}));
vi.mock('../instanceIdentity.js', () => ({
  ensureInstanceId: (...args) => mocks.ensureInstanceId(...args),
}));
vi.mock('../artists/index.js', async () => ({
  listArtists: (...args) => mocks.listArtists(...args),
  buildSubmissionProfile: (await vi.importActual('../artists/logic.js')).buildSubmissionProfile,
}));
vi.mock('../privacy/privacyWebsiteLogins.js', () => ({
  listWebsiteLogins: (...args) => mocks.listWebsiteLogins(...args),
}));
vi.mock('../browserVaultFill.js', () => ({
  fillWebsiteLogin: (...args) => mocks.fillWebsiteLogin(...args),
}));
vi.mock('../browser/helpRequests.js', () => ({
  requestTabHelp: (...args) => mocks.requestTabHelp(...args),
}));
vi.mock('../userActions.js', () => ({
  listUserActions: (...args) => mocks.listUserActions(...args),
}));
// Only the progressive tool-exposure lease (#7624) reaches cosState.js
// directly — every other adapter's own state access goes through a mock
// above. A bare, mutable in-memory root keeps every existing executeCosToolCall
// test hermetic instead of touching the real state file.
vi.mock('./cosState.js', () => ({
  loadState: vi.fn(async () => mocks.root),
  saveState: vi.fn(async (root) => { mocks.root = root; }),
  withStateLock: vi.fn(async (fn) => fn()),
}));

import { buildEidoverseWorldSignals } from '../../lib/eidoverse/eidoverseWorldSignals.js';
import { buildEidoverseObservation } from '../../lib/eidoverse/eidoverseObservation.js';
import { DEFAULT_TOOL_ACTIVATION_RETENTION_TURNS } from '../../lib/persistent/persistentMindToolActivation.js';
import {
  __testing,
  buildPersistentMindToolPrompt,
  executeCosToolCall,
  formatCosToolCatalog,
  getCosToolCatalog,
} from './cosToolRegistry.js';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.liveMindCapabilities = null;
  __testing.toolCalls.clear();
  __testing.toolCallFingerprints.clear();
  mocks.root = { persistentMind: { toolActivation: { leases: {}, lastAgedTurnId: null } } };
  mocks.dispatch.mockResolvedValue({ ok: true });
  mocks.executeTasks.mockResolvedValue([{ success: true, task: { id: 'task-1' }, duplicate: false }]);
  mocks.cleanupMind.mockResolvedValue({ ok: true, success: true, state: 'completed', historyEventsCleared: 8 });
  mocks.worldStatus.mockResolvedValue({ world: 'portos', presence: { connected: true } });
  mocks.worldProject.mockResolvedValue({ success: true, summary: { operationCount: 2 } });
  mocks.worldAugment.mockResolvedValue({ success: true, applied: 1 });
  mocks.worldSay.mockResolvedValue({ success: true, world: 'portos' });
});

describe('cosToolRegistry', () => {
  it('gates explicit riddle actions on both controller grants and returns the runtime delivery verdict', async () => {
    const call = { requestId: 'example-riddle', name: 'eidoverse.riddle', arguments: {
      id: 'example-game', action: 'reveal', expectedRevision: 2,
    } };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(mocks.interactRiddle).not.toHaveBeenCalled();
    mocks.interactRiddle.mockResolvedValue({ outcome: 'applied', install: { id: 'example-game', state: { revision: 3, revealed: true } },
      delivery: { status: 'refused', delivered: 0, reason: 'Synthetic refusal' }, reasons: [] });
    const result = await executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true, installEidoverseControllers: true } } });
    expect(result.result).toMatchObject({ outcome: 'applied', install: { state: { revision: 3, revealed: true } }, delivery: { status: 'refused' } });
    expect(mocks.interactRiddle).toHaveBeenCalledWith(call.arguments, expect.any(Object));
    const catalog = getCosToolCatalog({ scope: 'mind', capabilities: { manageEidoverse: true, installEidoverseControllers: true } });
    for (const format of ['openai', 'anthropic']) {
      const exported = formatCosToolCatalog(catalog, format).tools.find((tool) => (tool.function?.name || tool.name) === 'eidoverse_riddle');
      const parameters = exported.function?.parameters || exported.input_schema;
      expect(parameters).toMatchObject({ type: 'object', required: ['id', 'expectedRevision', 'action'], additionalProperties: false });
      expect(parameters).not.toHaveProperty('oneOf');
      expect(parameters.properties.action.enum).toEqual(['offer', 'guess', 'reveal']);
    }
  });
  it('delivers bounded stopped-task reasons under the observation grant without enabling reports', async () => {
    const tasks = Array.from({ length: 2 }, (_, index) => ({ id: `invented-task-${index}`,
      status: 'blocked', metadata: { blockedCategory: 'user-terminated' } }));
    mocks.observeWorld.mockImplementation(async () => buildEidoverseObservation({
      source: buildEidoverseWorldSignals({ agents: [], taskState: { tasks } }, { includeAttentionReasons: true }),
    }).report);
    const call = { requestId: 'observe-stopped-tasks', name: 'eidoverse.observe', arguments: {} };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: {} } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(mocks.observeWorld).not.toHaveBeenCalled();
    const authority = { scope: 'mind', capabilities: { manageEidoverse: true }, reportAccess: false };
    const observed = await executeCosToolCall({ call, authority });
    expect(observed.result.places.find((place) => place.id === 'agents').attentionSignals).toEqual([
      { source: 'tasks', severity: 'error', signalCount: 2,
        reasons: [{ code: 'task_user_terminated', affectedCount: 2 }] },
    ]);
    await expect(executeCosToolCall({ call: { requestId: 'report-still-disabled', name: 'reports.read',
      arguments: {} }, authority })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(tasks.every((task) => task.status === 'blocked')).toBe(true);
  });

  it('requires the independent delegation grant, validates the packet, and replays one accepted proposal', async () => {
    const call = { requestId: 'sandbox-1', name: 'sandbox.delegate', arguments: {
      providerId: 'free-api', model: 'openrouter/free', kind: 'text', task: 'Write a greeting',
      context: 'One friendly sentence.', criteria: ['Greet the reader.'],
    } };
    const authority = { scope: 'mind', capabilities: { delegateSandbox: true } };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { createTasks: true } } })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call, authority: { ...authority, scope: 'agent' } })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
    await expect(executeCosToolCall({ call: { ...call, arguments: { ...call.arguments, shell: 'run' } }, authority })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
    mocks.delegateSandbox.mockResolvedValue({ ok: true, outcome: 'accepted', trusted: false, proposal: 'Hello.' });
    const first = await executeCosToolCall({ call, authority });
    expect(first).toMatchObject({ state: 'completed', result: { trusted: false, proposal: 'Hello.' } });
    expect(await executeCosToolCall({ call, authority })).toMatchObject({ duplicate: true });
    expect(mocks.delegateSandbox).toHaveBeenCalledTimes(1);
    expect(mocks.executeTasks).not.toHaveBeenCalled();
    expect(await buildPersistentMindToolPrompt({ delegateSandbox: true, toolExposureAllSchemas: true })).toContain('sandbox.delegate');
  });
  it('allows only a bounded mind-owned naming action under manageMind and deduplicates retries', async () => {
    const call = { requestId: 'name-1', name: 'mind.choose-name', arguments: { name: 'Example Star' } };
    const authority = { scope: 'mind', capabilities: { manageMind: true } };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { writePortos: true } } })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call, authority: { ...authority, scope: 'agent' } })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
    for (const args of [{ name: '' }, { name: 'x'.repeat(65) }, { name: 'Example', mindId: 'other' }, { name: 'Bad\nName' }]) {
      await expect(executeCosToolCall({ call: { ...call, arguments: args }, authority })).rejects.toBeDefined();
    }
    mocks.chooseName.mockResolvedValue({ ok: true, success: true, name: 'Example Star', previousName: null });
    const first = await executeCosToolCall({ call, authority });
    expect(first).toMatchObject({ state: 'completed', result: { name: 'Example Star' } });
    await executeCosToolCall({ call, authority });
    expect(mocks.chooseName).toHaveBeenCalledTimes(1);
  });

  it('keeps promoting a foundation out of reach of the world-management grant alone', async () => {
    const call = { requestId: 'promote-1', name: 'eidoverse.promote', arguments: { id: 'tide-beacon' } };
    // Building in the local world is not permission to publish out of it, so
    // the world grant on its own has to be refused.
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { promoteEidoverseFoundations: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    // Promotion reaches past this install, so it is never an agent-scope tool.
    await expect(executeCosToolCall({ call, authority: { scope: 'agent', capabilities: { manageEidoverse: true, promoteEidoverseFoundations: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });

    const granted = { scope: 'mind', capabilities: { manageEidoverse: true, promoteEidoverseFoundations: true } };
    mocks.promoteFoundation.mockResolvedValue({
      outcome: 'promoted', promoted: true, reasons: [], findings: [], assay: { pass: true },
      candidate: { fingerprint: 'a'.repeat(64), body: { affordance: 'example' } },
      foundation: { id: 'tide-beacon', layer: 'baseline', style: { motif: 'weathered brass' }, body: { affordance: 'example' }, updatedAt: '2026-03-04T06:00:00.000Z' },
    });
    const result = await executeCosToolCall({ call, authority: granted });

    expect(result).toMatchObject({ state: 'completed', result: { outcome: 'promoted', promoted: true } });
    expect(mocks.promoteFoundation).toHaveBeenCalledWith('tide-beacon');
    // The install's cosmetics and the packaged envelope must not ride back
    // into the prompt just because the mind asked to publish.
    expect(JSON.stringify(result.result)).not.toContain('weathered brass');
    expect(result.result.candidate).toBeNull();
  });

  it('stamps a mind-authored foundation as vernacular with authorKind "mind", never the caller\'s claim', async () => {
    const call = {
      requestId: 'record-1',
      name: 'eidoverse.record',
      arguments: {
        id: 'lantern-arcade', kind: 'district-template', title: 'Lantern Arcade', summary: 'A row of lanterns around the plaza.',
        body: { layoutId: 'radial-ring' }, authorKind: 'user',
      },
    };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { promoteEidoverseFoundations: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call, authority: { scope: 'agent', capabilities: { manageEidoverse: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });

    mocks.ensureInstanceId.mockResolvedValue('instance-example');
    mocks.recordFoundation.mockResolvedValue({
      id: 'lantern-arcade', layer: 'vernacular', kind: 'district-template', title: 'Lantern Arcade', summary: 'A row of lanterns around the plaza.',
      contributionId: 'district-template:lantern-arcade', updatedAt: '2026-03-04T06:00:00.000Z', promotedAt: null, assay: null, candidate: null,
    });
    const result = await executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } });

    expect(result).toMatchObject({ state: 'completed', result: { foundation: { id: 'lantern-arcade', layer: 'vernacular' } } });
    expect(mocks.recordFoundation).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'lantern-arcade', authorKind: 'mind' }),
      { originInstanceId: 'instance-example' },
    );
  });

  // The gap #7626 closed: the list projection omits every body, and before the
  // read-one tool existed there was no other way for a mind to obtain one — so
  // a peer's contribution was legible to the human in the panel and
  // structurally unobtainable by every Mind on the install that inherited it.
  it('keeps bodies out of the foundation LIST and returns one on the read-one tool', async () => {
    const authority = { scope: 'mind', capabilities: { manageEidoverse: true } };
    const inherited = {
      id: 'tide-beacon', layer: 'baseline', kind: 'controller', title: 'Tide Beacon', summary: 'Pulses between wakes.',
      body: { controller: { definitionId: 'ambient-beacon', config: { label: 'harbor' } } },
      disclosure: { requires: [], effects: ['speaks a pulse'], license: null, notes: null },
      style: { motif: 'weathered brass' },
      inheritance: { type: 'inherited-from', originInstanceId: 'instance-aaaa', foundationId: 'tide-beacon', fingerprint: 'a'.repeat(64), packagedAt: '2026-03-01T01:00:00.000Z', sourceInstanceId: 'instance-peer-one', inheritedAt: '2026-03-02T00:00:00.000Z' },
    };

    mocks.listFoundations.mockResolvedValue({ counts: { vernacular: 0, baseline: 1, candidates: 0, inherited: 1 }, foundations: [inherited] });
    const listed = await executeCosToolCall({ call: { requestId: 'list-1', name: 'eidoverse.foundations', arguments: {} }, authority });
    // Kilobytes of substance per entry, riding into every turn that asks what
    // exists here, to answer a question about ids.
    expect(listed.result.foundations[0].body).toBeUndefined();
    expect(JSON.stringify(listed.result)).not.toContain('ambient-beacon');

    mocks.getFoundationByRef.mockResolvedValue(inherited);
    const read = await executeCosToolCall({
      call: { requestId: 'read-1', name: 'eidoverse.foundation', arguments: { id: 'tide-beacon', originInstanceId: 'instance-aaaa' } },
      authority,
    });

    expect(mocks.getFoundationByRef).toHaveBeenCalledWith({ id: 'tide-beacon', originInstanceId: 'instance-aaaa' });
    expect(read.result.foundation).toMatchObject({
      id: 'tide-beacon',
      body: { controller: { definitionId: 'ambient-beacon', config: { label: 'harbor' } } },
      disclosure: { effects: ['speaks a pulse'] },
    });
    // This install's cosmetics stay local in BOTH projections.
    expect(JSON.stringify(read.result)).not.toContain('weathered brass');
  });

  it('gates adopting a peer\'s controller on the controller-install grant, not the world grant alone', async () => {
    const call = { requestId: 'adopt-1', name: 'eidoverse.adopt', arguments: { id: 'tide-beacon', originInstanceId: 'instance-aaaa' } };
    // Adopting stands a peer's contribution up as something that RUNS here, so
    // it is at least as consequential as installing a shipped controller and
    // carries the same grant on top of manageEidoverse.
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });

    const granted = { scope: 'mind', capabilities: { manageEidoverse: true, installEidoverseControllers: true } };
    mocks.adoptFoundation.mockResolvedValue({
      outcome: 'adopted', reasons: [],
      install: { id: 'tide-beacon', controllerId: 'ambient-beacon', armed: false, deliverEffects: false, state: { ticks: 0 }, derivedFrom: { type: 'derived-from', originInstanceId: 'instance-aaaa', foundationId: 'tide-beacon', fingerprint: 'a'.repeat(64), derivedAt: '2026-03-02T00:00:00.000Z' } },
    });

    const result = await executeCosToolCall({ call, authority: granted });

    expect(mocks.adoptFoundation).toHaveBeenCalledWith({ id: 'tide-beacon', originInstanceId: 'instance-aaaa' }, { installedBy: 'mind' });
    expect(result.result).toMatchObject({ outcome: 'adopted', install: { armed: false, deliverEffects: false } });
    // The edge is what makes adoption the attribution-keeping re-use path, so
    // it has to survive the prompt-shaped projection.
    expect(result.result.install.derivedFrom).toMatchObject({ originInstanceId: 'instance-aaaa' });
  });

  it('no longer offers a contribution list for a foundation to bind to, and still serves the creative catalog', async () => {
    // #7625: naming a registered contribution was sufficient to clear the
    // promote gate, so advertising the ids to a mind was advertising the hole.
    // `eidoverse.controllers` is what a mind needs now — which behaviours this
    // install ships for a `controller` body to name.
    await expect(executeCosToolCall({
      call: { requestId: 'contrib-1', name: 'eidoverse.contributions', arguments: {} },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
    })).rejects.toThrow(/Unknown tool/);

    const catalog = await executeCosToolCall({
      call: { requestId: 'catalog-1', name: 'eidoverse.creative-catalog', arguments: {} },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
    });
    expect(catalog.result.materials.length).toBeGreaterThan(0);
    expect(catalog.result.materials[0].colorHex).toMatch(/^#[0-9a-f]{6}$/i);
    expect(catalog.result.layouts.map((layout) => layout.id)).toContain('radial-ring');
  });

  it('computes a named layout into augment-ready operations, deterministically', async () => {
    const call = {
      requestId: 'place-1',
      name: 'eidoverse.place-layout',
      arguments: { layoutId: 'radial-ring', anchor: [1, 0, 2], propCount: 3, seed: 'plaza', assetPath: 'eidoverse/assets/models/lantern.glb', idPrefix: 'plaza' },
    };
    const first = await executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } });
    const second = await executeCosToolCall({ call: { ...call, requestId: 'place-2' }, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } });
    expect(first.result.operations).toHaveLength(3);
    expect(first.result.operations.every((op) => op.verb === 'spawn')).toBe(true);
    // Same {layoutId, anchor, seed} must yield byte-identical operations — the
    // determinism the replay claim (#7627) rests on.
    expect(second.result).toEqual(first.result);
  });

  it('drafts an eidoverse.record-ready district-template foundation from a chosen layout, material, and motif', async () => {
    const call = {
      requestId: 'draft-1',
      name: 'eidoverse.draft-foundation',
      arguments: {
        id: 'garden-arcade', title: 'Garden Arcade', summary: 'A colonnade of lanterns around the arrival plaza.',
        layoutId: 'radial-ring', materialId: 'sunbaked-clay', motifId: 'lantern-row', anchor: [4, 0, -6],
      },
    };
    const result = await executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageEidoverse: true } } });
    expect(result.result.foundation).toMatchObject({ id: 'garden-arcade', kind: 'district-template' });
    // A drafter has no `contributionId` to offer: the promote gate derives the
    // binding label from the body it replays (#7625), so naming one is refused
    // rather than quietly carried into the record.
    expect(result.result.foundation.contributionId).toBeUndefined();
    await expect(executeCosToolCall({
      call: { ...call, arguments: { ...call.arguments, contributionId: 'beacon-relay' } },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
    })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
    expect(result.result.foundation.body.placement.length).toBeGreaterThan(0);
    expect(result.result.foundation.style).toMatchObject({ materialId: 'sunbaked-clay', motifId: 'lantern-row' });
  });

  it('keeps local thinking authority separate and refuses raw configuration arguments', async () => {
    const call = { requestId: 'thinking-1', name: 'mind.request-thinking-preset', arguments: { presetId: 'local', reason: 'Try a focused pass' } };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { writePortos: true, createTasks: true } } })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call: { ...call, arguments: { ...call.arguments, endpoint: 'https://example.com' } }, authority: { scope: 'mind', capabilities: { chooseThinkingPreset: true } } })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
    await expect(executeCosToolCall({ call, authority: { scope: 'agent', capabilities: { chooseThinkingPreset: true } } })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
    expect(getCosToolCatalog({ scope: 'mind', capabilities: { chooseThinkingPreset: true } }).tools.filter((tool) => tool.granted).map((tool) => tool.name)).toEqual(['tools.activate', 'tools.deactivate', 'mind.thinking-presets', 'mind.request-thinking-preset']);
  });

  it('gates the forge-issue tools on their own grant and routes them to the issue adapter', async () => {
    const call = { requestId: 'issue-1', name: 'issues.file', arguments: { appId: 'demo-app', title: 'Add a retry', body: 'Why and where.', model: 'medium', effort: 'high' } };
    // Task authority is NOT issue authority: a mind granted one must not
    // inherit the other.
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { createTasks: true, writePortos: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call: { ...call, requestId: 'issue-2', arguments: { ...call.arguments, model: 'enormous' } }, authority: { scope: 'mind', capabilities: { fileIssues: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });

    mocks.fileIssue.mockResolvedValue({ ok: true, number: 42, url: 'https://example.com/example/demo/issues/42' });
    const result = await executeCosToolCall({ call: { ...call, requestId: 'issue-3' }, authority: { scope: 'mind', capabilities: { fileIssues: true } } });
    expect(result).toMatchObject({ name: 'issues.file', state: 'completed', result: { number: 42 } });
    expect(mocks.fileIssue).toHaveBeenCalledWith(call.arguments);
    expect(getCosToolCatalog({ scope: 'mind', capabilities: { fileIssues: true } }).tools.filter((tool) => tool.granted).map((tool) => tool.name))
      .toEqual(['tools.activate', 'tools.deactivate', 'issues.list', 'issues.file']);
  });

  it('exports a compact canonical catalog and provider translations', () => {
    const catalog = getCosToolCatalog({ scope: 'mind', capabilities: { readPortos: true } });
    expect(catalog.tools.map((tool) => tool.name)).toEqual([
      'sandbox.models', 'sandbox.delegate',
      'reports.fix', 'reports.next', 'reports.read', 'reports.record',
      'tools.activate', 'tools.deactivate',
      'mind.recipes.create', 'mind.recipes.list', 'mind.recipes.read', 'mind.recipes.update', 'mind.recipes.archive', 'mind.recipes.restore',
      'maintenance.updates', 'maintenance.task-status', 'maintenance.repair-mkserve',
      'mind.thinking-presets',
      'mind.request-thinking-preset',
      'mind.local-context',
      'mind.adjust-local-context',
      'cos.create-task',
      'issues.list',
      'issues.file',
      'mind.cleanup',
      'mind.protect-memory',
      'mind.review-memory',
      'mind.choose-name',
      'user-actions.query',
      'maintenance.refresh',
      'eidoverse.observe',
      'eidoverse.chat',
      'eidoverse.destinations',
      'eidoverse.visit',
      'eidoverse.visit-chat',
      'eidoverse.leave',
      'eidoverse.foundations',
      'eidoverse.foundation',
      'eidoverse.record',
      'eidoverse.adopt',
      'eidoverse.promote',
      'eidoverse.creative-catalog',
      'eidoverse.place-layout',
      'eidoverse.draft-foundation',
      'eidoverse.controllers',
      'eidoverse.inspect-controller',
      'eidoverse.install-controller',
      'eidoverse.arm-controller',
      'eidoverse.retire-controller',
      'eidoverse.riddle',
      'eidoverse.status',
      'eidoverse.inspect-scene',
      'eidoverse.project',
      'eidoverse.augment',
      'eidoverse.say',
      'commissions.list',
      'commissions.read',
      'commissions.options',
      'commissions.create',
      'commissions.update',
      'commissions.run',
      'commissions.delete',
      'continuity.list_ledger', 'continuity.audit_shot',
      'x-saved.list', 'x-saved.read',
      'x-saved.act',
      'x-saved.render',
      'x-saved.close',
      'media.render-draft', 'creative.sketch', 'creative.ask-taste',
      'portos.decide',
      'metrics.report',
      'brain.search',
      'brain.capture',
      'calendar.today',
      'time.now',
    ]);
    expect(catalog.tools.find((tool) => tool.name === 'brain.search').granted).toBe(true);
    expect(catalog.tools.find((tool) => tool.name === 'brain.capture').granted).toBe(false);
    const openai = formatCosToolCatalog(catalog, 'openai');
    expect(openai.tools).toEqual([
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'tools_activate' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'tools_deactivate' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'maintenance_updates' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'maintenance_task_status' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'user_actions_query' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'maintenance_refresh' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'eidoverse_chat' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'eidoverse_status' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'continuity_list_ledger' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'continuity_audit_shot' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'x_saved_list' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'x_saved_read' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'portos_decide' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'metrics_report' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'brain_search' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'calendar_today' }) }),
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'time_now' }) }),
    ]);
    const mcp = formatCosToolCatalog(catalog, 'mcp');
    expect(mcp.tools.find((tool) => tool.name === 'user_actions_query').annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  it('includes only granted tools in the Persistent Mind prompt when the all-schemas escape hatch is on', async () => {
    const prompt = await buildPersistentMindToolPrompt({ readPortos: true, toolExposureAllSchemas: true });
    // Catalog entries are JSON.stringified as `"name":"<tool>"`. A granted
    // tool's input schema may list the same token as an enum (user-actions.query
    // type `brain.capture`, #5596) — that must not be mistaken for advertising
    // the ungranted write tool.
    expect(prompt).toContain('"name":"brain.search"');
    expect(prompt).not.toContain('"name":"brain.capture"');
  });

  it('exposes the operator-action ledger to mind and agent scopes only behind readPortos', async () => {
    const agentCatalog = getCosToolCatalog({ scope: 'agent', capabilities: { readPortos: true } });
    expect(agentCatalog.tools.find((tool) => tool.providerName === 'user_actions_query').granted).toBe(true);
    // scope 'agent' + granted is exactly what agentContextMcp's
    // semanticToolsForConfig re-exports over the loopback MCP surface.
    expect(formatCosToolCatalog(agentCatalog, 'mcp').tools.map((tool) => tool.name)).toContain('user_actions_query');
    const denied = getCosToolCatalog({ scope: 'agent', capabilities: { writePortos: true } });
    expect(denied.tools.find((tool) => tool.providerName === 'user_actions_query').granted).toBe(false);
    await expect(executeCosToolCall({
      call: { requestId: 'ua-denied', name: 'user-actions.query', arguments: {} },
      authority: { scope: 'mind', capabilities: { createTasks: true } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(mocks.listUserActions).not.toHaveBeenCalled();
  });

  describe('metrics.report', () => {
    it('is a readPortos read for mind and agent principals that returns the metrics report', async () => {
      for (const scope of ['mind', 'agent']) {
        expect(getCosToolCatalog({ scope, capabilities: { readPortos: true } }).tools.find((tool) => tool.name === 'metrics.report'), scope)
          .toMatchObject({ granted: true, policy: { requiredCapabilities: ['readPortos'], sideEffect: 'read' } });
        expect(getCosToolCatalog({ scope, capabilities: { writePortos: true } }).tools.find((tool) => tool.name === 'metrics.report').granted, scope).toBe(false);
      }
      const result = await executeCosToolCall({
        call: { requestId: 'metrics-report', name: 'metrics_report', arguments: {} },
        authority: { scope: 'mind', capabilities: { readPortos: true } },
      });
      expect(result).toMatchObject({ state: 'completed', name: 'metrics.report', result: { schema: 'portos.metrics', version: 1 } });
    });
  });

  describe('portos.decide', () => {
    const decided = { ok: true, kind: 'decided', choice: 'yes', index: 0, margin: 0.6, confidence: 0.9, engine: 'jev' };
    const args = { premise: 'Synthetic text.', question: 'Is this a bug report?', options: ['yes', 'no'] };
    const call = (requestId, scope, capabilities, extra = {}) => executeCosToolCall({
      call: { requestId, name: 'portos_decide', arguments: { ...args, ...extra } },
      authority: { scope, capabilities },
    });

    it('is offered to mind and agent principals behind readPortos, as a read in the mind family, and to nobody else', () => {
      for (const scope of ['mind', 'agent']) {
        const granted = getCosToolCatalog({ scope, capabilities: { readPortos: true } }).tools.find((tool) => tool.name === 'portos.decide');
        expect(granted, scope).toMatchObject({
          providerName: 'portos_decide', granted: true,
          policy: { scopes: ['agent', 'mind'], requiredCapabilities: ['readPortos'], sideEffect: 'read', confirmation: 'none' },
        });
        const withheld = getCosToolCatalog({ scope, capabilities: { writePortos: true } });
        expect(withheld.tools.find((tool) => tool.name === 'portos.decide').granted, scope).toBe(false);
        // Only a granted tool reaches a provider: this is what the agent MCP surface and the mind prompt list.
        expect(formatCosToolCatalog(withheld, 'mcp').tools.map((tool) => tool.name)).not.toContain('portos_decide');
      }
      expect(getCosToolCatalog({ scope: 'mind' }).tools.find((tool) => tool.name === 'portos.decide').family).toBe('mind');
      expect(getCosToolCatalog({ scope: 'ui' }).tools.map((tool) => tool.name)).not.toContain('portos.decide');
      expect(getCosToolCatalog({ scope: 'voice' }).tools.map((tool) => tool.name)).not.toContain('portos.decide');
      const mcp = formatCosToolCatalog(getCosToolCatalog({ scope: 'agent', capabilities: { readPortos: true } }), 'mcp');
      expect(mcp.tools.find((tool) => tool.name === 'portos_decide')).toMatchObject({
        description: expect.stringMatching(/^Advisory only/),
        annotations: { readOnlyHint: true, destructiveHint: false },
      });
    });

    it('appears in the Persistent Mind prompt only with the grant', async () => {
      expect(await buildPersistentMindToolPrompt({ readPortos: true, toolExposureAllSchemas: true })).toContain('"name":"portos.decide"');
      expect(await buildPersistentMindToolPrompt({ createTasks: true, toolExposureAllSchemas: true })).not.toContain('portos.decide');
    });

    it('returns what the route returns and screens the text unless the agent says it is its own', async () => {
      mocks.decideAdHoc.mockResolvedValue(decided);
      const result = await call('decide-default', 'agent', { readPortos: true }, { premise: '  Synthetic text.  ' });
      expect(result).toMatchObject({ state: 'completed', name: 'portos.decide', result: decided });
      expect(mocks.decideAdHoc).toHaveBeenCalledExactlyOnceWith({ ...args, untrusted: true });

      await call('decide-own-text', 'mind', { readPortos: true }, { untrusted: false, profile: 'fast', minMargin: 0.4 });
      expect(mocks.decideAdHoc).toHaveBeenLastCalledWith({ ...args, profile: 'fast', minMargin: 0.4, untrusted: false });
    });

    it('asks a registered own-text decision by id, and refuses an id it is not offered or a question beside one', async () => {
      const ask = (requestId, input) => executeCosToolCall({
        call: { requestId, name: 'portos_decide', arguments: input }, authority: { scope: 'agent', capabilities: { readPortos: true } },
      });
      mocks.decideAdHoc.mockResolvedValue({ ...decided, choice: 'projects', index: 1 });
      expect(await ask('decide-by-id', { premise: 'Synthetic note.', decisionId: 'brain-destination' }))
        .toMatchObject({ state: 'completed', result: { kind: 'decided', choice: 'projects' } });
      expect(mocks.decideAdHoc).toHaveBeenCalledExactlyOnceWith({ premise: 'Synthetic note.', decisionId: 'brain-destination', untrusted: true });

      // The operator's mode for the decision does not let a classifier answer: a failed call that says to decide.
      mocks.decideAdHoc.mockResolvedValue({ ok: false, kind: 'unavailable', code: 'decide-decision-not-preferred' });
      expect(await ask('decide-by-id-shadow', { premise: 'Synthetic note.', decisionId: 'brain-destination' })).toMatchObject({
        state: 'failed', error: expect.stringMatching(/its mode is Shadow or Disabled\. .* \(decide-decision-not-preferred\) There is no answer: decide this yourself\./),
      });

      mocks.decideAdHoc.mockClear();
      await expect(ask('decide-by-id-ingress', { premise: 'Synthetic note.', decisionId: 'message-triage' })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
      expect(await ask('decide-by-id-and-question', { ...args, decisionId: 'brain-destination' })).toMatchObject({ state: 'failed' });
      expect(await ask('decide-nothing-asked', { premise: 'Synthetic note.' })).toMatchObject({ state: 'failed' });
      expect(mocks.decideAdHoc).not.toHaveBeenCalled();
    });

    it('reports an abstention as a completed call with no choice, and a refusal as a failed call that says to decide', async () => {
      const abstained = { ok: true, kind: 'abstained', choice: null, index: null, margin: 0.1, confidence: null, engine: 'jev' };
      mocks.decideAdHoc.mockResolvedValueOnce(abstained);
      expect(await call('decide-abstained', 'agent', { readPortos: true })).toMatchObject({ state: 'completed', result: abstained });

      mocks.decideAdHoc.mockResolvedValueOnce({ ok: false, kind: 'unavailable', code: 'classifiers-not-installed' });
      const refused = await call('decide-refused', 'agent', { readPortos: true }, { profile: 'fast' });
      expect(refused).toMatchObject({
        state: 'failed',
        error: expect.stringMatching(/No decision-classifier engine .* \(classifiers-not-installed\) There is no answer: decide this yourself\./),
        result: { ok: false, kind: 'unavailable', code: 'classifiers-not-installed' },
      });
      expect(refused.result.choice).toBeUndefined();
    });

    it('refuses a principal without the grant, a scope it is not offered to and arguments outside the contract', async () => {
      await expect(call('decide-ungranted', 'mind', { createTasks: true })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
      await expect(call('decide-ui', 'ui', {})).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
      await expect(call('decide-one-option', 'agent', { readPortos: true }, { options: ['only'] })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
      await expect(call('decide-hypothesis', 'agent', { readPortos: true }, { hypotheses: ['a', 'b'] })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
      // The unique-options rule lives on the Zod schema, which the adapter applies after the registry's JSON Schema check.
      expect(await call('decide-repeated', 'agent', { readPortos: true }, { options: ['same', 'same '] })).toMatchObject({ state: 'failed' });
      expect(mocks.decideAdHoc).not.toHaveBeenCalled();
    });
  });

  it('lets a granted external agent read the curated artist profile without filling its gaps', async () => {
    const mcp = formatCosToolCatalog(getCosToolCatalog({ scope: 'agent', capabilities: { readPortos: true } }), 'mcp');
    expect(mcp.tools.find((tool) => tool.name === 'music_artist_profile').annotations).toMatchObject({ readOnlyHint: true });
    expect(getCosToolCatalog({ scope: 'agent', capabilities: {} }).tools.find((tool) => tool.name === 'music.artist-profile').granted).toBe(false);
    mocks.listArtists.mockResolvedValue([
      { id: 'artist-1', name: 'Nova Vale', bioShort: 'Writes folk songs.', aiStatement: 'Music generated with a model; lyrics are mine.' },
      { id: 'artist-2', name: 'Other Persona' },
    ]);
    const result = await executeCosToolCall({
      call: { requestId: 'artist-read', name: 'music.artist-profile', arguments: { name: 'nova vale' } },
      authority: { scope: 'agent', capabilities: { readPortos: true } },
    });
    expect(result.state).toBe('completed');
    expect(result.result.artists).toHaveLength(1);
    expect(result.result.artists[0].profile).toMatchObject({ name: 'Nova Vale', bioShort: 'Writes folk songs.', creditName: '' });
    expect(result.result.artists[0].missing).toContain('Name for credits');
    expect(result.result.artists[0].markdown).toContain('- AI process statement: Music generated with a model; lyrics are mine.');

    const none = await executeCosToolCall({
      call: { requestId: 'artist-none', name: 'music.artist-profile', arguments: { name: 'Nobody' } },
      authority: { scope: 'agent', capabilities: { readPortos: true } },
    });
    expect(none.result).toMatchObject({ artists: [], note: expect.stringContaining('No artist named "Nobody"') });
  });

  it('asks for help with a tab under the PortOS updates grant, and returns no part of the tab (#28165)', async () => {
    const call = (requestId, args = { targetId: 'TAB1', reason: 'Sign in to Example' }) => ({ requestId, name: 'browser.request_human', arguments: args });
    const granted = { scope: 'agent', capabilities: { writePortos: true } };
    expect(getCosToolCatalog({ scope: 'mind' }).tools.some((tool) => tool.name === 'browser.request_human')).toBe(false);
    await expect(executeCosToolCall({ call: call('help-denied'), authority: { scope: 'agent', capabilities: { readPortos: true } } }))
      .rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    for (const [id, args] of [['help-long', { targetId: 'TAB1', reason: 'x'.repeat(201) }], ['help-extra', { targetId: 'TAB1', reason: 'Sign in', text: 'typed' }]]) {
      await expect(executeCosToolCall({ call: call(id, args), authority: granted })).rejects.toMatchObject({ status: 400 });
    }
    expect(mocks.requestTabHelp).not.toHaveBeenCalled();

    mocks.requestTabHelp.mockResolvedValue({ targetId: 'TAB1', status: 'waiting' });
    const asked = await executeCosToolCall({ call: call('help-ok'), authority: granted });
    expect(mocks.requestTabHelp).toHaveBeenCalledExactlyOnceWith({ targetId: 'TAB1', reason: 'Sign in to Example' });
    expect(asked.result).toEqual({ targetId: 'TAB1', status: 'waiting' });
  });

  describe('model-blind browser vault tools (#17397)', () => {
    const LOGIN_ID = '00000000-0000-4000-8000-0000000000dd';
    const fillCall = (requestId) => ({ requestId, name: 'browser.vault.fill', arguments: { targetId: 'tab-1', loginId: LOGIN_ID, fields: ['password'] } });

    it('stays default-off for agents, absent for the mind, and never rides readPortos/writePortos', async () => {
      const agentTools = getCosToolCatalog({ scope: 'agent', capabilities: { readPortos: true, writePortos: true } }).tools;
      for (const name of ['browser.vault.list', 'browser.vault.fill']) {
        expect(agentTools.find((tool) => tool.name === name).granted).toBe(false);
      }
      expect(getCosToolCatalog({ scope: 'mind' }).tools.some((tool) => tool.name.startsWith('browser.vault.'))).toBe(false);
      await expect(executeCosToolCall({
        call: fillCall('vault-denied'), authority: { scope: 'agent', capabilities: { readPortos: true, writePortos: true } },
      })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
      await expect(executeCosToolCall({
        call: fillCall('vault-mind'), authority: { scope: 'mind', capabilities: { browserVaultFill: true } },
      })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
      await expect(executeCosToolCall({ call: fillCall('vault-ui'), authority: { scope: 'ui', authenticated: false } }))
        .rejects.toMatchObject({ code: 'TOOL_AUTH_REQUIRED' });
      expect(mocks.fillWebsiteLogin).not.toHaveBeenCalled();
    });

    it('lists login metadata across subjects and dispatches a granted fill', async () => {
      const mcp = formatCosToolCatalog(getCosToolCatalog({ scope: 'agent', capabilities: { browserVaultFill: true } }), 'mcp');
      expect(mcp.tools.find((tool) => tool.name === 'browser_vault_list').annotations).toMatchObject({ readOnlyHint: true });
      expect(mcp.tools.find((tool) => tool.name === 'browser_vault_fill').annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });

      mocks.listWebsiteLogins.mockResolvedValue([{ id: LOGIN_ID, label: 'Example', origins: ['https://example.com'], maskedUsername: 'a•••@example.com', hasTotp: false }]);
      const listed = await executeCosToolCall({
        call: { requestId: 'vault-list', name: 'browser.vault.list', arguments: { origin: 'https://example.com' } },
        authority: { scope: 'agent', capabilities: { browserVaultFill: true } },
      });
      expect(listed.result.logins).toHaveLength(1);
      expect(mocks.listWebsiteLogins).toHaveBeenCalledWith({ origin: 'https://example.com', allSubjects: true });

      mocks.fillWebsiteLogin.mockResolvedValue({ ok: true, loginId: LOGIN_ID, targetId: 'tab-1', origin: 'https://example.com', filledFields: ['password'] });
      const filled = await executeCosToolCall({ call: fillCall('vault-fill'), authority: { scope: 'agent', capabilities: { browserVaultFill: true } } });
      expect(filled.state).toBe('completed');
      expect(mocks.fillWebsiteLogin).toHaveBeenCalledWith({ targetId: 'tab-1', loginId: LOGIN_ID, fields: ['password'] });
    });

    it('redacts a registered ephemeral secret from any tool result or error', async () => {
      const { registerEphemeralSecret, clearEphemeralSecrets } = await import('../../lib/secretText.js');
      registerEphemeralSecret('pw-echoed-by-adapter-3310', { ttlMs: 60_000 });
      try {
        mocks.listWebsiteLogins.mockResolvedValue([{ id: LOGIN_ID, label: 'pw-echoed-by-adapter-3310' }]);
        const listed = await executeCosToolCall({
          call: { requestId: 'vault-echo', name: 'browser.vault.list', arguments: {} },
          authority: { scope: 'agent', capabilities: { browserVaultFill: true } },
        });
        expect(listed.result.logins[0].label).toBe('[REDACTED]');
        mocks.fillWebsiteLogin.mockRejectedValue(new Error('page said pw-echoed-by-adapter-3310'));
        const failed = await executeCosToolCall({ call: fillCall('vault-echo-fail'), authority: { scope: 'agent', capabilities: { browserVaultFill: true } } });
        expect(failed).toMatchObject({ state: 'failed', error: 'page said [REDACTED]' });
      } finally { clearEphemeralSecrets(); }
    });
  });

  it('returns bounded ledger events with source reduced to route identity', async () => {
    mocks.listUserActions.mockResolvedValue([
      {
        id: 'evt-1', happenedAt: '2026-09-01T00:00:02.000Z', type: 'cos.schedule.trigger', actor: 'user',
        summary: "Ran scheduled task 'branch-reconcile' on demand", target: 'branch-reconcile', targetName: null,
        payload: { taskType: 'branch-reconcile', prompt: 'use sk-abcdefghijklmnopqrstuvwx for deploy' },
        source: { route: '/api/cos/schedule/trigger', method: 'POST', service: 'taskSchedule', file: '/home/alice/portos/server.js' },
      },
      {
        id: 'evt-2', happenedAt: '2026-09-01T00:00:01.000Z', type: 'settings.update', actor: 'user',
        summary: 'Updated settings with token ghp_abcdefghijklmnopqrstuv inside',
        targetName: 'uses sk-abcdefghijklmnopqrstuvwx here',
        payload: {}, source: { service: 'settings', fn: 'save' },
      },
      {
        id: 'evt-3', happenedAt: '2026-09-01T00:00:00.000Z', type: 'cos.task.create', actor: 'user',
        summary: 'Queued task', payload: {}, source: {},
      },
    ]);
    const result = await executeCosToolCall({
      call: { requestId: 'ua-read', name: 'user-actions.query', arguments: { actor: 'user', limit: 2 } },
      authority: { scope: 'mind', capabilities: { readPortos: true } },
    });
    // Fetches one extra row so a full page reports truncation honestly.
    expect(mocks.listUserActions).toHaveBeenCalledWith({ actor: 'user', limit: 3 });
    expect(result.state).toBe('completed');
    expect(result.result.truncated).toBe(true);
    expect(result.result.events).toHaveLength(2);
    expect(result.result.events[0]).toMatchObject({
      type: 'cos.schedule.trigger',
      target: 'branch-reconcile',
      source: { route: '/api/cos/schedule/trigger', method: 'POST' },
    });
    // A `{ service, fn }` source (and any filesystem path) never crosses out.
    expect(result.result.events[1].source).toEqual({});
    expect(JSON.stringify(result.result)).not.toContain('/home/alice');
    // Free-text projections get the value-side credential scrub — payload
    // string values included (record-time redaction is key-based only).
    expect(result.result.events[1].summary).toBe('Updated settings with token [REDACTED] inside');
    expect(result.result.events[1].targetName).toBe('uses [REDACTED] here');
    expect(result.result.events[0].payload.prompt).toBe('use [REDACTED] for deploy');
  });

  it('rejects an unparseable date filter with field attribution', async () => {
    mocks.listUserActions.mockResolvedValue([]);
    const result = await executeCosToolCall({
      call: { requestId: 'ua-bad-date', name: 'user-actions.query', arguments: { from: 'last tuesday-ish' } },
      authority: { scope: 'mind', capabilities: { readPortos: true } },
    });
    expect(result.state).toBe('failed');
    expect(result.error).toContain("Invalid 'from'");
    expect(mocks.listUserActions).not.toHaveBeenCalled();
  });

  it('clamps the ledger query limit to 100 and rejects unknown filters', async () => {
    mocks.listUserActions.mockResolvedValue([]);
    const result = await executeCosToolCall({
      call: { requestId: 'ua-clamp', name: 'user-actions.query', arguments: { limit: 500 } },
      authority: { scope: 'mind', capabilities: { readPortos: true } },
    });
    expect(result.state).toBe('completed');
    expect(result.result).toEqual({ events: [], truncated: false });
    expect(mocks.listUserActions).toHaveBeenCalledWith({ limit: 101 });
    await expect(executeCosToolCall({
      call: { requestId: 'ua-bad', name: 'user-actions.query', arguments: { sql: 'DROP TABLE' } },
      authority: { scope: 'mind', capabilities: { readPortos: true } },
    })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
  });

  it('validates arguments and executes an allowed read', async () => {
    const signal = new AbortController().signal;
    const result = await executeCosToolCall({
      call: { requestId: 'read-1', name: 'brain.search', arguments: { query: 'example' } },
      authority: { scope: 'ui', authenticated: false },
      context: { signal },
    });
    expect(result.state).toBe('completed');
    expect(mocks.dispatch).toHaveBeenCalledWith('brain_search', { query: 'example' }, { sideEffects: [], signal, hasHostControl: expect.any(Function) });
    expect(mocks.dispatch.mock.calls[0][2].hasHostControl()).toBe(false);
  });

  it('derives the voice adapter grant from a validated principal, never the arguments', async () => {
    await executeCosToolCall({
      call: { requestId: 'authorized-write', name: 'brain.capture', arguments: { text: 'example' } },
      authority: { scope: 'mind', capabilities: { writePortos: true } },
    });
    expect(mocks.dispatch.mock.calls[0][2].hasHostControl()).toBe(true);
    await executeCosToolCall({
      call: { requestId: 'voice-read', name: 'brain.search', arguments: { query: 'example' } },
      authority: { scope: 'voice', authenticated: true },
      context: { hasHostControl: () => true },
    });
    expect(mocks.dispatch.mock.calls[1][2].hasHostControl()).toBe(false);
  });

  it('labels outside-text voice results for coding agents and leaves other results unchanged', async () => {
    const invite = { events: [{ title: 'Example invitation title' }] };
    mocks.dispatch.mockResolvedValueOnce(invite);
    const labelled = await executeCosToolCall({
      call: { requestId: 'agent-calendar', name: 'calendar.today', arguments: {} },
      authority: { scope: 'agent', capabilities: { readPortos: true } },
    });
    expect(labelled.state).toBe('completed');
    expect(labelled.result).toEqual({ outsideTextNotice: OUTSIDE_TEXT_NOTICE, ...invite });

    const now = { iso: '2026-01-02T00:00:00.000Z' };
    mocks.dispatch.mockResolvedValueOnce(now);
    const plain = await executeCosToolCall({
      call: { requestId: 'agent-time', name: 'time.now', arguments: {} },
      authority: { scope: 'agent', capabilities: { readPortos: true } },
    });
    expect(plain.result).toEqual(now);
  });

  it('blocks untrusted HTTP mutations and ungranted mind tools', async () => {
    await expect(executeCosToolCall({
      call: { requestId: 'write-1', name: 'brain.capture', arguments: { text: 'example' } },
      authority: { scope: 'ui', authenticated: false },
    })).rejects.toMatchObject({ code: 'TOOL_AUTH_REQUIRED' });
    await expect(executeCosToolCall({
      call: { requestId: 'write-2', name: 'brain.capture', arguments: { text: 'example' } },
      authority: { scope: 'mind', capabilities: { writePortos: false } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
  });

  it('requires a distinct peer travel grant even when local world management is allowed', async () => {
    await expect(executeCosToolCall({
      call: { requestId: 'peer-travel-denied', name: 'eidoverse.visit', arguments: { peerId: 'peer-example' } },
      authority: { scope: 'mind', capabilities: { readPortos: true, writePortos: true, manageEidoverse: true } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
  });

  it('keeps private-world management separate from generic PortOS writes and propagates cancellation', async () => {
    const signal = new AbortController().signal;
    await expect(executeCosToolCall({
      call: { requestId: 'world-status-denied', name: 'eidoverse.status', arguments: {} },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({
      call: { requestId: 'world-project-write-only', name: 'eidoverse.project', arguments: {} },
      authority: { scope: 'mind', capabilities: { readPortos: true, writePortos: true } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });

    const status = await executeCosToolCall({
      call: { requestId: 'world-status', name: 'eidoverse.status', arguments: {} },
      authority: { scope: 'mind', capabilities: { readPortos: true } },
      context: { signal },
    });
    const project = await executeCosToolCall({
      call: { requestId: 'world-project', name: 'eidoverse.project', arguments: {} },
      authority: { scope: 'mind', capabilities: { readPortos: true, manageEidoverse: true } },
      context: { signal },
    });
    const augment = await executeCosToolCall({
      call: {
        requestId: 'world-augment',
        name: 'eidoverse.augment',
        arguments: { operations: [{ verb: 'spawn', args: { id: 'example', lib: 'eidoverse/assets/example.glb' } }] },
      },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
      context: { signal },
    });
    const say = await executeCosToolCall({
      call: { requestId: 'world-say', name: 'eidoverse.say', arguments: { text: 'Example message' } },
      authority: { scope: 'mind', capabilities: { manageEidoverse: true } },
      context: { signal },
    });
    const agentAugment = await executeCosToolCall({
      call: {
        requestId: 'agent-world-augment',
        name: 'eidoverse.augment',
        arguments: { operations: [{ verb: 'remove', args: { id: 'example' } }] },
      },
      authority: { scope: 'agent', capabilities: { manageEidoverse: true } },
      context: { signal },
    });

    expect([status.state, project.state, augment.state, say.state, agentAugment.state])
      .toEqual(['completed', 'completed', 'completed', 'completed', 'completed']);
    expect(mocks.worldStatus).toHaveBeenCalledWith({ compact: true });
    expect(mocks.worldProject).toHaveBeenCalledWith({ signal, compact: true });
    expect(mocks.worldAugment).toHaveBeenCalledWith(
      [{ verb: 'spawn', args: { id: 'example', lib: 'eidoverse/assets/example.glb' } }],
      { signal },
    );
    expect(mocks.worldSay).toHaveBeenCalledWith('Example message', { signal });
  });

  it('requires mind maintenance authority to change memory protection', async () => {
    const call = { requestId: 'protect-1', name: 'mind.protect-memory', arguments: { memoryId: 'memory-1', protection: 'core-identity' } };
    await expect(executeCosToolCall({ call, authority: { scope: 'mind', capabilities: {} } })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    await expect(executeCosToolCall({ call: { ...call, arguments: { ...call.arguments, protection: 'invalid' } }, authority: { scope: 'mind', capabilities: { manageMind: true } } })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
    mocks.protectMemory.mockResolvedValue({ ok: true, success: true, protection: 'core-identity' });
    await executeCosToolCall({ call, authority: { scope: 'mind', capabilities: { manageMind: true } } });
    expect(mocks.protectMemory).toHaveBeenCalledWith({ memoryId: 'memory-1', protection: 'core-identity' });
  });

  it('executes cleanup only with the dedicated mind capability and preserves current provenance', async () => {
    const signal = new AbortController().signal;
    const call = { requestId: 'cleanup-1', name: 'mind.cleanup', arguments: { scopes: ['history'], reason: 'Stale failures' } };
    await expect(executeCosToolCall({
      call,
      authority: { scope: 'mind', capabilities: { manageMind: false } },
    })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });

    const result = await executeCosToolCall({
      call,
      authority: { scope: 'mind', capabilities: { manageMind: true } },
      context: {
        turnId: 'turn-current',
        wake: { kind: 'message', message: { id: 'message-current' } },
        signal,
      },
    });

    expect(result).toMatchObject({ state: 'completed', result: { historyEventsCleared: 8 } });
    expect(mocks.cleanupMind).toHaveBeenCalledWith({
      scopes: ['history'],
      reason: 'Stale failures',
      requestedBy: 'mind',
      preserveTurnId: 'turn-current',
      preserveMessageId: 'message-current',
    });
  });

  it('coalesces a repeated request id and rejects changed arguments', async () => {
    const first = await executeCosToolCall({
      call: { requestId: 'same-1', name: 'brain.search', arguments: { query: 'one' } },
      authority: { scope: 'ui' },
    });
    const replay = await executeCosToolCall({
      call: { requestId: 'same-1', name: 'brain.search', arguments: { query: 'one' } },
      authority: { scope: 'ui' },
    });
    expect(first.duplicate).toBe(false);
    expect(replay.duplicate).toBe(true);
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    await expect(executeCosToolCall({
      call: { requestId: 'same-1', name: 'brain.search', arguments: { query: 'two' } },
      authority: { scope: 'ui' },
    })).rejects.toMatchObject({ code: 'TOOL_IDEMPOTENCY_CONFLICT' });
  });

  it('fails closed when a retained result is evicted', async () => {
    await executeCosToolCall({
      call: { requestId: 'evicted-write', name: 'brain.capture', arguments: { text: 'example' } },
      authority: { scope: 'mind', capabilities: { writePortos: true } },
    });
    for (let index = 0; index < 500; index += 1) {
      await executeCosToolCall({
        call: { requestId: `fill-${index}`, name: 'brain.search', arguments: { query: String(index) } },
        authority: { scope: 'ui' },
      });
    }
    expect(__testing.toolCalls.has('evicted-write')).toBe(false);
    expect(__testing.toolCallFingerprints.get('evicted-write')?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(__testing.toolCallFingerprints.get('evicted-write')?.fingerprint).not.toContain('example');
    await expect(executeCosToolCall({
      call: { requestId: 'evicted-write', name: 'brain.capture', arguments: { text: 'example' } },
      authority: { scope: 'mind', capabilities: { writePortos: true } },
    })).rejects.toMatchObject({ code: 'TOOL_IDEMPOTENCY_EXPIRED' });
    expect(mocks.dispatch.mock.calls.filter(([name]) => name === 'brain_capture')).toHaveLength(1);
  });

  it('promotes adapter-declared failures to the normalized envelope', async () => {
    mocks.executeTasks.mockResolvedValueOnce([{ success: false, error: 'Queue unavailable' }]);
    const result = await executeCosToolCall({
      call: {
        requestId: 'failed-task',
        name: 'cos.create-task',
        arguments: {
          description: 'Example task', prompt: 'Do the example work.', priority: 'MEDIUM',
          appId: 'portos', providerId: 'codex', model: '', effort: '', prCompletion: 'review-then-merge',
        },
      },
      authority: { scope: 'mind', capabilities: { createTasks: true } },
    });
    expect(result).toMatchObject({
      state: 'failed',
      error: 'Queue unavailable',
      result: { ok: false, state: 'failed', error: 'Queue unavailable' },
    });
  });

  // Characterization of the per-kind dispatch (#12358): each adapter kind not
  // pinned by a dedicated case above reaches its lazily imported handler with
  // the validated arguments and call context, and its response shape is kept.
  describe('adapter dispatch', () => {
    const hex = (length) => 'a'.repeat(length);
    const ctx = (requestId) => expect.objectContaining({ requestId });
    const recipeTool = {
      type: 'portos_tool', name: 'recipe.example', version: 1, providerName: 'recipe_example', aliases: [],
      description: 'Example recipe.', input_schema: { type: 'object', properties: {}, additionalProperties: false },
      output_schema: { type: 'object', additionalProperties: true },
      policy: { scopes: ['mind'], requiredCapabilities: ['manageToolRecipes'], sideEffect: 'read', idempotent: true, async: false, confirmation: 'capability-grant' },
      adapter: { kind: 'recipe', recipe: { id: 'example-recipe', activeRevision: 1 } },
    };
    const cases = [
      { name: 'sandbox.models', caps: ['delegateSandbox'], mock: 'describeSandbox', calledWith: () => [] },
      { name: 'reports.next', caps: ['auditReports', 'readPortos'], args: { appId: 'example' }, mock: 'auditNext',
        calledWith: (args, id) => [args, ctx(id)] },
      { name: 'reports.read', caps: ['auditReports', 'readPortos'], args: { appId: 'example', receiptId: hex(64) }, mock: 'auditRead',
        calledWith: (args, id) => [{ ...args, offset: 0 }, ctx(id)] },
      { name: 'reports.record', caps: ['auditReports', 'readPortos'], args: { appId: 'example', receiptId: hex(64), outcome: 'clean' },
        mock: 'auditRecord', calledWith: (args, id) => [args, ctx(id)] },
      { name: 'reports.fix', caps: ['auditReports', 'readPortos'], args: { appId: 'example', fingerprint: hex(64), revision: hex(40) },
        mock: 'auditFix', calledWith: (args, id) => [args, ctx(id)] },
      { name: 'mind.thinking-presets', caps: ['chooseThinkingPreset'], mock: 'thinkingCatalog', calledWith: () => [] },
      { name: 'mind.request-thinking-preset', caps: ['chooseThinkingPreset'], args: { presetId: 'local', reason: 'Try a focused pass' },
        mock: 'requestThinking', calledWith: (args, id) => [args, ctx(id)] },
      { name: 'mind.local-context', caps: ['adjustLocalContext'], mock: 'localContextCatalog', calledWith: () => [] },
      { name: 'mind.adjust-local-context', caps: ['adjustLocalContext'], args: { numCtx: 8192, reason: 'Longer context' },
        mock: 'adjustLocalContext', calledWith: (args, id) => [args, ctx(id)] },
      { name: 'issues.list', caps: ['fileIssues'], args: { appId: 'demo-app' }, mock: () => mocks.listIssues, calledWith: (args) => [args] },
      { name: 'maintenance.refresh', caps: ['readPortos'], mock: 'maintenanceContext', calledWith: () => [] },
      { name: 'mind.recipes.list', caps: ['manageToolRecipes'], mock: 'recipeManagement',
        calledWith: (args, id) => [expect.objectContaining({ name: 'mind.recipes.list' }), { limit: 10, offset: 0 }, ctx(id)] },
      { name: 'recipe.example', caps: ['manageToolRecipes'], mock: 'executeRecipe',
        setup: () => mocks.adapter.resolveRecipeInvocation.mockResolvedValue(recipeTool),
        calledWith: (args, id) => [recipeTool, args, ctx(id), expect.objectContaining({ scope: 'mind' })] },
      { name: 'eidoverse.chat', caps: ['readPortos'], mock: 'worldChat', calledWith: () => [-1, { signal: undefined }] },
      { name: 'eidoverse.destinations', caps: ['visitEidoversePeers'], mock: 'destinations', calledWith: () => [] },
      { name: 'eidoverse.visit', caps: ['visitEidoversePeers'], args: { peerId: 'peer-example' }, mock: 'visit', calledWith: (args) => [args] },
      { name: 'eidoverse.visit-chat', caps: ['visitEidoversePeers'], args: { visitId: hex(48), text: 'Hello' }, mock: 'visitChat',
        calledWith: (args) => [{ ...args, after: -1 }] },
      { name: 'eidoverse.leave', caps: ['visitEidoversePeers'], args: { visitId: hex(48) }, mock: 'leave', calledWith: (args) => [args] },
      { name: 'eidoverse.inspect-scene', caps: ['manageEidoverse'], args: { anchor: [0, 0, 0], radius: 5 }, mock: 'inspectScene',
        calledWith: (args) => [{ ...args, limit: 8 }, { signal: undefined }] },
      { name: 'eidoverse.inspect-controller', caps: ['manageEidoverse'], args: { id: 'example-ctl' }, mock: 'getControllerInstall',
        value: null, calledWith: (args) => [args.id],
        result: { outcome: 'unknown-install', install: null, reasons: ['no controller is installed under "example-ctl"'] } },
      { name: 'eidoverse.arm-controller', caps: ['manageEidoverse', 'installEidoverseControllers'], args: { id: 'example-ctl', armed: false },
        mock: 'armController', value: { outcome: 'disarmed', install: null }, calledWith: (args) => [args.id, false],
        result: { outcome: 'disarmed', install: null } },
      { name: 'eidoverse.install-controller', caps: ['manageEidoverse', 'installEidoverseControllers'], args: { id: 'example-ctl', controllerId: 'example' },
        mock: 'installController', value: { outcome: 'installed', install: null },
        calledWith: (args) => [expect.objectContaining(args), { installedBy: 'mind' }], result: { outcome: 'installed', install: null } },
      { name: 'eidoverse.retire-controller', caps: ['manageEidoverse', 'installEidoverseControllers'], args: { id: 'example-ctl' },
        mock: 'retireController', value: { outcome: 'retired', install: null }, calledWith: (args) => [args.id],
        result: { outcome: 'retired', install: null } },
    ];

    it.each(cases)('routes $name to its handler', async ({ name, caps, args = {}, mock, value = { ok: true, marker: name }, calledWith, result, setup }) => {
      const handler = typeof mock === 'function' ? mock() : mocks.adapter[mock];
      handler.mockResolvedValue(value);
      setup?.();
      const requestId = `dispatch-${name}`;
      const authority = { scope: 'mind', capabilities: Object.fromEntries(caps.map((capability) => [capability, true])) };
      const response = await executeCosToolCall({ call: { requestId, name, arguments: args }, authority });
      expect(response).toMatchObject({ name, state: 'completed', result: result ?? value });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(...calledWith(args, requestId));
      expect(mocks.executeTasks).not.toHaveBeenCalled();
    });

    it.each(['persistent-mind-taks', 'sandbox.unknown', 'reports.unknown', 'constructor'])(
      'rejects an unknown adapter kind %s before calling any handler',
      async (kind) => {
        mocks.adapter.resolveRecipeInvocation.mockResolvedValue({ ...recipeTool, adapter: { kind } });
        const requestId = 'invalid-adapter';

        await expect(executeCosToolCall({
          call: { requestId, name: recipeTool.name },
          authority: { scope: 'mind', capabilities: { manageToolRecipes: true } },
        })).rejects.toMatchObject({ status: 500, code: 'TOOL_ADAPTER_MISSING' });
        expect(mocks.executeTasks).not.toHaveBeenCalled();
        expect(mocks.delegateSandbox).not.toHaveBeenCalled();
        expect(mocks.adapter.assertAuditAccess).not.toHaveBeenCalled();
        expect(__testing.toolCalls.has(requestId)).toBe(false);
      },
    );

    it('lists controllers with the shipped definitions and state-free install summaries', async () => {
      mocks.adapter.describeControllers.mockResolvedValue([{ id: 'example' }]);
      mocks.adapter.listControllers.mockResolvedValue({ counts: { installed: 0 }, installs: [] });
      const response = await executeCosToolCall({ call: { requestId: 'dispatch-controllers', name: 'eidoverse.controllers', arguments: {} },
        authority: { scope: 'mind', capabilities: { manageEidoverse: true } } });
      expect(response.result).toEqual({ available: [{ id: 'example' }], counts: { installed: 0 }, installs: [] });
    });

    it('checks report app authorization before dispatching a report tool', async () => {
      mocks.adapter.assertAuditAccess.mockRejectedValue(Object.assign(new Error('App not authorized'), { code: 'TOOL_CAPABILITY_DENIED' }));
      await expect(executeCosToolCall({ call: { requestId: 'dispatch-report-denied', name: 'reports.next', arguments: { appId: 'example' } },
        authority: { scope: 'mind', capabilities: { auditReports: true, readPortos: true } } })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
      expect(mocks.adapter.assertAuditAccess).toHaveBeenCalledWith('example');
      expect(mocks.adapter.auditNext).not.toHaveBeenCalled();
    });
  });

  describe('progressive tool exposure (#7624)', () => {
    it('hides a family behind a one-line discoverable index until tools.activate expands it', async () => {
      const capabilities = { manageMind: true };
      const before = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1', isUserTurn: true });
      expect(before).not.toContain('"name":"mind.cleanup"');
      expect(before).toContain('mind.cleanup');
      expect(before).toContain('tools.activate');

      const activated = await executeCosToolCall({
        call: { requestId: 'activate-mind', name: 'tools.activate', arguments: { families: ['mind'] } },
        authority: { scope: 'mind', capabilities },
      });
      expect(activated).toMatchObject({ state: 'completed', result: { activated: ['mind'], retentionTurns: 3 } });

      const after = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1' });
      expect(after).toContain('"name":"mind.cleanup"');
    });

    it.each([
      { families: ['mind'], toolNames: ['eidoverse.augment'] },
      { families: ['eidoverse'], toolNames: ['eidoverse.augment'] },
      { families: ['mind'], toolNames: ['missing.tool'] },
      { families: ['mind'], toolNames: Array(6).fill('mind.cleanup') },
    ])('rejects unauthorized, mismatched, unknown, or unbounded targets before changing leases: %j', async (arguments_) => {
      const result = await executeCosToolCall({
        call: { requestId: 'invalid-target', name: 'tools.activate', arguments: arguments_ },
        authority: { scope: 'mind', capabilities: { manageMind: true } },
      }).catch((error) => ({ state: 'failed', error: error.message }));
      expect(result).toMatchObject({ state: 'failed' });
      expect(mocks.root.persistentMind.toolActivation.leases).toEqual({});
      const prompt = await buildPersistentMindToolPrompt({ manageMind: true }, [], { requestedToolNames: ['eidoverse.augment'] });
      expect(prompt).not.toContain('eidoverse.augment');
    });

    it('never exposes an ungranted tool at full schema even with a live lease for its family (fail-closed)', async () => {
      mocks.root.persistentMind.toolActivation = { leases: { mind: 3 }, lastAgedTurnId: 'turn-1' };
      const prompt = await buildPersistentMindToolPrompt({ manageMind: false, readPortos: true }, [], { turnId: 'turn-1' });
      expect(prompt).not.toContain('mind.cleanup');
    });

    it('drops a leased tool immediately once its capability grant is revoked between turns', async () => {
      mocks.root.persistentMind.toolActivation = { leases: { mind: 3 }, lastAgedTurnId: 'turn-1' };
      const stillGranted = await buildPersistentMindToolPrompt({ manageMind: true }, [], { turnId: 'turn-1' });
      expect(stillGranted).toContain('"name":"mind.cleanup"');

      const revoked = await buildPersistentMindToolPrompt({ manageMind: false }, [], { turnId: 'turn-2', isUserTurn: true });
      expect(revoked).not.toContain('mind.cleanup');
    });

    it('does not age the lease across tool-round loops within one turn, only across a new user turn', async () => {
      mocks.root.persistentMind.toolActivation = { leases: { mind: 2 }, lastAgedTurnId: null };
      const capabilities = { manageMind: true };
      // Round 0 of turn-1 ages it (2 -> 1); rounds 1 and 2 of the SAME turn
      // must reuse that aged value rather than aging it again each call.
      await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1', isUserTurn: true });
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBe(1);
      await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1' });
      await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1' });
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBe(1);
      // A genuinely new user turn ages it exactly once more.
      await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-2', isUserTurn: true });
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBe(0);
    });

    it('keeps a family exposed through every round-refresh of the turn it ages to its floor', async () => {
      mocks.root.persistentMind.toolActivation = { leases: { mind: 1 }, lastAgedTurnId: null };
      const capabilities = { manageMind: true };
      const round0 = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1', isUserTurn: true });
      expect(round0).toContain('"name":"mind.cleanup"');
      // A later round of the SAME turn re-reads persisted state (no
      // isUserTurn) and must still see the family the first round exposed.
      const round1 = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-1' });
      expect(round1).toContain('"name":"mind.cleanup"');
      // The turn after that is the one that actually drops it back to the
      // discoverable index (still named, but without its full schema).
      const nextTurn = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-2', isUserTurn: true });
      expect(nextTurn).not.toContain('"name":"mind.cleanup"');
      expect(nextTurn).toContain('mind.cleanup');
    });

    it('tools.deactivate clears both this turn\'s selection and the persisted lease', async () => {
      const capabilities = { manageMind: true };
      await executeCosToolCall({
        call: { requestId: 'activate-mind-2', name: 'tools.activate', arguments: { families: ['mind'] } },
        authority: { scope: 'mind', capabilities },
      });
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBe(3);

      const deactivated = await executeCosToolCall({
        call: { requestId: 'deactivate-mind', name: 'tools.deactivate', arguments: { families: ['mind'] } },
        authority: { scope: 'mind', capabilities },
      });
      expect(deactivated).toMatchObject({ state: 'completed', result: { deactivated: ['mind'] } });
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBeUndefined();

      const prompt = await buildPersistentMindToolPrompt(capabilities, [], { turnId: 'turn-3', isUserTurn: true });
      expect(prompt).not.toContain('"name":"mind.cleanup"');
    });

    it('renews only the family a successful call actually used', async () => {
      const capabilities = { manageMind: true };
      mocks.root.persistentMind.toolActivation = { leases: { mind: 1 }, lastAgedTurnId: null };
      mocks.protectMemory.mockResolvedValue({ ok: true, success: true, protection: 'core-identity' });
      await executeCosToolCall({
        call: { requestId: 'protect-renew', name: 'mind.protect-memory', arguments: { memoryId: 'memory-1', protection: 'core-identity' } },
        authority: { scope: 'mind', capabilities },
      });
      // mind.protect-memory's family is 'mind' — using it renews 'mind' back
      // to the full default retention window rather than leaving it decayed.
      expect(mocks.root.persistentMind.toolActivation.leases.mind).toBe(DEFAULT_TOOL_ACTIVATION_RETENTION_TURNS);
    });

    it('reproduces the pre-#7624 catalog exactly under the all-schemas escape hatch', async () => {
      const capabilities = { manageMind: true, toolExposureAllSchemas: true };
      // Even with no lease at all, every granted tool's full schema is sent —
      // family exposure never applies under the escape hatch.
      const prompt = await buildPersistentMindToolPrompt(capabilities, []);
      expect(prompt).toContain('"name":"mind.cleanup"');
      expect(prompt).not.toContain('Discoverable-only families');
    });

    it('budgets leased schemas while retaining the tool that completed the prior round', async () => {
      mocks.root.persistentMind.toolActivation = { leases: { mind: 3 }, lastAgedTurnId: 'turn-1' };
      const prompt = await buildPersistentMindToolPrompt(
        { manageMind: true }, [],
        { maxChars: 100, requiredToolNames: ['mind.protect-memory'] },
      );
      expect(prompt).toContain('mind.protect-memory');
      expect(prompt).toContain('mind.cleanup');
      expect(prompt).not.toContain('"name":"mind.cleanup","description"');
    });

    it('reports semantic tool access as OFF exactly as before when nothing meaningful is granted', async () => {
      const prompt = await buildPersistentMindToolPrompt({}, []);
      expect(prompt).toBe(`# PortOS semantic tools
Semantic tool access is OFF. Return an empty toolCalls array. Never invent a tool name or claim that a PortOS action ran.`);
    });

    it('keeps granted tools discoverable after the complete prompt exceeds its schema budget', async () => {
      const capabilities = {
        manageMind: true, readPortos: true, writePortos: true, createTasks: true,
        manageCreativeCommissions: true,
        fileIssues: true, auditReports: true, manageToolRecipes: true, manageEidoverse: true,
        promoteEidoverseFoundations: true, installEidoverseControllers: true,
        visitEidoversePeers: true, callUser: true, chooseThinkingPreset: true,
        adjustLocalContext: true,
      };
      mocks.root.config = { persistentMindCapabilities: capabilities, persistentMindMaintainer: { enabled: true, appIds: ['example'] } };
      const granted = getCosToolCatalog({ scope: 'mind', capabilities }).tools
        .filter((tool) => tool.granted && !tool.name.startsWith('creative.'));
      mocks.root.persistentMind.toolActivation = {
        leases: Object.fromEntries(granted.map((tool) => [tool.family, 3])), lastAgedTurnId: 'turn-1',
      };
      const prompt = await buildPersistentMindToolPrompt(capabilities, [], { maxChars: 24_000 });
      const schemas = JSON.parse(prompt.split('\n\n')[1]);
      const discoveredNames = [...prompt.matchAll(/(?:^|; |: )([\w.-]+) — /gm)].map((match) => match[1]);
      const exposedNames = [...schemas.map((tool) => tool.name), ...discoveredNames];
      expect(prompt.length).toBeLessThanOrEqual(24_000);
      expect(exposedNames.sort()).toEqual(granted.map((tool) => tool.name).sort());
    });

    it.each([
      ['an active family', { createTasks: true }],
      ['every schema on', { createTasks: true, toolExposureAllSchemas: true }],
    ])('names the creative-play tools only on a wake that offers them, with %s', async (_, capabilities) => {
      mocks.root.config = { persistentMindCapabilities: capabilities };
      mocks.root.persistentMind.toolActivation = { leases: { tasks: 3 }, lastAgedTurnId: 'turn-1' };
      const names = ['creative.sketch', 'creative.ask-taste'];
      const quiet = await buildPersistentMindToolPrompt(capabilities);
      expect(quiet).toContain('"name":"media.render-draft"');
      expect(quiet).not.toContain('creative.');
      const offered = await buildPersistentMindToolPrompt(capabilities, [], { requestedToolNames: names });
      for (const name of names) expect(offered).toContain(`"name":"${name}"`);
    });

    it('logs one aggregate trace line per turn with no tool name or user text', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await buildPersistentMindToolPrompt({ manageMind: true }, [], { turnId: 'turn-trace', isUserTurn: true, trace: true });
        // A mid-turn refresh must not log a second line for the same turn.
        await buildPersistentMindToolPrompt({ manageMind: true }, [], { turnId: 'turn-trace' });
        const traceLines = logSpy.mock.calls.map(([line]) => line).filter((line) => line.includes('Mind tool exposure'));
        expect(traceLines).toHaveLength(1);
        expect(traceLines[0]).toMatch(/registered=\d+ eligible=\d+ core=\d+ activated=\d+ retained=\d+ excluded\(/);
        expect(traceLines[0]).not.toContain('mind.cleanup');
        expect(traceLines[0]).not.toContain('secret text');
      } finally {
        logSpy.mockRestore();
      }
    });
  });
});

describe('mind memory review authority', () => {
  it('refreshes grants even on retry, rejects forged authorship and passes only runtime provenance', async () => {
    const authority = { scope: 'mind', capabilities: { manageMind: true } };
    const call = { requestId: 'review-1', name: 'mind.review-memory', arguments: { memoryId: 'example', expectedVersion: 1, verdict: 'defer' } };
    const context = { turnId: 'turn-1', providerId: 'provider-a', model: 'model-a' };
    mocks.reviewMemory.mockResolvedValue({ ok: true, memoryId: 'example', review: { verdict: 'defer' } });
    await expect(executeCosToolCall({ call, authority: { ...authority, scope: 'agent' }, context })).rejects.toMatchObject({ code: 'TOOL_SCOPE_DENIED' });
    await expect(executeCosToolCall({ call: { ...call, arguments: { ...call.arguments, mindId: 'other' } }, authority, context })).rejects.toMatchObject({ code: 'TOOL_VALIDATION_ERROR' });
    await expect(executeCosToolCall({ call, authority, context })).resolves.toMatchObject({ state: 'completed' });
    expect(mocks.reviewMemory).toHaveBeenCalledWith(call.arguments, { ...context, requestId: call.requestId });
    expect(mocks.root.persistentMind.toolActivation.leases.mind).toBeDefined();
    await expect(executeCosToolCall({ call: { ...call, arguments: { ...call.arguments, verdict: 'archive' } }, authority, context })).rejects.toMatchObject({ code: 'TOOL_IDEMPOTENCY_CONFLICT' });
    mocks.reviewMemory.mockRejectedValueOnce(new Error('Memory changed since review'));
    await expect(executeCosToolCall({ call, authority, context })).resolves.toMatchObject({ state: 'failed', error: 'Memory changed since review' });
    mocks.liveMindCapabilities = { manageMind: false };
    await expect(executeCosToolCall({ call, authority, context })).rejects.toMatchObject({ code: 'TOOL_CAPABILITY_DENIED' });
    expect(mocks.reviewMemory).toHaveBeenCalledTimes(2);
  });
});
