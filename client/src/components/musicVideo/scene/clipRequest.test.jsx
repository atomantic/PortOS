import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ShotRequest from '../../shotStudio/ShotRequest.jsx';
import { clipRequest, shotCardRenderRequest, shotCardRequestProblem } from './clipRequest.js';
import { useFrameRequest } from './useFrameRequest.js';
import { previewImagePrompt, previewVideoPrompt } from '../../../services/apiImageVideo.js';
import useModelInputPreview from '../../../hooks/useModelInputPreview.js';

vi.mock('../../../services/apiImageVideo.js', () => ({ previewImagePrompt: vi.fn(), previewVideoPrompt: vi.fn() }));
vi.mock('../../../services/apiProductionRules', () => ({ getProductionRules: vi.fn(async () => ({ rules: [] })) }));

// The shot card owns the preview hook (it also gates Render on the sent length); this stands in for it.
function Inputs(props) {
  const preview = useModelInputPreview(previewVideoPrompt, props.previewBody, { enabled: !!props.previewBody });
  return <ShotRequest request={clipRequest({ ...props, preview })} />;
}

const models = [
  { id: 'ltx25_example', name: 'LTX-2.5 Example', runtime: 'ltx25', supportedModes: ['text', 'image', 'fflf', 'a2v'] },
  { id: 'wan_example', name: 'Wan Example', runtime: 'wan22', supportedModes: ['text', 'image'] },
];
const scene = (over = {}) => ({ sceneId: 's1', startSec: 64.2, endSec: 69.8, prompt: 'She shakes her head', referenceImageId: 'still.png', ...over });

// Adam: the card's Render sends only what the card shows, with the inputs he picks.
describe('shotCardRenderRequest', () => {
  it('sends the typed prompt and the card camera move, nothing else', () => {
    const request = shotCardRenderRequest({ scene: scene({ camera: { move: 'slow-dolly-in' } }), settings: { backend: 'local', modelId: 'wan_example' }, models });
    expect(request.prompt).toMatch(/^She shakes her head\nCamera movement: /);
    expect(request.prompt).not.toMatch(/bible|hold the reference frame/i);
    expect(request.songAudio).toEqual({ state: 'unavailable', note: 'This model hears no audio' });
  });

  it('offers song audio for a cutaway on an LTX-2 model, off unless toggled, and drops the end frame with it', () => {
    const base = { scene: scene({ endImageId: 'end.png' }), settings: { backend: 'local', modelId: 'ltx25_example' }, models, endFramePlan: { used: true } };
    expect(shotCardRenderRequest(base)).toMatchObject({ songAudio: { state: 'off', note: 'Song 1:04.2–1:09.8' }, endFrame: { state: 'on' } });
    expect(shotCardRenderRequest({ ...base, inputs: { songAudio: true } })).toMatchObject({ songAudio: { state: 'on' }, endFrame: { state: 'unavailable' } });
    expect(shotCardRenderRequest({ ...base, inputs: { endFrame: false } }).endFrame.state).toBe('off');
  });

  // Review on #11280: an audio-reactive render hears the song through its LoRA, so the card must say so and never stack a supplied window.
  it('shows an audio-reactive render as hearing the song, with its guard in the prompt', () => {
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'local', modelId: 'ltx25_example', generationMode: 'audioReactive' }, models,
      inputs: { songAudio: false } });
    expect(request.songAudio.state).toBe('required');
    expect(request.prompt).toMatch(/No singing, lip-sync/);
  });

  // Review on #11280: a split piece keeps its parent's longer contract, which must refuse Render, not crash the Board.
  it('reports a contract that outlasts its scene instead of throwing', () => {
    const request = shotCardRenderRequest({ project: { phrases: [] }, settings: { backend: 'grok' }, scene: scene({ startSec: 10, endSec: 12, prompt: 'p',
      direction: { actionContract: { version: 1, purpose: 'x', actions: [{ startSec: 0, endSec: 3, subject: 'A', description: 'walks' }] } } }) });
    expect(request.prompt).toBe('p');
    expect(shotCardRequestProblem(request)).toMatch(/must fit inside its 2.000s scene/);
  });

  it('requires the song for a performance shot and flags a prompt over the fal model limit', () => {
    expect(shotCardRenderRequest({ scene: scene(), performance: true, settings: { backend: 'local' }, models }).songAudio.state).toBe('required');
    const long = shotCardRenderRequest({ scene: scene({ prompt: 'x'.repeat(2100) }), settings: { backend: 'fal' } });
    expect(long.maxChars).toBe(2000);
    expect(shotCardRequestProblem(long)).toMatch(/2,100 characters; this model takes 2,000/);
  });
});

// The 80s drummer shot: a music-driven take hears the song slice as a reference its prompt names.
describe('music-driven shot on a reference model', () => {
  const drummer = scene({ shotMode: 'performance', performanceStyle: 'music', prompt: 'The drummer hits the snare' });
  it.each([
    [{}, 'Audio 1 is the song playing under this shot: time the movement to its beat.'],
    [{ falMusicModelId: 'bytedance/seedance-2.5/reference-to-video' },
      '@Image1 is the opening frame. @Audio1 is the song playing under this shot: time the movement to its beat.'],
  ])('lists the song audio reference as a chip, sent after the typed prompt (%o)', (pin, text) => {
    const request = shotCardRenderRequest({ scene: drummer, performance: true, settings: { backend: 'fal', ...pin } });
    expect(request.songAudio.state).toBe('required');
    expect(request.promptAdditions).toContainEqual({ id: 'audio-reference', label: 'Song audio reference', text });
    expect(request.prompt).toBe(`The drummer hits the snare. ${text}`);
  });

  it('adds nothing for an audio-to-video model that hears the song as its source audio', () => {
    const request = shotCardRenderRequest({ scene: drummer, performance: true, settings: { backend: 'fal', falMusicModelId: 'fal-ai/bytedance/omnihuman/v1.5' } });
    expect(request.promptAdditions.map((item) => item.id)).not.toContain('audio-reference');
  });

  it('composes no provider text: references, prompt expansion and frame guides come from the server preview', () => {
    const project = { visualSpec: { references: [{ id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider' }] } };
    const selected = scene({ clipReferenceIds: ['rider'], endImageId: 'end.png' });
    for (const settings of [{ backend: 'fal', falModelId: 'minimax/h3-max/reference-to-video' }, { backend: 'runway', runwayModelId: 'seedance2_5' }, { backend: 'gemini' }]) {
      const request = shotCardRenderRequest({ project, scene: selected, settings, endFramePlan: { used: true } });
      expect(request.prompt).toBe('She shakes her head');
      expect(request.promptAdditions.map((addition) => addition.id)).not.toEqual(expect.arrayContaining(['clip-references']));
      expect(request.promptAdditions.map((addition) => addition.id)).not.toContain('prompt-expansion');
      expect(request.promptAdditions.map((addition) => addition.id)).not.toContain('gemini-frame-guide');
    }
  });
});

describe('shotCardRequestProblem', () => {
  it('blocks Render on the server-sent length when provider additions push past the cap', () => {
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'fal' } });
    expect(shotCardRequestProblem(request)).toBeNull();
    expect(shotCardRequestProblem(request, 2100)).toBe('The prompt is 2,100 characters; this model takes 2,000');
  });
});

describe('clip request prompt cap', () => {
  it('counts a Higgsfield shot against its model cap, and shows nothing for Google', () => {
    const request = shotCardRenderRequest({ scene: scene({ prompt: 'x'.repeat(2600) }), settings: { backend: 'higgsfield', higgsfieldModelId: 'kling-video/v3.0/pro' } });
    expect(request.maxChars).toBe(2500);
    render(<Inputs id="card" request={request} onChange={vi.fn()} />);
    expect(screen.getByText(/2,600/)).toBeTruthy();
    expect(shotCardRenderRequest({ scene: scene(), settings: { backend: 'google' } }).maxChars).toBeNull();
  });
});

describe('clip request', () => {
  it('shows the exact prompt and reports a toggle', () => {
    const onChange = vi.fn();
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'local', modelId: 'ltx25_example' }, models });
    render(<Inputs id="card" request={request} onChange={onChange} />);
    expect(screen.getByText('She shakes her head')).toBeTruthy();
    expect(screen.getByLabelText('Still').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Song audio'));
    expect(onChange).toHaveBeenCalledWith({ songAudio: true });
  });

  // Catches a rejected clip's note that the card neither lists nor lets the director leave out of one render (#24578).
  it('lists the last clip take\'s note as a chip and switches it off for one render', () => {
    const noted = scene({ takes: [{ takeId: 't1', kind: 'video', assetId: 'old.mp4', note: 'slower push', createdAt: '2026-01-01T00:00:00Z' }] });
    const settings = { backend: 'local', modelId: 'wan_example' };
    const on = shotCardRenderRequest({ scene: noted, settings, models });
    expect(on.takeNote).toEqual({ state: 'on', note: null });
    expect(on.prompt).toContain('Change from the previous take: slower push');
    expect(on.promptAdditions).toContainEqual({ id: 'take-note', label: 'Note on the last take', text: 'Change from the previous take: slower push' });
    const off = shotCardRenderRequest({ scene: noted, settings, models, inputs: { takeNote: false } });
    expect(off.takeNote.state).toBe('off');
    expect(off.prompt).not.toContain('slower push');
    expect(shotCardRenderRequest({ scene: scene(), settings, models }).takeNote).toBeNull();

    const onChange = vi.fn();
    render(<Inputs id="card" request={on} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('Note on the last take'));
    expect(onChange).toHaveBeenCalledWith({ takeNote: false });
  });

  // Catches a "People in frame" chip the director cannot switch off for one render (#24712).
  it('lists the cast lock on a shot with no typed prompt and switches it off for one render', () => {
    const empty = scene({ prompt: '' });
    const settings = { backend: 'local', modelId: 'wan_example' };
    const on = shotCardRenderRequest({ scene: empty, settings, models });
    expect(on.castLock).toEqual({ state: 'on', note: null });
    expect(shotCardRenderRequest({ scene: empty, settings, models, inputs: { castLock: false } }).castLock.state).toBe('off');
    // A shot-sheet-driven shot has no typed prompt, so the server keeps the chip and the preview drops the addition with it.
    const sheet = scene({ prompt: '', shotSheet: { promptFromSheet: true, view: 'Wide', action: 'She leaps' } });
    const project = { id: 'p1', scenes: [sheet] };
    const driven = shotCardRenderRequest({ project, scene: sheet, settings });
    expect(driven.castLock).toEqual({ state: 'on', note: null });
    {
      expect(driven.promptAdditions.map((a) => a.id)).toContain('cast-lock');
      const off = shotCardRenderRequest({ project, scene: sheet, settings, inputs: { castLock: false } });
      expect(off.promptAdditions.map((a) => a.id)).not.toContain('cast-lock');
    }
    // A typed prompt is sent as written, so the server adds nothing and the chip is not offered.
    expect(shotCardRenderRequest({ scene: scene(), settings, models }).castLock).toBeNull();

    const onChange = vi.fn();
    render(<Inputs id="card" request={on} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('People in frame'));
    expect(onChange).toHaveBeenCalledWith({ castLock: false });
  });

  it('shows the server preview of Grok cast instructions beside the shot prompt', async () => {
    previewVideoPrompt.mockResolvedValueOnce({
      backend: 'grok',
      sentPrompt: 'Animate the still. <IMAGE_1> shows how Person looks. A person waves.',
      promptAdditions: [{ id: 'agent-instructions', label: 'Grok video tool instructions', text: 'Use the cast reference.' }],
    });
    const request = shotCardRenderRequest({ scene: scene({ prompt: 'A person waves' }), settings: { backend: 'grok' } });
    const previewBody = { backend: 'grok', prompt: request.authored, sourceImageFile: 'still.png',
      musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true } };
    render(<Inputs id="card" request={request} onChange={vi.fn()} previewBody={previewBody} />);
    expect(await screen.findByRole('button', { name: '+ Grok video tool instructions' })).toBeTruthy();
    expect(previewVideoPrompt).toHaveBeenCalledWith(previewBody, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText(/<IMAGE_1> shows how Person looks/)).toBeTruthy();
  });

  // #24586: a fal shot's additions and clip references come from the server's sent prompt, not the client.
  it('lists the clip references and the provider addition the server sends for a fal shot', async () => {
    previewVideoPrompt.mockResolvedValueOnce({
      backend: 'fal',
      sentPrompt: 'She shakes her head\nUse @Image1 as the opening view. @Image2 is the reference for Rider.',
      promptAdditions: [{ id: 'clip-references', label: 'Clip references', text: 'Use @Image1 as the opening view. @Image2 is the reference for Rider.' }],
      referenceImages: [{ filename: 'rider.png', source: 'Rider', status: 'included' }],
    });
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'fal', falModelId: 'bytedance/seedance-2.5/reference-to-video' } });
    expect(request.promptAdditions.map((addition) => addition.id)).not.toContain('clip-references');
    const previewBody = { backend: 'fal', prompt: request.authored, sourceImageFile: 'still.png',
      musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true } };
    render(<Inputs id="card" request={request} onChange={vi.fn()} previewBody={previewBody} />);
    expect(await screen.findByRole('button', { name: '+ Clip references' })).toBeTruthy();
    expect(screen.getByText('rider.png')).toBeTruthy();
    expect(screen.getByText('Rider')).toBeTruthy();
  });

  it('counts the cap against the prompt the server sends, provider additions included', async () => {
    previewVideoPrompt.mockResolvedValueOnce({ backend: 'fal', sentPrompt: 'x'.repeat(2100), promptAdditions: [] });
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'fal' } });
    render(<Inputs id="card" request={request} onChange={vi.fn()} previewBody={{ backend: 'fal', prompt: 'p' }} />);
    expect(await screen.findByText(/2,100 of 2,000 characters/)).toBeTruthy();
  });

  it('shows the typed prompt alone until the server preview is requested', () => {
    const request = shotCardRenderRequest({ scene: scene(), settings: { backend: 'runway', runwayModelId: 'seedance2_5' } });
    render(<Inputs id="card" request={request} onChange={vi.fn()} />);
    expect(screen.getByText('She shakes her head')).toBeTruthy();
  });

  it('offers Retry preview when the server clip preview fails and re-fetches on click', async () => {
    let resolveRetry;
    previewVideoPrompt
      .mockRejectedValueOnce(new Error('Preview server unavailable'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    const request = shotCardRenderRequest({ scene: scene({ prompt: 'A person waves' }), settings: { backend: 'grok' } });
    const previewBody = { backend: 'grok', prompt: request.authored, sourceImageFile: 'still.png',
      musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true } };
    render(<Inputs id="card" request={request} onChange={vi.fn()} previewBody={previewBody} />);

    expect(await screen.findByText('Preview server unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));

    await waitFor(() => expect(previewVideoPrompt).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Retry preview' })).toBeNull();

    await act(async () => {
      resolveRetry({
        backend: 'grok',
        sentPrompt: 'Animate the still. A person waves.',
        promptAdditions: [{ id: 'agent-instructions', label: 'Grok video tool instructions', text: 'Use the cast reference.' }],
      });
    });
    expect(await screen.findByRole('button', { name: '+ Grok video tool instructions' })).toBeTruthy();
  });

  it('wires Retry preview through useFrameRequest into ShotRequest', async () => {
    let resolveRetry;
    previewImagePrompt
      .mockRejectedValueOnce(new Error('Image preview unavailable'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    function FrameInputs() {
      const request = useFrameRequest({ project: { id: 'mv-1' }, scene: scene({ prompt: 'A person waves' }), slot: 'start' });
      return <ShotRequest request={request} />;
    }
    render(<FrameInputs />);

    expect(await screen.findByText('Image preview unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));

    await waitFor(() => expect(previewImagePrompt).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Retry preview' })).toBeNull();

    await act(async () => {
      resolveRetry({
        sentPrompt: 'A person waves in warm studio light.',
        promptAdditions: [{ id: 'style', label: 'Style addition', text: 'warm studio light' }],
      });
    });
    expect(await screen.findByRole('button', { name: '+ Style addition' })).toBeTruthy();
  });
});
