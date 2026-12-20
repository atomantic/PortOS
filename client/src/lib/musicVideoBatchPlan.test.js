// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { summarizeSceneRenders, scenesWaitingForFrame, videoBatchPreview, videosButtonLabel } from './musicVideoBatchPlan.js';

const scene = (order, extra = {}) => ({ sceneId: `s${order}`, order, startSec: order * 5, endSec: order * 5 + 5, ...extra });

describe('musicVideoBatchPlan', () => {
  it('sums fal takes into one estimate and counts what it cannot price', () => {
    const scenes = [scene(0), scene(1)];
    const priced = videoBatchPreview({ scenes, backend: 'fal', videoSettings: {} });
    expect(priced.count).toBe(2);
    expect(priced.costUsd).toBeGreaterThan(0);
    expect(priced.unpriced).toBe(0);
    expect(priced.text).toMatch(/^Generate 2 draft clips on fal \/ .* · est\. \$/);
    const uncurated = videoBatchPreview({ scenes, backend: 'fal', videoSettings: { falModelId: 'fal-ai/not-curated' } });
    expect(uncurated.unpriced).toBe(2);
    expect(uncurated.text).toContain('(2 unpriced)');
  });

  // #16136: the batch renders drafts on a tiered model, so it is priced at the draft tier, not the saved resolution.
  it('prices a tiered model at the draft tier the batch renders', () => {
    const scenes = [scene(0), scene(1)];
    const saved = { falResolution: '768P' };
    const draft = videoBatchPreview({ scenes, backend: 'fal', videoSettings: saved });
    const higherDraft = videoBatchPreview({ scenes, backend: 'fal', videoSettings: { ...saved, draftResolution: '768P' } });
    expect(draft.text).toContain(' 512P ');
    expect(higherDraft.text).toContain(' 768P ');
    expect(higherDraft.costUsd).toBeGreaterThan(draft.costUsd);
  });

  it('shows the count only for local and Grok renders', () => {
    const gemini = videoBatchPreview({ scenes: [scene(0), scene(1)], backend: 'gemini', videoSettings: {} }).text;
    expect(gemini).toContain('Generate 2 clips on Gemini Omni 1.2 Flash');
    expect(gemini).toContain('sends prompts and images to Google');
    expect(gemini).not.toContain('local renderer');
    expect(videoBatchPreview({ scenes: [scene(0)], backend: 'local', videoSettings: {} }).text).toBe('Generate 1 clip on the local renderer');
    expect(videoBatchPreview({ scenes: [scene(0), scene(1)], backend: 'grok', videoSettings: {} }).text).toBe('Generate 2 clips on Grok');
  });

  it('names the Google and Higgsfield backend and prices their clips', () => {
    const google = videoBatchPreview({ scenes: [scene(0), scene(1)], backend: 'google', videoSettings: {} });
    expect(google.text).toMatch(/^Generate 2 draft clips on Google Veo \/ .* · est\. \$/);
    expect(google.costUsd).toBeGreaterThan(0);
    expect(google.unpriced).toBe(0);
    const higgsfield = videoBatchPreview({ scenes: [scene(0)], backend: 'higgsfield', videoSettings: {} });
    expect(higgsfield.text).toMatch(/^Generate 1 draft clip on Higgsfield \/ .* · est\. \$/);
    expect(higgsfield.costUsd).toBeGreaterThan(0);
    expect(google.text).not.toContain('local renderer');
    expect(higgsfield.text).not.toContain('local renderer');
  });

  it('names the scenes waiting for a frame, ignoring ones that already have a clip', () => {
    const footage = [scene(0, { referenceImageId: 'a.png' }), scene(1, { sectionLabel: 'Chorus' }), scene(2, { videoHistoryId: 'v' })];
    const waiting = scenesWaitingForFrame(footage);
    expect(waiting.map((s) => s.sceneId)).toEqual(['s1']);
    expect(videosButtonLabel({ renderableCount: 1, footageCount: 3, waiting })).toBe('Videos 1/3 (1 waiting for a frame: Chorus)');
    expect(videosButtonLabel({ renderableCount: 3, footageCount: 3, waiting: [] })).toBe('Videos 3/3');
  });

  it('counts queued and running renders by job, so a sequence clip covering two shots counts once', () => {
    const jobs = [
      { jobId: 'a', status: 'queued', sceneId: 's1' },
      { jobId: 'b', status: 'running', sceneId: 's1' },
      { jobId: 'b', status: 'running', sceneId: 's2' },
    ];
    const failed = [{ jobId: 'f', sceneId: 's3', status: 'failed' }];
    expect(summarizeSceneRenders(jobs, failed)).toEqual({ queued: 1, running: 1, failed, holds: [], nextTryAt: null });
    expect(summarizeSceneRenders([], [])).toEqual({ queued: 0, running: 0, failed: [], holds: [], nextTryAt: null });
  });

  it('lists each hold once and the earliest busy-provider wait (#24705)', () => {
    const hold = { holdId: 'h1', cause: 'Provider tool unavailable' };
    const jobs = [
      { jobId: 'a', status: 'queued', sceneId: 's1', held: hold },
      { jobId: 'b', status: 'queued', sceneId: 's2', held: hold },
      { jobId: 'c', status: 'queued', sceneId: 's3', held: { holdId: 'h2', cause: 'Sign in' } },
      { jobId: 'd', status: 'queued', sceneId: 's4', waitingUntil: '2026-12-01T14:09:00.000Z' },
      { jobId: 'e', status: 'queued', sceneId: 's5', waitingUntil: '2026-12-01T14:05:00.000Z' },
      { jobId: 'f', status: 'queued', sceneId: 's6', waitingUntil: 'not a date' },
    ];
    expect(summarizeSceneRenders(jobs, [])).toMatchObject({
      holds: [hold, { holdId: 'h2', cause: 'Sign in' }], nextTryAt: '2026-12-01T14:05:00.000Z',
    });
  });
});
