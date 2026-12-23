import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = {
  // Left on disk by a release that had the confidence gate, switched on.
  confidenceAutoApproval: { enabled: true, highThreshold: 80, lowThreshold: 50, minSamples: 5 },
  safetyKindApproval: { enabled: true, alwaysApproveKinds: ['content', 'outbound-message', 'publish', 'federation'] },
};

// Measurement only, covered by cosPublicActionSignal.test.js. Doubled so this suite never reads the machine's engine state.
vi.mock('./cosPublicActionSignal.js', () => ({ observePublicActionSignal: vi.fn() }));
vi.mock('./cosState.js', async () => {
  const actual = await vi.importActual('./cosState.js');
  return {
    ...actual,
    loadConfig: vi.fn(async () => structuredClone(stored)),
    saveConfig: vi.fn(async (config) => config),
    withConfigLock: vi.fn(async (fn) => fn()),
  };
});

vi.mock('../provider/providers.js', async (importOriginal) => ({
  ...await importOriginal(),
  getProviderById: vi.fn(async (id) => ({ id, type: 'cli', command: id })),
}));

vi.mock('../persistent/persistentMindThinkingRequests.js', () => ({
  approvePersistentMindThinkingPresets: vi.fn(),
  cancelPersistentMindThinkingRequest: vi.fn(),
}));
vi.mock('../userActionScheduleLog.js', () => ({ logCosScheduleUpdate: vi.fn() }));
vi.mock('./cosEvents.js', () => ({
  cosEvents: { emit: vi.fn(), on: vi.fn() },
  emitLog: vi.fn(),
}));
const { updateConfig } = await import('./cos.js');
const { saveConfig, loadConfig, DEFAULT_CONFIG } = await import('./cosState.js');
const { resolveTaskApproval, applyOnDemandConsent } = await import('./cosImprovementPolicy.js');

describe('updateConfig approval gates', () => {
  beforeEach(() => {
    loadConfig.mockResolvedValue(structuredClone(stored));
    saveConfig.mockImplementation(async (config) => config);
  });

  it('refuses a setup write if a Mind route was saved before it acquired the config lock', async () => {
    loadConfig.mockResolvedValueOnce({ ...stored, persistentMindProfile: { enabled: false, providerId: 'chosen', model: 'other' } });
    await expect(updateConfig({
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'inkling-2-mini:latest' },
    }, { requireUnconfiguredMind: true })).rejects.toMatchObject({ status: 409, code: 'MIND_ALREADY_CONFIGURED' });
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('applies saved provider-tool policy to profile and preset changes, and lets the user revoke it', async () => {
    const route = { providerId: 'codex', model: 'example-model' };
    const persistentMindThinkingPresets = { presets: [{ id: 'deep', label: 'Deep', ...route }] };
    const denied = { status: 400, code: 'PROVIDER_NOT_TOOL_FREE' };

    await expect(updateConfig({ persistentMindProfile: route })).rejects.toMatchObject(denied);
    await expect(updateConfig({ persistentMindThinkingPresets })).rejects.toMatchObject(denied);
    expect(saveConfig).not.toHaveBeenCalled();

    const permitted = await updateConfig({ persistentMindProfile: { ...route, allowSandboxedProviderTools: true } });
    loadConfig.mockResolvedValue(permitted);
    const withPreset = await updateConfig({ persistentMindThinkingPresets });
    expect(withPreset.persistentMindThinkingPresets.presets).toMatchObject([route]);
    await expect(updateConfig({ persistentMindProfile: { providerId: 'unknown-cli' } })).rejects.toMatchObject(denied);

    loadConfig.mockResolvedValue(withPreset);
    const revoked = await updateConfig({ persistentMindProfile: { allowSandboxedProviderTools: false } });
    expect(revoked.persistentMindProfile).toMatchObject({ ...route, allowSandboxedProviderTools: false });
    expect(revoked.persistentMindThinkingPresets).toBe(withPreset.persistentMindThinkingPresets);
  });

  it('field-merges a safety-kind list without clearing the enabled flag', async () => {
    const next = await updateConfig({ safetyKindApproval: { alwaysApproveKinds: ['content'] } });
    expect(next.safetyKindApproval).toEqual({ enabled: true, alwaysApproveKinds: ['content'] });
  });

  it('saves a stored config that still carries the removed confidence gate', async () => {
    const next = await updateConfig({ maxConcurrentAgents: 2 });
    expect(next.maxConcurrentAgents).toBe(2);
    expect(next.safetyKindApproval).toEqual(stored.safetyKindApproval);
  });
});

// What a fresh install holds for the user (ETHOS §4, #21706): acting in public
// as the user, and nothing else.
describe('approval decision on a fresh default config', () => {
  const freshState = () => ({ config: structuredClone(DEFAULT_CONFIG) });
  const decide = (taskTypeKey, metadata = {}, state = freshState()) => resolveTaskApproval(state, taskTypeKey, 'Task', metadata);
  const AUTO = { autoApproved: true, approvalRequired: false };

  it('auto-approves a self-improvement task', async () => {
    const decision = await decide('self-improve:code-review', { analysisType: 'code-review' });
    expect(decision).toMatchObject({ ...AUTO, safetyKind: 'reversible' });
    expect(decision).not.toHaveProperty('approvalReason');
  });

  it.each([
    ['a scheduled release', 'self-improve:do-release', { analysisType: 'do-release' }, 'reversible'],
    ['a release named by its wording', 'app-improve:publish-release', {}, 'reversible'],
    ['a deploy', 'app-improve:deploy', { taskDescription: 'Deploy the site to production' }, 'reversible'],
    ['a federation task by capability', 'app-improve:sync', { federatesRecords: true }, 'federation'],
    ['a federation task by name', 'app-improve:federate-records', {}, 'federation'],
    ['an external PR', 'app-improve:contribute', { opensExternalPr: true }, 'external-pr'],
  ])('auto-approves %s', async (_label, taskTypeKey, metadata, safetyKind) => {
    const decision = await decide(taskTypeKey, metadata);
    expect(decision).toMatchObject({ ...AUTO, safetyKind });
    expect(decision).not.toHaveProperty('approvalReason');
  });

  it.each([
    ['a public post by capability', 'app-improve:announce', { publishesContent: true }, 'content'],
    ['a public post by name', 'app-improve:social-media-post', {}, 'content'],
    ['an outbound email', 'app-improve:send-email-digest', {}, 'outbound-message'],
    ['an auto-sent message', 'app-improve:auto-send-replies', {}, 'outbound-message'],
    ['a YouTube publication', 'app-improve:publish-to-youtube', {}, 'publish'],
    ['a Suno publication', 'app-improve:suno-publish', {}, 'publish'],
    ['an explicitly outward task', 'app-improve:custom', { outwardFacing: true }, 'publish'],
  ])('holds %s', async (_label, taskTypeKey, metadata, safetyKind) => {
    expect(await decide(taskTypeKey, metadata)).toEqual({
      autoApproved: false,
      approvalRequired: true,
      safetyKind,
      approvalReason: `safety-kind:${safetyKind}`,
    });
  });

  it('holds a type the operator marked Require approval, including on Run Now', async () => {
    const metadata = { analysisType: 'do-release', requireApproval: true };
    const decision = await decide('self-improve:do-release', metadata);
    expect(decision).toMatchObject({ autoApproved: false, approvalRequired: true, approvalReason: 'config:requireApproval' });

    const task = { ...decision, metadata: { ...metadata, approvalReason: decision.approvalReason } };
    applyOnDemandConsent(task);
    expect(task).toMatchObject({ autoApproved: false, approvalRequired: true, approvalReason: 'config:requireApproval' });
  });

  it('treats Run Now as the one click that releases a held public action', async () => {
    const decision = await decide('app-improve:social-media-post');
    const task = { ...decision, metadata: { approvalReason: decision.approvalReason } };
    applyOnDemandConsent(task);
    expect(task).toMatchObject(AUTO);
    expect(task).not.toHaveProperty('approvalReason');
    expect(task.metadata).not.toHaveProperty('approvalReason');
  });

  it('holds federation only once the operator opts in', async () => {
    const state = freshState();
    state.config.safetyKindApproval.alwaysApproveKinds = [...state.config.safetyKindApproval.alwaysApproveKinds, 'federation'];
    expect(await decide('app-improve:sync', { federatesRecords: true }, state))
      .toMatchObject({ approvalRequired: true, approvalReason: 'safety-kind:federation' });
  });

  it('no longer holds on a stored confidence gate, while public action still waits', async () => {
    const state = { config: structuredClone(stored) };
    expect(await decide('self-improve:code-review', {}, state)).toMatchObject(AUTO);
    expect(await decide('app-improve:social-media-post', {}, state))
      .toMatchObject({ autoApproved: false, approvalRequired: true, approvalReason: 'safety-kind:content' });
  });
});
