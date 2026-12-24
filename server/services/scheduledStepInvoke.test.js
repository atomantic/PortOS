/**
 * The path every scheduled step is invoked through.
 *
 * Every collaborator this module reaches is a service with its own storage, so
 * they are doubled and the module's OWN contract is what is under test: which
 * gate refuses with which reason, what the
 * effective settings resolve to, and what provenance reaches the queue. The
 * doubles record their calls so the negative contract that matters most —
 * "a refusal dispatches nothing" — is asserted directly rather than inferred.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  schedule: {},
  apps: [],
  appOverrides: {},
  features: {},
  providers: [],
  combinations: [],
  onDemandRequests: [],
  improveEnabled: true,
  cosStateReadable: true,
  triggered: [],
  triggerResult: null,
};

vi.mock('./taskScheduleStore.js', () => ({
  loadSchedule: vi.fn(async () => ({ tasks: state.schedule, onDemandRequests: state.onDemandRequests })),
}));

// Applicability comes from the repository scan (appQualitySchedule.test.js);
// these cases only pin how the resolver reports it to the probe and the invoke.
const inapplicable = vi.hoisted(() => ({ byType: {} }));
vi.mock('./appQualitySchedule.js', () => ({
  inapplicableAuditReason: vi.fn(async (_appId, taskType) => inapplicable.byType[taskType] || null),
}));

vi.mock('./apps.js', () => ({
  getActiveApps: vi.fn(async () => state.apps.map((app) => ({ ...app, taskTypeOverrides: state.appOverrides[app.id] || {} }))),
}));

vi.mock('./provider/providers.js', () => ({
  getAllProviders: vi.fn(async () => ({ providers: state.providers })),
  getProviderById: vi.fn(async (id) => state.providers.concat(state.combinations).find((provider) => provider.id === id) || null),
}));

vi.mock('./cos/cosState.js', () => ({
  loadState: vi.fn(async () => (state.cosStateReadable ? {} : null)),
  isImprovementEnabled: vi.fn(() => state.improveEnabled),
}));

vi.mock('./taskSchedule.js', () => ({
  // The schedule's own memoized gate, doubled at the same altitude the catalog
  // consumes it — one call per distinct feature id, absent feature => enabled.
  createFeatureGate: vi.fn(() => async (config) => !config?.feature || state.features[config.feature] !== false),
  getOnDemandRequests: vi.fn(async () => state.onDemandRequests),
  triggerOnDemandTask: vi.fn(async (taskType, appId, options) => {
    state.triggered.push({ taskType, appId, options });
    return state.triggerResult ?? { id: 'demand-1', taskType, appId, ...options };
  }),
}));

const {
  effectiveSettings,
  getScheduledStepCatalog,
  invokeScheduledStep,
  resolveScheduledStep,
} = await import('./scheduledStepInvoke.js');

const grok = { id: 'grok' };

const step = ({ overrides, ...raw }) => ({
  id: 'step-1', enabled: true, ...raw,
  overrides: { providerId: null, model: null, effort: null, params: {}, ...overrides },
});

beforeEach(() => {
  state.schedule = {
    'design-usability': { enabled: true, providerId: null, model: 'saved-model', effort: 'medium', taskMetadata: { fileIssues: true, depth: 'full' } },
    'pr-reviewer': { enabled: true, taskMetadata: {} },
    'jira-sprint-manager': { enabled: true, feature: 'jira', taskMetadata: {} },
    'model-comparison-refresh': { enabled: true, taskMetadata: {} },
  };
  state.apps = [{ id: 'app-1', name: 'Example App' }];
  state.appOverrides = { 'app-1': { 'design-usability': { enabled: true }, 'pr-reviewer': { enabled: true } } };
  state.features = {};
  state.providers = [
    { id: 'grok-cli', command: '/usr/local/bin/grok', type: 'cli', enabled: true },
    { id: 'grok-tui', command: '/usr/local/bin/grok', type: 'tui', enabled: true },
    { id: 'codex-tui', command: '/usr/local/bin/codex', type: 'tui', enabled: true },
  ];
  state.combinations = [];
  state.onDemandRequests = [];
  state.improveEnabled = true;
  state.cosStateReadable = true;
  state.triggered = [];
  state.triggerResult = null;
  vi.clearAllMocks();
});

describe('getScheduledStepCatalog', () => {
  it('carries the instance-feature verdict beside the user switch, not folded into it', async () => {
    // Two switches, two fields: the shared ladder needs them apart to say WHICH
    // one is off, and a task whose feature is disabled is still `enabled: true`.
    expect((await getScheduledStepCatalog()).builtin['jira-sprint-manager'])
      .toMatchObject({ enabled: true, featureEnabled: true, feature: 'jira' });
    state.features.jira = false;
    expect((await getScheduledStepCatalog()).builtin['jira-sprint-manager'])
      .toMatchObject({ enabled: true, featureEnabled: false });
  });

  it('lists only the apps that have a built-in type switched on', async () => {
    state.apps = [{ id: 'app-1' }, { id: 'app-2' }];
    const { builtin } = await getScheduledStepCatalog();
    expect(builtin['design-usability'].appIds).toEqual(['app-1']);
  });

});

describe('resolved effective settings', () => {
  it('layers the step overrides over the task\'s saved settings and merges params', async () => {
    const resolved = await resolveScheduledStep(step({
      taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' },
      overrides: { model: 'burn-model', params: { depth: 'shallow' } },
    }));
    expect(resolved.effective).toEqual({
      providerId: null,
      model: 'burn-model',
      effort: 'medium',
      // `depth` overridden, `fileIssues` inherited — an override replaces one key,
      // never the whole saved bag.
      params: { fileIssues: true, depth: 'shallow' },
    });
  });

  it('inherits every unset override', () => {
    expect(effectiveSettings({ overrides: {} }, { providerId: 'p', model: 'm', effort: 'e', taskMetadata: { a: 1 } }))
      .toEqual({ providerId: 'p', model: 'm', effort: 'e', params: { a: 1 } });
  });
});

describe('refusal paths', () => {
  const refuse = async (raw, family = grok) =>
    invokeScheduledStep({ step: step(raw), family });

  const dispatchedNothing = () => {
    expect(state.triggered).toHaveLength(0);
  };

  it('refuses a disabled task type', async () => {
    state.schedule['design-usability'].enabled = false;
    const result = await refuse({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } });
    expect(result).toEqual({ dispatched: false, reason: expect.stringContaining('is disabled'), code: 'disabled' });
    dispatchedNothing();
  });

  // The instance-feature gate is its OWN rung now rather than being folded into
  // `enabled`: telling a user to re-enable a task whose toggle is already on
  // sends them to the wrong switch, so the ladder names the feature instead.
  it('refuses a task whose instance feature is off, naming the feature', async () => {
    state.features.jira = false;
    const result = await refuse({ taskRef: { kind: 'builtin', taskType: 'jira-sprint-manager' } });
    expect(result.dispatched).toBe(false);
    expect(result.reason).toContain("requires the 'jira' feature");
    dispatchedNothing();
  });

  it('refuses a built-in reference this install does not ship', async () => {
    const result = await refuse({ taskRef: { kind: 'builtin', taskType: 'not-a-task' } });
    expect(result.reason).toContain("Unknown task type 'not-a-task'");
    dispatchedNothing();
  });

  it('refuses a managed-app type with no app named, and an install-wide type with one', async () => {
    expect((await refuse({ taskRef: { kind: 'builtin', taskType: 'pr-reviewer' } })).reason)
      .toContain('requires a managed app target');
    expect((await refuse({ taskRef: { kind: 'builtin', taskType: 'model-comparison-refresh', appId: 'app-1' } })).reason)
      .toContain('requires an install-wide target');
    dispatchedNothing();
  });

  it('refuses an app the type is not configured for', async () => {
    const result = await refuse({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-9' } });
    expect(result.reason).toContain("is not enabled for app 'app-9'");
    dispatchedNothing();
  });

  it('refuses a provider pin belonging to another family', async () => {
    const result = await refuse({
      taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' },
      overrides: { providerId: 'codex-tui' },
    });
    expect(result.reason).toContain('does not belong to the grok family');
    dispatchedNothing();
  });

  // A custom combination is never in the saved list, only resolvable by id. Its
  // harness decides the family: a service can be named after another vendor.
  it('spends a pinned combination of its own family and refuses one of another', async () => {
    state.combinations = [
      { id: 'grok.cli@example-service', command: 'grok', type: 'cli', enabled: true },
      { id: 'opencode.cli@grok-example', command: 'opencode', type: 'cli', enabled: true },
    ];
    const taskRef = { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' };
    const refused = await refuse({ taskRef, overrides: { providerId: 'opencode.cli@grok-example' } });
    expect(refused.reason).toContain('does not belong to the grok family');
    dispatchedNothing();
    const spent = await invokeScheduledStep({ step: step({ taskRef, overrides: { providerId: 'grok.cli@example-service' } }), family: grok });
    expect(spent).toMatchObject({ dispatched: true, detail: { providerId: 'grok.cli@example-service' } });
  });

  it('refuses when the step\'s family has no enabled CLI/TUI provider', async () => {
    state.providers = [{ id: 'codex-tui', command: '/usr/local/bin/codex', type: 'tui', enabled: true }];
    const result = await refuse({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } });
    expect(result.reason).toContain('no enabled CLI/TUI provider in the grok family');
    dispatchedNothing();
  });

  // #7416. The Quality-page runner and the Schedule tab's maintenance-run form
  // offer every enabled process provider, but a manual run pinned to one outside
  // every subscription family used to die here with
  // MAINTENANCE_RUN_PROVIDER_UNAVAILABLE. Only `maintenanceRun.js` constructs
  // this identity; the automatic sweep hands over a plan's family record.
  describe('a manual run pinned outside every subscription family', () => {
    const unfamilied = { id: null, unfamilied: true };
    const designStep = (providerId) => step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' }, overrides: { providerId } });

    beforeEach(() => {
      state.providers.push(
        { id: 'opencode-tui', command: '/usr/local/bin/opencode', type: 'tui', enabled: true },
        { id: 'claude-ollama-tui', command: '/usr/local/bin/claude', type: 'tui', enabled: true, ollamaBacked: true },
      );
    });

    it.each(['opencode-tui', 'claude-ollama-tui'])('dispatches on the pinned %s and attributes the run, not a window', async (providerId) => {
      const result = await invokeScheduledStep({ step: designStep(providerId), family: unfamilied, catalog: null, maintenanceRunId: 'maint-1' });
      expect(result.dispatched).toBe(true);
      expect(state.triggered[0].options.burn.overrides.providerId).toBe(providerId);
      expect(state.triggered[0].options.burn.maintenanceRunId).toBe('maint-1');
      // No placeholder family: the denial ledger and the plan walk both key on
      // it, and a synthetic value would send this run's refusals to a real
      // subscription's bookkeeping.
      expect(state.triggered[0].options.burn).not.toHaveProperty('family');
    });

    it('still refuses a provider that is disabled, absent, or not a process provider', async () => {
      state.providers.push({ id: 'opencode-api', type: 'api', enabled: true }, { id: 'off-tui', command: 'opencode', type: 'tui', enabled: false });
      for (const providerId of ['opencode-api', 'off-tui', 'not-registered']) {
        expect(await invokeScheduledStep({ step: designStep(providerId), family: unfamilied, maintenanceRunId: 'maint-1' }))
          .toMatchObject({ dispatched: false, reason: expect.stringContaining('is not an enabled CLI/TUI provider') });
      }
      // With nothing pinned there is no family left to resolve against either.
      expect(await invokeScheduledStep({ step: designStep(null), family: unfamilied, maintenanceRunId: 'maint-1' }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('must name the provider') });
      expect(state.triggered).toEqual([]);
    });

    // The guarantee the relaxation must not weaken: an AUTOMATIC burn carries a
    // real family and can only ever spend that family's window.
    it('leaves the automatic sweep refusing an out-of-family and a local-runtime pin', async () => {
      expect(await invokeScheduledStep({ step: designStep('opencode-tui'), family: grok }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('does not belong to the grok family') });
      expect(await invokeScheduledStep({ step: designStep('claude-ollama-tui'), family: grok }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('is not an enabled CLI/TUI provider') });
      expect(state.triggered).toEqual([]);
    });
  });

  it('refuses when the catalog could not be read, rather than running on overrides alone', async () => {
    // An empty catalog is what a transient store failure degrades to. Display
    // tolerates it (the plan is not orphaned); dispatch must not — with no saved
    // record to inherit from, the work would silently become something else.
    const result = await invokeScheduledStep({
      step: step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      family: grok,
      catalog: {},
    });
    expect(result.reason).toContain('could not be read');
    dispatchedNothing();
  });

  it.each([
    ['improveEnabled', 'Improvement is disabled'],
    ['cosStateReadable', 'could not be read'],
  ])('refuses while master Improve is off or unreadable (%s)', async (flag, reason) => {
    state[flag] = false;
    expect((await refuse({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } })).reason).toContain(reason);
    dispatchedNothing();
  });
});

describe('built-in agent task invocation', () => {
  it('declines an audit that cannot apply, unless the step carries the user override', async () => {
    inapplicable.byType = { 'design-usability': 'no user interface found in this repository' };
    const auditStep = (params) => step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' }, overrides: { params } });
    const refused = await invokeScheduledStep({ step: auditStep({ fileIssues: true }), family: grok });
    expect(refused).toEqual({ dispatched: false, reason: expect.stringMatching(/does not apply to this app: no user interface/), code: 'not-applicable' });
    expect(state.triggered).toHaveLength(0);
    const overridden = await invokeScheduledStep({ step: auditStep({ fileIssues: true, runInapplicableAudit: true }), family: grok });
    expect(overridden.dispatched).toBe(true);
    inapplicable.byType = {};
  });

  const designStep = () => step({
    taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' },
    overrides: { effort: 'high', params: { fileIssues: false } },
  });

  it('stamps a manual maintenance run id on the request only when one is given', async () => {
    await invokeScheduledStep({ step: designStep(), family: grok, maintenanceRunId: 'maint-1' });
    expect(state.triggered[0].options.burn).toMatchObject({ family: 'grok', stepId: 'step-1', maintenanceRunId: 'maint-1' });
    await invokeScheduledStep({ step: designStep(), family: grok });
    expect(state.triggered[1].options.burn).not.toHaveProperty('maintenanceRunId');
  });

  it('names the maintenance run in the dispatch log line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await invokeScheduledStep({ step: designStep(), family: grok, maintenanceRunId: 'maint-1' });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🧹 Maintenance run maint-1 requested scheduled task design-usability \(/));
    } finally {
      log.mockRestore();
    }
  });

  it('routes through the schedule\'s on-demand lane with step provenance', async () => {
    const result = await invokeScheduledStep({ step: designStep(), family: grok });
    expect(result.dispatched).toBe(true);
    expect(state.triggered).toEqual([{
      taskType: 'design-usability',
      appId: 'app-1',
      options: {
        origin: 'quota-burn',
        burn: {
          family: 'grok',
          stepId: 'step-1',
          // The RESOLVED provider, and the family's TUI at that — an unpinned
          // step must not fall through to whatever the daemon is running.
          // Only explicit run params ride along; saved global defaults must not
          // overwrite the app's own metadata. Explicit false must reach
          // the PROMPT, so the engines hand them to the generator as
          // `runOverrides` before the mode banner is chosen (#6381).
          overrides: { providerId: 'grok-tui', model: 'saved-model', effort: 'high', params: { fileIssues: false } },
        },
      },
    }]);
  });

  it('reports the schedule\'s own refusal verbatim instead of dispatching', async () => {
    state.triggerResult = { error: 'Improvement is disabled — enable it in Chief of Staff → Config to run on-demand tasks' };
    const result = await invokeScheduledStep({ step: designStep(), family: grok });
    expect(result).toEqual({ dispatched: false, reason: state.triggerResult.error });
  });

  // #6379. Acceptance is asynchronous — an engine may still refuse the request —
  // so the dispatch has to say so.
  it('names the request it is awaiting', async () => {
    const result = await invokeScheduledStep({ step: designStep(), family: grok });
    expect(result.awaiting).toEqual({ requestId: 'demand-1' });
  });
});

describe('duplicate work', () => {
  it('declines a built-in task that already has a queued run', async () => {
    state.onDemandRequests = [{ id: 'demand-0', taskType: 'design-usability', appId: 'app-1' }];
    expect(await invokeScheduledStep({
      step: step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      family: grok,
    })).toEqual({ dispatched: false, reason: 'an on-demand run of "design-usability" is already queued' });
    expect(state.triggered).toHaveLength(0);
  });
});
