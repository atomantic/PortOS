/**
 * Pure record-transform tests for the Creative Director storage logic shared by
 * the file + Postgres backends. No I/O — these lock the mutation semantics the
 * two backends MUST agree on (status preservation, scene patching, runs[] cap).
 */

import { describe, it, expect } from 'vitest';
import { MAX_PERSISTED_RUNS, trimRuns, mirrorStatus, mirrorTimestamp, buildProjectRecord, applyProjectPatch, applyTreatment, applyPlan, applyPlanStepUpdate, applySceneUpdate, appendRun, applyRunUpdate, mergeProjectRecord, startingImageFilename, normalizeModelOverrides, normalizeRenderBackend, resolveStagePin, invalidateVideoCuts } from './projectsLogic.js';
import { sanitizeProjectForSync } from '../../lib/projectStoreKit.js';

const VALID_TREATMENT = {
  logline: 'A cat finds a hat.',
  synopsis: 'Then puts it on.',
  scenes: [{ sceneId: 'scene-1', order: 0, intent: 'Cat enters', prompt: 'A cat walks in', durationSeconds: 4 }],
};

describe('modelOverrides (per-project provider/model pins)', () => {
  const base = { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 };

  it('defaults to an empty object on a bare project', () => {
    const p = buildProjectRecord(base, { id: 'cd-1', now: 'now', collectionId: 'c-1' });
    expect(p.modelOverrides).toEqual({});
  });

  it('normalizes: keeps provider-bearing stages, drops empty + model-only ones', () => {
    const p = buildProjectRecord(
      {
        ...base,
        modelOverrides: {
          treatment: { providerId: '  agent-a  ', model: '  qwen  ' },
          plan: { model: 'no-provider' }, // dropped — a model alone can't resolve
          evaluation: { providerId: '' },  // dropped — blank provider
          bogus: { providerId: 'x' },       // dropped — not a known stage
        },
      },
      { id: 'cd-1', now: 'now', collectionId: 'c-1' },
    );
    expect(p.modelOverrides).toEqual({ treatment: { providerId: 'agent-a', model: 'qwen' } });
  });

  it('normalizeModelOverrides tolerates non-objects', () => {
    expect(normalizeModelOverrides(null)).toEqual({});
    expect(normalizeModelOverrides('nope')).toEqual({});
    expect(normalizeModelOverrides([1, 2])).toEqual({});
    expect(normalizeModelOverrides({ treatment: { providerId: 'a' } })).toEqual({ treatment: { providerId: 'a' } });
  });

  it('applyProjectPatch re-normalizes an incoming override object', () => {
    const next = applyProjectPatch({ id: 'cd-1', modelOverrides: {} }, {
      modelOverrides: { plan: { providerId: 'a', model: '' }, evaluation: { model: 'orphan' } },
    });
    expect(next.modelOverrides).toEqual({ plan: { providerId: 'a' } });
  });

  it('resolveStagePin prefers the project override, else the global assignment', () => {
    const settings = { creativeDirector: { treatment: { providerId: 'global', model: 'gm' } } };
    // Override wins when it names a provider.
    expect(resolveStagePin('treatment', { modelOverrides: { treatment: { providerId: 'proj', model: 'pm' } } }, settings))
      .toEqual({ providerId: 'proj', model: 'pm' });
    // No override → global.
    expect(resolveStagePin('treatment', {}, settings)).toEqual({ providerId: 'global', model: 'gm' });
    // Neither → empty strings.
    expect(resolveStagePin('plan', {}, settings)).toEqual({ providerId: '', model: '' });
  });

  // The layer precedence is WHOLE-OBJECT, not per-field: the layer that names a
  // provider supplies the model too, even when it has none. Pinned because it is
  // exactly what separates this resolver from the shared per-field
  // `resolveLlmRoutePin` — merging the global model in here would hand the
  // project's provider a model the user picked for a different one.
  it('resolveStagePin does not inherit the global model into a provider-only override', () => {
    const settings = { creativeDirector: { treatment: { providerId: 'global', model: 'gm' } } };
    // Different provider — inheriting the global model would cross providers.
    expect(resolveStagePin('treatment', { modelOverrides: { treatment: { providerId: 'proj' } } }, settings))
      .toEqual({ providerId: 'proj', model: '' });
    // SAME provider — still not inherited: the drawer's empty model means "this
    // provider's default model", not "fall through to the global assignment".
    expect(resolveStagePin('treatment', { modelOverrides: { treatment: { providerId: 'global' } } }, settings))
      .toEqual({ providerId: 'global', model: '' });
  });

  it('resolveStagePin ignores a model-only override and falls through to the global', () => {
    const settings = { creativeDirector: { plan: { providerId: 'global', model: 'gm' } } };
    expect(resolveStagePin('plan', { modelOverrides: { plan: { model: 'orphan' } } }, settings))
      .toEqual({ providerId: 'global', model: 'gm' });
  });

  it('resolveStagePin keeps a model-only global assignment (the base layer is never skipped)', () => {
    const settings = { creativeDirector: { plan: { model: 'gm' } } };
    expect(resolveStagePin('plan', {}, settings)).toEqual({ providerId: '', model: 'gm' });
  });

  it('resolveStagePin coerces absent layers and non-string fields to empty strings', () => {
    expect(resolveStagePin('treatment', null, null)).toEqual({ providerId: '', model: '' });
    expect(resolveStagePin('treatment', { modelOverrides: { treatment: { providerId: 'proj', model: 7 } } }, {}))
      .toEqual({ providerId: 'proj', model: '' });
  });
});

describe('buildProjectRecord', () => {
  it('produces a draft project with the supplied collection id and null pointers', () => {
    const p = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 },
      { id: 'cd-1', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' },
    );
    expect(p).toMatchObject({
      id: 'cd-1', name: 'X', status: 'draft', collectionId: 'col-1',
      timelineProjectId: null, finalVideoId: null, treatment: null, runs: [],
    });
  });

  it('defaults cast to [] and passes a supplied cast through (#1808)', () => {
    const bare = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 },
      { id: 'cd-1', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' },
    );
    expect(bare.cast).toEqual([]);

    const cast = [{ ingredientId: 'cat-c', name: 'Mara', type: 'character', role: 'cast' }];
    const seeded = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9, cast },
      { id: 'cd-2', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' },
    );
    expect(seeded.cast).toEqual(cast);

    // A malformed (non-array) cast coerces to [] rather than persisting junk.
    const bad = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9, cast: 'nope' },
      { id: 'cd-3', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' },
    );
    expect(bad.cast).toEqual([]);
  });

  it('stores commission style references as filenames only, and omits the field when there are none (#8724)', () => {
    const ctx = { id: 'cd-1', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' };
    const base = { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 };
    // A bare or unpinned project's record is unchanged — no key at all.
    expect(buildProjectRecord(base, ctx)).not.toHaveProperty('styleReferenceImages');
    expect(buildProjectRecord({ ...base, styleReferenceImages: [] }, ctx)).not.toHaveProperty('styleReferenceImages');

    const record = buildProjectRecord({
      ...base,
      styleReferenceImages: [
        { kind: 'image', filename: 'a.png', label: 'A', origin: 'mood-board', path: '/abs/a.png' },
        { kind: 'video', filename: 'clip.mp4', label: 'not an image kind', origin: 'mood-board' },
        { kind: 'image-ref', filename: 'b.png', origin: 'universe' },
        { kind: 'image', filename: 'c.png' }, { kind: 'image', filename: 'd.png' }, { kind: 'image', filename: 'e.png' },
      ],
    }, ctx);
    expect(record.styleReferenceImages).toEqual([
      { kind: 'image', filename: 'a.png', label: 'A', origin: 'mood-board' },
      { kind: 'image-ref', filename: 'b.png', label: 'b.png', origin: 'universe' },
      { kind: 'image', filename: 'c.png', label: 'c.png', origin: null },
      { kind: 'image', filename: 'd.png', label: 'd.png', origin: null },
    ]);
  });

  it('defaults renderBackend to null and persists a supplied pin (#3135)', () => {
    const ctx = { id: 'cd-1', now: '2026-06-07T00:00:00.000Z', collectionId: 'col-1' };
    const base = { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 };
    // A hand-made project stores exactly what it stored pre-#3135.
    expect(buildProjectRecord(base, ctx).renderBackend).toBeNull();

    const pinned = buildProjectRecord(
      { ...base, renderBackend: { image: { mode: 'grok', modelId: null }, video: { mode: 'local', modelId: 'example-model' } } },
      ctx,
    );
    expect(pinned.renderBackend).toEqual({ image: { mode: 'grok' }, video: { mode: 'local', modelId: 'example-model' } });
  });

  it('keeps the legacy audio-off field disabled on new Video drafts', () => {
    const p = buildProjectRecord({
      workspace: 'video', name: 'Video draft', aspectRatio: '16:9', quality: 'standard', modelId: '', targetDurationSeconds: 30,
    }, { id: 'video-1', now: 'now', collectionId: 'c-1' });
    expect(p.videoDraft.audio.mode).toBe('native');
    expect(p.disableAudio).toBe(false);
  });
});

describe('normalizeRenderBackend (#3135)', () => {
  it('returns null for anything that pins nothing', () => {
    expect(normalizeRenderBackend(null)).toBeNull();
    expect(normalizeRenderBackend('nope')).toBeNull();
    expect(normalizeRenderBackend([])).toBeNull();
    expect(normalizeRenderBackend({})).toBeNull();
    // A mode-less pin can't be dispatched (the queue routes on mode first).
    expect(normalizeRenderBackend({ image: { modelId: 'example-model' } })).toBeNull();
    expect(normalizeRenderBackend({ image: { mode: '  ' } })).toBeNull();
  });

  it('keeps only kinds that name a mode, and drops an empty model id', () => {
    expect(normalizeRenderBackend({ image: { mode: ' grok ', modelId: '' }, video: null, bogus: { mode: 'x' } }))
      .toEqual({ image: { mode: 'grok' } });
  });

  it('trims and keeps a real model id', () => {
    expect(normalizeRenderBackend({ video: { mode: 'local', modelId: ' example-model ' } }))
      .toEqual({ video: { mode: 'local', modelId: 'example-model' } });
  });

  it('never fabricates the key onto an existing record read back or synced', () => {
    // buildProjectRecord only runs at CREATE. A pre-#3135 project on disk must
    // round-trip without the key appearing (which would silently change its
    // content hash), and a pin arriving from a newer peer must survive verbatim.
    const legacy = sanitizeProjectForSync({ id: 'cd-legacy', name: 'X', updatedAt: '2026-01-01T00:00:00.000Z' });
    expect('renderBackend' in legacy).toBe(false);

    const fromPeer = sanitizeProjectForSync({
      id: 'cd-new', name: 'Y', updatedAt: '2026-01-02T00:00:00.000Z',
      renderBackend: { image: { mode: 'grok' } },
    });
    expect(fromPeer.renderBackend).toEqual({ image: { mode: 'grok' } });
  });
});

describe('applyProjectPatch', () => {
  it('merges the patch and bumps updatedAt', () => {
    const next = applyProjectPatch({ id: 'cd-1', status: 'draft', updatedAt: 'old' }, { status: 'planning' });
    expect(next.status).toBe('planning');
    expect(next.updatedAt).not.toBe('old');
  });
  it('throws on an invalid status', () => {
    expect(() => applyProjectPatch({ id: 'cd-1' }, { status: 'bogus' })).toThrow(/Invalid status/);
  });
});

describe('applyTreatment — status preservation', () => {
  it('refuses a Video treatment whose pinned model cannot cover its shot', () => {
    const project = { id: 'cd-1', status: 'draft', workspace: 'video', aspectRatio: '16:9',
      targetDurationSeconds: 10, renderBackend: { video: { mode: 'google' } } };
    const treatment = { ...VALID_TREATMENT, script: 'A cat walks in.',
      scenes: [{ ...VALID_TREATMENT.scenes[0], durationSeconds: 10 }] };

    expect(() => applyTreatment(project, treatment)).toThrow(expect.objectContaining({
      code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringContaining('renders 4, 6, 8 seconds'),
    }));
    expect(applyTreatment({ ...project, targetDurationSeconds: 7 }, {
      ...treatment, scenes: [{ ...treatment.scenes[0], durationSeconds: 7 }],
    }).treatment.scenes[0].durationSeconds).toBe(7);
  });

  it('preserves paused status', () => {
    const next = applyTreatment({ id: 'cd-1', status: 'paused' }, VALID_TREATMENT);
    expect(next.status).toBe('paused');
    expect(next.treatment.scenes[0].status).toBe('pending');
  });
  it('preserves failed status', () => {
    expect(applyTreatment({ id: 'cd-1', status: 'failed' }, VALID_TREATMENT).status).toBe('failed');
  });
  it('flips planning → rendering', () => {
    expect(applyTreatment({ id: 'cd-1', status: 'planning' }, VALID_TREATMENT).status).toBe('rendering');
  });
  it('initializes scene runtime fields', () => {
    const next = applyTreatment({ id: 'cd-1', status: 'planning' }, VALID_TREATMENT);
    expect(next.treatment.scenes[0]).toMatchObject({ status: 'pending', retryCount: 0, renderedJobId: null, evaluation: null });
  });
  it('throws on an invalid treatment', () => {
    expect(() => applyTreatment({ id: 'cd-1', status: 'planning' }, { logline: '', synopsis: '', scenes: [] })).toThrow(/Treatment validation failed/);
  });
  it('preserves per-scene cast the agent supplied (#1808)', () => {
    const sceneCast = [{ ingredientId: 'cat-c', name: 'Mara', role: 'cast' }];
    const treatment = {
      ...VALID_TREATMENT,
      scenes: [{ ...VALID_TREATMENT.scenes[0], cast: sceneCast }],
    };
    const next = applyTreatment({ id: 'cd-1', status: 'planning' }, treatment);
    expect(next.treatment.scenes[0].cast).toEqual(sceneCast);
  });
});

describe('applySceneUpdate', () => {
  const base = () => ({ id: 'cd-1', status: 'rendering', treatment: { logline: 'l', synopsis: 's', scenes: [{ sceneId: 'scene-1', order: 0, status: 'pending' }] } });
  it('patches the matching scene and returns it', () => {
    const { project, updated } = applySceneUpdate(base(), 'scene-1', { status: 'rendering', renderedJobId: 'job-1' });
    expect(updated).toMatchObject({ status: 'rendering', renderedJobId: 'job-1' });
    expect(project.treatment.scenes[0].renderedJobId).toBe('job-1');
  });
  it('does not mutate the input project (immutable update)', () => {
    const input = base();
    applySceneUpdate(input, 'scene-1', { status: 'accepted' });
    expect(input.treatment.scenes[0].status).toBe('pending');
  });
  it('throws when the project has no treatment', () => {
    expect(() => applySceneUpdate({ id: 'cd-1' }, 'scene-1', {})).toThrow(/no treatment/);
  });
  it('throws when the scene id is unknown', () => {
    expect(() => applySceneUpdate(base(), 'scene-9', {})).toThrow(/Scene not found/);
  });
});

describe('appendRun / applyRunUpdate', () => {
  it('appends a run with a generated runId + startedAt', () => {
    const { project, run } = appendRun({ id: 'cd-1', runs: [] }, { kind: 'treatment', status: 'running' });
    expect(run.runId).toBeTruthy();
    expect(run.startedAt).toBeTruthy();
    expect(project.runs).toHaveLength(1);
  });
  it('honors a supplied runId', () => {
    const { run } = appendRun({ id: 'cd-1', runs: [] }, { runId: 'fixed', kind: 'evaluate', status: 'running' });
    expect(run.runId).toBe('fixed');
  });
  it('patches an existing run by id', () => {
    const start = appendRun({ id: 'cd-1', runs: [] }, { runId: 'r1', status: 'running' });
    const { project, updated } = applyRunUpdate(start.project, 'r1', { status: 'completed' });
    expect(updated.status).toBe('completed');
    expect(project.runs[0].status).toBe('completed');
  });
  it('returns updated=null and the unchanged project for an unknown runId', () => {
    const input = { id: 'cd-1', runs: [{ runId: 'r1', status: 'running' }] };
    const { project, updated } = applyRunUpdate(input, 'nope', { status: 'completed' });
    expect(updated).toBeNull();
    expect(project).toBe(input);
  });
});

describe('mirrorStatus / mirrorTimestamp (typed-column safety)', () => {
  it('mirrorStatus bounds to 32 chars and falls back to draft', () => {
    expect(mirrorStatus('rendering')).toBe('rendering');
    expect(mirrorStatus('x'.repeat(80)).length).toBe(32);
    expect(mirrorStatus('')).toBe('draft');
    expect(mirrorStatus(null)).toBe('draft');
    expect(mirrorStatus(undefined)).toBe('draft');
  });
  it('mirrorTimestamp returns a NORMALIZED ISO string and falls back otherwise', () => {
    expect(mirrorTimestamp('2026-01-01T00:00:00.000Z', 'fb')).toBe('2026-01-01T00:00:00.000Z');
    // Out-of-range calendar date: Date.parse rolls it over (Feb 31 → Mar 3).
    // The mirror column must get the NORMALIZED value PG accepts, not the raw
    // string PG would reject — otherwise the INSERT throws and blocks boot.
    expect(mirrorTimestamp('2026-02-31T00:00:00.000Z', 'fb')).toBe('2026-03-03T00:00:00.000Z');
    expect(mirrorTimestamp('not-a-date', 'fb')).toBe('fb');
    expect(mirrorTimestamp(12345, 'fb')).toBe('fb');
    expect(mirrorTimestamp(null, 'fb')).toBe('fb');
    // Extended-year ISO that Date.parse accepts but is outside Postgres
    // TIMESTAMPTZ range → must fall back, not bind a ±YYYYYY string that throws.
    expect(mirrorTimestamp('-100000-01-01T00:00:00.000Z', 'fb')).toBe('fb');
    expect(mirrorTimestamp('+275760-09-13T00:00:00.000Z', 'fb')).toBe('fb');
    // Year 0000: Date.parse accepts it and toISOString emits a 4-digit
    // '0000-…', but Postgres has no Gregorian year zero → must fall back.
    expect(mirrorTimestamp('0000-01-01T00:00:00.000Z', 'fb')).toBe('fb');
    // A normal in-range year still passes.
    expect(mirrorTimestamp('0001-01-01T00:00:00.000Z', 'fb')).toBe('0001-01-01T00:00:00.000Z');
  });
});

describe('trimRuns', () => {
  it('is a no-op under the cap', () => {
    const runs = [{ runId: 'a', status: 'completed' }];
    expect(trimRuns(runs)).toBe(runs);
  });
  it('caps terminal runs but keeps every in-flight run', () => {
    const terminal = Array.from({ length: MAX_PERSISTED_RUNS + 50 }, (_, i) => ({ runId: `t${i}`, status: 'completed' }));
    const inflight = [{ runId: 'live', status: 'running' }];
    const trimmed = trimRuns([...terminal, ...inflight]);
    expect(trimmed.length).toBe(MAX_PERSISTED_RUNS);
    expect(trimmed.some((r) => r.runId === 'live')).toBe(true);
  });
  it('preserves chronological order after trimming', () => {
    const runs = Array.from({ length: MAX_PERSISTED_RUNS + 10 }, (_, i) => ({ runId: `t${i}`, status: 'completed' }));
    const trimmed = trimRuns(runs);
    // The most-recent MAX runs, still in ascending order.
    expect(trimmed[0].runId).toBe('t10');
    expect(trimmed[trimmed.length - 1].runId).toBe(`t${runs.length - 1}`);
  });
  it('returns [] for non-array input', () => {
    expect(trimRuns(undefined)).toEqual([]);
    expect(trimRuns(null)).toEqual([]);
  });
});

// --- Federation (#1564) — soft-delete + LWW merge decision ------------------

describe('buildProjectRecord soft-delete trio', () => {
  it('stamps deleted=false / deletedAt=null on a fresh project', () => {
    const p = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 },
      { id: 'cd-1', now: '2026-06-23T00:00:00.000Z', collectionId: 'col-1' },
    );
    expect(p.deleted).toBe(false);
    expect(p.deletedAt).toBeNull();
  });
});

describe('startingImageFilename', () => {
  it('reduces a /data/images/ path or bare filename to the basename', () => {
    expect(startingImageFilename('/data/images/start.png')).toBe('start.png');
    expect(startingImageFilename('start.png')).toBe('start.png');
    expect(startingImageFilename('/data/images/start.png?v=2')).toBe('start.png');
  });
  it('returns null for empty, external, or non-images absolute paths', () => {
    expect(startingImageFilename('')).toBeNull();
    expect(startingImageFilename(null)).toBeNull();
    expect(startingImageFilename('https://example.com/x.png')).toBeNull();
    expect(startingImageFilename('data:image/png;base64,AAAA')).toBeNull();
    expect(startingImageFilename('/data/videos/x.mp4')).toBeNull();
  });
});

describe('sanitizeProjectForSync', () => {
  it('drops a non-object or id-less record (drop-on-floor contract)', () => {
    expect(sanitizeProjectForSync(null)).toBeNull();
    expect(sanitizeProjectForSync([])).toBeNull();
    expect(sanitizeProjectForSync({ name: 'no id' })).toBeNull();
  });
  it('normalizes the soft-delete trio and preserves the body verbatim', () => {
    const out = sanitizeProjectForSync({ id: 'cd-1', name: 'X', styleSpec: 'noir', updatedAt: '2026-06-23T00:00:00.000Z', deleted: true, deletedAt: '2026-06-23T01:00:00.000Z' });
    expect(out).toMatchObject({ id: 'cd-1', name: 'X', styleSpec: 'noir', deleted: true, deletedAt: '2026-06-23T01:00:00.000Z' });
  });
  it('forces deletedAt=null when not deleted', () => {
    const out = sanitizeProjectForSync({ id: 'cd-1', name: 'X', deleted: false, deletedAt: 'stray' });
    expect(out.deleted).toBe(false);
    expect(out.deletedAt).toBeNull();
  });
});

describe('mergeProjectRecord (LWW, tombstone-aware)', () => {
  it('keeps production writes and native project links local even on a newer peer plan', () => {
    const id = 'cd-1';
    const local = { id, updatedAt: '2026-01-01T00:00:00.000Z', commissionProduction: { subjects: [] } };
    const remote = { id, updatedAt: '2026-06-01T00:00:00.000Z', commissionProduction: { destination: 'film' }, commissionOutput: { id: 'bad' } };
    expect(mergeProjectRecord(local, remote)).toMatchObject({ next: local, remoteWins: false, changed: false });
    const { next } = mergeProjectRecord(null, remote);
    expect(next).not.toHaveProperty('commissionProduction');
    expect(next).not.toHaveProperty('commissionOutput');
  });

  it('re-attaches the local commissionId when a remote wins — the wire never carries one', () => {
    // syncWire strips commissionId, so every inbound record lacks it. Without the
    // re-attach, a peer's edit winning the LWW would silently orphan the project
    // from the commission that owns it: unstoppable from the commission page and
    // stuck on whatever provider it was dispatched with.
    const local = { id: 'cd-1', updatedAt: '2026-01-01T00:00:00.000Z', commissionId: 'commission-1' };
    const remote = { id: 'cd-1', updatedAt: '2026-06-01T00:00:00.000Z', name: 'Renamed' };
    const { next, remoteWins } = mergeProjectRecord(local, remote);
    expect(remoteWins).toBe(true);
    expect(next.name).toBe('Renamed');
    expect(next.commissionId).toBe('commission-1');
  });

  it('does not invent a commissionId when the local record has none', () => {
    const local = { id: 'cd-1', updatedAt: '2026-01-01T00:00:00.000Z' };
    const remote = { id: 'cd-1', updatedAt: '2026-06-01T00:00:00.000Z', name: 'Renamed' };
    const { next } = mergeProjectRecord(local, remote);
    expect(next).not.toHaveProperty('commissionId');
  });

  const at = (iso, extra = {}) => ({ id: 'cd-1', name: 'P', updatedAt: iso, ...extra });
  it('inserts when there is no local counterpart', () => {
    const { next, inserted, remoteWins } = mergeProjectRecord(null, at('2026-06-23T00:00:00.000Z'));
    expect(inserted).toBe(true);
    expect(remoteWins).toBe(true);
    expect(next.id).toBe('cd-1');
  });
  it('remote with a newer updatedAt wins', () => {
    const local = at('2026-06-23T00:00:00.000Z', { styleSpec: 'old' });
    const { next, remoteWins, changed } = mergeProjectRecord(local, at('2026-06-23T01:00:00.000Z', { styleSpec: 'new' }));
    expect(remoteWins).toBe(true);
    expect(changed).toBe(true);
    expect(next.styleSpec).toBe('new');
  });
  it('local wins when its updatedAt is newer (no change)', () => {
    const local = at('2026-06-23T02:00:00.000Z', { styleSpec: 'keep' });
    const { next, remoteWins } = mergeProjectRecord(local, at('2026-06-23T01:00:00.000Z', { styleSpec: 'lose' }));
    expect(remoteWins).toBe(false);
    expect(next.styleSpec).toBe('keep');
  });
  it('a newer remote tombstone overwrites a live local record', () => {
    const local = at('2026-06-23T00:00:00.000Z');
    const { next, remoteWins } = mergeProjectRecord(local, at('2026-06-23T03:00:00.000Z', { deleted: true, deletedAt: '2026-06-23T03:00:00.000Z' }));
    expect(remoteWins).toBe(true);
    expect(next.deleted).toBe(true);
  });
  it('drops a malformed remote (next null)', () => {
    expect(mergeProjectRecord(at('2026-06-23T00:00:00.000Z'), { name: 'no id' }).next).toBeNull();
  });
  it('holds a peer-won run state as a replica whatever the sender claims', () => {
    // Boot recovery would otherwise resume the sender's planning project and
    // start its directive as a writable CoS agent on this machine.
    const pushed = at('2026-06-23T01:00:00.000Z', { status: 'planning', directive: { goal: 'g' }, peerReplica: false });
    expect(mergeProjectRecord(null, pushed).next.peerReplica).toBe(true);
    expect(mergeProjectRecord(at('2026-06-23T00:00:00.000Z'), pushed).next.peerReplica).toBe(true);
    expect(mergeProjectRecord(at('2026-06-23T02:00:00.000Z'), pushed).next).not.toHaveProperty('peerReplica');
  });
  it('a local status change takes over a replica and releases the sender\'s in-flight work', () => {
    const inFlight = {
      status: 'rendering',
      plan: { steps: [{ stepId: 'a', status: 'running' }, { stepId: 'b', status: 'done' }] },
      treatment: { scenes: [{ sceneId: 's1', status: 'rendering' }, { sceneId: 's2', status: 'accepted' }] },
      runs: [{ runId: 'r1', status: 'running' }, { runId: 'r2', status: 'completed' }],
    };
    const replica = at('2026-06-23T00:00:00.000Z', { ...inFlight, peerReplica: true });
    expect(applyProjectPatch(replica, { name: 'Renamed' }).peerReplica).toBe(true);
    const taken = applyProjectPatch(replica, { status: 'rendering' });
    expect(taken).not.toHaveProperty('peerReplica');
    expect(taken.plan.steps.map((s) => s.status)).toEqual(['pending', 'done']);
    expect(taken.treatment.scenes.map((s) => s.status)).toEqual(['pending', 'accepted']);
    expect(taken.runs.map((r) => r.status)).toEqual(['failed', 'completed']);
    // This machine's own run keeps its live markers through ordinary status writes.
    const own = applyProjectPatch(at('2026-06-23T00:00:00.000Z', inFlight), { status: 'rendering' });
    expect(own.plan.steps[0].status).toBe('running');
    expect(own.runs[0].status).toBe('running');
  });
});

// =============================================================================
// CDO Phase 2 (#2184) — production directive + plan transforms.
// =============================================================================

const VALID_PLAN = {
  steps: [
    { stepId: 'a', toolName: 'pipeline_createSeries', args: { name: 'Noir' } },
    { stepId: 'b', toolName: 'pipeline_renderComicCover', args: { issueId: 'i1' }, dependsOn: ['a'] },
  ],
};

describe('buildProjectRecord — directive/plan (CDO Phase 2)', () => {
  it('defaults directive and plan to null on a bare project', () => {
    const p = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9 },
      { id: 'cd-1', now: 'T', collectionId: 'col-1' },
    );
    expect(p.directive).toBeNull();
    expect(p.plan).toBeNull();
  });
  it('stores a supplied directive object verbatim', () => {
    const directive = { goal: 'make a comic', deliverables: ['covers'], constraints: { universeId: 'u1' } };
    const p = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9, directive },
      { id: 'cd-1', now: 'T', collectionId: 'col-1' },
    );
    expect(p.directive).toEqual(directive);
    expect(p.plan).toBeNull();
  });
  it('coerces a non-object directive to null', () => {
    const p = buildProjectRecord(
      { name: 'X', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9, directive: 'nope' },
      { id: 'cd-1', now: 'T', collectionId: 'col-1' },
    );
    expect(p.directive).toBeNull();
  });
});

describe('applyPlan', () => {
  it('accepts a data-only planner response only on the still-running exact project revision', () => {
    const project = { id: 'cd-1', status: 'planning', updatedAt: 'revision-a', runs: [{ kind: 'plan', runId: 'run-a', status: 'running' }] };
    const guard = { expectedPlanningRunId: 'run-a', expectedUpdatedAt: 'revision-a' };
    expect(applyPlan(project, VALID_PLAN, guard).status).toBe('rendering');
    const production = { ...project, commissionProduction: { destination: 'film', subjects: [] } };
    expect(() => applyPlan(production, VALID_PLAN)).toThrow(/builds its own/);
    const designedSubjects = [{ name: 'Keeper', source: 'temporary', type: 'character' }];
    const accepted = applyPlan(production, VALID_PLAN, { ...guard, designedSubjects, projectText: 'A ship sails.' });
    expect(accepted.commissionProduction).toEqual({ destination: 'film', subjects: designedSubjects, projectText: 'A ship sails.' });
    for (const stale of [
      { ...project, status: 'paused' },
      { ...project, updatedAt: 'revision-b' },
      { ...project, runs: [{ kind: 'plan', runId: 'run-a', status: 'failed' }] },
      { ...project, runs: [...project.runs, { kind: 'plan', runId: 'run-b', status: 'running' }] },
    ]) expect(() => applyPlan(stale, VALID_PLAN, guard)).toThrow(/changed while the model was working/);
  });

  it('normalizes steps (status→pending, retryCount→0, result→null, dependsOn→[]) and flips planning→rendering', () => {
    const next = applyPlan({ id: 'cd-1', status: 'planning' }, VALID_PLAN);
    expect(next.status).toBe('rendering');
    expect(next.plan.replanRounds).toBe(0);
    expect(next.plan.steps[0]).toMatchObject({ stepId: 'a', status: 'pending', retryCount: 0, result: null, dependsOn: [] });
    expect(next.plan.steps[1]).toMatchObject({ stepId: 'b', status: 'pending', dependsOn: ['a'] });
  });
  it('preserves paused/failed status (a human parked it)', () => {
    expect(applyPlan({ id: 'cd-1', status: 'paused' }, VALID_PLAN).status).toBe('paused');
    expect(applyPlan({ id: 'cd-1', status: 'failed' }, VALID_PLAN).status).toBe('failed');
  });
  it('throws a validation error on a malformed plan', () => {
    expect(() => applyPlan({ id: 'cd-1', status: 'planning' }, { steps: [] })).toThrow(/Plan validation failed/);
    expect(() => applyPlan({ id: 'cd-1', status: 'planning' }, { steps: [{ stepId: 'a' }] })).toThrow(/Plan validation failed/);
  });
  it('on a RE-PLAN preserves an already-done step verbatim and bumps replanRounds', () => {
    const first = applyPlan({ id: 'cd-1', status: 'planning' }, VALID_PLAN);
    // Mark step "a" done as the advance loop would.
    first.plan.steps[0].status = 'done';
    first.plan.steps[0].result = { seriesId: 's1' };
    const revised = applyPlan(first, {
      steps: [
        { stepId: 'a', toolName: 'pipeline_createSeries', args: { name: 'Noir' } },
        { stepId: 'c', toolName: 'pipeline_generateStage', args: { issueId: 'i1', stageId: 'prose' }, dependsOn: ['a'] },
      ],
    });
    expect(revised.plan.replanRounds).toBe(1);
    // "a" keeps its terminal-success status + result — never re-run.
    expect(revised.plan.steps[0]).toMatchObject({ stepId: 'a', status: 'done', result: { seriesId: 's1' } });
    // The revised remaining step is fresh pending.
    expect(revised.plan.steps[1]).toMatchObject({ stepId: 'c', status: 'pending' });
  });
  it('refuses a Video plan step its pinned backend cannot render, so the planner reads why and revises', () => {
    const video = { id: 'cd-1', status: 'planning', workspace: 'video', aspectRatio: '16:9', renderBackend: { video: { mode: 'gemini' } } };
    const step = (params) => ({ steps: [{ stepId: 'a', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'An example lighthouse', durationSeconds: 8, ...params } } }] });
    expect(applyPlan(video, step({})).plan.steps).toHaveLength(1);
    // Gemini has no negative-prompt field: the step is refused here rather than rendered without it.
    expect(() => applyPlan(video, step({ negativePrompt: 'fog, crowds' }))).toThrow(/negative prompt \(Gemini takes none/);
    expect(applyPlan({ ...video, renderBackend: { video: { mode: 'fal' } } }, step({ negativePrompt: 'fog, crowds' })).plan.steps).toHaveLength(1);
  });
  it('does NOT preserve a failed step across a re-plan (re-runs it)', () => {
    const first = applyPlan({ id: 'cd-1', status: 'planning' }, VALID_PLAN);
    first.plan.steps[0].status = 'failed';
    const revised = applyPlan(first, VALID_PLAN);
    expect(revised.plan.steps[0].status).toBe('pending');
  });
  it('enforces Video plan tool and clip-bound rules and invalidates transitive dependents while clearing cuts', () => {
    const video = {
      id: 'cd-video', status: 'paused', workspace: 'video', aspectRatio: '16:9',
      videoWorkRevision: 1,
      videoRoughCut: { videoId: 'rough-1', filename: 'rough.mp4' },
      videoFinalCut: { videoId: 'final-1', filename: 'final.mp4' },
      finalVideoId: 'final-1',
    };
    expect(() => applyPlan(video, {
      productionRevision: 1,
      steps: [{ stepId: 'bad-tool', toolName: 'pipeline_createSeries', args: {} }],
    })).toThrow(expect.objectContaining({ code: 'VIDEO_PLAN_TOOL_UNSUPPORTED' }));
    expect(() => applyPlan(video, {
      productionRevision: 1,
      steps: [{ stepId: 'bad-bounds', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'A calm shore', durationSeconds: 12 } } }],
    })).toThrow(expect.objectContaining({ code: 'VIDEO_PLAN_CLIP_BOUNDS' }));

    const baseSteps = [
      { stepId: 's1', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'Opening shot', durationSeconds: 5 } }, dependsOn: [] },
      { stepId: 's2', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'Middle shot', durationSeconds: 5 } }, dependsOn: ['s1'] },
      { stepId: 's3', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'Closing shot', durationSeconds: 5 } }, dependsOn: ['s2'] },
      { stepId: 'ind', toolName: 'media_enqueueVideoJob', args: { params: { prompt: 'Independent shot', durationSeconds: 5 } }, dependsOn: [] },
    ];
    const withDonePlan = {
      ...video,
      plan: {
        steps: baseSteps.map((s) => ({ ...s, status: 'done', result: { jobId: `job-${s.stepId}` } })),
        replanRounds: 0,
      },
    };
    const next = applyPlan(withDonePlan, {
      productionRevision: 1,
      steps: baseSteps.map((s) => (s.stepId === 's1'
        ? { ...s, args: { params: { prompt: 'Revised opening shot', durationSeconds: 5 } } }
        : s)),
    });
    expect(next.plan.steps.map((s) => [s.stepId, s.status])).toEqual([
      ['s1', 'pending'],
      ['s2', 'pending'],
      ['s3', 'pending'],
      ['ind', 'done'],
    ]);
    expect(next.videoWorkRevision).toBe(2);
    expect(next.videoRoughCut).toBeNull();
    expect(next.videoFinalCut).toBeNull();
    expect(next.finalVideoId).toBeNull();
    expect(next.videoCutHistory.map((c) => c.videoId)).toEqual(['rough-1', 'final-1']);
  });
});

describe('invalidateVideoCuts', () => {
  it('retains deduplicated rough/final cuts in history and clears active cut pointers', () => {
    const patch = invalidateVideoCuts({
      videoCutHistory: [{ videoId: 'old-1', filename: 'old.mp4' }],
      videoRoughCut: { videoId: 'cut-1', filename: 'cut-1.mp4' },
      videoFinalCut: { videoId: 'cut-1', filename: 'cut-1.mp4' },
      finalVideoId: 'cut-1',
    });
    expect(patch).toEqual({
      videoCutHistory: [
        { videoId: 'old-1', filename: 'old.mp4' },
        { videoId: 'cut-1', filename: 'cut-1.mp4' },
      ],
      videoRoughCut: null,
      videoFinalCut: null,
      finalVideoId: null,
    });
  });
});

describe('applyPlanStepUpdate', () => {
  it('patches a single step and returns the updated step', () => {
    const base = applyPlan({ id: 'cd-1', status: 'planning' }, VALID_PLAN);
    const { project, updated } = applyPlanStepUpdate(base, 'b', { status: 'running' });
    expect(updated).toMatchObject({ stepId: 'b', status: 'running' });
    expect(project.plan.steps.find((s) => s.stepId === 'b').status).toBe('running');
    expect(project.plan.steps.find((s) => s.stepId === 'a').status).toBe('pending');
  });
  it('returns { updated: null } (project unchanged) for an unknown stepId', () => {
    const base = applyPlan({ id: 'cd-1', status: 'planning' }, VALID_PLAN);
    const { project, updated } = applyPlanStepUpdate(base, 'zzz', { status: 'done' });
    expect(updated).toBeNull();
    expect(project).toBe(base);
  });
  it('returns { updated: null } when the project has no plan', () => {
    const { updated } = applyPlanStepUpdate({ id: 'cd-1', plan: null }, 'a', { status: 'done' });
    expect(updated).toBeNull();
  });
});


it('validates optional effort without changing legacy provider-only pins', async () => {
  const { creativeDirectorStagePinSchema } = await import('../../lib/creative/creativeDirectorValidation.js');
  expect(creativeDirectorStagePinSchema.parse({ providerId: 'agent', effort: 'high' })).toEqual({ providerId: 'agent', effort: 'high' });
  expect(creativeDirectorStagePinSchema.safeParse({ providerId: 'agent', effort: 'unlimited' }).success).toBe(false);
  expect(normalizeModelOverrides({ plan: creativeDirectorStagePinSchema.parse({ providerId: 'agent', effort: '' }) })).toEqual({ plan: { providerId: 'agent' } });
});
