import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Tests for aiAssignments.js — the cross-feature provider/model inventory.
 *
 * The service is a read-everywhere/write-everywhere dispatcher: getAiAssignments
 * assembles entries from ~11 feature services, and updateAiAssignment routes an
 * `id` to the matching writer. These tests pin the dispatch table, the not-found
 * guards (which must surface 4xx ServerErrors, not silent no-ops or 500s), and
 * that each write targets the correct service with the correct shape.
 */

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  updateSettingsWith: vi.fn(),
  getSelectableProviders: vi.fn(),
  getAllProviders: vi.fn(),
  getProviderById: vi.fn(),
  setActiveProvider: vi.fn(),
  updateProvider: vi.fn(),
  loadMeta: vi.fn(),
  updateMeta: vi.fn(),
  listUniverses: vi.fn(),
  updateUniverse: vi.fn(),
  listStorySessions: vi.fn(),
  updateStorySession: vi.fn(),
  listSeries: vi.fn(),
  updateSeries: vi.fn(),
  getScheduleStatus: vi.fn(),
  getTaskInterval: vi.fn(),
  updateTaskInterval: vi.fn(),
  getLoops: vi.fn(),
  updateLoop: vi.fn(),
  getAllFeatureAgents: vi.fn(),
  updateFeatureAgent: vi.fn(),
  getAllAgents: vi.fn(),
  getAgentById: vi.fn(),
  updateAgent: vi.fn(),
  getVoiceConfig: vi.fn(),
  updateVoiceConfig: vi.fn(),
  getAllJobs: vi.fn(),
  updateJob: vi.fn(),
}));

vi.mock('./settings.js', () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
  updateSettingsWith: mocks.updateSettingsWith,
}));
vi.mock('./provider/providers.js', async () => ({
  getSelectableProviders: mocks.getSelectableProviders,
  getAllProviders: mocks.getAllProviders,
  getProviderById: mocks.getProviderById,
  setActiveProvider: mocks.setActiveProvider,
  updateProvider: mocks.updateProvider,
  // Pure predicate, deliberately NOT stubbed: the curated payload's
  // `ollamaBacked` flag has to be the same answer the toolkit's own refresh
  // dispatch gives, so re-implementing it here would test nothing.
  isOllamaBackedProvider: (await import('../lib/aiToolkit/providers.js')).isOllamaBackedProvider,
}));
vi.mock('./brain/brainStorage.js', async (importOriginal) => ({ ...await importOriginal(), loadMeta: mocks.loadMeta, updateMeta: mocks.updateMeta }));
vi.mock('./universeBuilder.js', () => ({ listUniverses: mocks.listUniverses, updateUniverse: mocks.updateUniverse }));
vi.mock('./storyBuilder.js', () => ({ listStorySessions: mocks.listStorySessions, updateStorySession: mocks.updateStorySession }));
vi.mock('./pipeline/series.js', () => ({ listSeries: mocks.listSeries, updateSeries: mocks.updateSeries }));
vi.mock('./taskSchedule.js', () => ({
  getScheduleStatus: mocks.getScheduleStatus,
  getTaskInterval: mocks.getTaskInterval,
  updateTaskInterval: mocks.updateTaskInterval,
}));
vi.mock('./loops.js', () => ({ getLoops: mocks.getLoops, updateLoop: mocks.updateLoop }));
vi.mock('./featureAgents.js', () => ({ getAllFeatureAgents: mocks.getAllFeatureAgents, updateFeatureAgent: mocks.updateFeatureAgent }));
vi.mock('./agent/agentPersonalities.js', () => ({
  getAllAgents: mocks.getAllAgents,
  getAgentById: mocks.getAgentById,
  updateAgent: mocks.updateAgent,
}));
vi.mock('./voice/config.js', () => ({ getVoiceConfig: mocks.getVoiceConfig, updateVoiceConfig: mocks.updateVoiceConfig }));
vi.mock('./autonomousJobs.js', () => ({ getAllJobs: mocks.getAllJobs, updateJob: mocks.updateJob }));

const { getAiAssignments, updateAiAssignment } = await import('./aiAssignments.js');

beforeEach(() => {
  vi.clearAllMocks();
  // Defaults that let getAiAssignments() (called after every write) resolve.
  mocks.getSelectableProviders.mockResolvedValue({
    activeProvider: 'openai',
    providers: [
      { id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4', models: ['gpt-4', 'gpt-4o'], fallbackProvider: null },
      { id: 'claude', name: 'Claude', type: 'cli', command: 'claude', enabled: true, defaultModel: 'opus', models: ['opus'], fallbackProvider: 'openai' },
    ],
  });
  mocks.getSettings.mockResolvedValue({
    embeddings: { provider: 'ollama', model: 'nomic' },
    autofixer: { providerId: 'claude', model: 'opus' },
    messages: {},
    codeReview: {},
  });
  mocks.getAllProviders.mockImplementation(() => mocks.getSelectableProviders());
  mocks.updateSettingsWith.mockImplementation(async mutate => {
    const next = await mutate(await mocks.getSettings());
    mocks.getSettings.mockResolvedValue(next);
    return next;
  });
  mocks.getVoiceConfig.mockResolvedValue({ llm: { provider: 'openai', model: 'gpt-4', visionModel: 'gpt-4o', codeAgent: { provider: 'claude', model: 'opus' } } });
  mocks.loadMeta.mockResolvedValue({ defaultProvider: 'openai', defaultModel: 'gpt-4' });
  mocks.listUniverses.mockResolvedValue([]);
  mocks.listStorySessions.mockResolvedValue([]);
  mocks.listSeries.mockResolvedValue([]);
  mocks.getScheduleStatus.mockResolvedValue({ tasks: { 'morning-brief': { providerId: 'claude', model: 'opus' } } });
  mocks.getLoops.mockResolvedValue([]);
  mocks.getAllFeatureAgents.mockResolvedValue([]);
  mocks.getAllAgents.mockResolvedValue([]);
  mocks.getAllJobs.mockResolvedValue([]);
});

describe('getAiAssignments', () => {
  it('returns a curated providers list (no secrets) plus assembled assignments', async () => {
    const result = await getAiAssignments();
    expect(result.activeProvider).toBe('openai');
    expect(result.providers).toEqual([
      { id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4', models: ['gpt-4', 'gpt-4o'], effortLevels: [], effortLevelsByModel: { 'gpt-4': [], 'gpt-4o': [] }, ollamaBacked: false },
      { id: 'claude', name: 'Claude', type: 'cli', enabled: true, defaultModel: 'opus', models: ['opus'], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], effortLevelsByModel: { opus: ['low', 'medium', 'high', 'xhigh', 'max'] }, ollamaBacked: false },
    ]);
    // The provider mock has no apiKey, but assert the curated shape has no extra
    // keys regardless — in particular no `envVars`, which is why `ollamaBacked`
    // has to be resolved server-side instead of re-derived by the client.
    for (const p of result.providers) {
      expect(Object.keys(p).sort()).toEqual(['defaultModel', 'effortLevels', 'effortLevelsByModel', 'enabled', 'id', 'models', 'name', 'ollamaBacked', 'type']);
    }
    const ids = result.assignments.map((a) => a.id);
    expect(ids).not.toContain('provider.active');
    expect(result.assignments.some((assignment) => assignment.area === 'Provider Registry')).toBe(false);
    expect(result.assignments.some((assignment) => assignment.scope === 'runtime')).toBe(false);
    expect(ids).toContain('settings.embeddings');
    expect(ids).toContain('settings.voice.vision');
    expect(ids).toContain('settings.creativeDirector.treatment');
    expect(ids).toContain('settings.creativeDirector.plan');
    expect(ids).toContain('settings.creativeDirector.evaluation');
    expect(ids).toContain('cos.task.morning-brief');
    expect(result.assignments.find((a) => a.id === 'cos.task.morning-brief').assignmentType).toBe('Scheduled tasks');
    // Scene evaluation is a vision call — clients filter local model lists to VLMs.
    const evaluation = result.assignments.find((a) => a.id === 'settings.creativeDirector.evaluation');
    expect(evaluation.modelFilter).toBe('vision');
  });

  it('includes explicitly assigned recurring agent jobs with model effort', async () => {
    mocks.getAllJobs.mockResolvedValue([
      { id: 'managed-app', name: 'Managed app audit', type: 'agent', providerId: 'claude', model: 'opus', effort: 'high' },
      { id: 'legacy-agent', name: 'Legacy agent', providerId: 'claude', model: 'opus' },
      { id: 'shell-job', name: 'Shell cleanup', type: 'shell', providerId: 'claude', model: 'opus' },
      { id: 'inherited', name: 'Inherited agent', type: 'agent', providerId: null, model: null, effort: null },
    ]);

    const result = await getAiAssignments();
    expect(result.assignments.find((a) => a.id === 'cos.job.managed-app')).toMatchObject({
      assignmentType: 'Scheduled tasks',
      providerId: 'claude',
      model: 'opus',
      effort: 'high',
      effortEditable: true,
    });
    expect(result.assignments.some((a) => a.id === 'cos.job.shell-job')).toBe(false);
    expect(result.assignments.some((a) => a.id === 'cos.job.inherited')).toBe(false);
    expect(result.assignments.some((a) => a.id === 'cos.job.legacy-agent')).toBe(true);
  });

  it('marks agent-harness assignments needsTools so every editor warns from one flag', async () => {
    const result = await getAiAssignments();
    const byId = Object.fromEntries(result.assignments.map((a) => [a.id, a]));
    // The pins the Creative Director drawer used to hard-code client-side —
    // editable from AI Assignments too, which is why the marker is server-side.
    expect(byId['settings.creativeDirector.treatment'].needsTools).toBe(true);
    expect(byId['settings.creativeDirector.plan'].needsTools).toBe(true);
    // Every other assignment that requires a CLI/TUI provider because it runs
    // agentic tool work carries it as well.
    expect(byId['settings.autofixer'].needsTools).toBe(true);
    expect(byId['settings.autofixer'].link).toBe('/settings/autofixer');
    expect(byId['settings.calendarSync'].link).toBe('/calendar/config');
    expect(byId['settings.voice.codeAgent'].needsTools).toBe(true);
    expect(byId['cos.task.morning-brief'].needsTools).toBe(true);
    // A vision call and a plain chat pin are NOT agent runs — a non-tool model
    // there is expected, so they must not be flagged.
    expect(byId['settings.creativeDirector.evaluation'].needsTools).toBe(false);
    expect(byId['settings.voice.llm'].needsTools).toBe(false);
    expect(byId['settings.embeddings'].needsTools).toBe(false);
    // Tool-use assignments offer agent harnesses; Autofixer requires a headless one.
    for (const entry of result.assignments.filter((a) => a.needsTools)) {
      expect(entry.providerTypes).toEqual(entry.id === 'settings.autofixer' ? ['cli'] : ['cli', 'tui']);
    }
  });

  it('resolves ollamaBacked on the curated providers so the client can flag wrapper CLIs', async () => {
    // A renamed Claude-Ollama TUI: neither its id nor its name says "ollama",
    // and the curated payload ships no envVars — without the server-resolved
    // flag the tool-use warning silently skips the incident's provider class.
    mocks.getSelectableProviders.mockResolvedValue({
      activeProvider: 'openai',
      providers: [
        { id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4', models: ['gpt-4'] },
        {
          id: 'local-agent',
          name: 'Local Agent',
          type: 'tui',
          enabled: true,
          defaultModel: 'gemma4:e4b',
          models: ['gemma4:e4b'],
          envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        },
      ],
    });
    const result = await getAiAssignments();
    const byId = Object.fromEntries(result.providers.map((p) => [p.id, p]));
    expect(byId['local-agent'].ollamaBacked).toBe(true);
    expect(byId['local-agent'].envVars).toBeUndefined();
    expect(byId.openai.ollamaBacked).toBe(false);
  });
});

describe('updateAiAssignment routing', () => {
  it('offers tool-free presets and Disabled beside embeddings', async () => {
    mocks.getSelectableProviders.mockResolvedValue({
      activeProvider: 'ollama',
      providers: [
        { id: 'ollama', name: 'Ollama', type: 'api' },
        { id: 'claude', name: 'Claude', type: 'cli', command: 'claude' },
        { id: 'codex', name: 'Codex', type: 'cli', command: 'codex' },
      ],
    });
    const { assignments } = await getAiAssignments();
    const embeddingIndex = assignments.findIndex(entry => entry.id === 'settings.embeddings');
    expect(assignments[embeddingIndex + 1]).toMatchObject({
      id: 'settings.memoryClassifier',
      area: 'Memory & Catalog',
      label: 'Memory extraction model',
      providerOptions: [
        { id: 'none', name: 'Disabled' },
        { id: 'ollama', name: 'Ollama' },
        { id: 'claude', name: 'Claude' },
      ],
    });
  });

  it.each(['ollama', 'none', null])('saves the extraction assignment for %s', async providerId => {
    mocks.getProviderById.mockResolvedValue({ id: 'ollama', type: 'api', enabled: true });
    await updateAiAssignment('settings.memoryClassifier', { providerId, model: 'qwen3:8b' });
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      memoryClassifier: { providerId, model: providerId === 'ollama' ? 'qwen3:8b' : null },
    });
  });

  it('refuses to assign a CLI that needs host tools', async () => {
    mocks.getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex', enabled: true });
    await expect(updateAiAssignment('settings.memoryClassifier', { providerId: 'codex' }))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('provider.active sets the active provider', async () => {
    await updateAiAssignment('provider.active', { providerId: 'claude' });
    expect(mocks.setActiveProvider).toHaveBeenCalledWith('claude');
  });

  it('settings.voice.vision writes only visionModel under llm (deep-merge contract)', async () => {
    await updateAiAssignment('settings.voice.vision', { model: 'gpt-4o-mini' });
    expect(mocks.updateVoiceConfig).toHaveBeenCalledWith({ llm: { visionModel: 'gpt-4o-mini' } });
  });

  it.each(['autofixer', 'calendarSync'])('settings.%s preserves sibling settings on assignment writes', async (key) => {
    const siblings = key === 'autofixer' ? { autoPromote: true, verifyCommand: 'npm test' } : { futureSetting: true };
    const unrelated = { embeddings: { provider: 'ollama' } };
    mocks.getSettings.mockResolvedValue({ ...unrelated, [key]: { ...siblings, model: 'opus' } });

    const { assignments } = await updateAiAssignment(`settings.${key}`, { providerId: 'claude', model: 'sonnet' });

    expect(await mocks.getSettings()).toEqual({ ...unrelated, [key]: { ...siblings, providerId: 'claude', model: 'sonnet' } });
    expect(assignments).toContainEqual(expect.objectContaining({ id: `settings.${key}`, providerId: 'claude', model: 'sonnet' }));
  });

  it('only offers stored providers the Autofixer can run and refuses unsupported pins', async () => {
    const supported = [
      { id: 'renamed-claude', name: 'Editor', type: 'cli', command: '/example/bin/claude' },
      { id: 'renamed-codex', name: 'Coder', type: 'cli', command: 'codex' },
    ];
    const unsupported = [
      { id: 'claude-tui', type: 'tui', command: 'claude' },
      { id: 'unrestricted', type: 'cli', command: 'gemini' },
      { id: 'disabled', type: 'cli', command: 'codex', enabled: false },
      { id: 'alias', type: 'cli', command: 'codex', executionSourceProviderId: 'renamed-codex' },
      { id: 'api', type: 'api' },
    ];
    mocks.getSelectableProviders.mockResolvedValue({ providers: [...supported, ...unsupported] });
    const { assignments } = await getAiAssignments();
    expect(assignments.find(({ id }) => id === 'settings.autofixer').providerOptions)
      .toEqual(supported.map(({ id, name }) => ({ id, name })));

    for (const providerId of [...unsupported.map(({ id }) => id), 'missing']) {
      await expect(updateAiAssignment('settings.autofixer', { providerId, model: 'example-model' }))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    }
    expect(mocks.updateSettingsWith).not.toHaveBeenCalled();

    const cleared = await updateAiAssignment('settings.autofixer', { providerId: null, model: null });
    expect(cleared.assignments).toContainEqual(expect.objectContaining({ id: 'settings.autofixer', providerId: null, model: null }));
  });

  it('settings.creativeDirector.evaluation writes the vision provider/model under creativeDirector', async () => {
    await updateAiAssignment('settings.creativeDirector.evaluation', { providerId: 'ollama', model: 'qwen2.5-vl' });
    expect(mocks.updateSettings).toHaveBeenCalledWith({ creativeDirector: { evaluation: { providerId: 'ollama', model: 'qwen2.5-vl' } } });
  });

  it.each(['treatment', 'plan'])('settings.creativeDirector.%s writes that agent stage provider/model', async (stage) => {
    await updateAiAssignment(`settings.creativeDirector.${stage}`, { providerId: 'claude', model: 'sonnet', effort: 'high' });
    expect(mocks.updateSettings).toHaveBeenCalledWith({ creativeDirector: { [stage]: { providerId: 'claude', model: 'sonnet', effort: 'high' } } });
  });

  it('settings.creativeDirector.<unknown> rejects with a 400 instead of writing a bogus stage', async () => {
    await expect(updateAiAssignment('settings.creativeDirector.bogus', { providerId: 'claude', model: 'sonnet' }))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it('inventories and updates the fallback without changing primary stage pins', async () => {
    const stage = { name: 'Security Scan', providerId: 'primary', model: 'small', largeInputFallback: { providerId: 'large-provider', model: 'large-model', effort: 'high' } };
    const task = { taskMetadata: { pipeline: { stages: [stage] } } };
    mocks.getScheduleStatus.mockResolvedValue({ tasks: { 'pr-reviewer': task } });
    mocks.getTaskInterval.mockResolvedValue(task);
    const id = 'cos.taskStageFallback.pr-reviewer.0';
    expect((await getAiAssignments()).assignments.find(a => a.id === id)).toMatchObject({
      ...stage.largeInputFallback, needsTools: false, effortEditable: true,
    });
    await updateAiAssignment(id, { providerId: 'replacement', model: 'larger-model', effort: null });
    expect(mocks.updateTaskInterval).toHaveBeenCalledWith('pr-reviewer', { taskMetadata: { pipeline: { stages: [
      { ...stage, largeInputFallback: { providerId: 'replacement', model: 'larger-model' } },
    ] } } });
    mocks.getTaskInterval.mockResolvedValue({ taskMetadata: { pipeline: { stages: [{ name: 'Security Scan' }] } } });
    await expect(updateAiAssignment(id, { providerId: 'replacement', model: 'larger-model' })).rejects.toMatchObject({ status: 404 });
  });

  it('cos.task.<existing> updates the schedule interval', async () => {
    await updateAiAssignment('cos.task.morning-brief', { providerId: 'claude', model: 'opus', effort: 'high' });
    expect(mocks.updateTaskInterval).toHaveBeenCalledWith('morning-brief', { providerId: 'claude', model: 'opus', effort: 'high' });
  });

  it('preserves scheduled-task effort when an older client omits the field', async () => {
    await updateAiAssignment('cos.task.morning-brief', { providerId: 'claude', model: 'opus' });
    expect(mocks.updateTaskInterval).toHaveBeenCalledWith('morning-brief', { providerId: 'claude', model: 'opus' });
  });

  it('cos.job.<existing> updates the recurring agent job assignment', async () => {
    mocks.updateJob.mockResolvedValue({ id: 'managed-app' });
    await updateAiAssignment('cos.job.managed-app', { providerId: 'claude', model: 'opus', effort: 'high' });
    expect(mocks.updateJob).toHaveBeenCalledWith('managed-app', { providerId: 'claude', model: 'opus', effort: 'high' });
  });

  it.each(['defaultModel', 'lightModel', 'mediumModel', 'heavyModel', 'ultraModel'])(
    'updates the %s field for a provider with a dotted ID',
    async (field) => {
      mocks.getProviderById.mockResolvedValue({ id: 'lm.studio' });
      await updateAiAssignment(`provider.model.lm.studio.${field}`, { model: 'example-model' });
      expect(mocks.getProviderById).toHaveBeenCalledWith('lm.studio');
      expect(mocks.updateProvider).toHaveBeenCalledExactlyOnceWith('lm.studio', { [field]: 'example-model' });
    },
  );

  it.each(['lmstudio', 'ollama'])('lists and updates the %s reviewer assignment', async (backend) => {
    const codeReview = { lmstudioModel: 'example-lmstudio-model', ollamaModel: 'example-ollama-model' };
    mocks.getSettings.mockResolvedValue({ codeReview });
    const id = `settings.codeReview.${backend}`;
    const field = `${backend}Model`;
    const result = await getAiAssignments();
    expect(result.assignments).toContainEqual(expect.objectContaining({ id, model: codeReview[field], link: '/models/code-reviewers' }));
    await updateAiAssignment(id, { model: 'replacement-model' });
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      codeReview: { ...codeReview, [field]: 'replacement-model' },
    });
  });

  it.each(['default', 'content', 'engagement'])('lists and updates the %s social agent assignment', async (key) => {
    const current = { providerId: 'example-provider', model: 'example-model' };
    const next = { providerId: 'replacement-provider', model: 'replacement-model' };
    const agent = {
      id: 'example-agent',
      name: 'Example Agent',
      aiConfig: { ...current, content: current, engagement: current },
    };
    mocks.getAllAgents.mockResolvedValue([agent]);
    mocks.getAgentById.mockResolvedValue(agent);

    const id = `socialAgent.${agent.id}.${key}`;
    const result = await getAiAssignments();
    expect(result.assignments).toContainEqual(expect.objectContaining({ id, ...current }));
    await updateAiAssignment(id, next);
    const patch = key === 'default' ? next : { [key]: next };
    expect(mocks.updateAgent).toHaveBeenCalledExactlyOnceWith(agent.id, { aiConfig: { ...agent.aiConfig, ...patch } });
  });
});

describe('updateAiAssignment guards', () => {
  it('rejects an unknown id with a 400 ServerError', async () => {
    await expect(updateAiAssignment('totally.bogus.id', {})).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a blank system default provider with a 400', async () => {
    await expect(updateAiAssignment('provider.active', { providerId: '  ' })).rejects.toMatchObject({ status: 400 });
    expect(mocks.setActiveProvider).not.toHaveBeenCalled();
  });

  it('does NOT create a junk schedule record for an unknown cos.task id (404, no write)', async () => {
    await expect(updateAiAssignment('cos.task.does-not-exist', { providerId: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(mocks.updateTaskInterval).not.toHaveBeenCalled();
  });

  it('surfaces a 404 when a feature agent no longer exists (instead of silent success)', async () => {
    mocks.updateFeatureAgent.mockResolvedValue(null);
    await expect(updateAiAssignment('featureAgent.gone', { providerId: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  it('surfaces a 404 when a recurring job no longer exists', async () => {
    mocks.updateJob.mockResolvedValue(null);
    await expect(updateAiAssignment('cos.job.gone', { providerId: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  it.each(['example-provider.displayName', 'example-provider', '.defaultModel'])(
    'rejects unsupported or incomplete provider assignment %s before accessing providers',
    async (suffix) => {
      await expect(updateAiAssignment(`provider.model.${suffix}`, { model: 'example-model' }))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      expect(mocks.getProviderById).not.toHaveBeenCalled();
      expect(mocks.updateProvider).not.toHaveBeenCalled();
    },
  );

  it.each(['custom', 'ollama.extra'])('rejects unsupported reviewer assignment %s before writing settings', async (suffix) => {
    await expect(updateAiAssignment(`settings.codeReview.${suffix}`, { model: 'example-model' }))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it.each(['example-agent.summary', 'example-agent', '.content', 'example-agent.content.extra'])(
    'rejects unsupported or incomplete social assignment %s before accessing agents',
    async (suffix) => {
      await expect(updateAiAssignment(`socialAgent.${suffix}`, { model: 'example-model' }))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      expect(mocks.getAgentById).not.toHaveBeenCalled();
      expect(mocks.updateAgent).not.toHaveBeenCalled();
    },
  );

  it('surfaces a 404 when a provider model target is missing', async () => {
    mocks.getProviderById.mockResolvedValue(null);
    await expect(updateAiAssignment('provider.model.ghost.defaultModel', { model: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(mocks.updateProvider).not.toHaveBeenCalled();
  });
});
