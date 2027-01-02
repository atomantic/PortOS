import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sanitizeRecordForWire } from '../../lib/syncWire.js';
import { creativeCommissionCreateSchema, creativeCommissionUpdateSchema } from '../../lib/creative/creativeCommissionValidation.js';

// In-memory collectionStore so CRUD is exercised without touching the filesystem.
// Keyed by collection `type` so the machine-local commission store and the
// federated commissionFeedback store (#2686) don't share one map — `records` is
// the commission map the assertions reach into directly.
const records = new Map();
const feedbackRecords = new Map();
const feedbackReadCounts = { loadAll: 0 };
const mapForType = (type) => (type === 'commission-feedback' ? feedbackRecords : records);
const makeMemStore = (type) => {
  const store = mapForType(type);
  return {
    loadAll: async () => {
      if (type === 'commission-feedback') feedbackReadCounts.loadAll += 1;
      return [...store.values()];
    },
    loadOne: async (id) => store.get(id) || null,
    saveOne: async (id, rec) => { store.set(id, rec); },
    saveOneNow: async (id, rec) => { store.set(id, rec); },
    deleteOne: async (id) => { store.delete(id); },
    deleteOneNow: async (id) => { store.delete(id); },
    saveTypeIndex: async () => {},
    verifySchemaVersion: async () => ({ ok: true }),
  };
};
const projectsMock = vi.hoisted(() => ({
  getProjectsByIds: vi.fn(async () => []),
  getProjectStatusesByIds: vi.fn(async () => []),
}));
vi.mock('../creativeDirector/local.js', () => projectsMock);
const sketchStatesMock = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../creativeSketches/store.js', () => ({ getSketchStates: sketchStatesMock }));
vi.mock('../../lib/collectionStore.js', () => ({ createCollectionStore: ({ type }) => makeMemStore(type) }));
vi.mock('../../lib/fileUtils.js', () => ({ PATHS: { data: '/tmp/portos-test-data' } }));
// Keep peer push inert, but model the conflict-journal batch boundary so the
// prune test can assert that multiple evictions share one terminal flush.
vi.mock('../sharing/recordEvents.js', () => ({
  emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), emitRecordInvalidated: vi.fn(),
  autoSubscribeRecordToAllPeers: vi.fn(() => Promise.resolve()),
}));
const conflictJournalMock = vi.hoisted(() => {
  const state = { batchDepth: 0, baseHashWrites: 0 };
  const flushBaseHashes = vi.fn(async () => {
    if (state.batchDepth === 0) state.baseHashWrites += 1;
  });
  return {
    state,
    contentHashForRecord: vi.fn(() => 'hash'),
    setSyncBaseHash: vi.fn(() => Promise.resolve()),
    deleteSyncBaseHash: vi.fn(() => flushBaseHashes()),
    flushBaseHashes,
    withBaseHashFlushBatch: vi.fn(async (fn) => {
      state.batchDepth += 1;
      try {
        return await fn();
      } finally {
        state.batchDepth -= 1;
        if (state.batchDepth === 0) await flushBaseHashes();
      }
    }),
    maybeJournalBeforeOverwrite: vi.fn(() => Promise.resolve()),
  };
});
vi.mock('../../lib/conflictJournal.js', () => conflictJournalMock);
vi.mock('../creativeSketches/sketchWriter.js', () => ({ resolveSketchWriter: async () => ({}) }));
// The provider check of a picture or video commission is covered in creativeSketches/sketchSet.test.js.
vi.mock('../creativeDirector/agentBridge.js', () => ({ getStageAssignment: async () => ({}), stageProviderProblem: async () => null }));

const {
  sanitizeCommission,
  sanitizeFeedbackEntry,
  assertValidSchedule,
  createCommission,
  updateCommission,
  deleteCommission,
  getCommission,
  listCommissions,
  listCommissionSummaries,
  listCommissionSummariesPage,
  listCommissionsForIntegrity,
  recordCommissionRun,
  removeCommissionRun,
  removeSketchNote,
  getCommissionMusicContextForProject,
  recordCommissionMusicOutput,
  submitCommissionFeedback,
  backfillAllCommissionFeedback,
  sanitizeCommissionForSync,
  restoreCommission, mergeCommissionRecord,
  getCommissionForSync,
  mergeCommissionsFromSync,
  pruneTombstonedCommissions,
  commissionStore,
  commissionEvents,
  MAX_RUN_PROMPT_LEN,
  ERR_VALIDATION,
  ERR_NOT_FOUND,
} = await import('./store.js');
const { buildCommissionDirective } = await import('./abilityAdapters.js');

beforeEach(() => {
  records.clear();
  feedbackRecords.clear();
  feedbackReadCounts.loadAll = 0;
  conflictJournalMock.state.batchDepth = 0;
  conflictJournalMock.state.baseHashWrites = 0;
  vi.clearAllMocks();
});

const validInput = () => ({
  name: 'Nightly Surreal',
  enabled: true,
  targetAbility: 'video',
  brief: { intent: 'surreal', styleSpec: 'flat', constraints: { universeId: 'u-1' }, seedRefs: [] },
  schedule: { kind: 'DAILY', atLocalTime: '02:00', timezone: null },
  generation: { quality: 'high', aspectRatio: '9:16', targetDurationSeconds: 20 },
  feedbackWindow: 3,
});

describe('sanitizeCommission', () => {
  it('drops a null / id-less record', () => {
    expect(sanitizeCommission(null)).toBeNull();
    expect(sanitizeCommission({ name: 'no id' })).toBeNull();
  });

  it('normalizes a partial record to the canonical shape', () => {
    const rec = sanitizeCommission({ id: 'c1' });
    expect(rec.name).toBe('Untitled Commission');
    expect(rec.enabled).toBe(true);
    expect(rec.targetAbility).toBe('video');
    expect(rec.brief).toMatchObject({ intent: '', styleSpec: '', seedRefs: [] });
    expect(rec.generation).toMatchObject({ quality: 'standard', aspectRatio: '16:9', targetDurationSeconds: 10 });
    expect(rec.runs).toEqual([]);
    expect(rec.feedback).toEqual([]);
    expect(rec.brief.musicTaste).toBeUndefined();
  });

  it('preserves bounded Digital Twin taste configuration in the federated brief', () => {
    const rec = sanitizeCommission({ id: 'c-taste', brief: {
      intent: 'ambient',
      musicTaste: { source: 'digital-twin', anchorCount: 4, explorationPercent: 40, musicEngineId: '  engine-a  ' },
    } });
    expect(rec.brief.musicTaste).toEqual({
      source: 'digital-twin', window: 'month', anchorCount: 4, explorationPercent: 40,
      musicEngineId: 'engine-a', musicModelId: null,
    });
    expect(creativeCommissionCreateSchema.parse({
      name: 'Example Taste Commission',
      brief: { intent: 'ambient', musicTaste: { source: 'digital-twin' } },
      schedule: { kind: 'DAILY', atLocalTime: '02:00' },
    }).brief.musicTaste).toMatchObject({ source: 'digital-twin', anchorCount: 3, explorationPercent: 20 });
  });

  it('routes generation through the ability adapter per output type (#2769)', () => {
    const img = sanitizeCommission({ id: 'c1', targetAbility: 'image', generation: { imageCount: 4, targetDurationSeconds: 30 } });
    expect(img.targetAbility).toBe('image');
    // Keeps the image key; drops the off-type video duration key.
    expect(img.generation).toEqual({
      model: null, quality: 'standard', aspectRatio: '16:9', imageCount: 4,
      imageMode: 'auto', imageModelId: null,
    });

    const music = sanitizeCommission({ id: 'c2', targetAbility: 'music', generation: { lengthSeconds: 60 } });
    expect(music.generation).toEqual({ model: null, lengthSeconds: 60 });

    const series = sanitizeCommission({ id: 'c3', targetAbility: 'series', generation: { episodeCount: 2 } });
    expect(series.generation).toEqual({ model: null, episodeCount: 2 });
  });

  it('round-trips a render-backend pin and normalizes a blank model id to null (#3135)', () => {
    const pinned = sanitizeCommission({
      id: 'c-pin', targetAbility: 'image',
      generation: { imageMode: 'grok', imageModelId: '  ' },
    });
    expect(pinned.generation.imageMode).toBe('grok');
    // A blank id means "the install default" — a real value, normalized not rejected.
    expect(pinned.generation.imageModelId).toBeNull();

    const localPin = sanitizeCommission({
      id: 'c-pin2', targetAbility: 'video',
      generation: { videoMode: 'local', videoModelId: ' example-model ' },
    });
    expect(localPin.generation.videoMode).toBe('local');
    expect(localPin.generation.videoModelId).toBe('example-model');
  });

  it('defaults a legacy (pre-#3135) record to the auto sentinel — no behavior change', () => {
    // The hard back-compat criterion: an existing commission with no pin reads as
    // `auto`, which buildRenderBackendPin turns into no project pin at all.
    const legacy = sanitizeCommission({ id: 'c-legacy', targetAbility: 'image', generation: { imageCount: 2 } });
    expect(legacy.generation.imageMode).toBe('auto');
    expect(legacy.generation.imageModelId).toBeNull();
  });

  it('falls back to auto for an unrecognized backend value (a hand-edited row)', () => {
    const bad = sanitizeCommission({ id: 'c-bad', targetAbility: 'image', generation: { imageMode: 'midjourney' } });
    expect(bad.generation.imageMode).toBe('auto');
  });

  it('preserves an unknown (forward-version) output type verbatim so a newer peer record round-trips (#2769)', () => {
    // A newer peer might sync an output type this install does not know yet.
    // Rewriting it to `video` would corrupt the newer brief on read (and could
    // push the downgrade back via LWW), so it is preserved untouched; the
    // scheduler skips it rather than mis-generating.
    const rec = sanitizeCommission({ id: 'c1', targetAbility: 'story', generation: { chapters: 5 } });
    expect(rec.targetAbility).toBe('story');
    expect(rec.generation).toEqual({ chapters: 5 });
  });

  it('falls back to video for a missing/blank output type', () => {
    expect(sanitizeCommission({ id: 'c1' }).targetAbility).toBe('video');
    expect(sanitizeCommission({ id: 'c2', targetAbility: '' }).targetAbility).toBe('video');
  });

  it('caps runs to the last MAX_PERSISTED_RUNS', () => {
    const runs = Array.from({ length: 80 }, (_, i) => ({ id: `run-${i}` }));
    const rec = sanitizeCommission({ id: 'c1', runs });
    expect(rec.runs).toHaveLength(50);
    expect(rec.runs[0].id).toBe('run-30');
  });

  it('defaults the LLM assignment to unset (install default)', () => {
    const rec = sanitizeCommission({ id: 'c1' });
    expect(rec.assignment).toEqual({ providerId: null, model: null });
  });

  it('normalizes and trims a set assignment pin', () => {
    const rec = sanitizeCommission({ id: 'c1', assignment: { providerId: '  claude-tui  ', model: '  sonnet  ' } });
    expect(rec.assignment).toEqual({ providerId: 'claude-tui', model: 'sonnet' });
  });

  it('drops a provider-less model so the pin can never dangle', () => {
    const rec = sanitizeCommission({ id: 'c1', assignment: { model: 'sonnet' } });
    expect(rec.assignment).toEqual({ providerId: null, model: null });
  });
});

describe('assertValidSchedule', () => {
  it('returns the derived cron for a valid schedule', () => {
    expect(assertValidSchedule({ kind: 'DAILY', atLocalTime: '02:00' })).toBe('0 2 * * *');
  });

  it('throws ERR_VALIDATION for an underivable/invalid schedule', () => {
    expect(() => assertValidSchedule({ kind: 'DAILY' })).toThrow();
    expect(() => assertValidSchedule({ kind: 'CUSTOM', cron: 'not a cron' }))
      .toThrow(expect.objectContaining({ code: ERR_VALIDATION }));
  });

  it('accepts an anchored calendar recurrence', () => {
    const recurrence = { frequency: 'weekly', interval: 2, weekdays: [1], time: '02:00', anchorDate: '2026-08-31' };
    expect(assertValidSchedule({ kind: 'RECURRENCE', recurrence })).toEqual(recurrence);
  });
});

describe('resuming a commission synced from another machine (#26656)', () => {
  // The schedule belongs to each machine, so a synced commission arrives with no time and switched off.
  const syncedIn = () => {
    const { next } = mergeCommissionRecord(null, {
      id: 'commission-synced', name: 'From laptop', targetAbility: 'video',
      brief: { intent: 'surreal', styleSpec: 'flat', constraints: {}, seedRefs: [] },
      createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '2026-06-06T00:00:00.000Z', briefUpdatedAt: '2026-06-06T00:00:00.000Z',
    });
    records.set(next.id, next);
    return next;
  };

  it('refuses to resume it without a time and saves nothing', async () => {
    const before = syncedIn();
    await expect(updateCommission(before.id, { enabled: true })).rejects.toMatchObject({
      code: ERR_VALIDATION, message: 'Set when this commission runs first.',
    });
    expect(await getCommission(before.id)).toMatchObject({ enabled: false, schedule: { atLocalTime: null } });
    expect(records.get(before.id).updatedAt).toBe(before.updatedAt);
  });

  it.each([true, false])('refuses a patch with an unrunnable schedule (enabled: %s)', async (enabled) => {
    const before = syncedIn();
    await expect(updateCommission(before.id, { schedule: { kind: 'DAILY' }, enabled })).rejects.toMatchObject({ code: ERR_VALIDATION });
    expect(await getCommission(before.id)).toMatchObject({ enabled: false, schedule: { atLocalTime: null } });
  });

  it('resumes once a time is saved, in a single patch with the schedule', async () => {
    const before = syncedIn();
    const resumed = await updateCommission(before.id, { schedule: { kind: 'DAILY', atLocalTime: '03:00' }, enabled: true });
    expect(resumed).toMatchObject({ enabled: true, schedule: { kind: 'DAILY', atLocalTime: '03:00' } });
    expect(await getCommission(before.id)).toMatchObject({ enabled: true, schedule: { atLocalTime: '03:00' } });
  });

  it('resumes a CUSTOM cron or RECURRENCE schedule without an atLocalTime', async () => {
    const custom = syncedIn();
    await expect(updateCommission(custom.id, { schedule: { kind: 'CUSTOM', cron: '0 4 * * *' }, enabled: true }))
      .resolves.toMatchObject({ enabled: true });
    const rule = { frequency: 'weekly', interval: 1, weekdays: [1], time: '05:00', anchorDate: '2026-08-31' };
    records.clear();
    const recurring = syncedIn();
    await expect(updateCommission(recurring.id, { schedule: { kind: 'RECURRENCE', recurrence: rule }, enabled: true }))
      .resolves.toMatchObject({ enabled: true, schedule: { kind: 'RECURRENCE' } });
  });

  it('lets a commission without a time be paused and edited while paused', async () => {
    const before = syncedIn();
    await expect(updateCommission(before.id, { enabled: false }))
      .resolves.toMatchObject({ enabled: false });
    await expect(updateCommission(before.id, { name: 'Renamed while paused' }))
      .resolves.toMatchObject({ enabled: false, name: 'Renamed while paused' });
  });
});

describe('createCommission', () => {
  it('mints an id, sanitizes, and persists', async () => {
    const rec = await createCommission(validInput());
    expect(rec.id).toMatch(/^commission-/);
    expect(rec.name).toBe('Nightly Surreal');
    expect(rec.generation.quality).toBe('high');
    expect(rec.brief.constraints).toEqual({ universeId: 'u-1' });
    expect(records.get(rec.id)).toEqual(rec);
  });

  it('rejects an invalid schedule before persisting', async () => {
    await expect(createCommission({ ...validInput(), schedule: { kind: 'DAILY' } })).rejects.toThrow();
    expect(records.size).toBe(0);
  });
});

describe('mergeCommissionsFromSync — synced tombstone stops local work', () => {
  const capture = async (fn) => {
    const seen = [];
    const onChange = (e) => seen.push(e);
    commissionEvents.on('commission:changed', onChange);
    try { await fn(); } finally { commissionEvents.off('commission:changed', onChange); }
    return seen;
  };

  it('emits a per-id delete when a tombstone arrives, so the receiver stops the projects IT owns', async () => {
    // Only the brief travels; the projects live on whichever machine minted them.
    // The batch 'merge' event carries no id, so without this the reconciler no-ops
    // and a commission deleted on another machine keeps generating here forever.
    const created = await createCommission(validInput());
    const events = await capture(() => mergeCommissionsFromSync([{
      ...created, deleted: true, deletedAt: '2030-01-01T00:00:00.000Z',
      briefUpdatedAt: '2030-01-01T00:00:00.000Z', updatedAt: '2030-01-01T00:00:00.000Z',
    }]));
    expect(events).toContainEqual({ id: created.id, action: 'delete' });
  });

  it('does NOT re-emit for a tombstone it already holds — a re-sync must not re-stop resumed work', async () => {
    const created = await createCommission(validInput());
    const tombstone = {
      ...created, deleted: true, deletedAt: '2030-01-01T00:00:00.000Z',
      briefUpdatedAt: '2030-01-01T00:00:00.000Z', updatedAt: '2030-01-01T00:00:00.000Z',
    };
    await mergeCommissionsFromSync([tombstone]);
    const events = await capture(() => mergeCommissionsFromSync([tombstone]));
    expect(events.filter((e) => e.action === 'delete')).toEqual([]);
  });
});

describe('updateCommission — changed-field event payload', () => {
  // The project reconciler (creativeCommissions/projectControl.js) keys on this
  // payload to decide whether to tear down a commission's in-flight LLM stages.
  // The commission editor posts the WHOLE form on every save — its `assignment`
  // rides along even when the user only fixed a typo — so a patch-key list here
  // would read as "the provider changed" on every save and SIGKILL a healthy
  // planner agent mid-run, every time.
  const captureFields = async (id, patch) => {
    let fields;
    const onChange = (e) => { if (e?.action === 'update') fields = e.fields; };
    commissionEvents.on('commission:changed', onChange);
    try { await updateCommission(id, patch); } finally { commissionEvents.off('commission:changed', onChange); }
    return fields;
  };

  it('omits assignment when the patch resends the SAME pin', async () => {
    const created = await createCommission(validInput());
    await updateCommission(created.id, { assignment: { providerId: 'claude-tui', model: 'sonnet' } });
    // Exactly what the editor sends when the user edits only the brief.
    const fields = await captureFields(created.id, {
      name: created.name,
      brief: { intent: 'a typo fix' },
      assignment: { providerId: 'claude-tui', model: 'sonnet' },
    });
    expect(fields).toContain('brief');
    expect(fields).not.toContain('assignment');
    expect(fields).not.toContain('enabled');
  });

  it('reports assignment when the pin genuinely changes', async () => {
    const created = await createCommission(validInput());
    await updateCommission(created.id, { assignment: { providerId: 'claude-tui', model: 'sonnet' } });
    const fields = await captureFields(created.id, {
      assignment: { providerId: 'lmstudio-tui', model: 'qwen3' },
    });
    expect(fields).toContain('assignment');
  });

  it('reports enabled when the commission is paused', async () => {
    const created = await createCommission(validInput());
    const fields = await captureFields(created.id, { enabled: false });
    expect(fields).toContain('enabled');
  });
});

describe('updateCommission', () => {
  it('deep-merges a partial brief without wiping other fields', async () => {
    const created = await createCommission(validInput());
    const updated = await updateCommission(created.id, { brief: { intent: 'new intent' } });
    expect(updated.brief.intent).toBe('new intent');
    expect(updated.brief.styleSpec).toBe('flat'); // preserved
    expect(updated.createdAt).toBe(created.createdAt);
  });

  it('replaces the assignment pin on patch and clears it with a null provider', async () => {
    const created = await createCommission(validInput());
    const pinned = await updateCommission(created.id, { assignment: { providerId: 'claude-tui', model: 'sonnet' } });
    expect(pinned.assignment).toEqual({ providerId: 'claude-tui', model: 'sonnet' });
    // A clear (null provider) resets to the install default and drops the model.
    const cleared = await updateCommission(created.id, { assignment: { providerId: null, model: null } });
    expect(cleared.assignment).toEqual({ providerId: null, model: null });
  });

  it('preserves the assignment pin when a patch omits it', async () => {
    const created = await createCommission(validInput());
    await updateCommission(created.id, { assignment: { providerId: 'claude-tui', model: 'sonnet' } });
    const updated = await updateCommission(created.id, { name: 'Renamed' });
    expect(updated.assignment).toEqual({ providerId: 'claude-tui', model: 'sonnet' });
  });

  it('preserves brief.constraints when a partial brief patch omits them', async () => {
    // Regression: the create-path brief schema defaults constraints/seedRefs, so
    // a PATCH that omitted them used to wipe a stored universeId. The update-path
    // schema carries no defaults, so an omitted key is preserved by the merge.
    const created = await createCommission(validInput()); // constraints.universeId = 'u-1'
    const parsed = creativeCommissionUpdateSchema.parse({ brief: { intent: 'reworked' } });
    const updated = await updateCommission(created.id, parsed);
    expect(updated.brief.constraints).toEqual({ universeId: 'u-1' });
  });

  it('deep-merges constraints so a partial constraints patch keeps the other key', async () => {
    const created = await createCommission({
      ...validInput(),
      brief: { intent: 'x', constraints: { universeId: 'u-1', seriesId: 's-1' } },
    });
    const parsed = creativeCommissionUpdateSchema.parse({ brief: { constraints: { universeId: 'u-2' } } });
    const updated = await updateCommission(created.id, parsed);
    expect(updated.brief.constraints).toEqual({ universeId: 'u-2', seriesId: 's-1' });
  });

  it('preserves omitted generation fields on a partial generation patch', async () => {
    const created = await createCommission(validInput()); // quality 'high', aspect '9:16', duration 20
    const parsed = creativeCommissionUpdateSchema.parse({ generation: { quality: 'draft' } });
    const updated = await updateCommission(created.id, parsed);
    expect(updated.generation.quality).toBe('draft');
    expect(updated.generation.aspectRatio).toBe('9:16'); // preserved, not defaulted to 16:9
    expect(updated.generation.targetDurationSeconds).toBe(20); // preserved, not defaulted to 10
  });

  it('preserves or explicitly clears taste configuration on a partial brief patch', async () => {
    const created = await createCommission({
      ...validInput(),
      targetAbility: 'music',
      brief: { ...validInput().brief, musicTaste: { source: 'digital-twin', anchorCount: 2 } },
    });
    const parsed = creativeCommissionUpdateSchema.parse({ brief: { intent: 'reworked' } });
    const preserved = await updateCommission(created.id, parsed);
    expect(preserved.brief.musicTaste).toMatchObject({ source: 'digital-twin', anchorCount: 2 });
    const partiallyUpdated = await updateCommission(created.id, creativeCommissionUpdateSchema.parse({
      brief: { musicTaste: { explorationPercent: 45 } },
    }));
    expect(partiallyUpdated.brief.musicTaste).toMatchObject({ anchorCount: 2, explorationPercent: 45 });
    const cleared = await updateCommission(created.id, creativeCommissionUpdateSchema.parse({ brief: { musicTaste: null } }));
    expect(cleared.brief.musicTaste).toBeUndefined();
  });

  it('throws NOT_FOUND for an unknown id', async () => {
    await expect(
      updateCommission('nope', { enabled: false }),
    ).rejects.toMatchObject({ code: ERR_NOT_FOUND });
  });
});

describe('recordCommissionRun', () => {
  it('counts a repeated scheduled skip on one row and reports the newest outcome', async () => {
    const created = await createCommission(validInput());
    const skip = { status: 'skipped', reason: 'budget' };
    await recordCommissionRun(created.id, { ...skip, ranAt: '2026-01-01T00:00:00.000Z' });
    await recordCommissionRun(created.id, { ...skip, ranAt: '2026-01-02T00:00:00.000Z' });
    await recordCommissionRun(created.id, { ...skip, ranAt: '2026-01-03T00:00:00.000Z' });
    let [listed] = await listCommissions();
    expect(listed.runs).toHaveLength(1);
    expect(listed.runs[0].skippedCount).toBe(3);
    expect(listed.lastOutcome).toEqual({ state: 'skipped', reason: 'budget', at: '2026-01-03T00:00:00.000Z' });

    await recordCommissionRun(created.id, { status: 'started', projectId: 'cd-1' });
    projectsMock.getProjectStatusesByIds.mockResolvedValueOnce([{ id: 'cd-1', status: 'paused', failureReason: 'Needs a model' }]);
    [listed] = await listCommissions();
    expect(listed.lastOutcome).toMatchObject({ state: 'paused', reason: 'Needs a model' });
    expect(projectsMock.getProjectStatusesByIds).toHaveBeenCalledWith(['cd-1']);
    expect(projectsMock.getProjectsByIds).not.toHaveBeenCalled();

    const next = await recordCommissionRun(created.id, skip);
    expect(next.skippedCount).toBe(1);
  });

  it('keeps what a finished run went without, and its reason in the list', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { status: 'completed', sketchIds: ['s-1'], reason: 'The model wrote 1 of 2 sketches.', note: 'No look.' });
    const [listed] = await listCommissions();
    expect(listed.runs[0]).toMatchObject({ reason: 'The model wrote 1 of 2 sketches.', note: 'No look.' });
    expect(listed.lastOutcome).toMatchObject({ state: 'completed', reason: 'The model wrote 1 of 2 sketches.' });
  });

  it('says what came of the ideas of each set from one read, and leaves the run rows alone', async () => {
    const sets = { tune: ['s-1'], mixed: ['s-2', 's-3'], busy: ['s-4', 's-5'] };
    const ids = {};
    for (const [name, sketchIds] of Object.entries(sets)) {
      ids[name] = (await createCommission({ ...validInput(), name })).id;
      await recordCommissionRun(ids[name], { status: 'completed', sketchIds });
    }
    sketchStatesMock.mockClear().mockResolvedValueOnce([
      { id: 's-1', status: 'failed', failureReason: 'The tune did not parse.' },
      { id: 's-2', status: 'ready' }, { id: 's-3', status: 'failed', failureReason: 'No model' },
      { id: 's-4', status: 'failed', failureReason: 'No model' }, { id: 's-5', status: 'queued' },
    ]);
    const outcomes = Object.fromEntries((await listCommissionSummaries()).map((c) => [c.name, c.lastOutcome]));
    expect(sketchStatesMock).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(Object.values(sets).flat()));
    expect(outcomes).toMatchObject({
      tune: { state: 'failed', reason: 'The tune did not parse.' },
      mixed: { state: 'completed', reason: '1 of 2 ideas did not finish.' },
      busy: { state: 'rendering', reason: null },
    });
    expect((await getCommission(ids.tune)).runs.at(-1).status).toBe('completed');

    sketchStatesMock.mockRejectedValueOnce(new Error('db unavailable'));
    expect((await listCommissions()).map((c) => c.lastOutcome.state)).toEqual(['completed', 'completed', 'completed']);
  });

  it('announces a streak that began before skips were counted', async () => {
    const created = await createCommission(validInput());
    const legacy = { id: 'run-old', status: 'skipped', reason: 'budget', trigger: 'schedule', ranAt: '2026-01-01T00:00:00.000Z' };
    await commissionStore().writeRaw(created.id, { ...created, runs: [legacy] });
    const skip = { status: 'skipped', reason: 'budget' };
    expect(await recordCommissionRun(created.id, skip)).toMatchObject({ id: 'run-old', skippedCount: 1 });
    expect(await recordCommissionRun(created.id, skip)).toMatchObject({ id: 'run-old', skippedCount: 2 });
  });

  it('appends a run and caps history', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { status: 'started', projectId: 'cd-1', promptUsed: 'g' });
    const after = await getCommission(created.id);
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]).toMatchObject({ status: 'started', projectId: 'cd-1', promptUsed: 'g' });
    expect(after.runs[0].id).toMatch(/^run-/);
  });

  // The directive goal now carries a full instruction set, but a run's copy of it
  // is an excerpt: it is retained MAX_PERSISTED_RUNS deep in a record rewritten
  // whole on every mutation, AND handed to the audio enqueue as the music prompt.
  it('stores the prompt as a bounded excerpt, not the whole directive goal', async () => {
    const created = await createCommission(validInput());
    const goal = 'p'.repeat(MAX_RUN_PROMPT_LEN * 3);
    await recordCommissionRun(created.id, { status: 'started', projectId: 'cd-1', promptUsed: goal });
    const after = await getCommission(created.id);
    expect(after.runs[0].promptUsed.length).toBeLessThanOrEqual(MAX_RUN_PROMPT_LEN);
    expect(after.runs[0].promptUsed.startsWith('ppp')).toBe(true);
  });

  it('persists a manual trigger and defaults everything else to schedule', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { status: 'started', trigger: 'manual' });
    await recordCommissionRun(created.id, { status: 'started' });
    await recordCommissionRun(created.id, { status: 'started', trigger: 'bogus' });
    const after = await getCommission(created.id);
    expect(after.runs.map((r) => r.trigger)).toEqual(['manual', 'schedule', 'schedule']);
  });

  it('persists bounded taste recipe provenance only on the local run history', async () => {
    const created = await createCommission({
      ...validInput(),
      targetAbility: 'music',
      brief: { intent: 'ambient', musicTaste: { source: 'digital-twin' } },
      generation: { lengthSeconds: 45 },
    });
    const recipe = {
      version: 1,
      source: 'digital-twin',
      window: 'month',
      anchorCount: 1,
      explorationPercent: 20,
      explorationCount: 0,
      explorationDirection: 'balanced',
      anchors: [{ kind: 'artist', name: 'Example Artist', count: 3, source: 'observed' }],
      statedContext: 'Example preference',
      sourceVersion: 'music-taste-v1:example',
      sourceHash: 'example-hash',
    };
    const run = await recordCommissionRun(created.id, {
      status: 'started', projectId: 'cd-taste', promptUsed: 'Original bounded directive', tasteRecipe: recipe,
      musicGeneration: { engine: 'musicgen', modelId: 'example-model', repo: 'example/model', durationSec: 45 },
    });
    const after = await getCommission(created.id);
    expect(after.runs[0].tasteRecipe).toEqual(recipe);
    expect(after.runs[0].musicGeneration).toEqual({
      engine: 'musicgen', modelId: 'example-model', repo: 'example/model', durationSec: 45,
    });
    expect(sanitizeCommission({ ...after, runs: after.runs }).runs[0].tasteRecipe).toEqual(recipe);
    const ctx = await getCommissionMusicContextForProject('cd-taste');
    expect(ctx).toMatchObject({ commissionId: created.id, runId: run.id });
    // The audio prompt carries the brief AND the recipe's authoritative anchors +
    // original-work constraint, re-rendered from the run's own stored recipe.
    expect(ctx.prompt).toContain('Original bounded directive');
    expect(ctx.prompt).toContain('Example Artist');
    expect(ctx.prompt).toContain('do not reproduce source tracks');
    await recordCommissionMusicOutput(created.id, run.id, {
      filename: 'music-gen-example.wav', durationSec: 45, engine: 'musicgen', modelId: 'example-model',
      recipeVersion: 1, sourceHash: 'example-hash', completedAt: '2026-08-16T00:00:00.000Z',
    });
    const completed = await getCommission(created.id);
    expect(completed.runs[0].musicOutput).toMatchObject({
      filename: 'music-gen-example.wav', engine: 'musicgen', modelId: 'example-model', sourceHash: 'example-hash',
    });
  });

  // The music adapter composes the goal as lead + intent, THEN the taste recipe, so
  // a brief long enough to fill the run-prompt excerpt pushes the recipe off the end.
  // The render must still get the anchors and the original-work constraint.
  it('keeps the taste anchors in the audio prompt when the brief overruns the excerpt', async () => {
    const created = await createCommission({
      ...validInput(),
      targetAbility: 'music',
      brief: { intent: 'ambient', musicTaste: { source: 'digital-twin' } },
      generation: { lengthSeconds: 45 },
    });
    const recipe = {
      version: 1, source: 'digital-twin', window: 'month', anchorCount: 1,
      explorationPercent: 20, explorationCount: 0, explorationDirection: 'balanced',
      anchors: [{ kind: 'artist', name: 'Example Artist', count: 3, source: 'observed' }],
      statedContext: 'Example preference',
      sourceVersion: 'music-taste-v1:example', sourceHash: 'example-hash',
    };
    await recordCommissionRun(created.id, {
      status: 'started', projectId: 'cd-long', tasteRecipe: recipe,
      musicGeneration: { engine: 'musicgen', modelId: 'example-model', repo: 'example/model', durationSec: 45 },
      // A goal whose head alone would consume the entire excerpt budget.
      promptUsed: `Compose an original ~45s music piece. ${'b'.repeat(MAX_RUN_PROMPT_LEN * 2)}`,
    });
    const ctx = await getCommissionMusicContextForProject('cd-long');
    expect(ctx.prompt).toContain('Example Artist');
    expect(ctx.prompt).toContain('do not reproduce source tracks');
    expect(ctx.prompt.length).toBeLessThanOrEqual(MAX_RUN_PROMPT_LEN);

    // A run under way keeps its recipe when the commission makes something else from now on.
    await updateCommission(created.id, { targetAbility: 'video' });
    expect(await getCommissionMusicContextForProject('cd-long')).toEqual(ctx);

    // A run that stored its engine prompt sends that, not the planner's goal.
    await recordCommissionRun(created.id, {
      status: 'started', projectId: 'cd-engine', tasteRecipe: recipe, promptUsed: 'Planner goal', renderPrompt: 'Engine prompt',
      musicGeneration: { engine: 'musicgen', modelId: 'example-model', repo: 'example/model', durationSec: 45 },
    });
    expect((await getCommissionMusicContextForProject('cd-engine')).prompt).toBe('Engine prompt');
  });
});

describe('deleteCommission', () => {
  it('lists the brief clock and tombstones in the integrity inventory', async () => {
    const live = await createCommission(validInput());
    records.get(live.id).briefUpdatedAt = '2026-01-01T00:00:00.000Z';
    records.get(live.id).updatedAt = '2026-02-01T00:00:00.000Z';
    const gone = await createCommission(validInput());
    await deleteCommission(gone.id);
    const inventory = await listCommissionsForIntegrity();
    expect(inventory).toContainEqual(expect.objectContaining({ id: live.id, updatedAt: '2026-01-01T00:00:00.000Z', deleted: false }));
    expect(inventory).toContainEqual(expect.objectContaining({ id: gone.id, deleted: true }));
    expect(inventory.find((r) => r.id === live.id)).not.toHaveProperty('schedule');
  });
  it('SOFT-deletes (tombstones) the record so the deletion federates (#2686)', async () => {
    const created = await createCommission(validInput());
    const r = await deleteCommission(created.id);
    expect(r).toEqual({ id: created.id, deleted: true });
    // The row survives as a tombstone (LWW never propagates a hard delete), but
    // it's excluded from live reads.
    expect(records.get(created.id)).toMatchObject({ deleted: true });
    expect(typeof records.get(created.id).deletedAt).toBe('string');
    await expect(getCommission(created.id)).rejects.toMatchObject({ code: ERR_NOT_FOUND });
    expect((await listCommissions()).some((c) => c.id === created.id)).toBe(false);
  });

  it('a second delete of an already-tombstoned commission 404s', async () => {
    const created = await createCommission(validInput());
    await deleteCommission(created.id);
    await expect(deleteCommission(created.id)).rejects.toMatchObject({ code: ERR_NOT_FOUND });
  });
});

describe('pruneTombstonedCommissions', () => {
  it('batches base-hash eviction for multiple tombstones', async () => {
    const tombstone = (id, deletedAt) => ({
      id, name: id, enabled: false, targetAbility: 'video', brief: {}, generation: {},
      schedule: { kind: 'DAILY', atLocalTime: null, timezone: null }, runs: [], feedback: [],
      assignment: null, createdAt: deletedAt, updatedAt: deletedAt, briefUpdatedAt: deletedAt,
      deleted: true, deletedAt,
    });
    records.set('commission-prune-old-1', tombstone('commission-prune-old-1', '2020-01-01T00:00:00.000Z'));
    records.set('commission-prune-old-2', tombstone('commission-prune-old-2', '2020-01-02T00:00:00.000Z'));
    records.set('commission-prune-new', tombstone('commission-prune-new', '2099-01-01T00:00:00.000Z'));

    const result = await pruneTombstonedCommissions(Date.parse('2030-01-01T00:00:00.000Z'));

    expect(result).toEqual({
      pruned: 2,
      ids: ['commission-prune-old-1', 'commission-prune-old-2'],
    });
    expect(conflictJournalMock.deleteSyncBaseHash).toHaveBeenCalledTimes(2);
    expect(conflictJournalMock.state.baseHashWrites).toBe(1);
    expect(records.has('commission-prune-new')).toBe(true);
  });

  it('tombstones the commission\'s feedback BEFORE the hard-prune so it GCs instead of staying live', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { id: 'run-A', status: 'completed' });
    await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'up', note: 'more Magritte' });
    await deleteCommission(created.id);
    // Age the commission tombstone past the cutoff.
    const rec = records.get(created.id);
    records.set(created.id, { ...rec, deletedAt: '2020-01-01T00:00:00.000Z' });

    const result = await pruneTombstonedCommissions(Date.parse('2021-01-01T00:00:00.000Z'));

    expect(result.pruned).toBe(1);
    expect(records.has(created.id)).toBe(false); // commission hard-pruned
    // The orphan-prevention contract: every feedback row for the pruned
    // commission is now a tombstone (not live, not hard-deleted), so it
    // federates its removal and ages out through normal tombstone GC.
    const rows = [...feedbackRecords.values()].filter((f) => f.commissionId === created.id);
    expect(rows.length).toBeGreaterThan(0);
    for (const f of rows) expect(f.deleted).toBe(true);
  });

  it('a restore landing mid-sweep keeps its feedback (revalidated inside the per-id queue)', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { id: 'run-A', status: 'completed' });
    await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'up', note: 'keep me' });
    await deleteCommission(created.id);
    records.set(created.id, { ...records.get(created.id), deletedAt: '2020-01-01T00:00:00.000Z' });

    // Hold the commission's write queue with a gated "restore" so the sweep's
    // eligibility listing sees the stale tombstone, then let the restore land
    // FIRST — the sweep's queued revalidation must then skip the commission.
    const store = commissionStore();
    let releaseRestore;
    const gate = new Promise((resolve) => { releaseRestore = resolve; });
    const restoreDone = store.queueRecordWrite(created.id, async () => {
      await gate;
      const rec = await store.readRaw(created.id, { includeDeleted: true });
      await store.writeRaw(created.id, { ...rec, deleted: false, deletedAt: null });
    });
    const prunePromise = pruneTombstonedCommissions(Date.parse('2021-01-01T00:00:00.000Z'));
    await new Promise((resolve) => setTimeout(resolve, 10)); // let listPrunable observe the tombstone
    releaseRestore();
    const result = await prunePromise;
    await restoreDone;

    expect(result).toEqual({ pruned: 0, ids: [] });
    expect(records.get(created.id)).toMatchObject({ deleted: false }); // restore won
    const rows = [...feedbackRecords.values()].filter((f) => f.commissionId === created.id);
    expect(rows.length).toBeGreaterThan(0);
    for (const f of rows) expect(f.deleted).not.toBe(true); // ratings survived
  });

  it('a FRESHER tombstone landing mid-sweep restarts its grace period instead of being pruned', async () => {
    const created = await createCommission(validInput());
    await deleteCommission(created.id);
    records.set(created.id, { ...records.get(created.id), deletedAt: '2020-01-01T00:00:00.000Z' });

    // Mid-sweep, a peer merge rewrites the tombstone with a fresh deletedAt
    // (still deleted:true). The queued revalidation must recheck the FULL
    // prune predicate — deleted alone would pass and hard-delete early,
    // letting an offline peer resurrect the stale record.
    const store = commissionStore();
    let releaseMerge;
    const gate = new Promise((resolve) => { releaseMerge = resolve; });
    const mergeDone = store.queueRecordWrite(created.id, async () => {
      await gate;
      const rec = await store.readRaw(created.id, { includeDeleted: true });
      await store.writeRaw(created.id, { ...rec, deletedAt: new Date().toISOString() });
    });
    const prunePromise = pruneTombstonedCommissions(Date.parse('2021-01-01T00:00:00.000Z'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseMerge();
    const result = await prunePromise;
    await mergeDone;

    expect(result).toEqual({ pruned: 0, ids: [] });
    expect(records.get(created.id)).toMatchObject({ deleted: true }); // tombstone retained for its new grace period
  });
});

describe('sanitizeFeedbackEntry', () => {
  it('normalizes an up/down reaction and mints an id', () => {
    const e = sanitizeFeedbackEntry({ runId: 'run-1', rating: 'up', note: 'more Magritte' });
    expect(e).toMatchObject({ runId: 'run-1', rating: 'up', note: 'more Magritte' });
    expect(e.id).toMatch(/^feedback-/);
    expect(typeof e.at).toBe('string');
  });

  it('preserves a non-zero numeric rating verbatim', () => {
    expect(sanitizeFeedbackEntry({ rating: 2 }).rating).toBe(2);
    expect(sanitizeFeedbackEntry({ rating: -3 }).rating).toBe(-3);
  });

  it('drops a reaction with no usable rating (null/0/garbage)', () => {
    expect(sanitizeFeedbackEntry({ note: 'x' })).toBeNull();
    expect(sanitizeFeedbackEntry({ rating: 0 })).toBeNull();
    expect(sanitizeFeedbackEntry({ rating: 'meh' })).toBeNull();
    expect(sanitizeFeedbackEntry(null)).toBeNull();
  });
});

describe('sanitizeCommission (feedback)', () => {
  it('deep-sanitizes and caps feedback, dropping ratingless entries', () => {
    const feedback = [
      { id: 'f-keep', runId: 'r1', rating: 'up', note: 'keep' },
      { note: 'no rating — dropped' },
      ...Array.from({ length: 120 }, (_, i) => ({ id: `f-${i}`, rating: 'down' })),
    ];
    const rec = sanitizeCommission({ id: 'c1', feedback });
    expect(rec.feedback).toHaveLength(100); // MAX_PERSISTED_FEEDBACK
    // The ratingless entry is filtered before capping.
    expect(rec.feedback.every((f) => f.rating === 'up' || f.rating === 'down')).toBe(true);
  });
});

describe('commission BRIEF federation (#2686)', () => {
  it('sanitizeCommissionForSync normalizes the soft-delete trio and drops a bad id', () => {
    expect(sanitizeCommissionForSync({ id: 'not-a-commission' })).toBeNull();
    const rec = sanitizeCommissionForSync({ id: 'commission-x', name: 'Nightly' });
    expect(rec).toMatchObject({ id: 'commission-x', deleted: false, deletedAt: null });
  });

  it('mergeCommissionRecord inserts a remote and preserves LOCAL schedule/runs/assignment on a remote win', () => {
    const local = sanitizeCommission({
      id: 'commission-x', name: 'Local', updatedAt: '2026-01-01T00:00:00.000Z',
      schedule: { kind: 'DAILY', atLocalTime: '02:00' }, runs: [{ id: 'run-1', status: 'ok' }],
      assignment: { providerId: 'claude', model: 'opus' },
    });
    // Remote is the WIRE form (schedule/runs/assignment stripped) with a newer brief.
    const remote = { id: 'commission-x', name: 'Renamed on peer', brief: { intent: 'surreal' }, updatedAt: '2026-06-06T00:00:00.000Z' };
    const { next, remoteWins } = mergeCommissionRecord(local, remote);
    expect(remoteWins).toBe(true);
    expect(next.name).toBe('Renamed on peer');
    expect(next.brief.intent).toBe('surreal');
    // Machine-local fields carried forward from LOCAL, not reset by the remote.
    expect(next.schedule.atLocalTime).toBe('02:00');
    expect(next.runs).toHaveLength(1);
    expect(next.assignment.providerId).toBe('claude');
  });

  // A behind sender's sanitizer strips the brief fields its version predates,
  // so its winning brief omits them for lack of a slot — not as a clear (#8414).
  describe('additive brief fields from a behind sender (#8414)', () => {
    const LOCAL_TS = '2026-01-01T00:00:00.000Z';
    const REMOTE_TS = '2026-06-06T00:00:00.000Z';
    const musicTaste = { source: 'digital-twin', anchorCount: 4, explorationPercent: 40 };
    const localRecord = (overrides) => sanitizeCommission({
      id: 'commission-x', name: 'Local', updatedAt: LOCAL_TS,
      schedule: { kind: 'DAILY', atLocalTime: '02:00' }, runs: [{ id: 'run-1', status: 'ok' }],
      assignment: { providerId: 'claude', model: 'opus' },
      ...overrides,
    });
    const merge = (local, remote, version) => mergeCommissionRecord(
      local, { ...remote, id: 'commission-x', name: 'Renamed on peer', updatedAt: REMOTE_TS },
      { senderSchemaVersions: { creativeCommissions: version } },
    );

    it('keeps brief.musicTaste from a v3 sender but applies a v4 clear', () => {
      const local = localRecord({ targetAbility: 'music', brief: { intent: 'ambient', musicTaste } });
      const remote = { targetAbility: 'music', brief: { intent: 'ambient drone' } };

      const behind = merge(local, remote, 3);
      expect(behind.remoteWins).toBe(true);
      expect(behind.next.brief.intent).toBe('ambient drone');
      expect(behind.next.brief.musicTaste).toEqual(local.brief.musicTaste);
      expect(behind.next.briefUpdatedAt).toBe(new Date(Date.parse(REMOTE_TS) + 1).toISOString());
      // Machine-local fields still carry forward exactly as before.
      expect(behind.next.schedule.atLocalTime).toBe('02:00');
      expect(behind.next.runs).toHaveLength(1);
      expect(behind.next.assignment.providerId).toBe('claude');

      const current = merge(local, remote, 4).next;
      expect(current.brief.musicTaste).toBeUndefined();
      expect(current.briefUpdatedAt).toBe(new Date(Date.parse(REMOTE_TS)).toISOString());
    });

    it('keeps the generation backend pin from a v2 sender but applies a v3 reset', () => {
      const local = localRecord({
        targetAbility: 'image',
        generation: { imageCount: 2, imageMode: 'codex', imageModelId: 'img-model-a' },
      });
      const remote = { targetAbility: 'image', generation: { imageCount: 4 } };

      const behind = merge(local, remote, 2).next;
      expect(behind.generation).toMatchObject({ imageCount: 4, imageMode: 'codex', imageModelId: 'img-model-a' });
      expect(behind.assignment.providerId).toBe('claude');

      const current = merge(local, remote, 3).next;
      expect(current.generation).toMatchObject({ imageCount: 4, imageMode: 'auto', imageModelId: null });
    });

    it.each([{}, { videoMode: 'auto' }])('keeps a Google pin across a v8 brief edit (%j) and applies a v9 clear', (generation) => {
      const local = localRecord({
        targetAbility: 'music-video',
        generation: { videoMode: 'google', videoModelId: 'clip-a' },
      });
      const remote = { targetAbility: 'music-video', generation };
      expect(merge(local, remote, 8).next).toMatchObject({
        name: 'Renamed on peer',
        generation: { videoMode: 'google', videoModelId: 'clip-a' },
      });
      expect(merge(local, { ...remote, generation: { videoMode: 'auto' } }, 9).next.generation)
        .toMatchObject({ videoMode: 'auto', videoModelId: null });
    });
  });

  it('a stale remote loses to a newer local (no clobber)', () => {
    const local = sanitizeCommission({ id: 'commission-x', name: 'Newer', updatedAt: '2026-09-09T00:00:00.000Z' });
    const remote = { id: 'commission-x', name: 'Older', updatedAt: '2020-01-01T00:00:00.000Z' };
    const { next, remoteWins } = mergeCommissionRecord(local, remote);
    expect(remoteWins).toBe(false);
    expect(next.name).toBe('Newer');
  });

  it('mergeCommissionsFromSync inserts a remote commission DORMANT (no cron, disabled) so it never double-runs', async () => {
    const remote = { id: 'commission-peer', name: 'From peer A', enabled: true, brief: { intent: 'dreamlike' }, updatedAt: '2026-05-05T00:00:00.000Z' };
    const res = await mergeCommissionsFromSync([remote], { source: { via: 'sync', peerId: 'peer-a' } });
    expect(res).toEqual({ applied: true, count: 1 });
    const got = await getCommission('commission-peer');
    expect(got.name).toBe('From peer A');
    // Dormant on the receiver: no usable schedule AND disabled, so the user must
    // explicitly enable + schedule it locally to activate — no double-run.
    expect(got.schedule.atLocalTime).toBeNull();
    expect(got.enabled).toBe(false);
  });

  it('hands the local brief to the conflict journal before a newer one from another machine replaces it', async () => {
    const local = sanitizeCommission({ id: 'commission-journal', name: 'Written here', brief: { intent: 'Mine' }, updatedAt: '2026-01-01T00:00:00.000Z' });
    records.set(local.id, local);
    conflictJournalMock.maybeJournalBeforeOverwrite.mockImplementationOnce(async (entry) => {
      expect(entry).toMatchObject({ kind: 'creativeCommission', local: { name: 'Written here' }, remote: { name: 'Written there' } });
      expect(records.get(local.id)).toBe(local);
    });
    await mergeCommissionsFromSync([{ ...local, name: 'Written there', briefUpdatedAt: '2026-02-01T00:00:00.000Z' }]);
    expect(conflictJournalMock.maybeJournalBeforeOverwrite).toHaveBeenCalledOnce();
    expect(records.get(local.id).name).toBe('Written there');
  });

  it('a schedule-only edit does NOT advance the brief clock; a brief edit does', async () => {
    const created = await createCommission(validInput());
    const briefClock0 = records.get(created.id).briefUpdatedAt;
    await updateCommission(created.id, { schedule: { kind: 'DAILY', atLocalTime: '05:00' } });
    const afterSched = records.get(created.id);
    // Machine-local edit → brief clock preserved, so a peer's brief edit isn't
    // beaten by it (deterministic: the schedule path copies current.briefUpdatedAt).
    expect(afterSched.briefUpdatedAt).toBe(briefClock0);
    // The editor saves its whole form, so the unchanged brief comes along with a new time.
    const { name, targetAbility, brief, generation, feedbackWindow } = afterSched;
    const afterForm = await updateCommission(created.id, { name, targetAbility, brief, generation, feedbackWindow, schedule: { kind: 'DAILY', atLocalTime: '09:15' } });
    expect(afterForm.briefUpdatedAt).toBe(briefClock0);
    await updateCommission(created.id, { name: 'Renamed' });
    const afterName = records.get(created.id);
    // Federated edit → brief clock advances to the update moment (== updatedAt).
    expect(afterName.briefUpdatedAt).toBe(afterName.updatedAt);
  });

  it('a tombstone advances the brief clock so the delete wins the LWW on peers', async () => {
    const created = await createCommission(validInput());
    await deleteCommission(created.id);
    const tomb = records.get(created.id);
    expect(tomb.deleted).toBe(true);
    // Delete bumps the brief clock to the delete moment (== updatedAt == deletedAt),
    // so a peer's briefUpdatedAt-keyed LWW applies the tombstone.
    expect(tomb.briefUpdatedAt).toBe(tomb.updatedAt);
    expect(tomb.briefUpdatedAt).toBe(tomb.deletedAt);
    // The wire form's LWW key (updatedAt) is the brief clock — a peer will apply it.
    expect(sanitizeCommissionForSync(tomb).briefUpdatedAt).toBe(tomb.briefUpdatedAt);
  });

  it('getCommissionForSync surfaces a tombstone after delete', async () => {
    const created = await createCommission(validInput());
    await deleteCommission(created.id);
    const wire = await getCommissionForSync(created.id);
    expect(wire).toMatchObject({ id: created.id, deleted: true });
  });
});

describe('legacy inline feedback → federated split (#2686)', () => {
  // Seed a pre-#2686 record that still carries INLINE feedback (Phase 2 storage),
  // written straight into the machine-local commission map.
  const seedLegacy = () => {
    records.set('commission-legacy', {
      id: 'commission-legacy', name: 'Legacy', enabled: true, targetAbility: 'video',
      brief: {}, schedule: { kind: 'DAILY', atLocalTime: '02:00' }, generation: {},
      runs: [{ id: 'run-A', status: 'started' }],
      feedback: [{ id: 'feedback-old', runId: 'run-A', rating: 'up', note: 'legacy like', at: '2026-01-01T00:00:00.000Z' }],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
  };

  it('listCommissions falls back to inline feedback before migration (no under-report)', async () => {
    seedLegacy();
    const list = await listCommissions();
    const legacy = list.find((c) => c.id === 'commission-legacy');
    expect(legacy.feedback).toHaveLength(1);
    expect(legacy.feedback[0]).toMatchObject({ runId: 'run-A', rating: 'up', note: 'legacy like' });
  });

  it('getCommission migrates inline → federated and clears the inline array', async () => {
    seedLegacy();
    const rec = await getCommission('commission-legacy');
    expect(rec.feedback).toHaveLength(1);
    expect(rec.feedback[0]).toMatchObject({ runId: 'run-A', rating: 'up', note: 'legacy like' });
    // Inline array on the machine-local record is now cleared; a federated record exists.
    expect(records.get('commission-legacy').feedback).toEqual([]);
    expect([...feedbackRecords.values()].some((f) => f.commissionId === 'commission-legacy')).toBe(true);
  });

  it('a PARTIAL migration never hides the un-migrated tail (inline ∪ federated on read)', async () => {
    // Seed a legacy record with 2 inline reactions, then pre-federate ONLY the
    // first (simulating a backfill that wrote a prefix then threw, inline retained).
    records.set('commission-partial', {
      id: 'commission-partial', name: 'Partial', enabled: true, targetAbility: 'video',
      brief: {}, schedule: { kind: 'DAILY', atLocalTime: '02:00' }, generation: {},
      runs: [{ id: 'run-A' }, { id: 'run-B' }],
      feedback: [
        { id: 'feedback-a', runId: 'run-A', rating: 'up', note: 'A', at: '2026-01-01T00:00:00.000Z' },
        { id: 'feedback-b', runId: 'run-B', rating: 'down', note: 'B', at: '2026-01-02T00:00:00.000Z' },
      ],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    feedbackRecords.set('cfeedback-run-A', {
      id: 'cfeedback-run-A', commissionId: 'commission-partial', runId: 'run-A',
      rating: 'up', note: 'A', at: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z', deleted: false, deletedAt: null,
    });
    // listCommissions must show BOTH reactions (federated run-A ∪ inline run-B), not just run-A.
    const list = await listCommissions();
    const rec = list.find((c) => c.id === 'commission-partial');
    expect(rec.feedback.map((f) => f.runId).sort()).toEqual(['run-A', 'run-B']);
  });

  it('backfillAllCommissionFeedback splits every commission idempotently', async () => {
    seedLegacy();
    const first = await backfillAllCommissionFeedback();
    expect(first.migrated).toBe(1);
    // Re-running is a no-op (inline already cleared).
    const second = await backfillAllCommissionFeedback();
    expect(second.migrated).toBe(0);
    expect(records.get('commission-legacy').feedback).toEqual([]);
  });
});

describe('submitCommissionFeedback', () => {
  it('appends a reaction keyed to an existing run and returns the updated commission', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { id: 'run-A', status: 'started', projectId: 'cd-1' });
    const updated = await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'up', note: 'more Magritte' });
    expect(updated.feedback).toHaveLength(1);
    expect(updated.feedback[0]).toMatchObject({ runId: 'run-A', rating: 'up', note: 'more Magritte' });
    // Feedback now lives in the federated commissionFeedback store (#2686), keyed
    // by a deterministic per-run id so a re-rating LWW-updates in place.
    expect(updated.feedback[0].id).toMatch(/^cfeedback-/);
  });

  it('closes the loop: the reaction folds into the next directive', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { id: 'run-A', status: 'started', projectId: 'cd-1' });
    await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'down', note: 'less horror' });
    const after = await getCommission(created.id);
    const directive = buildCommissionDirective(after);
    expect(directive.goal).toContain('Recent dislikes: less horror.');
  });

  it('re-rating a run REPLACES its prior reaction (no contradictory stacking)', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { id: 'run-A', status: 'started', projectId: 'cd-1' });
    await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'up', note: 'first take' });
    const updated = await submitCommissionFeedback(created.id, { runId: 'run-A', rating: 'down', note: 'changed my mind' });
    // Exactly one reaction for the run — the latest — not two.
    const forRun = updated.feedback.filter((f) => f.runId === 'run-A');
    expect(forRun).toHaveLength(1);
    expect(forRun[0]).toMatchObject({ rating: 'down', note: 'changed my mind' });
    // And the digest reflects only the latest vote, not both.
    const directive = buildCommissionDirective(await getCommission(created.id));
    expect(directive.goal).toContain('Recent dislikes: changed my mind.');
    expect(directive.goal).not.toContain('first take');
  });

  it('steers by a reaction to an idea whose run has left the history', async () => {
    const created = await createCommission(validInput());
    await submitCommissionFeedback(created.id, { runId: 'run-old', sketchId: 'sketch-old', rating: 'down', note: 'less horror' });
    expect(buildCommissionDirective(await getCommission(created.id)).goal).toContain('Recent dislikes: less horror.');
  });

  it('rejects a reaction referencing a run not on the commission (VALIDATION)', async () => {
    const created = await createCommission(validInput());
    await expect(
      submitCommissionFeedback(created.id, { runId: 'ghost', rating: 'up' }),
    ).rejects.toMatchObject({ code: ERR_VALIDATION });
  });

  it('throws NOT_FOUND for an unknown commission', async () => {
    await expect(
      submitCommissionFeedback('nope', { runId: 'r', rating: 'up' }),
    ).rejects.toMatchObject({ code: ERR_NOT_FOUND });
  });
});


it('keeps effort on a valid commission assignment and clears orphaned effort', () => {
  expect(sanitizeCommission({ id: 'example', assignment: { providerId: 'agent', effort: 'high' } }).assignment).toEqual({ providerId: 'agent', model: null, effort: 'high' });
  expect(sanitizeCommission({ id: 'example', assignment: { effort: 'high' } }).assignment).toEqual({ providerId: null, model: null });
});

describe('removeCommissionRun', () => {
  it('removes failed/skipped entries only and preserves notes, schedules, and outputs', async () => {
    const commission = await createCommission({
      ...validInput(), targetAbility: 'image', brief: { intent: '' }, sketchSet: { counts: { text: 1 }, notes: ['glassy tones'] },
    });
    const bad = await recordCommissionRun(commission.id, { status: 'failed' });
    const skipped = await recordCommissionRun(commission.id, { status: 'skipped' });
    const project = await recordCommissionRun(commission.id, { status: 'failed', projectId: 'project-to-keep' });
    const song = await recordCommissionRun(commission.id, { status: 'completed', sketchIds: ['sketch-to-keep'] });
    await expect(removeCommissionRun(commission.id, project.id)).rejects.toMatchObject({ code: ERR_VALIDATION });
    await expect(removeCommissionRun(commission.id, song.id)).rejects.toMatchObject({ code: ERR_VALIDATION });
    await expect(removeCommissionRun(commission.id, skipped.id)).resolves.toMatchObject({ deleted: true });
    const [removed, added] = await Promise.all([
      removeCommissionRun(commission.id, bad.id),
      recordCommissionRun(commission.id, { status: 'started' }),
    ]);
    expect(removed).toEqual({ id: bad.id, deleted: true });
    const refreshed = await getCommission(commission.id);
    expect(refreshed.runs.map(run => run.id)).toEqual([project.id, song.id, added.id]);
    expect(refreshed.sketchSet.notes).toEqual(['glassy tones']);
    expect(refreshed.schedule).toEqual(commission.schedule);
    await expect(removeCommissionRun(commission.id, bad.id)).rejects.toMatchObject({ code: ERR_NOT_FOUND });
  });
});

describe('a Daily Synth Sketch from before sketch sets', () => {
  const schedule = { kind: 'DAILY', atLocalTime: '09:00', timezone: 'UTC' };
  const stored = (patch = {}) => ({
    id: 'commission-old-synth', name: 'Daily Synth Sketch', enabled: true, targetAbility: 'music', schedule,
    brief: { intent: 'Make an original instrumental Synth sketch from one listening note.' },
    dailySynthPreset: true, dailySynth: { styleNotes: ['Tape wobble', 'Dry drums'] },
    runs: [{ id: 'run-old', status: 'completed', ranAt: '2026-01-01T09:00:00.000Z', synthTrackId: 'track-old', synthDay: '2026-01-01' }],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...patch,
  });

  it('reads as a set of one tune with its schedule, state, unused notes and old runs', async () => {
    records.set('commission-old-synth', stored());
    const commission = await getCommission('commission-old-synth');
    expect(commission).toMatchObject({
      enabled: true, brief: { intent: '' }, sketchSet: { counts: { image: 0, clip: 0, synth: 1, text: 0 }, notes: ['Tape wobble', 'Dry drums'] },
      runs: [{ synthTrackId: 'track-old' }],
    });
    expect(commission.schedule).toMatchObject(schedule);
    expect(Object.keys(commission).filter((key) => key.startsWith('daily'))).toEqual([]);
    expect(sanitizeCommission(stored({ enabled: false, brief: { intent: 'Only slow ones.' } }))).toMatchObject({ enabled: false, brief: { intent: 'Only slow ones.' } });

    await removeSketchNote(commission.id, 'Tape wobble');
    expect((await getCommission(commission.id)).sketchSet.notes).toEqual(['Dry drums']);
    await updateCommission(commission.id, { enabled: false });
    expect(await getCommission(commission.id)).toMatchObject({ enabled: false, sketchSet: { counts: { synth: 1 }, notes: ['Dry drums'] } });
  });

  it('keeps the notes on this machine, and takes an older peer\'s copy switched off', () => {
    const wire = sanitizeRecordForWire('creativeCommission', sanitizeCommission(stored()));
    expect(JSON.stringify(wire)).not.toMatch(/Tape wobble|dailySynth|notes|imageMode|clipMode/);
    const { dailySynth: _notes, enabled: _enabled, schedule: _schedule, runs: _runs, ...older } = stored();
    const { next } = mergeCommissionRecord(null, older);
    expect(next).toMatchObject({ enabled: false, sketchSet: { counts: { synth: 1 }, notes: [] } });
    // A later brief from that peer leaves this machine's own set alone.
    const local = sanitizeCommission(stored());
    const later = mergeCommissionRecord(local, { ...older, name: 'Renamed', updatedAt: '2026-02-01T00:00:00.000Z', briefUpdatedAt: '2026-02-01T00:00:00.000Z' });
    expect(later.next).toMatchObject({ name: 'Renamed', enabled: true, sketchSet: { notes: ['Tape wobble', 'Dry drums'] } });
  });
});

describe('a sketch set on another machine', () => {
  const sketchSet = { counts: { image: 0, clip: 1, synth: 2, text: 0 }, sources: ['idea'], explorePercent: 40, imageMode: 'codex', clipMode: 'grok', notes: ['private note'], textForm: 'poetry', textTense: 'present' };
  const origin = () => sanitizeCommission({
    id: 'commission-sketches', name: 'Morning sketches', targetAbility: 'image', brief: { intent: '' }, sketchSet,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const shape = { counts: sketchSet.counts, sources: ['idea'], explorePercent: 40, textForm: 'poetry', textTense: 'present' };

  it('arrives switched off with what to make, without notes or render backends', () => {
    const wire = sanitizeRecordForWire('creativeCommission', origin());
    expect(wire.sketchSet).toEqual(shape);
    const { next } = mergeCommissionRecord(null, wire);
    expect(next).toMatchObject({ enabled: false, sketchSet: { ...shape, notes: [], imageMode: 'local', clipMode: 'local' } });
  });

  it('repairs an empty copy from an earlier sync, and lets the newest edit decide what to make after that', () => {
    const { sketchSet: _lost, ...empty } = { ...origin(), enabled: false };
    const repaired = mergeCommissionRecord(empty, sanitizeRecordForWire('creativeCommission', origin()));
    expect(repaired).toMatchObject({ changed: true, next: { enabled: false, sketchSet: shape } });

    const local = sanitizeCommission({ ...origin(), enabled: true, sketchSet: { ...sketchSet, counts: { text: 3 }, imageMode: 'local', notes: ['mine'] } });
    const edited = (briefUpdatedAt) => sanitizeRecordForWire('creativeCommission', { ...origin(), name: 'Renamed', briefUpdatedAt });
    const { next } = mergeCommissionRecord(local, edited('2026-02-01T00:00:00.000Z'));
    expect(next).toMatchObject({ name: 'Renamed', enabled: true, schedule: local.schedule });
    expect(next.sketchSet).toEqual({ ...shape, imageMode: 'local', clipMode: 'grok', notes: ['mine'] });
    expect(mergeCommissionRecord(local, edited('2025-12-01T00:00:00.000Z')).changed).toBe(false);

    // A sender from before v12 has no slot for the set, so its rename leaves the set alone.
    const { sketchSet: _noSlot, ...older } = edited('2026-02-01T00:00:00.000Z');
    expect(mergeCommissionRecord(local, older).next).toMatchObject({ name: 'Renamed', sketchSet: local.sketchSet });
  });

  it('preserves writing settings through older peer and editor updates, and permits a current peer to reset them', async () => {
    const original = origin();
    const { textForm: _form, textTense: _tense, ...olderSet } = sketchSet;
    const incoming = { ...original, name: 'Remote name', sketchSet: { ...olderSet, counts: { text: 2 } }, briefUpdatedAt: '2026-02-01T00:00:00.000Z' };
    const old = mergeCommissionRecord(original, incoming, { senderSchemaVersions: { creativeCommissions: 13 } }).next;
    expect(old.sketchSet).toMatchObject({ counts: { text: 2 }, textForm: 'poetry', textTense: 'present' });
    const current = mergeCommissionRecord(original, { ...incoming, sketchSet: { ...incoming.sketchSet, textForm: 'prose', textTense: 'auto' } }, { senderSchemaVersions: { creativeCommissions: 14 } }).next;
    expect(current.sketchSet).toMatchObject({ textForm: 'prose', textTense: 'auto' });
    records.set('commission-sketches', { ...original, enabled: false });
    expect((await updateCommission('commission-sketches', { sketchSet: olderSet })).sketchSet).toMatchObject({ textForm: 'poetry', textTense: 'present' });
    expect((await updateCommission('commission-sketches', { sketchSet: { ...olderSet, textForm: 'starter', textTense: 'past' } })).sketchSet).toMatchObject({ textForm: 'starter', textTense: 'past' });
  });

  it('restores what to make from a conflict copy and keeps this machine\'s notes and backends', async () => {
    records.set('commission-sketches', origin());
    const restored = await restoreCommission('commission-sketches', { sketchSet: { counts: { text: 2 }, sources: [], explorePercent: 0 } });
    expect(restored.sketchSet).toEqual({ ...sketchSet, counts: { image: 0, clip: 0, synth: 0, text: 2 }, sources: [], explorePercent: 0 });
    expect(records.get('commission-sketches')).toEqual(restored);
  });

  it('advances the brief clock only when the synced part of the set changes', async () => {
    // Enabled, so it needs a time to run; a sketch edit on an enabled commission with no time is refused.
    records.set('commission-sketches', { ...origin(), schedule: { kind: 'DAILY', atLocalTime: '02:00' } });
    const local = await updateCommission('commission-sketches', { sketchSet: { ...sketchSet, notes: ['another'] } });
    expect(local.briefUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
    const synced = await updateCommission('commission-sketches', { sketchSet: { ...sketchSet, explorePercent: 10 } });
    expect(synced.briefUpdatedAt).not.toBe('2026-01-01T00:00:00.000Z');
  });
});

it('takes the reaction to a run back, and a new one can follow', async () => {
  const { id } = await createCommission(validInput());
  await recordCommissionRun(id, { id: 'run-A' });
  await submitCommissionFeedback(id, { runId: 'run-A', rating: 'up', note: 'by mistake' });
  expect((await submitCommissionFeedback(id, { runId: 'run-A', rating: null })).feedback).toEqual([]);
  expect((await getCommission(id)).feedback).toEqual([]);
  expect((await submitCommissionFeedback(id, { runId: 'run-A', rating: 'down' })).feedback).toMatchObject([{ runId: 'run-A', rating: 'down' }]);
});

it('answers with the earlier ratings and the change when the read after the write fails', async () => {
  const { id } = await createCommission(validInput());
  for (const run of ['run-A', 'run-B']) await recordCommissionRun(id, { id: run });
  await submitCommissionFeedback(id, { runId: 'run-A', rating: 'up', note: 'earlier' });
  // The first read loads the commission; every later one fails.
  const failLaterReads = () => {
    const values = feedbackRecords.values.bind(feedbackRecords);
    return vi.spyOn(feedbackRecords, 'values').mockImplementation(() => { throw new Error('read failed'); }).mockImplementationOnce(values);
  };
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

  let reads = failLaterReads();
  const rated = await submitCommissionFeedback(id, { runId: 'run-B', rating: 'down' });
  reads.mockRestore();
  expect(rated.feedback.map((f) => [f.runId, f.rating])).toEqual([['run-A', 'up'], ['run-B', 'down']]);

  reads = failLaterReads();
  const cleared = await submitCommissionFeedback(id, { runId: 'run-B', rating: null });
  reads.mockRestore();
  expect(cleared.feedback.map((f) => f.runId)).toEqual(['run-A']);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not be read back'));
  errors.mockRestore();
});

describe('listCommissionSummaries and narrow project status lookup', () => {
  it('projects only card-required fields, skips feedback scans, and uses getProjectStatusesByIds', async () => {
    const standard = await createCommission({
      ...validInput(),
      assignment: { providerId: 'openai', model: 'gpt-5', effort: 'high' },
    });
    const sketches = await createCommission({
      ...validInput(),
      name: 'Morning sketches',
      targetAbility: 'image',
      sketchSet: { counts: { image: 2, clip: 0, synth: 0, text: 1 }, notes: ['keep it weird'] },
    });
    await recordCommissionRun(standard.id, { status: 'failed', error: 'timeout', ranAt: '2026-01-01T00:00:00.000Z', promptUsed: 'old prompt' });
    const latestRun = await recordCommissionRun(standard.id, { status: 'started', projectId: 'cd-live', ranAt: '2026-01-02T00:00:00.000Z', promptUsed: 'latest prompt' });
    await submitCommissionFeedback(standard.id, { runId: latestRun.id, rating: 'up', note: 'great' });

    feedbackReadCounts.loadAll = 0;
    projectsMock.getProjectsByIds.mockClear();
    projectsMock.getProjectStatusesByIds.mockResolvedValueOnce([{ id: 'cd-live', status: 'rendering', failureReason: null }]);

    const summaries = await listCommissionSummaries();
    expect(feedbackReadCounts.loadAll).toBe(0);
    expect(projectsMock.getProjectsByIds).not.toHaveBeenCalled();
    expect(projectsMock.getProjectStatusesByIds).toHaveBeenCalledWith(['cd-live']);

    const byId = new Map(summaries.map((item) => [item.id, item]));
    expect(byId.get(standard.id)).toEqual({
      id: standard.id,
      name: 'Nightly Surreal',
      enabled: true,
      targetAbility: 'video',
      sketchSet: false,
      schedule: standard.schedule,
      assignment: { providerId: 'openai', model: 'gpt-5' },
      lastOutcome: { state: 'rendering', reason: null, at: '2026-01-02T00:00:00.000Z' },
      nextRunProblem: null,
      runs: [{ ranAt: '2026-01-02T00:00:00.000Z', status: 'started', projectId: 'cd-live' }],
    });
    expect(byId.get(sketches.id)).toEqual({
      id: sketches.id,
      name: 'Morning sketches',
      enabled: true,
      targetAbility: 'image',
      sketchSet: true,
      schedule: sketches.schedule,
      assignment: { providerId: null, model: null },
      lastOutcome: null,
      nextRunProblem: null,
      runs: [],
    });

    projectsMock.getProjectStatusesByIds.mockResolvedValueOnce([{ id: 'cd-live', status: 'complete', failureReason: null }]);
    const page = await listCommissionSummariesPage({ limit: 1, offset: 0 });
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(feedbackReadCounts.loadAll).toBe(0);
  });

  it('degrades lastOutcome to null when getProjectStatusesByIds rejects', async () => {
    const created = await createCommission(validInput());
    await recordCommissionRun(created.id, { status: 'started', projectId: 'cd-down', ranAt: '2026-01-02T00:00:00.000Z' });
    projectsMock.getProjectStatusesByIds.mockRejectedValueOnce(new Error('db unavailable'));

    const [summary] = await listCommissionSummaries();
    expect(summary.lastOutcome).toBeNull();
    expect(summary.runs).toEqual([{ ranAt: '2026-01-02T00:00:00.000Z', status: 'started', projectId: 'cd-down' }]);
  });

  it('keeps summary wire payload bounded with 25 KB brief, 50 runs, and 100 feedback items', async () => {
    const created = await createCommission({
      ...validInput(),
      brief: {
        intent: 'a'.repeat(20_000),
        styleSpec: 'b'.repeat(5_000),
        production: { destination: 'film', subjects: [{ type: 'character', source: 'new', direction: 'a'.repeat(500) }] },
        constraints: { universeId: 'u-1' },
        seedRefs: [],
      },
    });
    const runs = Array.from({ length: 50 }, (_, idx) => ({
      id: `run-${idx}`,
      ranAt: `2026-01-${String((idx % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      status: idx === 49 ? 'started' : 'completed',
      projectId: idx === 49 ? 'cd-big' : `cd-${idx}`,
      promptUsed: 'p'.repeat(4_000),
      renderPrompt: 'r'.repeat(4_000),
    }));
    await commissionStore().writeRaw(created.id, { ...created, runs });
    for (let i = 0; i < 100; i += 1) {
      feedbackRecords.set(`cfeedback-${i}`, {
        id: `cfeedback-${i}`,
        commissionId: created.id,
        runId: `run-${i % 50}`,
        rating: i % 2 === 0 ? 'up' : 'down',
        note: `Feedback note ${i} ${'n'.repeat(150)}`,
        tags: ['tag-a', 'tag-b'],
        at: '2026-01-02T00:00:00.000Z',
      });
    }

    projectsMock.getProjectStatusesByIds.mockResolvedValue([{ id: 'cd-big', status: 'complete', failureReason: null }]);
    feedbackReadCounts.loadAll = 0;
    const summaryList = await listCommissionSummaries();
    expect(summaryList[0].destination).toBe('film');
    expect(summaryList[0]).not.toHaveProperty('brief');
    expect(feedbackReadCounts.loadAll).toBe(0);

    const fullList = await listCommissions();
    expect(feedbackReadCounts.loadAll).toBeGreaterThan(0);

    const summaryBytes = Buffer.byteLength(JSON.stringify(summaryList));
    const fullBytes = Buffer.byteLength(JSON.stringify(fullList));
    expect(summaryBytes).toBeLessThan(1024);
    expect(fullBytes).toBeGreaterThan(400_000);
    expect(summaryBytes * 100).toBeLessThan(fullBytes);
  });
});

describe('visual commission production', () => {
  it('replaces the whole selection, keeps unrelated edits and preserves local design assignments across sync', async () => {
    const input = validInput();
    const production = { fileInUniverse: true, openingFrame: true, subjects: [
      { type: 'character', source: 'existing', ingredientId: 'cat-chr-1' },
      { type: 'place', source: 'new', count: 2, sheet: true },
      { type: 'object', source: 'temporary' },
    ], references: { mode: 'local', modelId: 'still' }, castSheets: { mode: 'local', modelId: 'portrait' } };
    const assignment = { design: { providerId: 'designer', model: 'writer' } };
    const created = await createCommission({ ...input, assignment, brief: { ...input.brief, production } });
    const edited = await updateCommission(created.id, { brief: { intent: 'In the rain' } });
    expect(edited.brief.production).toMatchObject(production);
    expect(edited.assignment).toMatchObject(assignment);
    const remote = { ...edited, briefUpdatedAt: '2099-01-01T00:00:00.000Z', brief: input.brief, assignment: {} };
    const merged = (version) => mergeCommissionRecord(edited, remote, { senderSchemaVersions: { creativeCommissions: version } }).next;
    expect(merged(12).brief.production).toEqual(edited.brief.production);
    expect(merged(13).brief.production).toBeUndefined();
    expect(merged(13).assignment).toMatchObject(assignment);
    await expect(updateCommission(created.id, { targetAbility: 'music' })).rejects.toMatchObject({ code: ERR_VALIDATION });
    await expect(updateCommission(created.id, { brief: { constraints: { universeId: null } } })).rejects.toMatchObject({ code: ERR_VALIDATION });
    const cleared = await updateCommission(created.id, { brief: { production: null } });
    expect(cleared.brief.production).toBeUndefined();
  });
});
