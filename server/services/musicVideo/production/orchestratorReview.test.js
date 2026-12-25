import { describe, it, expect, vi, beforeEach } from 'vitest';
import { askOrchestrator, buildArtReviewPrompt, parseOrchestratorVerdict } from './orchestratorReview.js';

const h = vi.hoisted(() => ({ resolve: vi.fn(), run: vi.fn() }));
vi.mock('../../promptRunner.js', () => ({
  resolveProviderAndModel: h.resolve,
  runPromptThroughProvider: h.run,
  assertVisionRunUsedImages: vi.fn((_result, provider) => provider),
}));

// Orchestrator image review runs through the hub, never a hand-rolled CLI spawn (#21495): the
// hub strips saved approval bypasses and opens only the vendor's image-read tool when `toolFree`.
describe('askOrchestrator image review', () => {
  beforeEach(() => { h.resolve.mockReset(); h.run.mockReset().mockResolvedValue({ text: 'ok', model: 'example-model' }); });
  const orchestrator = { providerId: 'example-cli' };

  it('sends CLI images through the hub tool-free with the caller source, never falling back', async () => {
    const provider = { id: 'example-cli', type: 'cli', command: 'claude', args: ['--dangerously-skip-permissions'], timeout: 5000 };
    h.resolve.mockResolvedValue({ provider, selectedModel: 'example-model' });
    const out = await askOrchestrator({ orchestrator, prompt: 'Review', images: ['/example/a.png'], source: 'music-video-orchestrator-art' });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider, screenshots: ['/example/a.png'], toolFree: true, allowFallback: false, source: 'music-video-orchestrator-art', timeout: 5000,
    }));
    expect(out.visual).toBe(true);
  });

  it('sends agy CLI images through the hub tool-free', async () => {
    const provider = { id: 'example-cli', type: 'cli', command: 'agy', args: ['--print', '--dangerously-skip-permissions'] };
    h.resolve.mockResolvedValue({ provider, selectedModel: null });
    const out = await askOrchestrator({ orchestrator, prompt: 'Review', images: ['/example/a.png'], source: 'music-video-orchestrator-art' });
    expect(out.visual).toBe(true);
    expect(h.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider, screenshots: ['/example/a.png'], toolFree: true, allowFallback: false, source: 'music-video-orchestrator-art',
    }));
  });

  it('refuses an image review on a CLI with no image-read posture by going text-only without a screenshot run', async () => {
    h.resolve.mockResolvedValue({ provider: { id: 'example-cli', type: 'cli', command: 'opencode', args: ['run'] }, selectedModel: null });
    const out = await askOrchestrator({ orchestrator, prompt: 'Review', images: ['/example/a.png'], source: 'music-video-orchestrator-art' });
    expect(out.visual).toBe(false);
    expect(h.run.mock.calls[0][0].screenshots).toBeUndefined();
    expect(h.run.mock.calls[0][0].toolFree).toBeUndefined();
  });
});

// The verdict parser is the boundary between free model prose and what an
// orchestrated run applies to the project, so its refusals are pinned here.
describe('parseOrchestratorVerdict', () => {
  it('reads the JSON verdict out of surrounding prose and clamps the score', () => {
    const text = 'Sure! My review:\n```json\n{"verdict":"Revise","score":14,"notes":"Hook is buried.","lyrics":"[Chorus]\\nla la"}\n```';
    expect(parseOrchestratorVerdict(text, 'lyrics')).toEqual({ verdict: 'revise', score: 10, notes: 'Hook is buried.', lyrics: '[Chorus]\nla la' });
  });

  it('refuses an answer with no verdict the checkpoint accepts', () => {
    expect(() => parseOrchestratorVerdict('Looks great to me.', 'lyrics')).toThrow(expect.objectContaining({ code: 'ORCHESTRATOR_BAD_VERDICT' }));
    // Only the song may be retaken; a retake of the storyboard is not a verdict it can act on.
    expect(() => parseOrchestratorVerdict('{"verdict":"retake"}', 'storyboard')).toThrow(expect.objectContaining({ code: 'ORCHESTRATOR_BAD_VERDICT' }));
    expect(parseOrchestratorVerdict('{"verdict":"retake"}', 'song')).toMatchObject({ verdict: 'retake' });
  });

  it('keeps only revisions it can apply: known art fields and storyboard notes that name a shot', () => {
    expect(parseOrchestratorVerdict(JSON.stringify({ verdict: 'revise', changes: [
      { field: 'cast', text: 'A paper dancer' }, { field: 'guideArtifactId', text: 'evil' }, { field: 'environments', text: '' },
    ] }), 'art').changes).toEqual([{ field: 'cast', text: 'A paper dancer' }]);
    expect(parseOrchestratorVerdict(JSON.stringify({ verdict: 'approve', changes: [{ text: 'no shot' }, { sceneId: 's1', text: 'Tighter' }],
      fill: [{ sceneId: 's1', camera: 'Push-in', bogus: 'x' }] }), 'storyboard'))
      .toMatchObject({ changes: [{ sceneId: 's1', text: 'Tighter' }], fill: [{ sceneId: 's1', camera: 'Push-in' }] });
  });
});

// After a text revision the guide sheet is not redrawn, so a re-review must not
// keep asking the text to match a sheet drawn from the earlier text.
describe('buildArtReviewPrompt', () => {
  it('tells a re-review that the renders predate its text revisions', () => {
    const base = { prompt: 'p', concept: {}, draft: { cast: 'A dancer' }, hasImage: true };
    expect(buildArtReviewPrompt(base)).toContain('do the renders match the text');
    const again = buildArtReviewPrompt({ ...base, sheetPredatesEdits: true });
    expect(again).toContain('drawn before your earlier text revisions');
    expect(again).not.toContain('do the renders match the text');
  });
});
