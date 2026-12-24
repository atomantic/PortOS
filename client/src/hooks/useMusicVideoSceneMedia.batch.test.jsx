import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const handlers = new Map();
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => { handlers.set(event, new Set([...(handlers.get(event) || []), fn])); },
    off: (event, fn) => { handlers.get(event)?.delete(fn); },
    emit: () => {},
  },
}));
const generateVideo = vi.fn();
const getMusicVideoSceneJobs = vi.fn(async () => ({ jobs: [] }));
vi.mock('../services/apiImageVideo.js', () => ({ generateVideo, generateImage: vi.fn() }));
vi.mock('../services/apiMusicVideo.js', () => ({
  addMusicVideoSceneTake: vi.fn(),
  getMusicVideoSceneJobs,
  renderMusicVideoSceneFrame: vi.fn(async () => ({ status: 'queued', jobId: 'frame-job' })),
  renderMusicVideoSceneClip: (_id, _sceneId, body) => generateVideo(body),
}));
vi.mock('../services/apiMediaJobs', () => ({ getMediaJob: vi.fn() }));
vi.mock('../components/ui/Toast');

const useMusicVideoSceneMedia = (await import('./useMusicVideoSceneMedia.js')).default;

const fire = (event, payload) => act(() => { for (const listener of handlers.get(event) || []) listener(payload); });
const videoSettings = { settings: { backend: 'local' }, audioReactiveSelected: false, videoBlockedReason: '' };
// Ten footage scenes; the last one has no reference frame yet.
const project = {
  id: 'p1',
  scenes: Array.from({ length: 10 }, (_, i) => ({
    sceneId: `s${i}`, order: i, prompt: `shot ${i}`, startSec: i * 4, endSec: i * 4 + 4,
    ...(i < 9 ? { referenceImageId: `f${i}.png` } : {}),
  })),
};

const renderMedia = () => renderHook(() => useMusicVideoSceneMedia({ project, videoSettings, applyScenePatch: vi.fn() }));
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

describe('useMusicVideoSceneMedia clip batch (#10153)', () => {
  beforeEach(() => { handlers.clear(); generateVideo.mockReset(); });

  it('generates a clip for every scene that has a frame while one scene still waits for its own', async () => {
    let n = 0;
    generateVideo.mockImplementation(() => Promise.resolve({ status: 'queued', jobId: `job-${n++}` }));
    const { result } = renderMedia();
    expect(result.current.planMissingVideos().pending).toHaveLength(9);
    act(() => { result.current.generateMissingVideos(); result.current.generateMissingVideos(); });
    await flush();
    expect(generateVideo).toHaveBeenCalledTimes(9);
    // Every kickoff answered, so nothing is left to count optimistically.
    expect(result.current.submittingRenders).toBe(0);
    fire('video-gen:started', { generationId: 'job-0' });
    fire('video-gen:progress', { generationId: 'job-0', progress: 0.5 });
    expect(result.current.videoSceneProgress.s0).toEqual({ progress: 0.5 });
    fire('video-gen:completed', { generationId: 'job-0' });
    expect(result.current.genVideoScenes.s0).toBeUndefined();
  });

  it('fetches the paid clips the server lists and asks it to look for others before it renders (#26730)', async () => {
    getMusicVideoSceneJobs.mockResolvedValueOnce({ jobs: [], failed: [
      { jobId: 'paid', lane: 'video', sceneId: 's0', slot: 'clip', status: 'failed', collectable: true },
      { jobId: 'plain', lane: 'video', sceneId: 's1', slot: 'clip', status: 'failed' },
    ] });
    generateVideo.mockImplementation(async (body) => ({ status: 'queued', jobId: `job-${body.prompt ?? 'paid'}` }));
    const { result } = renderMedia();
    await flush();
    const { pending, collectable } = result.current.planMissingVideos();
    expect(collectable.map((s) => s.sceneId)).toEqual(['s0']);
    expect(pending.map((s) => s.sceneId)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
    act(() => { result.current.generateMissingVideos(); });
    await flush();
    const bodies = generateVideo.mock.calls.map(([body]) => body);
    expect(bodies[0]).toEqual({ collect: 'only' });
    expect(bodies.slice(1).map((body) => [body.prompt, body.collect])).toEqual(pending.map((s) => [s.prompt, 'first']));
  });

  it('counts the clip requests still on their way to the queue', async () => {
    const answers = [];
    generateVideo.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const { result } = renderMedia();
    act(() => { result.current.generateMissingVideos(); });
    await flush();
    expect(result.current.submittingRenders).toBe(9);
    await act(async () => { answers.slice(0, 4).forEach((resolve, i) => resolve({ status: 'queued', jobId: `job-${i}` })); });
    expect(result.current.submittingRenders).toBe(5);
    await act(async () => { answers.slice(4).forEach((resolve, i) => resolve({ status: 'queued', jobId: `job-${i + 4}` })); });
    expect(result.current.submittingRenders).toBe(0);
  });

  it('counts a refused kickoff as answered so the strip does not keep saying Submitting', async () => {
    generateVideo.mockRejectedValue(new Error('refused'));
    const { result } = renderMedia();
    act(() => { result.current.generateMissingVideos(); });
    await flush();
    expect(result.current.submittingRenders).toBe(0);
  });

  // #16136: a batch on a model with resolution tiers renders drafts; an untiered lane sends no tier.
  it('renders a tiered model as drafts at the draft resolution and leaves an untiered lane alone', async () => {
    generateVideo.mockImplementation(() => Promise.resolve({ status: 'queued', jobId: 'job' }));
    const tiered = { settings: { backend: 'fal', falResolution: '768P' }, audioReactiveSelected: false, videoBlockedReason: '' };
    const { result } = renderHook(() => useMusicVideoSceneMedia({ project, videoSettings: tiered, applyScenePatch: vi.fn() }));
    act(() => { result.current.generateMissingVideos(); });
    await flush();
    expect(generateVideo).toHaveBeenCalledTimes(9);
    for (const [body] of generateVideo.mock.calls) expect(body).toMatchObject({ tier: 'draft', falResolution: '512P' });

    generateVideo.mockClear();
    const local = renderMedia();
    act(() => { local.result.current.generateMissingVideos(); });
    await flush();
    expect(generateVideo.mock.calls.length).toBeGreaterThan(0);
    for (const [body] of generateVideo.mock.calls) expect(body.tier).toBeUndefined();
  });

  it('queues matching LTX inputs for card Render and batch with an omitted greybox set', async () => {
    generateVideo.mockResolvedValue({ status: 'queued', jobId: 'ltx-job' });
    const scene = { ...project.scenes[0], clipLengthSec: 8,
      setReference: { subjectId: 'pier', greyboxShotId: 'wide' }, omittedCatalogSubjectIds: ['pier'] };
    const matchingProject = {
      ...project, scenes: [scene],
      visualSpec: { references: [{ id: 'lead', imageId: 'lead.png', role: 'character', condition: true }] },
    };
    const ltxSettings = {
      settings: { backend: 'local', modelId: 'example-ltx', generationMode: 'ltxReferences' },
      models: [{ id: 'example-ltx', runtime: 'ltx25' }],
    };
    const { result } = renderHook(() => useMusicVideoSceneMedia({
      project: matchingProject, videoSettings: ltxSettings, applyScenePatch: vi.fn(),
    }));
    act(() => { result.current.generateMissingVideos(); });
    await flush();
    fire('video-gen:completed', { generationId: 'ltx-job' });
    await act(() => result.current.generateSceneVideo(scene, {
      card: { prompt: 'Reference sheet: Rider.\n\nGenerated video: A rider turns',
        ltxReferences: true, expectedClipReferenceFiles: ['lead.png'], expectedClipReferenceLabels: ['Rider'] },
    }));

    expect(generateVideo).toHaveBeenCalledTimes(2);
    for (const [body] of generateVideo.mock.calls) {
      expect(body).toMatchObject({ mode: 'ic-ingredients-25', numFrames: 193, icReferenceImageFiles: ['lead.png'] });
    }
  });
});

describe('useMusicVideoSceneMedia shot card Render', () => {
  beforeEach(() => { handlers.clear(); generateVideo.mockReset(); });

  // Uniquely catches a card Render picking up hidden direction, or its Song audio pick not reaching the server.
  it('sends the card prompt untouched, tagged as typed, with its song audio pick', async () => {
    generateVideo.mockResolvedValue({ status: 'queued', jobId: 'job-card' });
    const { result } = renderMedia();
    await act(() => result.current.generateSceneVideo(project.scenes[0], { card: { prompt: 'exactly this', songAudio: true } }));
    const request = generateVideo.mock.calls[0][0];
    expect(request.prompt).toBe('exactly this');
    expect(request.mode).toBe('a2v');
    expect(JSON.parse(request.musicVideo)).toEqual({ projectId: 'p1', sceneId: 's0', compose: true, expectedShot: 'cutaway', promptAsTyped: true, songAudio: true });
  });
});
