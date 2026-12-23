/**
 * The shared quota-burn invocation path.
 *
 * Every collaborator this module reaches is a service with its own storage, so
 * they are doubled and the module's OWN contract is what is under test: which
 * reference shape routes where, which gate refuses with which reason, what the
 * effective settings resolve to, and what provenance reaches the queue. The
 * doubles record their calls so the two negative contracts that matter most —
 * "a probe writes nothing" and "a burn does not inherit the manual endpoint's
 * privileges" — are asserted directly rather than inferred.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PR_COMPLETIONS, resolvePrCompletion } from '../lib/prDisposition.js';
import { generateTaskFromJob } from './autonomousJobs/skillTemplates.js';
import { buildQueuedTask } from './cos/cosTaskIntake.js';

const state = {
  schedule: {},
  apps: [],
  appOverrides: {},
  features: {},
  jobs: [],
  providers: [],
  combinations: [],
  onDemandRequests: [],
  inFlightJobIds: [],
  agents: {},
  improveEnabled: true,
  cosStateReadable: true,
  config: {},
  triggered: [],
  triggerResult: null,
  added: [],
  addResult: null,
  handlerCalls: [],
  handlerPending: { count: 3, detail: '3 entries', context: { scanned: true } },
  handlerRun: { dispatched: true, summary: 'rendered 3' },
  generated: null,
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

vi.mock('./cos/cosJobScheduler.js', () => ({
  isJobFireInFlight: vi.fn((jobId) => state.inFlightJobIds.includes(jobId)),
}));

vi.mock('./autonomousJobs/notepad.js', () => ({ buildJobNotepadPromptSection: async () => '' }));

// `lib/autonomousJobTask.js` is deliberately NOT doubled: it is a pure
// projection, and the point of sharing it is that the burn lane cannot drop a
// key the generator emits — a double would assert nothing.
vi.mock('./autonomousJobs.js', () => ({
  getAllJobs: vi.fn(async () => state.jobs),
  generateTaskFromJob: vi.fn(async (job) => (state.generated = {
    id: `${job.id}-gen`,
    description: `Run ${job.name}`,
    priority: 'MEDIUM',
    metadata: { autonomousJob: true, jobId: job.id, prompt: 'do the work', app: job.appId || undefined },
  })),
}));

vi.mock('./provider/providers.js', () => ({
  getAllProviders: vi.fn(async () => ({ providers: state.providers })),
  getProviderById: vi.fn(async (id) => state.providers.concat(state.combinations).find((provider) => provider.id === id) || null),
}));

vi.mock('./cos/cosState.js', () => ({
  getConfig: vi.fn(async () => state.config),
  loadState: vi.fn(async () => (state.cosStateReadable ? { agents: state.agents } : null)),
  isImprovementEnabled: vi.fn(() => state.improveEnabled),
}));

vi.mock('./cos/cosTaskStore.js', () => ({
  addTask: vi.fn(async (task, taskType, options) => {
    state.added.push({ task, taskType, options });
    return state.addResult ?? { id: 'sys-1', ...task };
  }),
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

vi.mock('./scheduledHandlers/index.js', () => ({
  countScheduledHandlerPending: vi.fn(async (args) => {
    state.handlerCalls.push({ op: 'count', ...args });
    return state.handlerPending;
  }),
  runScheduledHandler: vi.fn(async (args) => {
    state.handlerCalls.push({ op: 'run', ...args });
    return state.handlerRun;
  }),
}));

const {
  countQuotaBurnStepPending,
  effectiveSettings,
  getQuotaBurnTaskCatalog,
  invokeQuotaBurnStep,
  isBurnEligibleCustomJob,
  resolveQuotaBurnStep,
} = await import('./quotaBurnInvoke.js');
const { normalizeQuotaBurnJob } = await import('../lib/quota/quotaBurnConfig.js');
const { addTask } = await import('./cos/cosTaskStore.js');
const { generateTaskFromJob: generateJobMock } = await import('./autonomousJobs.js');

const grok = { id: 'grok', reservePercent: 0, maxDispatchesPerWindow: -1 };
const candidate = { limitingResetAt: 1700000000000 };

const step = (raw) => normalizeQuotaBurnJob({ id: 'step-1', enabled: true, ...raw });

beforeEach(() => {
  state.schedule = {
    'design-usability': { enabled: true, providerId: null, model: 'saved-model', effort: 'medium', taskMetadata: { fileIssues: true, depth: 'full' } },
    'pr-reviewer': { enabled: true, taskMetadata: {} },
    'universe-bible-images': { enabled: true, providerId: null, model: null, effort: null, taskMetadata: { maxEntries: 5 } },
    'jira-sprint-manager': { enabled: true, feature: 'jira', taskMetadata: {} },
    'model-comparison-refresh': { enabled: true, taskMetadata: {} },
  };
  state.apps = [{ id: 'app-1', name: 'Example App' }];
  state.appOverrides = { 'app-1': { 'design-usability': { enabled: true }, 'pr-reviewer': { enabled: true } } };
  state.features = {};
  state.jobs = [
    { id: 'job-a', name: 'Nightly sweep', type: 'agent', enabled: true, autonomyLevel: 'manager', appId: 'app-1', providerId: null, model: null, effort: null, taskMetadata: { useWorktree: true } },
    { id: 'job-shell', name: 'Disk check', type: 'shell', enabled: true, autonomyLevel: 'yolo' },
    { id: 'job-script', name: 'Catalog refresh', type: 'script', enabled: true, autonomyLevel: 'yolo' },
  ];
  state.providers = [
    { id: 'grok-cli', command: '/usr/local/bin/grok', type: 'cli', enabled: true },
    { id: 'grok-tui', command: '/usr/local/bin/grok', type: 'tui', enabled: true },
    { id: 'codex-tui', command: '/usr/local/bin/codex', type: 'tui', enabled: true },
  ];
  state.combinations = [];
  state.onDemandRequests = [];
  state.inFlightJobIds = [];
  state.agents = {};
  state.improveEnabled = true;
  state.cosStateReadable = true;
  state.config = {};
  state.triggered = [];
  state.triggerResult = null;
  state.added = [];
  state.addResult = null;
  state.handlerCalls = [];
  state.handlerPending = { count: 3, detail: '3 entries', context: { scanned: true } };
  state.handlerRun = { dispatched: true, summary: 'rendered 3' };
  state.generated = null;
  vi.clearAllMocks();
});

describe('getQuotaBurnTaskCatalog', () => {
  it('carries the instance-feature verdict beside the user switch, not folded into it', async () => {
    // Two switches, two fields: the shared ladder needs them apart to say WHICH
    // one is off, and a task whose feature is disabled is still `enabled: true`.
    expect((await getQuotaBurnTaskCatalog()).builtin['jira-sprint-manager'])
      .toMatchObject({ enabled: true, featureEnabled: true, feature: 'jira' });
    state.features.jira = false;
    expect((await getQuotaBurnTaskCatalog()).builtin['jira-sprint-manager'])
      .toMatchObject({ enabled: true, featureEnabled: false });
  });

  it('lists only the apps that have a built-in type switched on', async () => {
    state.apps = [{ id: 'app-1' }, { id: 'app-2' }];
    const { builtin } = await getQuotaBurnTaskCatalog();
    expect(builtin['design-usability'].appIds).toEqual(['app-1']);
  });

  it('marks shell and script jobs ineligible and agent jobs eligible', async () => {
    const { custom } = await getQuotaBurnTaskCatalog();
    expect(custom['job-a'].eligible).toBe(true);
    expect(custom['job-shell'].eligible).toBe(false);
    expect(custom['job-script'].eligible).toBe(false);
  });

  it('treats a job written before `type` existed as an agent job', () => {
    expect(isBurnEligibleCustomJob({ id: 'legacy' })).toBe(true);
  });
});

describe('resolved effective settings', () => {
  it('layers the step overrides over the task\'s saved settings and merges params', async () => {
    const resolved = await resolveQuotaBurnStep(step({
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
    invokeQuotaBurnStep({ step: step(raw), family, candidate });

  const dispatchedNothing = () => {
    expect(state.triggered).toHaveLength(0);
    expect(state.added).toHaveLength(0);
    expect(state.handlerCalls.filter((call) => call.op === 'run')).toHaveLength(0);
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

  it('refuses a dangling custom-job reference', async () => {
    const result = await refuse({ taskRef: { kind: 'custom', jobId: 'job-gone' } });
    expect(result.reason).toContain('no longer exists');
    dispatchedNothing();
  });

  it('refuses a disabled custom job', async () => {
    state.jobs[0].enabled = false;
    const result = await refuse({ taskRef: { kind: 'custom', jobId: 'job-a' } });
    expect(result.reason).toContain('is disabled');
    dispatchedNothing();
  });

  it.each(['job-shell', 'job-script'])('refuses non-agent custom job %s', async (jobId) => {
    const result = await refuse({ taskRef: { kind: 'custom', jobId } });
    expect(result.reason).toContain('cannot be invoked by a quota burn');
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
    const spent = await countQuotaBurnStepPending({ step: step({ taskRef, overrides: { providerId: 'grok.cli@example-service' } }), family: grok });
    expect(spent).toMatchObject({ count: 1, detail: expect.stringContaining('via grok.cli@example-service') });
  });

  it('refuses when the burning family has no enabled CLI/TUI provider', async () => {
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
      const result = await invokeQuotaBurnStep({ step: designStep(providerId), family: unfamilied, catalog: null, maintenanceRunId: 'maint-1' });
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
        expect(await invokeQuotaBurnStep({ step: designStep(providerId), family: unfamilied, maintenanceRunId: 'maint-1' }))
          .toMatchObject({ dispatched: false, reason: expect.stringContaining('is not an enabled CLI/TUI provider') });
      }
      // With nothing pinned there is no family left to resolve against either.
      expect(await invokeQuotaBurnStep({ step: designStep(null), family: unfamilied, maintenanceRunId: 'maint-1' }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('must name the provider') });
      expect(state.triggered).toEqual([]);
    });

    // The guarantee the relaxation must not weaken: an AUTOMATIC burn carries a
    // real family and can only ever spend that family's window.
    it('leaves the automatic sweep refusing an out-of-family and a local-runtime pin', async () => {
      expect(await invokeQuotaBurnStep({ step: designStep('opencode-tui'), family: grok, candidate }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('does not belong to the grok family') });
      expect(await invokeQuotaBurnStep({ step: designStep('claude-ollama-tui'), family: grok, candidate }))
        .toMatchObject({ dispatched: false, reason: expect.stringContaining('is not an enabled CLI/TUI provider') });
      expect(state.triggered).toEqual([]);
    });
  });

  it('still refuses an ineligible task under force', async () => {
    // Force bypasses window, reserve, cap and denial checks. Task eligibility still applies.
    const forced = (raw) => invokeQuotaBurnStep({ step: step(raw), family: grok, candidate, force: true });
    expect((await forced({ taskRef: { kind: 'custom', jobId: 'job-shell' } })).dispatched).toBe(false);
    state.schedule['design-usability'].enabled = false;
    expect((await forced({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } })).reason).toContain('is disabled');
    dispatchedNothing();
  });

  it('refuses when the catalog could not be read, rather than running on overrides alone', async () => {
    // An empty catalog is what a transient store failure degrades to. Display
    // tolerates it (the plan is not orphaned); dispatch must not — with no saved
    // record to inherit from, the work would silently become something else.
    const result = await invokeQuotaBurnStep({
      step: step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      family: grok,
      candidate,
      catalog: {},
    });
    expect(result.reason).toContain('could not be read');
    dispatchedNothing();
  });

  // Both the custom and the programmatic lane run WITHOUT reaching
  // `triggerOnDemandTask`, which is where the built-in lane inherits this gate.
  // Every other way those two fire is gated on it, so a burn that ignored it
  // would be the one path that spends a subscription while the user has CoS
  // improvement switched off.
  it('refuses the custom and programmatic lanes while master Improve is off', async () => {
    state.improveEnabled = false;
    expect((await refuse({ taskRef: { kind: 'custom', jobId: 'job-a' } })).reason).toContain('Improvement is disabled');
    expect((await refuse({ taskRef: { kind: 'builtin', taskType: 'universe-bible-images' } })).reason).toContain('Improvement is disabled');
    dispatchedNothing();
  });

  it('fails closed when CoS state cannot be read at all', async () => {
    state.cosStateReadable = false;
    expect((await refuse({ taskRef: { kind: 'custom', jobId: 'job-a' } })).reason).toContain('could not be read');
    dispatchedNothing();
  });

  // A forced run of a NAMED step skips the probe (the click IS the selection),
  // so the duplicate checks have to live on the RUN path too. The built-in lane
  // has no backstop at all — `triggerOnDemandTask` appends unconditionally — so
  // without this two clicks queue the same task twice and charge the cap twice.
  it('refuses a duplicate even under force, on both agent lanes', async () => {
    state.onDemandRequests = [{ id: 'demand-0', taskType: 'design-usability', appId: 'app-1' }];
    state.inFlightJobIds = ['job-a'];
    const forced = (raw) => invokeQuotaBurnStep({ step: step(raw), family: grok, candidate, force: true });

    expect((await forced({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } })).reason)
      .toContain('already queued');
    expect((await forced({ taskRef: { kind: 'custom', jobId: 'job-a' } })).reason)
      .toContain('already in flight');
    dispatchedNothing();
  });

  it('refuses an un-migrated legacy step rather than guessing a reference for it', async () => {
    const result = await refuse({ jobType: 'agent-prompt', params: { appId: 'app-1', prompt: 'go' } });
    expect(result.reason).toContain('waiting to be migrated');
    dispatchedNothing();
  });
});

describe('built-in agent task invocation', () => {
  it('reports an audit that cannot apply as no work and declines it, unless the step carries the user override', async () => {
    inapplicable.byType = { 'design-usability': 'no user interface found in this repository' };
    const auditStep = (params) => step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' }, overrides: { params } });
    // The status page's probe and the runner agree it is not ready work.
    expect(await countQuotaBurnStepPending({ step: auditStep({ fileIssues: true }), family: grok })).toMatchObject({ count: 0, detail: expect.stringMatching(/does not apply/) });
    const refused = await invokeQuotaBurnStep({ step: auditStep({ fileIssues: true }), family: grok, candidate });
    expect(refused).toEqual({ dispatched: false, reason: expect.stringMatching(/does not apply to this app: no user interface/), code: 'not-applicable' });
    expect(state.triggered).toHaveLength(0);
    const overridden = await invokeQuotaBurnStep({ step: auditStep({ fileIssues: true, runInapplicableAudit: true }), family: grok, candidate });
    expect(overridden.dispatched).toBe(true);
    // A forced ▶ on the step is the user choosing it, like a manual Run.
    const forced = await invokeQuotaBurnStep({ step: auditStep({ fileIssues: true }), family: grok, candidate, force: true });
    expect(forced.dispatched).toBe(true);
    inapplicable.byType = {};
  });

  const designStep = () => step({
    taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' },
    overrides: { effort: 'high', params: { fileIssues: false } },
  });

  it('stamps a manual maintenance run id on the request only when one is given', async () => {
    await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate, maintenanceRunId: 'maint-1' });
    expect(state.triggered[0].options.burn).toMatchObject({ family: 'grok', stepId: 'step-1', maintenanceRunId: 'maint-1' });
    await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate });
    expect(state.triggered[1].options.burn).not.toHaveProperty('maintenanceRunId');
  });

  // Attribution: this shared path serves both the quota-burn loop and MANUAL
  // maintenance runs. An unconditional 🔥 line makes a maintenance dispatch read
  // as quota-burn activity on an install where quota burn is disabled — the
  // operator cannot tell a feature they turned off from the ladder they clicked.
  it('attributes a dispatch log line to the maintenance run, not quota burn, when one is present', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate, maintenanceRunId: 'maint-1' });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🧹 Maintenance run maint-1 requested scheduled task design-usability \(/));
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/🔥/));

      log.mockClear();
      await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^🔥 Quota-burn requested scheduled task design-usability for grok \(/));
    } finally {
      log.mockRestore();
    }
  });

  it('routes through the schedule\'s on-demand lane with quota-burn provenance', async () => {
    const result = await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate });
    expect(result.dispatched).toBe(true);
    expect(state.triggered).toEqual([{
      taskType: 'design-usability',
      appId: 'app-1',
      options: {
        origin: 'quota-burn',
        burn: {
          family: 'grok',
          stepId: 'step-1',
          limitingResetAt: candidate.limitingResetAt,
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
    // Canonical generation owns the task; nothing is queued behind its back.
    expect(state.added).toHaveLength(0);
  });

  it('reports the schedule\'s own refusal verbatim instead of dispatching', async () => {
    state.triggerResult = { error: 'Improvement is disabled — enable it in CoS → Config to run on-demand tasks' };
    const result = await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate });
    expect(result).toEqual({ dispatched: false, reason: state.triggerResult.error });
  });

  // #6379. This is the ONLY lane whose acceptance is asynchronous — an engine
  // may still refuse the request — so it has to say so, or the runner charges
  // the window for work that never starts.
  it('names the request it is awaiting, so the runner reserves instead of charging', async () => {
    const result = await invokeQuotaBurnStep({ step: designStep(), family: grok, candidate });
    expect(result.awaiting).toEqual({ requestId: 'demand-1' });
  });
});

describe('custom app job invocation', () => {
  const jobStep = () => step({ taskRef: { kind: 'custom', jobId: 'job-a' }, overrides: { model: 'burn-model' } });

  it('queues through the job\'s own generator with the step\'s overrides and burn provenance', async () => {
    const result = await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate });
    expect(result.dispatched).toBe(true);
    expect(state.added).toHaveLength(1);
    const [{ task, taskType, options }] = state.added;
    expect(taskType).toBe('internal');
    expect(options).toEqual({ suppressDequeue: true });
    expect(task).toMatchObject({
      // Carried by the shared `generatedJobTaskFields` projection…
      jobId: 'job-a',
      autonomousJob: true,
      app: 'app-1',
      // …and overridden by the burn's own posture.
      provider: 'grok-tui',
      model: 'burn-model',
      quotaBurnFamily: 'grok',
      quotaBurnStepId: 'step-1',
      quotaBurnLimitingResetAt: candidate.limitingResetAt,
    });
    // Accepted on return — the task is queued right here — so there is nothing
    // for the runner to wait on and it charges the window directly (#6379).
    expect(result.awaiting).toBeUndefined();
    expect(result.detail.taskId).toBe('sys-1');
  });

  it.each([
    [PR_COMPLETIONS.LEAVE_OPEN, PR_COMPLETIONS.LEAVE_OPEN],
    [PR_COMPLETIONS.DRAFT, PR_COMPLETIONS.LEAVE_OPEN],
    [PR_COMPLETIONS.REVIEW_THEN_MERGE, PR_COMPLETIONS.REVIEW_THEN_MERGE],
  ])('queues the stored %s PR policy with step pins', async (prCompletion, completion) => {
    Object.assign(state.jobs[0], {
      promptTemplate: 'Review the changes',
      providerId: 'grok-cli', model: 'saved-model', effort: 'low',
      taskMetadata: { useWorktree: true, openPR: true, prCompletion },
    });
    generateJobMock.mockImplementationOnce(generateTaskFromJob);
    const result = await invokeQuotaBurnStep({
      step: step({
        taskRef: { kind: 'custom', jobId: 'job-a' },
        overrides: { providerId: 'grok-tui', model: 'burn-model', effort: 'high' },
      }),
      family: grok,
      candidate,
    });

    expect(result.dispatched).toBe(true);
    const [{ task, taskType }] = state.added;
    const { metadata } = buildQueuedTask(task, taskType);
    expect(metadata).toMatchObject({ prCompletion, provider: 'grok-tui', model: 'burn-model', effort: 'high' });
    expect(resolvePrCompletion(metadata)).toBe(completion);
  });

  it('records the file-issues mode on the queued custom job', async () => {
    Object.assign(state.jobs[0], { promptTemplate: 'Audit the changes', taskMetadata: { fileIssues: true } });
    generateJobMock.mockImplementationOnce(generateTaskFromJob);

    const result = await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate });

    expect(result.dispatched).toBe(true);
    const [{ task, taskType }] = state.added;
    expect(buildQueuedTask(task, taskType).metadata.fileIssues).toBe(true);
  });

  it.each(['manager', undefined, 'yolo'])('reports pending work and queues a custom job with autonomy level %s', async (autonomyLevel) => {
    if (autonomyLevel === undefined) delete state.jobs[0].autonomyLevel;
    else state.jobs[0].autonomyLevel = autonomyLevel;

    const args = { step: jobStep(), family: grok, candidate };
    expect(await countQuotaBurnStepPending(args)).toEqual({
      count: 1, detail: 'ready to queue "Nightly sweep" via grok-tui',
    });
    expect(state.added).toHaveLength(0);
    expect(await invokeQuotaBurnStep(args)).toMatchObject({ dispatched: true });
    expect(state.added[0].task.approvalRequired).toBe(false);
  });

  it('queues configured held kinds for approval even when forced', async () => {
    state.jobs[0].name = 'Federate records';
    state.config.safetyKindApproval = { enabled: true, alwaysApproveKinds: ['federation'] };
    const result = await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate, force: true });
    expect(result).toMatchObject({ dispatched: true });
    const [{ task, taskType }] = state.added;
    expect(buildQueuedTask(task, taskType)).toMatchObject({
      approvalRequired: true,
      autoApproved: false,
      metadata: { approvalReason: 'safety-kind:federation' },
    });
  });

  it('queues without force-spawning or reviving a task', async () => {
    await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate });
    expect(addTask).toHaveBeenCalledTimes(1);
  });

  it('declines rather than reviving when a blocked twin already exists', async () => {
    state.addResult = { id: 'sys-9', duplicate: true, status: 'blocked' };
    const result = await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate });
    expect(result).toEqual({ dispatched: false, reason: expect.stringContaining('already blocked') });
  });

  // Same attribution contract as the built-in lane: a maintenance run's custom-job
  // dispatch must not wear quota-burn wording — in the log line OR on the queued
  // task's context, which is what the task card shows.
  it('attributes a maintenance custom-job dispatch to the run, in the log and the task context', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate, maintenanceRunId: 'maint-7' });
      expect(log).toHaveBeenCalledWith('🧹 Maintenance run maint-7 queued custom job job-a as task sys-1');
      expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/🔥/));
      const [{ task }] = state.added;
      expect(task.context).toBe('Maintenance run maint-7: Nightly sweep');

      log.mockClear();
      state.added = [];
      await invokeQuotaBurnStep({ step: jobStep(), family: grok, candidate });
      expect(log).toHaveBeenCalledWith('🔥 Quota-burn queued custom job job-a as task sys-1 for grok');
      expect(state.added[0].task.context).toBe('Quota burn (grok): Nightly sweep');
    } finally {
      log.mockRestore();
    }
  });
});

describe('programmatic handler invocation', () => {
  const imagesStep = () => step({
    taskRef: { kind: 'builtin', taskType: 'universe-bible-images' },
    overrides: { params: { maxEntries: 2 } },
  });

  it('runs the shared handler inline, pinned to the burning family', async () => {
    const context = { scanned: true };
    const result = await invokeQuotaBurnStep({ step: imagesStep(), family: grok, candidate, context, force: true });
    expect(result).toEqual(state.handlerRun);
    expect(state.handlerCalls).toEqual([{
      op: 'run',
      taskType: 'universe-bible-images',
      params: { maxEntries: 2 },
      job: { providerId: null, model: null, effort: null, params: { maxEntries: 2 } },
      family: grok,
      context,
      force: true,
    }]);
    // No task, no request: PortOS performs this work itself.
    expect(state.added).toHaveLength(0);
    expect(state.triggered).toHaveLength(0);
  });

  it('reports the handler\'s own backlog count and hands its context back', async () => {
    const pending = await countQuotaBurnStepPending({ step: imagesStep(), family: grok });
    expect(pending).toEqual(state.handlerPending);
  });
});

describe('countPending contract', () => {
  it('reports one ready unit for an eligible built-in agent task', async () => {
    const pending = await countQuotaBurnStepPending({
      step: step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      family: grok,
    });
    expect(pending.count).toBe(1);
    expect(pending.detail).toContain('design-usability');
  });

  it('reports zero with a reason for an already-queued built-in run', async () => {
    state.onDemandRequests = [{ id: 'demand-0', taskType: 'design-usability', appId: 'app-1' }];
    const pending = await countQuotaBurnStepPending({
      step: step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      family: grok,
    });
    expect(pending).toEqual({ count: 0, detail: 'an on-demand run of "design-usability" is already queued' });
  });

  it('reports zero with a reason while a run of the custom job is already in flight', async () => {
    // Through the scheduler's OWN admission predicate, which also covers the
    // spawn window this module cannot see.
    state.inFlightJobIds = ['job-a'];
    const pending = await countQuotaBurnStepPending({
      step: step({ taskRef: { kind: 'custom', jobId: 'job-a' } }),
      family: grok,
    });
    expect(pending).toEqual({ count: 0, detail: 'a run of "Nightly sweep" is already in flight' });
  });

  it('reports zero with a reason for a disabled, dangling or ineligible reference', async () => {
    state.jobs = state.jobs.map((job) => (job.id === 'job-a' ? { ...job, enabled: false } : job));
    const disabled = await countQuotaBurnStepPending({ step: step({ taskRef: { kind: 'custom', jobId: 'job-a' } }), family: grok });
    expect(disabled).toEqual({ count: 0, detail: expect.stringContaining('is disabled') });

    const dangling = await countQuotaBurnStepPending({ step: step({ taskRef: { kind: 'custom', jobId: 'nope' } }), family: grok });
    expect(dangling).toEqual({ count: 0, detail: expect.stringContaining('no longer exists') });
  });

  it('probes without writing, enqueuing, or calling a provider', async () => {
    const steps = [
      step({ taskRef: { kind: 'builtin', taskType: 'design-usability', appId: 'app-1' } }),
      step({ taskRef: { kind: 'custom', jobId: 'job-a' } }),
      step({ taskRef: { kind: 'builtin', taskType: 'universe-bible-images' } }),
    ];
    for (const one of steps) await countQuotaBurnStepPending({ step: one, family: grok });
    expect(state.added).toHaveLength(0);
    expect(state.triggered).toHaveLength(0);
    // The one handler call a probe may make is the handler's OWN probe, which
    // carries the same no-side-effects contract.
    expect(state.handlerCalls.every((call) => call.op === 'count')).toBe(true);
  });
});
