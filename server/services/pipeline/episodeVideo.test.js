import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockNoPeerSync, mockNoPeers } from '../../lib/mockPathsDataRoot.js';
import { getProjectsByIds } from '../creativeDirector/local.js';
import { requestCreativeDirectorProjectStart } from '../creativeDirector/projectStartSink.js';

const fileStore = new Map();

vi.mock('../../lib/fileUtils.js', () => ({
sleep: vi.fn().mockResolvedValue(undefined),
tryReadFile: vi.fn().mockResolvedValue(null),
  PATHS: { data: '/mock/data' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  atomicWrite: vi.fn(async (path, data) => { fileStore.set(path, data); }),
  readJSONFile: vi.fn(async (path, fallback) => (fileStore.has(path) ? fileStore.get(path) : fallback)),
  readJSONFileStrict: vi.fn(async (path, fallback) => ({ ok: true, value: fileStore.get(path) ?? fallback })),
}));

let uuidCounter = 0;
vi.mock('node:crypto', async () => {
  const actual = await vi.importActual('node:crypto');
  return { ...actual, randomUUID: () => `uuid-${++uuidCounter}` };
});

vi.mock('../instances.js', () => mockNoPeers({}, { getPeers: vi.fn(async () => []) }));
vi.mock('../instanceIdentity.js', () => ({
  getInstanceId: async () => 'instance-example',
  UNKNOWN_INSTANCE_ID: 'unknown',
}));
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

const cdCreated = [];
const cdTreatments = [];
vi.mock('../creativeDirector/local.js', () => ({
  getProjectsByIds: vi.fn(async () => []),
  createProject: vi.fn(async (input) => {
    const project = { id: `cd-uuid-${++uuidCounter}`, ...input, treatment: null };
    cdCreated.push(project);
    return project;
  }),
  setTreatment: vi.fn(async (id, treatment) => {
    cdTreatments.push({ id, treatment });
    return { id, treatment };
  }),
}));

// #5920 — the CD project is started through the sink, not a direct import of
// completionHook.js, which is what keeps pipeline/* and creativeDirector/* out of
// one static import cycle.
vi.mock('../creativeDirector/projectStartSink.js', () => ({
  requestCreativeDirectorProjectStart: vi.fn(async () => undefined),
}));

let mockVideoModels = [
  { id: 'ltx23_distilled_q4' },
  { id: 'ltx2_unified' },
];
vi.mock('../../lib/mediaModels.js', () => ({
  getDefaultVideoModelId: () => 'ltx23_distilled_q4',
  getVideoModels: () => mockVideoModels,
}));

vi.mock('../settings.js', () => ({
  getSettings: vi.fn(async () => ({})),
}));

const { __resetBaseHashCacheForTests, getSyncBaseHash, setSyncBaseHash } = await import('../../lib/conflictJournal.js');
const { getPeers } = await import('../instances.js');
const svc = await import('./episodeVideo.js');
const issuesSvc = await import('./issues.js');
const { recoverStuckGeneratingStages } = await import('./recovery.js');
const seriesSvc = await import('./series.js');
const settingsMod = await import('../settings.js');

async function seedSeriesAndIssue({ scenes = [] } = {}) {
  const series = await seriesSvc.createSeries({
    name: 'TestSeries',
    logline: 'A test logline.',
    premise: 'Premise.',
    styleNotes: 'moebius linework, cinematic',
  });
  const issue = await issuesSvc.createIssue({
    seriesId: series.id,
    title: 'Pilot',
  });
  if (scenes.length) {
    await issuesSvc.updateStage(issue.id, 'storyboards', {
      status: 'edited',
      scenes,
    });
  }
  return { series, issue };
}

describe('pipeline episodeVideo helper', () => {
  beforeEach(() => {
    fileStore.clear();
    cdCreated.length = 0;
    cdTreatments.length = 0;
    uuidCounter = 0;
    mockVideoModels = [
      { id: 'ltx23_distilled_q4' },
      { id: 'ltx2_unified' },
    ];
    vi.clearAllMocks();
  });

  it('buildTreatmentFromStoryboards composes prompts with series style notes', () => {
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { logline: 'A logline.', styleNotes: 'moebius linework' },
      issue: {
        id: 'iss-12345678',
        title: 'Pilot',
        stages: {
          idea: { output: 'beat sheet' },
          storyboards: {
            scenes: [
              { slugline: 'INT. FOUNDRY', description: 'Lina enters' },
              { slugline: 'EXT. STREET', description: 'A chase begins' },
            ],
          },
        },
      },
    });
    expect(treatment.scenes).toHaveLength(2);
    expect(treatment.scenes[0].prompt).toContain('moebius linework');
    expect(treatment.scenes[0].prompt).toContain('Lina enters');
    expect(treatment.scenes[0].useContinuationFromPrior).toBe(false);
    expect(treatment.scenes[1].useContinuationFromPrior).toBe(true);
    expect(treatment.logline).toBe('A logline.');
  });

  it('buildTreatmentFromStoryboards rejects empty storyboards', () => {
    expect(() => svc.buildTreatmentFromStoryboards({
      series: { styleNotes: 's' },
      issue: { id: 'iss-1', title: 't', stages: { storyboards: { scenes: [] } } },
    })).toThrow(/no scenes/i);
  });

  it('buildTreatmentFromStoryboards expands shots[] into per-shot CD scenes; only explicit continuity chains', () => {
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { logline: 'L', styleNotes: 's' },
      issue: {
        id: 'iss-aaaaaaaa',
        title: 'P',
        stages: {
          idea: { output: '' },
          storyboards: {
            scenes: [
              {
                slugline: 'INT. KITCHEN',
                description: 'wide on the kitchen',
                shots: [
                  { id: 'shot-01', description: 'wide on the room', durationSeconds: 5 },
                  { id: 'shot-02', description: 'push in on the kettle', durationSeconds: 3, continuityFromShotId: 'shot-01' },
                  { id: 'shot-03', description: 'reaction shot of the cook', durationSeconds: 2 },
                ],
              },
              {
                slugline: 'EXT. STREET',
                description: 'a chase begins',
                shots: [
                  { id: 'shot-01', description: 'wide of the alley', durationSeconds: 4 },
                  { id: 'shot-02', description: 'low angle running', durationSeconds: 3, continuityFromShotId: 'shot-01' },
                ],
              },
            ],
          },
        },
      },
    });
    // 3 + 2 = 5 CD scenes total.
    expect(treatment.scenes).toHaveLength(5);
    // First scene's first shot → fresh angle.
    expect(treatment.scenes[0].useContinuationFromPrior).toBe(false);
    // Only the shot with continuityFromShotId chains; a plain later shot is a new angle.
    expect(treatment.scenes[1].useContinuationFromPrior).toBe(true);
    expect(treatment.scenes[1].prompt).not.toContain('Previous shot ended with');
    expect(treatment.scenes[2].useContinuationFromPrior).toBe(false);
    expect(treatment.scenes[2].prompt).toContain('Previous shot ended with: push in on the kettle.');
    // First shot of the SECOND storyboard scene resets the chain (deliberate cut).
    expect(treatment.scenes[3].useContinuationFromPrior).toBe(false);
    expect(treatment.scenes[4].useContinuationFromPrior).toBe(true);
    // Per-shot durations honored (not the scene's durationSeconds field).
    expect(treatment.scenes[0].durationSeconds).toBe(5);
    expect(treatment.scenes[1].durationSeconds).toBe(3);
    // Order is contiguous after flattening.
    expect(treatment.scenes.map((s) => s.order)).toEqual([0, 1, 2, 3, 4]);
    // CD scene id encodes both storyboard scene and shot index.
    expect(treatment.scenes[0].sceneId).toMatch(/-s1-sh1$/);
    expect(treatment.scenes[3].sceneId).toMatch(/-s2-sh1$/);
  });

  it('buildTreatmentFromStoryboards starts every shot fresh when no continuity is set, and honors handoff: continue', () => {
    const build = (shots) => svc.buildTreatmentFromStoryboards({
      series: { logline: 'L', styleNotes: 's' },
      issue: { id: 'iss-cccccccc', title: 'P', stages: { storyboards: { scenes: [{ slugline: 'INT.', description: 'd', shots }] } } },
    }).scenes;
    const fresh = build([
      { id: 'a', description: 'wide room. A door opens.' },
      { id: 'b', description: 'tracking shot' },
      { id: 'c', description: 'close on hands' },
    ]);
    expect(fresh.map((s) => s.useContinuationFromPrior)).toEqual([false, false, false]);
    expect(fresh[1].prompt).toContain('Previous shot ended with: A door opens.');
    const handoff = build([
      { id: 'a', description: 'wide room' },
      { id: 'b', description: 'same take, closer', handoff: 'continue' },
    ]);
    expect(handoff.map((s) => s.useContinuationFromPrior)).toEqual([false, true]);
    expect(handoff[1].prompt).not.toContain('Previous shot ended with');
  });

  it('buildTreatmentFromStoryboards falls back to one CD scene per storyboard scene when shots[] is empty', () => {
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { logline: 'L', styleNotes: 's' },
      issue: {
        id: 'iss-bbbbbbbb',
        title: 'P',
        stages: {
          storyboards: {
            scenes: [
              { slugline: 'INT.', description: 'one' },
              { slugline: 'EXT.', description: 'two' },
            ],
          },
        },
      },
    });
    expect(treatment.scenes).toHaveLength(2);
    expect(treatment.scenes[0].sceneId).toMatch(/-s1$/); // legacy id (no -shN suffix)
    expect(treatment.scenes[0].useContinuationFromPrior).toBe(false);
    expect(treatment.scenes[1].useContinuationFromPrior).toBe(true);
  });

  it('buildTreatmentFromStoryboards uses scene.description as fallback when a shot description is empty', () => {
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { logline: 'L', styleNotes: 's' },
      issue: {
        id: 'iss-cccccccc',
        title: 'P',
        stages: {
          storyboards: {
            scenes: [{
              slugline: 'INT. CAFE',
              description: 'a cozy cafe at dawn',
              shots: [{ id: 'shot-01', description: '' }],
            }],
          },
        },
      },
    });
    expect(treatment.scenes[0].prompt).toContain('cozy cafe at dawn');
  });

  it('buildTreatmentFromStoryboards truncates flattened shot count at MAX_SCENES (30)', () => {
    // 15 scenes × 3 shots = 45 shots → truncated at 30.
    const scenes = Array.from({ length: 15 }, (_, i) => ({
      slugline: `INT. ${i}`,
      description: 'desc',
      shots: [
        { id: 'shot-01', description: 'a' },
        { id: 'shot-02', description: 'b' },
        { id: 'shot-03', description: 'c' },
      ],
    }));
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { logline: 'L', styleNotes: 's' },
      issue: { id: 'iss-dddddddd', title: 'P', stages: { storyboards: { scenes } } },
    });
    expect(treatment.scenes).toHaveLength(30);
    expect(treatment.scenes.at(-1).order).toBe(29);
  });

  it('buildTreatmentFromStoryboards drops scenes without description', () => {
    const treatment = svc.buildTreatmentFromStoryboards({
      series: { styleNotes: 's' },
      issue: {
        id: 'iss-12345678',
        title: 't',
        stages: {
          storyboards: {
            scenes: [
              { description: 'first' },
              { description: '   ' },
              { description: 'third' },
            ],
          },
        },
      },
    });
    expect(treatment.scenes).toHaveLength(2);
  });

  it('startEpisodeVideoForIssue creates a CD project + persists cdProjectId on the stage', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [
        { slugline: 'INT.', description: 'opens on a foundry' },
        { slugline: 'EXT.', description: 'streets at dusk' },
      ],
    });
    const result = await svc.startEpisodeVideoForIssue(issue.id);
    expect(result.cdProjectId).toMatch(/^cd-/);
    expect(result.scenes).toBe(2);
    expect(result.reused).toBe(false);
    expect(cdCreated).toHaveLength(1);
    expect(cdCreated[0].autoAcceptScenes).toBe(true);
    expect(cdCreated[0].disableAudio).toBe(true);
    expect(cdCreated[0].sourceIssueId).toBe(issue.id);
    expect(cdTreatments).toHaveLength(1);
    expect(cdTreatments[0].treatment.scenes).toHaveLength(2);
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.cdProjectId).toBe(result.cdProjectId);
    expect(refreshed.stages.episodeVideo.status).toBe('generating');
    // Persisted render settings so a page reload (or a fresh tab) can
    // restore the picker state — defaults applied since no overrides given.
    expect(refreshed.stages.episodeVideo.aspectRatio).toBe('16:9');
    expect(refreshed.stages.episodeVideo.quality).toBe('standard');
    // The stage is only useful if the CD project actually starts advancing; the
    // start is fire-and-forget, so nothing downstream would notice it going missing.
    expect(requestCreativeDirectorProjectStart).toHaveBeenCalledWith(result.cdProjectId);
  });

  it('persists a kickoff rejection on the episode stage', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [{ description: 'one' }] });
    requestCreativeDirectorProjectStart.mockRejectedValueOnce(new Error('Render queue unavailable'));

    const { cdProjectId } = await svc.startEpisodeVideoForIssue(issue.id);

    await vi.waitFor(async () => {
      const { stages } = await issuesSvc.getIssue(issue.id);
      expect(stages.episodeVideo).toMatchObject({
        status: 'error', cdProjectId, errorMessage: 'Render queue unavailable',
      });
    });
  });

  it('ignores a kickoff rejection from a replaced project', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [{ description: 'one' }] });
    const kickoff = Promise.withResolvers();
    requestCreativeDirectorProjectStart.mockReturnValueOnce(kickoff.promise);

    await svc.startEpisodeVideoForIssue(issue.id);
    const { cdProjectId } = await svc.startEpisodeVideoForIssue(issue.id, { force: true });
    kickoff.reject(new Error('Old kickoff failed'));
    await new Promise((resolve) => setImmediate(resolve));

    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status: 'generating', cdProjectId, errorMessage: '' });
  });

  it('startEpisodeVideoForIssue persists user-overridden aspectRatio + quality on the stage', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    await svc.startEpisodeVideoForIssue(issue.id, { aspectRatio: '9:16', quality: 'high' });
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.aspectRatio).toBe('9:16');
    expect(refreshed.stages.episodeVideo.quality).toBe('high');
  });

  it('startEpisodeVideoForIssue forwards an explicit modelId to the CD project + persists it on the stage', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    await svc.startEpisodeVideoForIssue(issue.id, { modelId: 'ltx2_unified' });
    expect(cdCreated[0].modelId).toBe('ltx2_unified');
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.modelId).toBe('ltx2_unified');
  });

  it('startEpisodeVideoForIssue resolves a concrete default for the CD project but records the Default choice (null) on the stage', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    await svc.startEpisodeVideoForIssue(issue.id);
    // The renderer needs a concrete id — mediaModels mock resolves the default
    // to 'ltx23_distilled_q4'.
    expect(cdCreated[0].modelId).toBe('ltx23_distilled_q4');
    // ...but the stage records the *choice* (null = Default) so a Default pick
    // keeps following the videoGen.defaultModelId setting across reloads
    // instead of pinning to the first-resolved id.
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.modelId).toBeNull();
  });

  it('startEpisodeVideoForIssue drops a stale modelId (absent from the registry) to the default', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    // 'pruned_model' was a valid pick once but has since been renamed/removed
    // from the registry — it should degrade to the resolved default rather than
    // flow into the CD project and fail asynchronously.
    await svc.startEpisodeVideoForIssue(issue.id, { modelId: 'pruned_model' });
    expect(cdCreated[0].modelId).toBe('ltx23_distilled_q4');
    // The stale choice is cleared on the stage too (null = Default), so a reload
    // doesn't keep re-submitting the dead id.
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.modelId).toBeNull();
  });

  it('startEpisodeVideoForIssue resolves a stale settings default through the registry too', async () => {
    // The Default choice (no explicit pick) resolves the concrete model from
    // videoGen.defaultModelId — but that saved default can be just as stale as
    // an explicit pick. A broken settings default must not reach the CD project;
    // it falls through to getDefaultVideoModelId() (which self-validates).
    settingsMod.getSettings.mockResolvedValueOnce({ videoGen: { defaultModelId: 'pruned_default' } });
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    await svc.startEpisodeVideoForIssue(issue.id);
    expect(cdCreated[0].modelId).toBe('ltx23_distilled_q4');
    // The recorded choice is still Default (null) — the stale *setting* is the
    // user's to fix; we only resolve a working model for this render.
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.modelId).toBeNull();
  });

  it('startEpisodeVideoForIssue passes an explicit modelId through when the registry is empty (cannot validate)', async () => {
    // An empty registry means "no models to validate against on this platform",
    // NOT "this id is unknown" — so a possibly-valid id must not be silently
    // swapped for an equally-unresolvable default.
    mockVideoModels = [];
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'foo' }],
    });
    await svc.startEpisodeVideoForIssue(issue.id, { modelId: 'some_byov_model' });
    expect(cdCreated[0].modelId).toBe('some_byov_model');
    const refreshed = await issuesSvc.getIssue(issue.id);
    expect(refreshed.stages.episodeVideo.modelId).toBe('some_byov_model');
  });

  it('startEpisodeVideoForIssue reuses an existing cdProjectId by default', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'one' }, { description: 'two' }, { description: '' }],
    });
    const first = await svc.startEpisodeVideoForIssue(issue.id);
    cdCreated.length = 0;
    const second = await svc.startEpisodeVideoForIssue(issue.id);
    expect(second.cdProjectId).toBe(first.cdProjectId);
    expect(second.reused).toBe(true);
    // Reuse path emits the same `scenes` count shape as the fresh-start path
    // so SSE consumers (autoRunner) don't have to guard against undefined.
    // Empty descriptions are filtered (matches buildTreatmentFromStoryboards).
    expect(second.scenes).toBe(2);
    expect(cdCreated).toHaveLength(0);
  });

  it('startEpisodeVideoForIssue force:true creates a new project', async () => {
    const { issue } = await seedSeriesAndIssue({
      scenes: [{ description: 'one' }],
    });
    const first = await svc.startEpisodeVideoForIssue(issue.id);
    cdCreated.length = 0;
    const second = await svc.startEpisodeVideoForIssue(issue.id, { force: true });
    expect(second.cdProjectId).not.toBe(first.cdProjectId);
    expect(second.reused).toBe(false);
    expect(cdCreated).toHaveLength(1);
  });

  it('startEpisodeVideoForIssue rejects when storyboards is empty', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [] });
    await expect(svc.startEpisodeVideoForIssue(issue.id))
      .rejects.toMatchObject({ code: svc.ERR_NO_STORYBOARDS });
  });
});

describe('episode video prompt length', () => {
  it('refuses a scene prompt over the Creative Director ceiling with its count instead of cutting it', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [{ description: 'w '.repeat(4500) }] });
    cdCreated.length = 0;
    await expect(svc.startEpisodeVideoForIssue(issue.id, { force: true }))
      .rejects.toMatchObject({ code: svc.ERR_EPISODE_PROMPT_TOO_LONG, message: expect.stringMatching(/\/8000 characters/) });
    expect(cdCreated).toHaveLength(0);
  });

  it('still reuses the in-flight project when the storyboard now composes past the ceiling', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [{ description: 'one' }] });
    const first = await svc.startEpisodeVideoForIssue(issue.id);
    await issuesSvc.updateStage(issue.id, 'storyboards', { status: 'edited', scenes: [{ description: 'w '.repeat(4500) }] });
    const again = await svc.startEpisodeVideoForIssue(issue.id);
    expect(again).toMatchObject({ cdProjectId: first.cdProjectId, reused: true });
  });

  it('keeps a long scene prompt whole when it fits', async () => {
    const { issue } = await seedSeriesAndIssue({ scenes: [{ description: 'w '.repeat(2500) }] });
    cdCreated.length = 0;
    await svc.startEpisodeVideoForIssue(issue.id, { force: true });
    expect(cdCreated).toHaveLength(1);
  });
});

describe('episode video boot recovery', () => {
  beforeEach(() => {
    fileStore.clear();
    __resetBaseHashCacheForTests();
    vi.clearAllMocks();
  });

  it.each([
    ['complete', { status: 'complete', finalVideoId: 'video-example' }, 'ready', ''],
    ['failed', { status: 'failed', failureReason: 'Every scene failed' }, 'error', 'Every scene failed'],
    ['stopped', { status: 'paused', failureReason: 'Stopped by user' }, 'error', 'Stopped by user'],
    ['missing', null, 'error', 'The linked Creative Director project was not found. Restart the episode render.'],
    ['rendering', { status: 'rendering' }, 'generating', ''],
    ['stitching', { status: 'stitching' }, 'generating', ''],
    ['paused', { status: 'paused' }, 'generating', ''],
    ['replicated', { status: 'failed', peerReplica: true }, 'generating', ''],
  ])('reconciles a %s project and leaves subsequent recovery idempotent', async (_, project, status, errorMessage) => {
    const { issue } = await seedSeriesAndIssue();
    const cdProjectId = 'cd-example';
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId });
    getProjectsByIds.mockResolvedValueOnce(project ? [{ ...project, id: cdProjectId }] : []);

    expect(await recoverStuckGeneratingStages()).toBe(status === 'generating' ? 0 : 1);
    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status, cdProjectId, errorMessage });
    if (status !== 'generating') expect(await recoverStuckGeneratingStages()).toBe(0);
  });

  it('leaves a replicated episode active when its project exists only on a peer', async () => {
    const { series } = await seedSeriesAndIssue();
    const issueId = 'iss-peer-episode';
    const cdProjectId = 'cd-peer-project';
    const stages = { episodeVideo: { status: 'generating', cdProjectId } };
    await issuesSvc.mergeIssuesFromSync([{ id: issueId, seriesId: series.id, title: 'Peer episode', stages }], {
      source: { via: 'sync', peerId: 'instance-peer' },
    });
    expect(await getSyncBaseHash('issue', issueId)).toBeTruthy();
    __resetBaseHashCacheForTests();
    const before = await issuesSvc.getIssue(issueId);

    expect(await recoverStuckGeneratingStages()).toBe(0);
    expect(await issuesSvc.getIssue(issueId)).toEqual(before);
  });

  it('keeps an unclassified missing link when pipeline sync is configured', async () => {
    const { issue } = await seedSeriesAndIssue();
    const cdProjectId = 'cd-peer-project';
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId });
    getPeers.mockResolvedValueOnce([{ syncCategories: { pipeline: true } }]);

    expect(await recoverStuckGeneratingStages()).toBe(0);
    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status: 'generating', cdProjectId, errorMessage: '' });
  });

  it('uses a local project tombstone as evidence even when the issue is shared', async () => {
    const { issue } = await seedSeriesAndIssue();
    const cdProjectId = 'cd-deleted-project';
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId });
    await setSyncBaseHash('issue', issue.id, 'shared-issue-hash');
    getProjectsByIds.mockResolvedValueOnce([{ id: cdProjectId, deleted: true }]);

    expect(await recoverStuckGeneratingStages()).toBe(1);
    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status: 'error', cdProjectId });
  });

  it('does not treat an unsuccessful project read as confirmed absence', async () => {
    const { issue } = await seedSeriesAndIssue();
    const cdProjectId = 'cd-example';
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId });
    getProjectsByIds.mockRejectedValueOnce(new Error('Creative Director store unavailable'));

    await expect(recoverStuckGeneratingStages()).rejects.toThrow('Creative Director store unavailable');
    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status: 'generating', cdProjectId, errorMessage: '' });
  });

  it('ignores a project replaced while recovery reads the old one', async () => {
    const { issue } = await seedSeriesAndIssue();
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId: 'cd-old' });
    const lookup = Promise.withResolvers();
    getProjectsByIds.mockReturnValueOnce(lookup.promise);

    const recovery = recoverStuckGeneratingStages();
    await vi.waitFor(() => expect(getProjectsByIds).toHaveBeenCalledWith(['cd-old'], { includeDeleted: true }));
    await issuesSvc.updateStage(issue.id, 'episodeVideo', { status: 'generating', cdProjectId: 'cd-new' });
    lookup.resolve([{ id: 'cd-old', status: 'failed' }]);

    expect(await recovery).toBe(0);
    const { stages } = await issuesSvc.getIssue(issue.id);
    expect(stages.episodeVideo).toMatchObject({ status: 'generating', cdProjectId: 'cd-new', errorMessage: '' });
  });
});
