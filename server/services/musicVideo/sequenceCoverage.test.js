import { describe, it, expect, vi, beforeEach } from 'vitest';

const enqueueJob = vi.fn(async () => ({ jobId: 'job-seq-1' }));
vi.mock('../mediaJobQueue/index.js', () => ({ enqueueJob }));
let stored = null;
vi.mock('./projects/projects.js', () => ({ getProject: async () => stored }));
vi.mock('../settings.js', () => ({ getSettings: async () => ({}) }));
let houseRules = [];
vi.mock('../productionRules/store.js', () => ({ loadProductionRules: async () => ({ rules: houseRules, projects: {}, dismissed: {} }) }));
vi.mock('../../lib/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveGalleryImage: (id) => (id ? `/gallery/${id}` : null),
}));

const { submitSequenceCoverage } = await import('./sequenceCoverage.js');

const { planProjectSequenceCoverage, sequenceGroupInput, SEQUENCE_PROMPT_EXPANSION } = await import('../../lib/musicVideo/musicVideoSequenceCoverage.js');
const { buildFalVideoRequest } = await import('../../lib/falVideoModels.js');

const scene = (sceneId, startSec, endSec, extra = {}) => ({
  sceneId, sectionIndex: 0, coverage: 'sequence', startSec, endSec, shotMode: 'cutaway', visualLayer: 'footage',
  set: { id: 'attic' }, protagonist: 'mara', prompt: `shot ${sceneId}`, referenceImageId: `${sceneId}.png`, ...extra,
});
const project = (scenes, falModelId = 'minimax/h3-max/reference-to-video') => ({ id: 'p1', videoSettings: { backend: 'fal', falModelId }, scenes });

describe('planProjectSequenceCoverage', () => {
  it('shows a three-shot section as one H3 request with expansion disabled and three clip spans; the performance shot stays out', () => {
    const record = project([
      scene('a', 0, 4), scene('b', 4, 8), scene('c', 8, 12), scene('p', 12, 18, { shotMode: 'performance' }),
    ]);
    const preview = planProjectSequenceCoverage(record);
    expect(preview.groups).toHaveLength(1);
    const [group] = preview.groups;
    const input = sequenceGroupInput(record, group);
    const request = buildFalVideoRequest({ modelId: input.modelId, prompt: input.prompt, seconds: group.durationSec, referenceImageUrls: input.members.map((member) => member.referenceImageId), promptExpansion: SEQUENCE_PROMPT_EXPANSION });
    expect(input.prompt).toBe('0-4s: Image 1. shot a\n4-8s: Image 2. shot b\n8-12s: Image 3. shot c');
    expect(request.body).toMatchObject({ prompt: input.prompt, prompt_expansion_mode: 'disabled', duration: 12 });
    expect(input.promptAdditions).toEqual([expect.objectContaining({ id: 'prompt-expansion', text: expect.stringMatching(/disabled/) })]);
    expect(input.spans.map((s) => [s.clipStartSec, s.clipEndSec])).toEqual([[0, 4], [4, 8], [8, 12]]);
    expect(preview.perShot).toEqual([expect.objectContaining({ sceneId: 'p', reason: expect.stringMatching(/performance/) })]);
  });

  it('keeps a section longer than the model max per-shot', () => {
    const preview = planProjectSequenceCoverage(project([scene('a', 0, 9), scene('b', 9, 18)]));
    expect(preview.groups).toEqual([]);
    expect(preview.perShot).toHaveLength(2);
  });
});

describe('submitSequenceCoverage', () => {
  beforeEach(() => enqueueJob.mockClear());

  // Uniquely catches a submit that fans out per shot, drifts from the preview's
  // prompt, or loses the in/out points the completion hook cuts at.
  it('queues the planned three-shot run as one fal request carrying each shot\'s frame and its clip spans', async () => {
    stored = project([scene('a', 10, 14), scene('b', 14, 18), scene('c', 18, 22), scene('p', 22, 26, { shotMode: 'performance' })]);
    const out = await submitSequenceCoverage('p1', { sceneIds: ['a', 'b', 'c'] });
    expect(out).toMatchObject({ jobId: 'job-seq-1', sceneIds: ['a', 'b', 'c'], prompt: sequenceGroupInput(stored, planProjectSequenceCoverage(stored).groups[0]).prompt });
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    const [{ kind, params }] = enqueueJob.mock.calls[0];
    expect(kind).toBe('video');
    expect(params).toMatchObject({
      mode: 'fal', modelId: 'minimax/h3-max/reference-to-video', prompt: out.prompt, duration: 12,
      referenceImagePaths: ['/gallery/a.png', '/gallery/b.png', '/gallery/c.png'],
      musicVideo: { projectId: 'p1', sequence: { sceneIds: ['a', 'b', 'c'], spans: [
        { sceneId: 'a', clipStartSec: 0, clipEndSec: 4 }, { sceneId: 'b', clipStartSec: 4, clipEndSec: 8 }, { sceneId: 'c', clipStartSec: 8, clipEndSec: 12 },
      ] } },
    });
    expect(params.musicVideo.sceneId).toBeUndefined();
    expect(params.sourceImagePath).toBeUndefined();
    expect(Object.keys(params.musicVideoSequenceDependencies)).toEqual(['a', 'b', 'c']);
  });

  // Catches a run whose clip rules are missing from the request, its record or the preview the card shows (#25770).
  it.each(['fal', 'grok', 'local'])('sends the house rules with a %s run as its preview shows them, or leaves them out', async (backend) => {
    houseRules = [{ id: 'r1', text: 'Nobody speaks.', appliesTo: 'clip', tags: ['silent'], enabled: true }];
    stored = { ...project([scene('a', 0, 0.8), scene('b', 0.8, 1.6), scene('c', 1.6, 4)]), videoSettings: { backend, falModelId: 'minimax/h3-max/reference-to-video', modelId: 'ltx' } };
    const sceneIds = planProjectSequenceCoverage(stored).groups[0].sceneIds;
    const preview = await submitSequenceCoverage('p1', { sceneIds, dryRun: true });
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(preview.sentPrompt).toMatch(/\n\nNobody speaks\.$/);
    expect(preview.promptAdditions).toContainEqual({ id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' });
    await submitSequenceCoverage('p1', { sceneIds });
    expect(enqueueJob.mock.calls[0][0].params).toMatchObject({ prompt: preview.sentPrompt, promptAdditions: [{ id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' }] });
    expect((await submitSequenceCoverage('p1', { sceneIds, houseRules: false, dryRun: true })).sentPrompt).not.toContain('Nobody speaks');
    houseRules = [];
  });

  it('refuses a run that includes the performance shot or is longer than the model max', async () => {
    stored = project([scene('a', 0, 4), scene('p', 4, 8, { shotMode: 'performance' })]);
    await expect(submitSequenceCoverage('p1', { sceneIds: ['a', 'p'] })).rejects.toMatchObject({ code: 'SEQUENCE_NOT_PLANNED' });
    stored = project([scene('a', 0, 9), scene('b', 9, 18)]);
    await expect(submitSequenceCoverage('p1', { sceneIds: ['a', 'b'] })).rejects.toMatchObject({ code: 'SEQUENCE_NOT_PLANNED' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('queues three short Grok shots as one 6s request and a local run as one frame count', async () => {
    const shots = [scene('a', 0, 0.8), scene('b', 0.8, 1.6), scene('c', 1.6, 2.4)];
    stored = { id: 'p1', videoSettings: { backend: 'grok' }, scenes: shots };
    const grok = await submitSequenceCoverage('p1', { sceneIds: ['a', 'b', 'c'] });
    expect(grok.sceneIds).toEqual(['a', 'b', 'c']);
    expect(planProjectSequenceCoverage(stored).groups[0].requestSec).toBe(6);
    expect(enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({
      mode: 'grok', duration: 6, sourceImagePath: '/gallery/a.png',
      musicVideo: { projectId: 'p1', sequence: { sceneIds: ['a', 'b', 'c'] } },
    });
    expect(enqueueJob.mock.calls.at(-1)[0].params.musicVideo.sceneId).toBeUndefined();
    expect(enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths).toBeUndefined();
    stored = { id: 'p1', videoSettings: { backend: 'local', modelId: 'ltx' }, scenes: shots };
    await submitSequenceCoverage('p1', { sceneIds: ['a', 'b', 'c'] });
    expect(enqueueJob.mock.calls.at(-1)[0].params).toMatchObject({
      mode: 'image', numFrames: 121, modelId: 'ltx', fps: 24, disableAudio: true, sourceImagePath: '/gallery/a.png',
    });
    stored = { id: 'p1', videoSettings: { backend: 'local' }, scenes: shots };
    await expect(submitSequenceCoverage('p1', { sceneIds: ['a', 'b', 'c'] })).rejects.toMatchObject({ code: 'SEQUENCE_NEEDS_MODEL' });
  });

  it('refuses before queueing when a shot has no reference frame', async () => {
    stored = project([scene('a', 0, 4), scene('b', 4, 8, { referenceImageId: null })]);
    await expect(submitSequenceCoverage('p1', { sceneIds: ['a', 'b'] })).rejects.toMatchObject({ code: 'PRODUCTION_FRAME_MISSING' });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});
