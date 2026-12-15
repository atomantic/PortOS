import { useState } from 'react';
import { beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
vi.mock('../../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../hooks/useFilmLookPresets.js', () => ({ default: () => ({ presets: [], loaded: true, save: vi.fn(), remove: vi.fn() }) }));
vi.mock('../../../hooks/useVideoFileSrc.js', () => ({ useVideoFileSrc: vi.fn(() => ({})) }));
vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({ ...(await importOriginal()), getMusicVideoMediaPool: vi.fn(async () => ({ items: [] })) }));
vi.mock('../../../services/apiImageVideo.js', async (importOriginal) => ({
  ...(await importOriginal()), getVideoHistoryItem: vi.fn(async () => null), getUpscalePlan: vi.fn(async () => ({})), upscaleVideo: vi.fn(), getVideoErasePlan: vi.fn(async () => ({ plan: { method: 'fal-void', falModelId: 'fal-ai/void-video-inpainting', source: { width: 1264, height: 720, fps: 24, frameCount: 145, durationSec: 6.04 }, segment: { startSec: 0, endSec: 6.04, durationSec: 6.04, startFrame: 0, frameCount: 145, totalFrames: 145, isPartial: false }, estimatedCostUsd: 0.15, ready: true, blocker: null } })), eraseVideo: vi.fn(), previewImagePrompt: vi.fn(async (body) => ({ sentPrompt: body.prompt, promptAdditions: [] })), previewVideoPrompt: vi.fn(async () => ({ backend: 'grok', sentPrompt: 'Cast reference preview', promptAdditions: [] })),
}));
vi.mock('../../../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), cancelMediaJob: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({ ...(await importOriginal()), listTracks: vi.fn(async () => []) }));
import SceneCard from './SceneCard.jsx';
import { GROK_VIDEO_DURATIONS } from '../../../lib/grokVideoClip.js';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { getUpscalePlan, getVideoHistoryItem, previewVideoPrompt, upscaleVideo } from '../../../services/apiImageVideo.js';
import { cancelMediaJob } from '../../../services/apiMediaJobs.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';
beforeAll(warmSceneCard, 30000);

const GROK_MAX = GROK_VIDEO_DURATIONS.at(-1);
// The editor shows the still or the clip, one at a time.
const show = (name) => fireEvent.click(within(screen.getByRole('tablist', { name: 'Show' })).getByRole('tab', { name }));
// getByLabelText also matches the hidden tab, so a clip "Render on" stays inside its section.
const clipRenderOn = () => within(screen.getByRole('region', { name: 'Render', hidden: true })).getByLabelText('Render on');
// A card opens on the last Render on pick, so each test starts from the project setting.
beforeEach(() => {
  localStorage.clear();
  useVideoFileSrc.mockReturnValue({});
  previewVideoPrompt.mockClear();
});

it('moves focus and selection between the picture tabs and labels the visible panel', () => {
  const scene = { sceneId: 's1', order: 0, prompt: 'Wide shot', startSec: 0, endSec: 3 };
  render(<SceneCard scene={scene} actions={{ onGenerateEndFrame: vi.fn() }} />);
  const tabs = within(screen.getByRole('tablist', { name: 'Show' }));
  const frames = tabs.getByRole('tab', { name: 'Frames', selected: true });
  const clip = tabs.getByRole('tab', { name: 'Clip', selected: false });
  expect(frames).toHaveAttribute('tabindex', '0');
  expect(clip).toHaveAttribute('tabindex', '-1');
  expect(screen.getByRole('tabpanel', { name: 'Frames' })).toHaveAttribute('id', frames.getAttribute('aria-controls'));
  fireEvent.keyDown(frames, { key: 'ArrowRight' });
  expect(clip).toHaveFocus();
  expect(clip).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByRole('tabpanel', { name: 'Frames' })).toBeNull();
  expect(screen.getByRole('tabpanel', { name: 'Clip' })).toHaveAttribute('id', clip.getAttribute('aria-controls'));
});

it.each([
  ['Frames', 'image', 'alternate.png'],
  ['Clip', 'video', 'alternate-clip'],
])('offers Move on an unused take in the %s tab', (tab, kind, assetId) => {
  const onMoveTake = vi.fn();
  const take = { takeId: 'alternate', assetId, kind, status: 'candidate' };
  const scene = { sceneId: 's1', order: 0, startSec: 0, endSec: 4, referenceImageId: 'frame.png', videoHistoryId: 'clip', takes: [take] };
  const project = { id: 'mv-1', scenes: [scene, { sceneId: 's2', order: 1 }] };
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }}
    actions={{ onGenerateEndFrame: vi.fn(), onReviewTake: vi.fn(), onSelectTake: vi.fn(), onMoveTake, onEditLocal: vi.fn(), onSave: vi.fn() }} />);
  show(tab);
  fireEvent.click(screen.getByRole('button', { name: 'Move', exact: true }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Move take to shot' }), { target: { value: 's2' } });
  expect(onMoveTake).toHaveBeenCalledWith(scene, expect.objectContaining({ takeId: 'alternate', kind }), 's2');
});

it('holds Render while clip references are saving or failed and releases it after a retry', async () => {
  let settle;
  const onSave = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
  const project = { id: 'mv-1', visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
    { id: 'bike', imageId: 'bike.png', role: 'prop', label: 'Bike' },
  ] } };
  function Harness() {
    const [scene, setScene] = useState({ sceneId: 's1', prompt: 'Rider turns', startSec: 0, endSec: 4, referenceImageId: 'frame.png', takes: [] });
    return <SceneCard scene={scene} project={project} position={{ index: 0 }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
  }
  render(<Harness />);
  show('Clip');
  const clip = screen.getByRole('group', { name: 'Clip references' });
  fireEvent.click(within(clip).getByRole('button', { name: 'Add' }));
  fireEvent.click(screen.getByRole('button', { name: 'Bike' }));
  const generate = screen.getByRole('button', { name: 'Render' });
  expect(generate.disabled).toBe(true);
  settle(false);
  await waitFor(() => expect(within(clip).getByRole('button', { name: 'Retry saving clip references' })).toBeTruthy());
  expect(generate.disabled).toBe(true);
  fireEvent.click(within(clip).getByRole('button', { name: 'Retry saving clip references' }));
  settle(true);
  await waitFor(() => expect(generate.disabled).toBe(false));
  expect(onSave).toHaveBeenLastCalledWith('s1', { clipReferenceIds: ['rider', 'bike'] });
});

// Uniquely catches a failed cast-guide read letting a paid clip render go out without the member's guides.
it('holds a clip render after a failed cast-guide read and offers Retry', () => {
  const project = { id: 'mv-1', concept: { subjects: [{ id: 'kit', kind: 'character', name: 'Kit', ingredientId: 'cat-chr-kit' }] }, visualSpec: { references: [] } };
  const scene = { sceneId: 's1', prompt: 'Kit turns', startSec: 0, endSec: 4, referenceImageId: 'frame.png', takes: [], characterVariant: { ingredientId: 'cat-chr-kit' } };
  const onReload = vi.fn();
  const card = (castMedia) => <SceneCard scene={scene} project={project} media={{ castMedia: castMedia, lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }} actions={{ onReloadCastMedia: onReload, onEditLocal: vi.fn(), onSave: vi.fn() }} position={{ index: 0 }}/>;
  const { rerender } = render(card({ 'cat-chr-kit': null }));
  show('Clip');
  expect(screen.getByRole('button', { name: 'Render' }).disabled).toBe(true);
  fireEvent.click(screen.getAllByRole('button', { name: 'Retry' }).at(-1));
  expect(onReload).toHaveBeenCalledTimes(1);
  rerender(card({ 'cat-chr-kit': [] }));
  expect(screen.getByRole('button', { name: 'Render' }).disabled).toBe(false);
  expect(screen.queryByText(/Cast guides could not be loaded/)).toBeNull();
});

it('also waits for clip-reference edits before starting a storyboard-to-clip render', async () => {
  let settle;
  const onSave = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
  const project = { id: 'mv-1', visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
    { id: 'bike', imageId: 'bike.png', role: 'prop', label: 'Bike' },
  ] } };
  function Harness() {
    const [scene, setScene] = useState({ sceneId: 's1', panelId: 'panel-1', panelArt: 'panel.png', prompt: 'Rider turns', startSec: 0, endSec: 4, takes: [] });
    return <SceneCard scene={scene} project={project} position={{ index: 0 }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave, onGenerateFrame: vi.fn() }}/>;
  }
  render(<Harness />);
  const clip = screen.getByRole('group', { name: 'Clip references' });
  fireEvent.click(within(clip).getByRole('button', { name: 'Add' }));
  fireEvent.click(screen.getByRole('button', { name: 'Bike' }));
  const generate = screen.getByRole('button', { name: 'Clip from storyboard' });
  expect(generate.disabled).toBe(true);
  settle(true);
  await waitFor(() => expect(generate.disabled).toBe(false));
});

it('previews the Grok shot with the duration and frame the card will submit', async () => {
  const scene = { sceneId: 's1', startSec: 0, endSec: 8, prompt: 'A person waves', referenceImageId: 'still.png', takes: [] };
  render(<SceneCard scene={scene} project={{ id: 'mv-1', scenes: [scene] }} position={{ index: 0 }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok', grokDuration: 6 } }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>);
  await waitFor(() => expect(previewVideoPrompt).toHaveBeenCalledWith(expect.objectContaining({
    backend: 'grok', prompt: 'A person waves', sourceImageFile: 'still.png', grokDuration: 10,
    musicVideo: { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true, songAudio: false },
  }), { silent: true }));
});

it('holds the video prompt preview until the clip view shows (#16314)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
  const bare = { sceneId: 's1', startSec: 0, endSec: 8, prompt: 'A person waves', takes: [] };
  const props = { project: { id: 'mv-1', scenes: [bare] }, position: { index: 0 }, media: { lipSyncBackend: 'grok', falVideoSettings: { backend: 'grok', grokDuration: 6 } }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };
  const { rerender } = render(<SceneCard scene={bare} {...props} />);
  // The shot opens on its frames; a still arriving there builds the Grok preview request but the clip panel is hidden.
  rerender(<SceneCard scene={{ ...bare, referenceImageId: 'still.png' }} {...props} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  expect(previewVideoPrompt).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: /^(Picture|Clip)$/ }));
  await act(async () => { await vi.advanceTimersByTimeAsync(700); });
  expect(previewVideoPrompt).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

describe('code shot (#10297)', () => {
  it('offers no frame or clip generation for a code shot in a layered composition', () => {
    const scene = { sceneId: 's1', visualLayer: 'code', startSec: 0, endSec: 5, takes: [] };
    const { rerender } = render(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
    expect(screen.getByTestId('code-shot-note').textContent).toMatch(/needs no frame or clip/);
    // A composed render has no code to run, so it says the shot will be black there.
    expect(screen.getByTestId('code-shot-note').textContent).toMatch(/composed render shows it as a black frame/);
    expect(screen.queryByRole('button', { name: 'Generate frame' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Render' })).toBeNull();
    rerender(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true, documentComposition: true }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
    expect(screen.getByTestId('code-shot-note').textContent).not.toMatch(/black frame/);
    // A plain render plays footage, so the generation controls come back.
    rerender(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: false }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
    expect(screen.queryByTestId('code-shot-note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Generate frame' })).toBeTruthy();
  });
});

describe('performance speaker save boundary', () => {
  it('keeps paid generation disabled until the speaker edit is saved, including a failed save', async () => {
    let settle;
    const onSave = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', shotMode: 'performance', startSec: 0, endSec: 5, referenceImageId: 'frame.png', takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} media={{ lipSyncBackend: "fal" }} composition={{ songDurationSec: 30 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    const input = screen.getByLabelText('Speaker / singer');
    const generate = screen.getByRole('button', { name: /^Render final/ });
    expect(generate.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'Example Singer' } });
    expect(generate.disabled).toBe(true);
    fireEvent.blur(input);
    expect(onSave).toHaveBeenCalledWith('s1', { performanceSpeaker: 'Example Singer' });
    expect(generate.disabled).toBe(true);
    settle(false);
    await waitFor(() => expect(generate.disabled).toBe(true));
    fireEvent.blur(input);
    settle(true);
    await waitFor(() => expect(generate.disabled).toBe(false));
  });
});

describe('music-driven performance', () => {
  it('switches a shot between cutaway, lip-sync and music-driven, and plans the music-driven take on the default music-driven model', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', shotMode: 'cutaway', startSec: 10, endSec: 13.5, referenceImageId: 'frame.png', takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} media={{ lipSyncBackend: "fal", falVideoSettings: {} }} composition={{ songDurationSec: 60 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    // The header reads the shot's precise run time, then where it sits in the song.
    expect(screen.getByText(/^3\.50s · 0:10\.00–0:13\.50/)).toBeTruthy();
    const shot = screen.getByLabelText('Shot');
    fireEvent.change(shot, { target: { value: 'music' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { shotMode: 'performance', performanceStyle: 'music' });
    expect(shot.value).toBe('music');
    // H3 Max reference by default: the song window pads to exactly its 5s shortest billed clip.
    expect(screen.getByTestId('performance-plan').textContent).toMatch(/^Music-driven via fal\.ai MiniMax H3 Max \(reference\) \(minimax\/h3-max\/reference-to-video\) · song 0:09–0:14 · shot starts 0\.75s into the take · est\. \$0\.40 \(5s at 768P\)/);
    fireEvent.change(shot, { target: { value: 'performance' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { shotMode: 'performance', performanceStyle: null });
    expect(screen.getByTestId('performance-plan').textContent).toMatch(/^Lip-sync via/);
    fireEvent.change(shot, { target: { value: 'cutaway' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { shotMode: 'cutaway' });
  });
});

describe('failed video retry behind the speaker save gate (#11040)', () => {
  function Harness({ onSave, onGenerateVideo, onGenerateFrame = vi.fn(), lastFailure }) {
    const [scene, setScene] = useState({ sceneId: 's1', shotMode: 'performance', startSec: 0, endSec: 5, referenceImageId: 'frame.png', takes: [], lastFailure });
    return <SceneCard scene={scene} position={{ index: 0 }} media={{ lipSyncBackend: "fal" }} composition={{ songDurationSec: 30 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave, onGenerateVideo: onGenerateVideo, onGenerateFrame: onGenerateFrame }}/>;
  }
  const videoFailure = { lane: 'video', error: 'Example failure', at: '2026-10-05T00:00:00.000Z' };

  it('refuses the video Retry while the speaker edit is dirty, saving, or failed to save, then recovers', async () => {
    let settle;
    const onSave = vi.fn(() => new Promise((resolve) => { settle = resolve; }));
    const onGenerateVideo = vi.fn();
    render(<Harness onSave={onSave} onGenerateVideo={onGenerateVideo} lastFailure={videoFailure} />);
    const input = screen.getByLabelText('Speaker / singer');
    const retry = screen.getByRole('button', { name: 'Retry' });
    const generate = screen.getByRole('button', { name: /^Render final/ });
    expect(retry.disabled).toBe(false);
    fireEvent.change(input, { target: { value: 'Example Singer' } });
    expect([generate.disabled, retry.disabled]).toEqual([true, true]);
    fireEvent.click(retry);
    fireEvent.blur(input);
    expect([generate.disabled, retry.disabled]).toEqual([true, true]);
    fireEvent.click(retry);
    settle(false);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect([generate.disabled, retry.disabled]).toEqual([true, true]);
    fireEvent.click(retry);
    expect(retry.title).toBe(generate.title);
    expect(onGenerateVideo).not.toHaveBeenCalled();
    fireEvent.blur(input);
    settle(true);
    await waitFor(() => expect(retry.disabled).toBe(false));
    fireEvent.click(retry);
    expect(onGenerateVideo).toHaveBeenCalledTimes(1);
  });

  it('leaves the frame Retry available while the speaker edit is unsaved', () => {
    const onGenerateFrame = vi.fn();
    const onGenerateVideo = vi.fn();
    render(<Harness onSave={vi.fn()} onGenerateVideo={onGenerateVideo} onGenerateFrame={onGenerateFrame}
      lastFailure={{ ...videoFailure, lane: 'image' }} />);
    fireEvent.change(screen.getByLabelText('Speaker / singer'), { target: { value: 'Example Singer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateFrame).toHaveBeenCalledTimes(1);
    expect(onGenerateVideo).not.toHaveBeenCalled();
  });
});

describe('persisted render failure chip (#10154)', () => {
  const failedScene = (lane) => ({ sceneId: 's1', startSec: 0, endSec: 5, referenceImageId: 'frame.png', takes: [],
    lastFailure: { lane, error: 'CUDA out of memory', at: '2026-10-05T00:00:00.000Z' } });

  it('shows "Frame failed: <reason>" with a Retry that re-runs the failed lane, and hides while retrying', () => {
    const onGenerateFrame = vi.fn();
    const onGenerateVideo = vi.fn();
    const props = { position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateFrame: onGenerateFrame, onGenerateVideo: onGenerateVideo } };
    const { rerender } = render(<SceneCard scene={failedScene('image')} {...props} />);
    const alert = screen.getByText(/Frame failed: CUDA out of memory/).closest('[role=alert]');
    expect(alert).toBeVisible();
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onGenerateFrame).toHaveBeenCalledWith(expect.objectContaining({ sceneId: 's1' }));
    expect(onGenerateVideo).not.toHaveBeenCalled();

    rerender(<SceneCard scene={failedScene('image')} media={{ generatingFrame: true }} {...props}/>);
    expect(screen.queryByText(/Frame failed/)).toBeNull();

    rerender(<SceneCard scene={failedScene('video')} {...props} />);
    expect(screen.getByText(/Video failed: CUDA out of memory/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateVideo).toHaveBeenCalledTimes(1);
  });
});

describe('planned camera move (#10589)', () => {
  function Harness({ initial, onSave, documentComposition = false }) {
    const [scene, setScene] = useState(initial);
    return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true, documentComposition: documentComposition }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
  }

  it('picks a catalog move, its speed and beat, and clears it', () => {
    const onSave = vi.fn();
    render(<Harness initial={{ sceneId: 's1', visualLayer: 'still', startSec: 0, endSec: 5, takes: [] }} onSave={onSave} documentComposition />);
    const select = screen.getByLabelText('Camera');
    expect(select.value).toBe('');
    expect(screen.getByLabelText('Move').disabled).toBe(false);
    fireEvent.change(select, { target: { value: 'whip-pan' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { camera: { move: 'whip-pan' } });
    expect(screen.getByLabelText('Move').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Speed'), { target: { value: 'fast' } });
    fireEvent.click(screen.getByLabelText('On beat'));
    expect(onSave).toHaveBeenLastCalledWith('s1', { camera: { move: 'whip-pan', speed: 'fast', onBeat: true } });
    fireEvent.change(select, { target: { value: '' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { camera: null });
  });

  // Uniquely catches a composed render's still Move locked behind a planned camera it no longer follows.
  it('keeps a composed still\'s Move in the director\'s hands with a camera planned', () => {
    render(<Harness initial={{ sceneId: 's1', visualLayer: 'still', stillMove: 'hold', startSec: 0, endSec: 5, takes: [], camera: { move: 'handheld' } }} onSave={vi.fn()} />);
    expect(screen.getByLabelText('Move').disabled).toBe(false);
    expect(screen.getByLabelText('Move').value).toBe('hold');
  });

  it('puts a footage shot\'s camera beside its clip prompt and shows the text it adds', () => {
    render(<Harness initial={{ sceneId: 's1', visualLayer: 'footage', prompt: 'a hand turns the dial', startSec: 0, endSec: 5, takes: [] }} onSave={vi.fn()} />);
    // With no still yet the editor opens on the Still; the camera sits with the clip prompt.
    expect(screen.getByRole('tab', { name: 'Still' }).getAttribute('aria-selected')).toBe('true');
    show('Clip');
    const camera = screen.getByLabelText('Camera');
    expect(screen.queryByTestId('camera-adds')).toBeNull();
    fireEvent.change(camera, { target: { value: 'slow-dolly-in' } });
    const adds = screen.getByTestId('camera-adds').textContent.replace(/^Adds to the prompt: /, '');
    expect(adds.length).toBeGreaterThan(0);
    // The same text is what Sent to the model lists as its Camera move addition.
    fireEvent.click(within(screen.getByTestId('render-inputs')).getByRole('button', { name: '+ Camera move' }));
    expect(screen.getByTestId('render-inputs').textContent).toContain(adds);
  });

  // Catches the frame and clip prompts merging into one box again, or the clip prompt leaving the Clip tab.
  it('keeps a footage shot\'s frame prompt under its frame and its clip prompt on the Clip tab', () => {
    const onSave = vi.fn();
    render(<Harness initial={{ sceneId: 's1', visualLayer: 'footage', framePrompt: 'Porch at dusk', prompt: 'She waves', startSec: 0, endSec: 5, takes: [] }} onSave={onSave} />);
    const frame = screen.getByRole('textbox', { name: 'Frame prompt' });
    expect(frame.value).toBe('Porch at dusk');
    expect(frame.closest('[hidden]')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Clip prompt', hidden: true }).closest('[hidden]')).not.toBeNull();
    show('Clip');
    const clip = screen.getByRole('textbox', { name: 'Clip prompt' });
    expect(clip.value).toBe('She waves');
    fireEvent.change(clip, { target: { value: 'She waves back' } });
    fireEvent.blur(clip);
    expect(onSave).toHaveBeenLastCalledWith('s1', { prompt: 'She waves back' });
  });

  it('asks why a static camera holds, and offers no camera on a title card', () => {
    const onSave = vi.fn();
    const { unmount } = render(<Harness initial={{ sceneId: 's1', startSec: 0, endSec: 5, takes: [], camera: { move: 'slow-dolly-in' } }} onSave={onSave} />);
    expect(screen.queryByLabelText('Why it holds')).toBeNull();
    fireEvent.change(screen.getByLabelText('Camera'), { target: { value: 'locked-off' } });
    const reason = screen.getByLabelText('Why it holds');
    fireEvent.change(reason, { target: { value: ' the dancer fills the frame ' } });
    fireEvent.blur(reason);
    expect(onSave).toHaveBeenLastCalledWith('s1', { camera: { move: 'locked-off', reason: 'the dancer fills the frame' } });
    unmount();
    render(<SceneCard scene={{ sceneId: 's2', visualLayer: 'card', startSec: 0, endSec: 5, takes: [] }} position={{ index: 0 }} composition={{ layered: true }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
    expect(screen.queryByLabelText('Camera')).toBeNull();
  });
});

describe('lyric type per shot (#10583)', () => {
  it('lets a shot pick where its lyrics sit, their style and size whenever the render draws lyrics', () => {
    const onSave = vi.fn();
    const scene = { sceneId: 's1', startSec: 0, endSec: 5, takes: [], textZone: 'upper-right' };
    const composed = { composition: { mode: 'composed', textCues: [] }, lyricCues: [{ text: 'a sung line', startSec: 1, endSec: 3 }] };
    const { rerender } = render(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} project={{ composition: { mode: 'composed', textCues: [] } }} actions={{ onEditLocal: () => {}, onSave: onSave }}/>);
    // A composed render with no timed lyrics draws none, so there is nothing to place.
    expect(screen.queryByLabelText('Lyrics')).toBeNull();
    rerender(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} project={composed} actions={{ onEditLocal: () => {}, onSave: onSave }}/>);
    expect(screen.getByLabelText('Lyrics').value).toBe('upper-right');
    for (const [label, value] of [['Bottom', 'lower'], ['Bottom right', 'lower-right'], ['Top left', 'upper-left']]) {
      expect(screen.getByRole('option', { name: label }).value).toBe(value);
      fireEvent.change(screen.getByLabelText('Lyrics'), { target: { value } });
    }
    fireEvent.change(screen.getByLabelText('Lyric style'), { target: { value: 'stamp' } });
    fireEvent.change(screen.getByLabelText('Lyric size'), { target: { value: 'small' } });
    fireEvent.change(screen.getByLabelText('Lyrics'), { target: { value: '' } });
    expect(onSave.mock.calls).toEqual([['s1', { textZone: 'lower' }], ['s1', { textZone: 'lower-right' }], ['s1', { textZone: 'upper-left' }],
      ['s1', { lyricRole: 'stamp' }], ['s1', { lyricSize: 'small' }], ['s1', { textZone: null }]]);
    // A composition document always draws the lyric type.
    rerender(<SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true, documentComposition: true }} actions={{ onEditLocal: () => {}, onSave: onSave }}/>);
    expect(screen.getByLabelText('Lyrics')).toBeTruthy();
  });
});

describe('move buttons (#10785)', () => {
  const scene = { sceneId: 's1', startSec: 0, endSec: 5, takes: [] };
  it('disables Move earlier/later on a document composition and explains why', () => {
    const onMove = vi.fn();
    const props = { scene, position: { index: 1, isLast: false }, actions: { onMove: onMove, onEditLocal: () => {}, onSave: () => {} } };
    const { rerender } = render(<SceneCard {...props} />);
    expect(screen.getByRole('button', { name: /Move earlier/ }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Move later/ }));
    expect(onMove).toHaveBeenCalledWith(1, 1);
    // A Board-sourced document project still reorders; only a manifest-owned one is locked.
    rerender(<SceneCard {...props} composition={{ ...props.composition, documentComposition: true }}/>);
    expect(screen.getByRole('button', { name: /Move earlier/ }).disabled).toBe(false);
    expect(screen.queryByText(/comes from the composition document/)).toBeNull();
    rerender(<SceneCard {...props} composition={{ ...props.composition, documentComposition: true, manifestOwnsShots: true }}/>);
    expect(screen.getByRole('button', { name: /Move earlier/ }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /Move later/ }).disabled).toBe(true);
    expect(screen.getByText(/comes from the composition document/)).toBeTruthy();
  });

  it('deletes the shot only after the confirm', () => {
    const onDelete = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onDelete: onDelete, onEditLocal: () => {}, onSave: () => {} }}/>);
    fireEvent.click(screen.getByRole('button', { name: /Delete shot/ }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Delete shot/ }));
    expect(onDelete).toHaveBeenCalledWith('s1');
  });
});

describe('Merge with next (#10810)', () => {
  const scene = { sceneId: 's1', startSec: 0, endSec: 4, takes: [] };
  const props = { position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };

  it('merges into the next scene, disables past the backend limit, and hides when last or when the manifest owns the shots', () => {
    const onMergeNext = vi.fn();
    const { rerender } = render(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergeNext: onMergeNext }} position={{ ...props.position, nextEndSec: 8 }} media={{ ...props.media, lipSyncBackend: "grok" }}/>);
    fireEvent.click(screen.getByRole('button', { name: /Merge with next/ }));
    expect(onMergeNext).toHaveBeenCalledWith('s1', 'grok');
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergeNext: onMergeNext }} position={{ ...props.position, nextEndSec: 19 }} media={{ ...props.media, lipSyncBackend: "grok" }}/>);
    const tooLong = screen.getByRole('button', { name: /Merge with next/ });
    expect(tooLong).toBeDisabled();
    expect(tooLong.title).toMatch(/would run 19\.00s/);
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergeNext: onMergeNext }} position={{ ...props.position, nextEndSec: 8, isLast: true }}/>);
    expect(screen.queryByRole('button', { name: /Merge with next/ })).toBeNull();
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergeNext: onMergeNext }} position={{ ...props.position, nextEndSec: 8 }} composition={{ ...props.composition, manifestOwnsShots: true }}/>);
    expect(screen.queryByRole('button', { name: /Merge with next/ })).toBeNull();
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergeNext: onMergeNext }} position={{ ...props.position, nextEndSec: 8 }} composition={{ ...props.composition, documentComposition: true }}/>);
    expect(screen.getByRole('button', { name: /Merge with next/ })).toBeTruthy();
  });

  // Uniquely catches split and merge going back inside the Clip tab, where a photo has neither.
  it('offers split and merge on a photo, whichever tab is showing', () => {
    render(<SceneCard scene={{ ...scene, visualLayer: 'still' }} {...props} composition={{ ...props.composition, layered: true }} actions={{ ...props.actions, onSplit: vi.fn(), onMergeNext: vi.fn(), onMergePrevious: vi.fn() }} position={{ ...props.position, index: 1, prevStartSec: 0, nextEndSec: 8 }}/>);
    const group = screen.getByTestId('shot-group-timing');
    for (const name of [/Split shot/, /Merge over previous/, /Merge with next/]) expect(within(group).getByRole('button', { name })).toBeEnabled();
  });

  // Uniquely catches the slider offering cuts that leave less than the server's minimum piece at fractional boundaries.
  it('keeps both split slider endpoints inside a fractionally timed shot', () => {
    const onSplit = vi.fn();
    render(<SceneCard scene={{ ...scene, startSec: 0.04, endSec: 0.96 }} {...props} actions={{ ...props.actions, onSplit: onSplit }}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Split shot' }));
    let slider = screen.getByRole('slider', { name: 'Split at' });
    expect(slider.min).toBe('0.2');
    expect(slider.max).toBe('0.8');
    fireEvent.change(slider, { target: { value: slider.min } });
    fireEvent.click(screen.getByRole('button', { name: 'Split here' }));
    expect(onSplit).toHaveBeenLastCalledWith('s1', null, 0.2);
    fireEvent.click(screen.getByRole('button', { name: 'Split shot' }));
    slider = screen.getByRole('slider', { name: 'Split at' });
    fireEvent.change(slider, { target: { value: slider.max } });
    fireEvent.click(screen.getByRole('button', { name: 'Split here' }));
    expect(onSplit).toHaveBeenLastCalledWith('s1', null, 0.8);
  });

  // Uniquely catches a typed duration saving the end alone, leaving the next shot behind.
  it('moves the cut after the shot when its duration or end is edited', async () => {
    const onMoveEnd = vi.fn(() => Promise.resolve());
    const onMoveStart = vi.fn(() => Promise.resolve());
    render(<SceneCard scene={{ ...scene, startSec: 1, endSec: 3 }} {...props} actions={{ ...props.actions, onMoveEnd: onMoveEnd, onMoveStart: onMoveStart }} position={{ ...props.position, nextEndSec: 6 }}/>);
    const duration = screen.getByLabelText('Duration');
    expect(duration.value).toBe('2');
    expect(screen.getByTestId('shot-duration-note').textContent).toMatch(/48 fr · .* the next shot starts here/);
    fireEvent.change(duration, { target: { value: '3.5' } });
    fireEvent.blur(duration);
    expect(onMoveEnd).toHaveBeenLastCalledWith('s1', 4.5);
    await waitFor(() => expect(screen.getByLabelText('Duration')).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'One frame shorter' }));
    expect(onMoveEnd).toHaveBeenLastCalledWith('s1', 2.958);
    await waitFor(() => expect(screen.getByLabelText('Duration')).toBeEnabled());
    const end = screen.getByLabelText(/^End/);
    fireEvent.change(end, { target: { value: '5' } });
    fireEvent.blur(end);
    expect(onMoveEnd).toHaveBeenLastCalledWith('s1', 5);
    await waitFor(() => expect(screen.getByLabelText(/^End/).value).toBe('3'));
    const start = screen.getByLabelText(/^Startfr/);
    fireEvent.change(start, { target: { value: '0.5' } });
    fireEvent.blur(start);
    expect(onMoveStart).toHaveBeenLastCalledWith('s1', 0.5);
    await waitFor(() => expect(screen.getByLabelText(/^Startfr/).value).toBe('1'));
  });
});

// Uniquely catches Merge over previous showing on the first shot, past the backend limit, or calling with the wrong shot.
describe('Merge over previous', () => {
  const scene = { sceneId: 's2', startSec: 4, endSec: 8, takes: [] };
  const props = { position: { index: 1 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };

  it('merges this shot over the previous one, disables past the backend limit, and hides when first or when the manifest owns the shots', () => {
    const onMergePrevious = vi.fn();
    const { rerender } = render(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergePrevious: onMergePrevious }} position={{ ...props.position, prevStartSec: 0 }} media={{ ...props.media, lipSyncBackend: "grok" }}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Merge over previous' }));
    expect(onMergePrevious).toHaveBeenCalledWith('s2', 'grok');
    rerender(<SceneCard scene={{ ...scene, endSec: 19 }} {...props} actions={{ ...props.actions, onMergePrevious: onMergePrevious }} position={{ ...props.position, prevStartSec: 0 }} media={{ ...props.media, lipSyncBackend: "grok" }}/>);
    expect(screen.getByRole('button', { name: 'Merge over previous' })).toBeDisabled();
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergePrevious: onMergePrevious }} position={{ ...props.position, index: 0, prevStartSec: 0 }}/>);
    expect(screen.queryByRole('button', { name: 'Merge over previous' })).toBeNull();
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergePrevious: onMergePrevious }} position={{ ...props.position, prevStartSec: 0 }} composition={{ ...props.composition, manifestOwnsShots: true }}/>);
    expect(screen.queryByRole('button', { name: 'Merge over previous' })).toBeNull();
    rerender(<SceneCard scene={scene} {...props} actions={{ ...props.actions, onMergePrevious: onMergePrevious }} position={{ ...props.position, prevStartSec: 0 }} composition={{ ...props.composition, documentComposition: true }}/>);
    expect(screen.getByRole('button', { name: 'Merge over previous' })).toBeTruthy();
  });
});

describe('scene timing and provider presentation (#11046)', () => {
  const scene = { sceneId: 'timing', startSec: 10, endSec: 12, referenceImageId: 'frame.png', takes: [] };
  const props = { position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };

  it('shows the supported song window, edit offset and saved resolution cost, including a zero offset and unknown song duration', () => {
    const performance = { ...scene, shotMode: 'performance' };
    const { rerender } = render(<SceneCard {...props} scene={performance} media={{ ...props.media, lipSyncBackend: "fal" }} composition={{ ...props.composition, songDurationSec: 30 }}/>);
    const plan = () => screen.getByTestId('performance-plan').textContent;
    expect(plan()).toContain('Lip-sync via fal.ai MiniMax H3 lip-sync (minimax/h3-max/lip-sync/image-to-video)');
    expect(plan()).toContain('song 0:08–0:13');
    expect(plan()).toContain('shot starts 1.52s into the take');
    expect(plan()).toContain('est. $0.81 (5.05s at 1080P)');
    // A tiered lip-sync model offers draft and final, each at its own tier and price (#16136).
    expect(screen.getByTestId('render-draft').textContent).toMatch(/^Render draft480P · \$\d/);
    expect(screen.getByTestId('render-final').textContent).toMatch(/^Render final2K · \$\d/);
    rerender(<SceneCard {...props} scene={{ ...performance, startSec: 0, endSec: 6 }} media={{ ...props.media, lipSyncBackend: "fal", falVideoSettings: { falLipSyncResolution: '768P' } }} composition={{ ...props.composition, songDurationSec: null }}/>);
    expect(plan()).toContain('song 0:00–0:06');
    expect(plan()).not.toContain('shot starts');
    expect(plan()).toContain('est. $0.48 (6s at 768P)');
    expect(screen.getByRole('button', { name: /^Render final/ }).disabled).toBe(false);
    rerender(<SceneCard {...props} scene={{ ...performance, startSec: 0, endSec: 6 }} media={{ ...props.media, lipSyncBackend: "fal" }}/>);
    expect(screen.getByRole('button', { name: /^Render final/ }).disabled).toBe(false);
    rerender(<SceneCard {...props} scene={performance} media={{ ...props.media, lipSyncBackend: "fal" }} composition={{ ...props.composition, songDurationSec: 11 }}/>);
    expect(screen.getByText('The performance shot runs past the end of the song.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Render final/ }).disabled).toBe(true);
  });

  it('blocks unsupported performance generation and keeps the blocker on the generation control', () => {
    render(<SceneCard {...props} scene={{ ...scene, shotMode: 'performance' }} media={{ ...props.media, lipSyncBackend: "grok" }}/>);
    const blocker = screen.getByText(/Grok video is cutaway-only/);
    expect(blocker.closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByTestId('performance-plan')).toBeNull();
    const generate = screen.getByRole('button', { name: 'Render' });
    expect(generate.disabled).toBe(true);
    expect(generate.title).toBe(blocker.textContent);
  });

  it('shows the fal cutaway model and cost, preserves unknown model pricing, and distinguishes layer from render mode', () => {
    const { rerender } = render(<SceneCard {...props} scene={scene} media={{ ...props.media, lipSyncBackend: "fal" }}/>);
    expect(screen.getByTestId('fal-cutaway-plan').textContent).toContain('fal.ai renders a 6s clip on MiniMax Hailuo-02 Standard (image)');
    expect(screen.getByTestId('fal-cutaway-plan').textContent).toContain('est. $0.27 (6s at 768P)');
    rerender(<SceneCard {...props} scene={scene} media={{ ...props.media, lipSyncBackend: "fal", falVideoSettings: { falModelId: 'example/unpriced' } }}/>);
    expect(screen.getByTestId('fal-cutaway-plan').textContent).toContain('fal.ai renders a clip on example/unpriced');
    expect(screen.getByTestId('fal-cutaway-plan').textContent).toContain('cost unknown — billed to your fal.ai account');
    rerender(<SceneCard {...props} scene={{ ...scene, visualLayer: 'still', shotMode: 'performance' }} media={{ ...props.media, lipSyncBackend: "fal" }} composition={{ ...props.composition, layered: true }}/>);
    expect(screen.queryByTestId('fal-cutaway-plan')).toBeNull();
    expect(screen.queryByTestId('performance-plan')).toBeNull();
    rerender(<SceneCard {...props} scene={{ ...scene, visualLayer: 'still', shotMode: 'performance' }} media={{ ...props.media, lipSyncBackend: "fal" }}/>);
    expect(screen.queryByTestId('fal-cutaway-plan')).toBeNull();
    expect(screen.getByRole('button', { name: 'Render' }).disabled).toBe(false);
  });

  it('warns about uncovered Grok time and splits with the original scene/backend arguments only beyond the epsilon', () => {
    const onSplit = vi.fn();
    const { rerender } = render(<SceneCard {...props} scene={{ ...scene, startSec: 0, endSec: 18 }} media={{ ...props.media, lipSyncBackend: "grok" }} actions={{ ...props.actions, onSplit: onSplit }}/>);
    expect(screen.getByText(/Grok renders a 15s clip for this 18.0s cutaway/).textContent).toContain('3.0s uncovered; split the scene rather than loop it');
    fireEvent.click(screen.getByRole('button', { name: 'Split on lyric boundaries' }));
    expect(onSplit).toHaveBeenCalledWith('timing', 'grok');
    rerender(<SceneCard {...props} scene={{ ...scene, startSec: 0, endSec: GROK_MAX + 1e-6 }} media={{ ...props.media, lipSyncBackend: "grok" }} actions={{ ...props.actions, onSplit: onSplit }}/>);
    expect(screen.queryByRole('button', { name: 'Split on lyric boundaries' })).toBeNull();
    rerender(<SceneCard {...props} scene={{ ...scene, startSec: 0, endSec: GROK_MAX + 2e-6 }} media={{ ...props.media, lipSyncBackend: "grok" }} actions={{ ...props.actions, onSplit: onSplit }}/>);
    expect(screen.getByRole('button', { name: 'Split on lyric boundaries' })).toBeTruthy();
    rerender(<SceneCard {...props} scene={{ ...scene, endSec: null }} media={{ ...props.media, lipSyncBackend: "grok" }} actions={{ ...props.actions, onSplit: onSplit }}/>);
    expect(screen.queryByText(/Grok renders/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Split on lyric boundaries' })).toBeNull();
  });

  it('merges at the provider limit including its epsilon, requires the next span for bounded providers, and preserves default-backend arguments', () => {
    const onMergeNext = vi.fn();
    const current = { ...scene, startSec: 0, endSec: 4 };
    const { rerender } = render(<SceneCard {...props} scene={current} media={{ ...props.media, lipSyncBackend: "grok" }} position={{ ...props.position, nextEndSec: GROK_MAX + 1e-6 }} actions={{ ...props.actions, onMergeNext: onMergeNext }}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Merge with next' }));
    expect(onMergeNext).toHaveBeenLastCalledWith('timing', 'grok');
    rerender(<SceneCard {...props} scene={current} media={{ ...props.media, lipSyncBackend: "grok" }} position={{ ...props.position, nextEndSec: GROK_MAX + 2e-6 }} actions={{ ...props.actions, onMergeNext: onMergeNext }}/>);
    expect(screen.getByRole('button', { name: 'Merge with next' })).toBeDisabled();
    rerender(<SceneCard {...props} scene={current} media={{ ...props.media, lipSyncBackend: "grok" }} actions={{ ...props.actions, onMergeNext: onMergeNext }}/>);
    expect(screen.getByRole('button', { name: 'Merge with next' })).toBeDisabled();
    rerender(<SceneCard {...props} scene={current} actions={{ ...props.actions, onMergeNext: onMergeNext }}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Merge with next' }));
    expect(onMergeNext).toHaveBeenLastCalledWith('timing', null);
  });
});

describe('Render', () => {
  it('renders directly and offers no lock action', () => {
    const scene = { sceneId: 's1', prompt: 'She spins the reel', referenceImageId: 'still.png', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    const onGenerateFrame = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateVideo: onGenerateVideo, onGenerateFrame: onGenerateFrame, onPlacePoolItem: vi.fn() }} media={{ falVideoSettings: { backend: 'local' } }}/>);
    expect(screen.queryByTestId('render-refusal')).toBeNull();
    expect(screen.queryByRole('button', { name: /unlock|lock video/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    expect(onGenerateVideo).toHaveBeenCalledWith(scene, { card: expect.objectContaining({ prompt: scene.prompt }) });
    show('Still');
    expect(screen.getByRole('button', { name: 'Swap start frame from unused' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'New frame take' }));
    expect(onGenerateFrame).toHaveBeenCalledWith(scene, { referenceImageId: null });
  });
});

describe('motion prompt from the storyboard panel', () => {
  // Uniquely catches a panel-linked shot asking for a typed prompt, or a typed prompt never handing back to the panel.
  it('renders from the panel direction until the director types their own, and links back in one tap', async () => {
    const scene = { sceneId: 's1', panelId: 'p1', visualIntent: 'She laces her skates', referenceImageId: 'still.png', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    const onSave = vi.fn();
    const card = (shot) => (
        <SceneCard scene={shot} position={{ index: 0 }} project={{ id: 'mv-example', scenes: [shot] }} actions={{ onEditLocal: () => {}, onSave: onSave, onGenerateVideo: onGenerateVideo }} media={{ falVideoSettings: { backend: 'local' } }}/>
    );
    const { rerender } = render(card(scene));
    const box = screen.getAllByLabelText('Clip prompt').find((el) => el.value);
    expect(box.value).toBe('She laces her skates');
    expect(screen.getByTestId('prompt-from-storyboard')).toBeTruthy();
    // Blurring untouched words saves nothing; retyping the panel's own words keeps the shot linked rather than copying them.
    fireEvent.blur(box);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'She laces her skates!' } });
    fireEvent.change(box, { target: { value: 'She laces her skates' } });
    fireEvent.blur(box);
    expect(onSave).toHaveBeenLastCalledWith('s1', { prompt: '' });
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    expect(onGenerateVideo).toHaveBeenCalledWith(scene, { card: expect.objectContaining({ prompt: 'She laces her skates' }) });
    rerender(card({ ...scene, prompt: 'She stands up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use storyboard direction' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { prompt: '' });
  });
});

describe('clip from the storyboard panel', () => {
  // Uniquely catches the tap animating the sketch instead of rendering the shot's real still first.
  it('renders the still first with the card lane to animate it, and keeps Still only one tap away', async () => {
    const scene = { sceneId: 's1', prompt: 'She laces her skates', panelId: 'p1', panelArt: 'panel.png', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    const onGenerateFrame = vi.fn();
    render(
        <SceneCard scene={scene} position={{ index: 0 }} project={{ id: 'mv-example', scenes: [scene] }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateVideo: onGenerateVideo, onGenerateFrame: onGenerateFrame }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }}/>
    );
    expect(screen.queryByRole('button', { name: 'Render' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clip from storyboard' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(scene, { thenClip: { backend: 'grok', songAudio: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Still only' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(scene);
    expect(onGenerateVideo).not.toHaveBeenCalled();
  });
});

describe('start and end frames', () => {
  // Uniquely catches a frame's prompt, Render, Swap or takes hiding away from its picture, a frame reference not reaching the render, or the Render section not saying which renderer ends on the end frame.
  it('shows each frame with its prompt, Render, Swap and takes, and renders from a picked frame', async () => {
    const scene = { sceneId: 's1', prompt: 'She looks into the lens', referenceImageId: 'start.png', endImageId: 'end.png', endFramePrompt: 'Head thrown back', startSec: 0, endSec: 4,
      takes: [{ takeId: 't1', kind: 'image', assetId: 'start.png', status: 'selected' }, { takeId: 't2', kind: 'endImage', assetId: 'end.png', status: 'selected' }] };
    const onGenerateFrame = vi.fn();
    const onGenerateEndFrame = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateFrame: onGenerateFrame, onGenerateEndFrame: onGenerateEndFrame, onPlacePoolItem: () => {} }} media={{ falVideoSettings: { backend: 'local' } }}/>);
    show('Frames');
    const pair = screen.getByRole('group', { name: 'Start and end frames' });
    expect(within(pair).getByLabelText('Start frame prompt')).toBeTruthy();
    expect(within(pair).getByLabelText('End frame prompt').value).toBe('Head thrown back');
    // Each frame swaps from the unused stills on its own, without tapping it first.
    fireEvent.click(within(pair).getByRole('button', { name: 'Swap end frame from unused' }));
    expect(await screen.findByRole('dialog', { name: /^Swap end frame for/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(within(pair).getByRole('button', { name: 'Swap start frame from unused' })).toBeTruthy();

    // The end frame renders from the start frame unless another frame is picked; the start frame from its prompt.
    fireEvent.click(within(pair).getByRole('button', { name: 'New end frame take' }));
    expect(onGenerateEndFrame).toHaveBeenLastCalledWith(scene, { referenceImageId: 'start.png' });
    // An end-frame override survives an unrelated start-frame take, then is consumed by just one end take.
    fireEvent.click(within(pair).getByRole('button', { name: 'Image model for this end frame take' }));
    const endModel = within(within(pair).getByRole('group', { name: 'One-take image model' }));
    fireEvent.change(endModel.getByLabelText('Render on'), { target: { value: 'codex' } });
    fireEvent.change(endModel.getByLabelText('Model'), { target: { value: 'end-take-model' } });
    fireEvent.change(screen.getByLabelText('From', { selector: '#mv-scene-s1-start-from' }), { target: { value: 'end' } });
    fireEvent.click(within(pair).getByRole('button', { name: 'New frame take' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(scene, { referenceImageId: 'end.png' });

    fireEvent.click(within(pair).getByRole('button', { name: 'New end frame take' }));
    expect(onGenerateEndFrame).toHaveBeenLastCalledWith(scene, {
      referenceImageId: 'start.png', imageTarget: { mode: 'codex', cloudModel: 'end-take-model' },
    });
    expect(within(pair).queryByRole('group', { name: 'One-take image model' })).toBeNull();
    fireEvent.click(within(pair).getByRole('button', { name: 'New end frame take' }));
    expect(onGenerateEndFrame).toHaveBeenLastCalledWith(scene, { referenceImageId: 'start.png' });

    // Both frames' takes show at once, each under its own frame.
    expect(within(pair).getByRole('list', { name: /^Frame takes/ })).toBeTruthy();
    expect(within(pair).getByRole('list', { name: /^End frame takes/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear scene 1 end frame' })).toBeTruthy();

    show('Clip');
    expect(screen.getByTestId('end-frame-plan').textContent).toMatch(/animates from the start frame only/);
    const pick = clipRenderOn();
    expect(within(pick).getByRole('option', { name: /Kling v3 Pro.*ends on end frame/ })).toBeTruthy();
    fireEvent.change(pick, { target: { value: 'fal:fal-ai/kling-video/v3/pro/image-to-video' } });
    expect(screen.getByTestId('end-frame-plan').textContent).toBe('The clip ends on the end frame.');
  });
});

describe('frame Render on', () => {
  const scene = { sceneId: 's1', prompt: 'She looks into the lens', referenceImageId: 'start.png', startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-example', imageMode: 'grok', scenes: [scene] };

  // Uniquely catches a frame render ignoring the shot's image service, or that pick becoming the clip's Render on.
  it('sends the picked image service with the frame, and the next card opens on it', () => {
    const onGenerateFrame = vi.fn();
    const first = render(<SceneCard scene={scene} position={{ index: 0 }} project={project} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateFrame: onGenerateFrame }} media={{ falVideoSettings: { backend: 'local' } }}/>);
    show('Still');
    const still = screen.getByRole('region', { name: 'Still' });
    expect(within(still).getByLabelText('Render on').textContent).toContain('Project setting · Grok');
    expect(within(still).queryByLabelText('Model')).toBeNull();
    fireEvent.change(within(still).getByLabelText('Render on'), { target: { value: 'codex' } });
    fireEvent.change(within(still).getByLabelText('Model'), { target: { value: 'example-model' } });
    fireEvent.click(within(still).getByRole('button', { name: 'New frame take' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(scene, {
      referenceImageId: null, imageTarget: { mode: 'codex', cloudModel: 'example-model' },
    });
    show('Clip');
    expect(clipRenderOn().value).toBe('');
    first.unmount();

    render(<SceneCard scene={{ ...scene, sceneId: 's2' }} position={{ index: 1 }} project={{ ...project, scenes: [{ ...scene, sceneId: 's2' }] }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateFrame: vi.fn() }} media={{ falVideoSettings: { backend: 'local' } }}/>);
    show('Still');
    const next = screen.getByRole('region', { name: 'Still' });
    expect(within(next).getByLabelText('Render on').value).toBe('codex');
    expect(within(next).getByLabelText('Model').value).toBe('example-model');
  });

  // Uniquely catches Retry or Clip from storyboard dropping the frame service once the Frames tab is hidden.
  it('keeps the frame service on Retry and on Clip from storyboard', () => {
    const failed = { ...scene, panelId: 'p1', panelArt: 'panel.png', referenceImageId: null,
      lastFailure: { lane: 'image', error: 'render failed', at: '2026-10-05T00:00:00.000Z' } };
    const onGenerateFrame = vi.fn();
    render(<SceneCard scene={failed} position={{ index: 0 }} project={{ ...project, scenes: [failed] }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateFrame: onGenerateFrame }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }}/>);
    show('Still');
    fireEvent.change(within(screen.getByRole('region', { name: 'Still' })).getByLabelText('Render on'), { target: { value: 'grok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(failed, { imageTarget: { mode: 'grok' } });
    show('Clip');
    fireEvent.click(screen.getByRole('button', { name: 'Clip from storyboard' }));
    expect(onGenerateFrame).toHaveBeenLastCalledWith(failed, {
      thenClip: { backend: 'grok', songAudio: false }, imageTarget: { mode: 'grok' },
    });
  });
});

describe('Render on remembers the last pick', () => {
  // Uniquely catches a new card falling back to the project setting (a paid fal render) after the director picked local.
  it('opens the next card on the last pick made on this device, and falls back where the shot cannot use it', () => {
    const scene = { sceneId: 's1', prompt: 'She turns away', referenceImageId: 'start.png', startSec: 0, endSec: 4,
      takes: [{ takeId: 't1', kind: 'image', assetId: 'start.png', status: 'selected' }] };
    const saved = { backend: 'fal' };
    const first = render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {} }} media={{ falVideoSettings: saved }}/>);
    expect(clipRenderOn().value).toBe('');
    fireEvent.change(clipRenderOn(), { target: { value: 'local' } });
    first.unmount();

    const second = render(<SceneCard scene={{ ...scene, sceneId: 's2' }} position={{ index: 1 }} actions={{ onEditLocal: () => {}, onSave: () => {} }} media={{ falVideoSettings: saved }}/>);
    expect(clipRenderOn().value).toBe('local');
    fireEvent.change(clipRenderOn(), { target: { value: 'grok' } });
    second.unmount();

    // Grok renders cutaways only, so a lip-synced shot opens on the project setting.
    render(<SceneCard scene={{ ...scene, sceneId: 's3', shotMode: 'performance' }} position={{ index: 2 }} actions={{ onEditLocal: () => {}, onSave: () => {} }} media={{ falVideoSettings: saved }}/>);
    expect(clipRenderOn().value).toBe('');
  });
});

describe('frame fit for an off-shape clip', () => {
  // Uniquely catches the fit choice hiding on a 3:2 clip in a 16:9 video (or
  // cluttering a matching one), and the pick not reaching the saved shot.
  it('offers zoom to fill or keep ratio once the clip reads 3:2, and saves the pick', () => {
    const scene = { sceneId: 's1', prompt: 'Memory footage', referenceImageId: 'still.png', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] };
    const onSave = vi.fn();
    const onEditLocal = vi.fn();
    const { container } = render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: onEditLocal, onSave: onSave }}/>);
    const video = container.querySelector('video');
    const load = (width, height) => {
      Object.defineProperty(video, 'duration', { value: 4, configurable: true });
      Object.defineProperty(video, 'videoWidth', { value: width, configurable: true });
      Object.defineProperty(video, 'videoHeight', { value: height, configurable: true });
      fireEvent.loadedMetadata(video);
    };
    load(1024, 576);
    expect(screen.queryByLabelText('Not 16:9')).toBeNull();
    load(768, 512);
    const pick = screen.getByLabelText('Not 16:9');
    expect(pick.value).toBe('fill');
    fireEvent.change(pick, { target: { value: 'vhs' } });
    expect(onSave).toHaveBeenCalledWith('s1', { frameFit: 'vhs' });
    expect(onEditLocal).toHaveBeenCalledWith('s1', { frameFit: 'vhs' });
  });
});

describe('low-res clip', () => {
  // Uniquely catches a grok 480p clip (720x416) reaching the final render with
  // no sign on the shot that it will be soft at 1080p (#14491).
  it('flags a clip under 720p and stays quiet for a 720p one', () => {
    const scene = { sceneId: 's1', prompt: 'Memory footage', referenceImageId: 'still.png', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] };
    const { container } = render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>);
    const video = container.querySelector('video');
    const load = (width, height) => {
      Object.defineProperty(video, 'duration', { value: 4, configurable: true });
      Object.defineProperty(video, 'videoWidth', { value: width, configurable: true });
      Object.defineProperty(video, 'videoHeight', { value: height, configurable: true });
      fireEvent.loadedMetadata(video);
    };
    load(1280, 720);
    expect(screen.queryByTestId('clip-low-res')).toBeNull();
    load(720, 416);
    expect(screen.getByTestId('clip-low-res').textContent).toContain('720×416, under 720p');
  });
});

describe('clip playback and coverage', () => {
  const scene = { sceneId: 's1', referenceImageId: 'still.png', videoHistoryId: 'clip-1', beatAligned: true,
    startSec: 1.234, endSec: 10, loop: false, takes: [] };
  const metadata = (video, sec, width = 768, height = 512) => {
    Object.defineProperties(video, {
      duration: { value: sec, configurable: true },
      videoWidth: { value: width, configurable: true },
      videoHeight: { value: height, configurable: true },
    });
    fireEvent.loadedMetadata(video);
  };
  const coverage = () => screen.queryByText(/Shot runs .* but its clip is/);

  it('blocks the download after a timing save fails until that field is saved', async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    function Harness() {
      const [current, setCurrent] = useState(scene);
      return <SceneCard scene={current} project={{ id: 'mv-1', scenes: [current] }} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setCurrent((value) => ({ ...value, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByLabelText(/Hold last frame/));
    await waitFor(() => expect(screen.getByText('Save the shot changes before preparing this clip.')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Prepare clip with music' }).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Hold last frame/));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare clip with music' }).disabled).toBe(false));
  });

  it('blocks preparation while a cut move is pending', async () => {
    let finish;
    const onMoveEnd = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    render(<SceneCard scene={scene} project={{ id: 'mv-1', scenes: [scene] }} position={{ index: 0, isLast: true }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onMoveEnd: onMoveEnd }}/>);
    fireEvent.click(screen.getByRole('button', { name: 'One frame shorter' }));
    expect(screen.getByRole('button', { name: 'Prepare clip with music' }).disabled).toBe(true);
    await act(async () => finish(true));
    expect(screen.getByRole('button', { name: 'Prepare clip with music' }).disabled).toBe(false);
  });

  it('clears both coverage warnings when the director holds the last frame, and restores them when cleared', () => {
    const onSave = vi.fn();
    function Harness() {
      const [current, setCurrent] = useState(scene);
      return <SceneCard scene={current} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setCurrent((value) => ({ ...value, ...patch })), onSave: onSave }}/>;
    }
    const { container } = render(<Harness />);
    metadata(container.querySelector('video'), 4);
    expect(coverage()).toBeTruthy();
    expect(screen.getByText('Clip too short')).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Hold last frame/));
    expect(onSave).toHaveBeenLastCalledWith('s1', { holdLastFrame: true });
    expect(coverage()).toBeNull();
    expect(screen.queryByText('Clip too short')).toBeNull();
    fireEvent.click(screen.getByLabelText(/Hold last frame/));
    expect(coverage()).toBeTruthy();
    expect(screen.getByText('Clip too short')).toBeTruthy();
  });

  it('measures the selected performance take from its in-point and offers no ineffective loop repair', () => {
    const trimmed = { ...scene, startSec: 0, endSec: 3, loop: true, takes: [
      { kind: 'video', assetId: 'clip-1', shotInstruction: { shotMode: 'performance', edit: { inSec: 2, outSec: 4 } } },
    ] };
    const props = { position: { index: 0 }, media: { lipSyncBackend: 'fal' }, composition: { songDurationSec: 30 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };
    const { container, rerender } = render(<SceneCard {...props} scene={trimmed} />);
    metadata(container.querySelector('video'), 4);
    rerender(<SceneCard {...props} scene={{ ...trimmed, shotMode: 'performance' }} />);
    expect(coverage().textContent).toContain('clip is 2.0s');
    expect(screen.getByText('Clip too short')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Loop clip' })).toBeNull();
  });

  // Catches coverage based on raw file length, a stale clip's measurement, or a trim
  // save that loses millisecond rounding; also pins metadata lifetime across hidden previews.
  it('measures adjusted playback, retains it while hidden, invalidates a replacement, and trims the shot', () => {
    const onSave = vi.fn();
    const onEditLocal = vi.fn();
    const props = { position: { index: 0 }, composition: { layered: true }, actions: { onSave: onSave, onEditLocal: onEditLocal } };
    const adjusted = { ...scene, speedFps: 8, offsetFrames: 12 };
    const { container, rerender } = render(<SceneCard {...props} scene={adjusted} />);
    expect(coverage()).toBeNull();
    metadata(container.querySelector('video'), NaN);
    expect(coverage()).toBeNull();
    metadata(container.querySelector('video'), 4.567);
    expect(container.querySelector('video').playbackRate).toBeCloseTo(32 / 24);
    // The render rounds the 3.05025s source window to 3.050s before display.
    expect(coverage().textContent).toContain('clip is 3.0s');
    expect(screen.getByLabelText('Not 16:9')).toBeTruthy();
    rerender(<SceneCard {...props} scene={{ ...adjusted, visualLayer: 'still' }} />);
    expect(container.querySelector('section[aria-label="Render"] video')).toBeNull();
    expect(coverage()).toBeTruthy();
    rerender(<SceneCard {...props} scene={{ ...adjusted, videoHistoryId: 'clip-2' }} />);
    expect(coverage()).toBeNull();
    expect(screen.queryByLabelText('Not 16:9')).toBeNull();
    metadata(container.querySelector('video'), 4.567);
    fireEvent.click(screen.getByRole('button', { name: 'Trim to clip' }));
    expect(onEditLocal).toHaveBeenLastCalledWith('s1', { endSec: 4.284 });
    expect(onSave).toHaveBeenLastCalledWith('s1', { endSec: 4.284 });
    // Negative offset delays the clip rather than cutting its beginning.
    rerender(<SceneCard {...props} scene={{ ...adjusted, videoHistoryId: 'clip-2', offsetFrames: -12 }} />);
    expect(coverage().textContent).toContain('clip is 3.9s');
  });

  // Catches a changed tolerance, legacy absent-loop scenes no longer looping,
  // or a reversed shot being offered a loop the renderer cannot use.
  it('warns only beyond the tolerance, preserves legacy looping, and treats reverse as one pass', () => {
    const onSave = vi.fn();
    const props = { position: { index: 0 }, actions: { onSave: onSave, onEditLocal: vi.fn() } };
    const bounded = { ...scene, startSec: 0, endSec: 4.25 };
    const { container, rerender } = render(<SceneCard {...props} scene={bounded} />);
    metadata(container.querySelector('video'), 4);
    expect(coverage()).toBeNull();
    rerender(<SceneCard {...props} scene={{ ...bounded, endSec: 4.251 }} />);
    expect(coverage()).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Loop clip' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { loop: true });
    rerender(<SceneCard {...props} scene={{ ...bounded, endSec: 6, loop: undefined }} />);
    expect(coverage()).toBeNull();
    expect(screen.getByLabelText('Loop clip')).toBeChecked();
    rerender(<SceneCard {...props} scene={{ ...bounded, endSec: 6, loop: undefined, reverse: true }} />);
    expect(coverage()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Loop clip' })).toBeNull();
    expect(screen.getByLabelText('Loop clip')).toBeDisabled();
    expect(screen.getByText('Reversed in the player')).toBeTruthy();
  });

  // Catches reconstructed URLs replacing imported filenames, native controls
  // losing their playback ownership, or the lightbox opening before pause.
  it('keeps the resolved container and fallback, and pauses before opening the clip lightbox', () => {
    useVideoFileSrc.mockReturnValue({ src: '/data/videos/imported.webm' });
    const onOpenPreview = vi.fn();
    const props = { scene, position: { index: 1 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn(), onOpenPreview: onOpenPreview } };
    const { container, rerender } = render(<SceneCard {...props} />);
    const video = container.querySelector('video');
    expect(video.getAttribute('src')).toBe('/data/videos/imported.webm');
    expect(video.controls).toBe(true);
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {
      expect(onOpenPreview).not.toHaveBeenCalled();
    });
    fireEvent.click(video);
    expect(onOpenPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'View scene 2 clip full size' }));
    expect(pause).toHaveBeenCalledOnce();
    expect(onOpenPreview).toHaveBeenCalledWith('video:clip-1');
    useVideoFileSrc.mockReturnValue({ src: null });
    rerender(<SceneCard {...props} scene={{ ...scene, videoHistoryId: 'clip-2' }} />);
    expect(video.getAttribute('src')).toBe('/data/videos/clip-2.mp4');
  });

  // Catches source trim losing its scene argument or becoming enabled during
  // take/render work after the preview moves out of SceneCard.
  it('trims the source at the chosen frame and preserves every busy gate', async () => {
    const onTrimClip = vi.fn();
    const props = { scene, position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn(), onTrimClip: onTrimClip } };
    const { container, rerender } = render(<SceneCard {...props} />);
    const video = container.querySelector('video');
    vi.spyOn(video, 'pause').mockImplementation(() => {});
    expect(screen.getByRole('button', { name: 'Start clip here' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next frame' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start clip here' }));
    expect(onTrimClip).toHaveBeenCalledWith(scene, { startSec: 1 / 24 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start clip here' })).toBeEnabled());
    rerender(<SceneCard {...props} takes={{ ...props.takes, busy: true }}/>);
    expect(screen.getByRole('button', { name: 'Next frame' })).toBeDisabled();
    rerender(<SceneCard {...props} media={{ ...props.media, generatingVideo: true }}/>);
    expect(screen.getByRole('button', { name: 'Next frame' })).toBeDisabled();
    rerender(<SceneCard {...props} />);
    expect(screen.getByRole('button', { name: 'Next frame' })).toBeEnabled();
  });
});

describe('Sent to the model', () => {
  it('keeps the open additions in place while the same shot preview refreshes', async () => {
    const scene = { sceneId: 's1', prompt: 'A rider turns', referenceImageId: 'frame.png', startSec: 0, endSec: 4, takes: [] };
    const preview = (text) => ({ backend: 'grok', sentPrompt: text, promptAdditions: [{ id: 'camera-move', label: 'Camera move', text }] });
    let finishRefresh;
    previewVideoPrompt.mockResolvedValueOnce(preview('Slow pan'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }))
      .mockResolvedValueOnce(preview('New prompt composition'));
    const card = (updatedAt, shot = scene) => <SceneCard scene={shot} project={{ id: 'mv-1', updatedAt, scenes: [shot] }} position={{ index: 0 }} media={{ lipSyncBackend: "grok", falVideoSettings: { backend: 'grok' } }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>;
    const { rerender } = render(card('before'));
    const panel = screen.getByTestId('render-inputs');
    const inputs = within(panel);
    const chip = await inputs.findByRole('button', { name: '+ Camera move' });
    fireEvent.click(chip);
    fireEvent.click(inputs.getByRole('button', { name: 'Show full prompt' }));
    expect(inputs.getByRole('button', { name: 'Hide full prompt' })).toHaveAttribute('aria-expanded', 'true');

    rerender(card('after'));
    expect(inputs.getByRole('button', { name: '+ Camera move' })).toBe(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(panel).toHaveAttribute('aria-busy', 'true');
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    await act(async () => { finishRefresh(preview('Dolly forward')); });
    expect(inputs.getByRole('button', { name: '+ Camera move' })).toBe(chip);
    expect(panel).not.toHaveAttribute('aria-busy');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(inputs.getByRole('button', { name: 'Hide full prompt' })).toHaveAttribute('aria-expanded', 'true');
    expect(inputs.getAllByText('Dolly forward')).toHaveLength(2);

    rerender(card('after', { ...scene, prompt: 'A rider stops' }));
    expect(inputs.queryByText('Dolly forward')).not.toBeInTheDocument();
    await waitFor(() => expect(previewVideoPrompt).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'A rider stops' }), { silent: true }));
  });

  // Uniquely catches the card's Render sending anything other than what the card shows, or dropping the Song audio toggle.
  it('shows the prompt Render sends and hands it, with the song audio pick, to the render', () => {
    const scene = { sceneId: 's1', prompt: 'She shakes her head', referenceImageId: 'start.png', startSec: 0, endSec: 4,
      takes: [{ takeId: 't1', kind: 'image', assetId: 'start.png', status: 'selected' }] };
    const onGenerateVideo = vi.fn();
    const models = [{ id: 'ltx25_example', name: 'LTX-2.5 Example', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }];
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
    const inputs = screen.getByTestId('render-inputs');
    expect(within(inputs).getByText('She shakes her head')).toBeTruthy();
    fireEvent.click(within(inputs).getByLabelText('Song audio'));
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo).toHaveBeenCalledWith(scene, expect.objectContaining({ card: { prompt: 'She shakes her head', songAudio: true, expectedClipReferenceFiles: [] } }));
  });

  it.each(['fal', 'runway'])('sends silent cutaways on %s without changing the project audio default', (backend) => {
    const scene = { sceneId: 's1', prompt: 'A boat turns', referenceImageId: 'start.png', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ falVideoSettings: { backend, generationMode: 'suppliedAudio' } }}/>);
    expect(screen.getByLabelText('Song audio')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo).toHaveBeenCalledWith(scene, expect.objectContaining({ card: expect.objectContaining({ songAudio: false }) }));
  });

  it('does not silently discard Local song audio when the selected model is unavailable', () => {
    const scene = { sceneId: 's1', prompt: 'A boat turns', referenceImageId: 'start.png', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ falVideoSettings: { backend: 'local', modelId: 'missing-model', generationMode: 'suppliedAudio' } }}/>);
    expect(screen.getByLabelText('Song audio')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).not.toHaveProperty('songAudio');
  });
});

// Uniquely catches a Whole sung line take priced or sent for the shot alone, and the
// render target naming the project's cutaway model for a lip-sync shot.
describe('Whole sung line', () => {
  it('re-plans and prices the take over the full line, sends it with Render, and names the lip-sync model', () => {
    const scene = { sceneId: 's19', prompt: '', shotMode: 'performance', referenceImageId: 'start.png', startSec: 40.5, endSec: 42.8,
      takes: [{ takeId: 't1', kind: 'image', assetId: 'start.png', status: 'selected' }] };
    const project = { id: 'p1', lyricCues: [{ text: 'the whole line', startSec: 39.2, endSec: 45.6 }] };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onGenerateVideo: onGenerateVideo }} media={{ lipSyncBackend: "fal", falVideoSettings: { backend: 'fal' } }} composition={{ songDurationSec: 60 }}/>);
    expect(clipRenderOn().textContent).toContain('Project setting · fal.ai · MiniMax H3 Max lip-sync');
    expect(clipRenderOn().textContent).not.toContain('Hailuo');
    const plan = () => screen.getByTestId('performance-plan').textContent;
    expect(plan()).toContain('est. $0.81 (5.05s at 1080P)');
    fireEvent.click(within(screen.getByTestId('render-inputs')).getByLabelText('Whole sung line'));
    expect(within(screen.getByTestId('render-inputs')).getByText('· Song 0:39.2–0:45.6')).toBeTruthy();
    expect(plan()).toContain('shot starts 1.30s into the take');
    expect(plan()).toContain('est. $1.02 (6.4s at 1080P)');
    fireEvent.click(screen.getByRole('button', { name: /^Render final/ }));
    expect(onGenerateVideo).toHaveBeenCalledWith(scene, expect.objectContaining({ tier: 'final', card: expect.objectContaining({ wholeLine: true }) }));
  });
});

// Uniquely catches the glitch picker saving the wrong field or failing to clear it.
describe('VHS glitch transitions', () => {
  it('sets a glitch on the cut out of a shot and clears it with Off', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    const out = screen.getByLabelText('Effect out');
    fireEvent.change(out, { target: { value: 'vhs-glitch' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { transitionOut: 'vhs-glitch' });
    expect(out.value).toBe('vhs-glitch');
    fireEvent.change(out, { target: { value: '' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { transitionOut: null });
    expect(screen.getByLabelText('Effect in').value).toBe('');
  });

  // Uniquely catches a cut keeping both a glitch and a wipe, or a wipe's length
  // or edge color saving the wrong shape.
  it('swaps a glitch for a wipe, sets its length and edge, and swaps back', async () => {
    const onSave = vi.fn();
    const onVaryWipes = vi.fn(async () => {});
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, takes: [], transitionOut: 'vhs-glitch' });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave, onVaryWipes: onVaryWipes }}/>;
    }
    render(<Harness />);
    const out = screen.getByLabelText('Effect out');
    fireEvent.change(out, { target: { value: 'heart' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { wipeOut: { style: 'heart' }, transitionOut: null });
    fireEvent.change(screen.getByLabelText('Effect out wipe length'), { target: { value: '0.5' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { wipeOut: { style: 'heart', lengthSec: 0.5 } });
    fireEvent.change(screen.getByLabelText('Edge'), { target: { value: '#ff3366' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { wipeOut: { style: 'heart', lengthSec: 0.5, color: '#ff3366' } });
    // A move wipe has no edge, and keeps the length.
    fireEvent.change(out, { target: { value: 'push-left' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { wipeOut: { style: 'push-left', lengthSec: 0.5 } });
    expect(screen.queryByLabelText('Edge')).toBeNull();
    fireEvent.change(out, { target: { value: 'vhs-glitch' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { transitionOut: 'vhs-glitch', wipeOut: null });
    fireEvent.change(screen.getByLabelText('over'), { target: { value: '16' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Vary wipes' })); });
    expect(onVaryWipes).toHaveBeenCalledWith('s1', 16);
  });
});

// Uniquely catches the in-shot glitch control saving the wrong shape, losing a
// slider move, or leaving an empty list behind when the last glitch goes.
describe('In-shot glitches', () => {
  it('adds a color block glitch halfway through, moves it on release and removes it', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 10, endSec: 14, takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /Add effect/ }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 2, style: 'color-block' }] });
    const slider = screen.getByLabelText(/^at /);
    fireEvent.change(slider, { target: { value: '2.5' } });
    fireEvent.pointerUp(slider);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 2.5, style: 'color-block' }] });
    fireEvent.change(screen.getByLabelText('Effect 1 length'), { target: { value: '0.5' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 2.5, style: 'color-block', lengthSec: 0.5 }] });
    fireEvent.click(screen.getByRole('button', { name: 'Remove effect 1' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: null });
  });

  // Uniquely catches strength, repeats or a leak's color/edge saving a default
  // as a stored value (an old effect would then read as changed) or not at all.
  it('sets strength, repeats and a leak\'s color and edge, storing defaults as absent fields', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 12, takes: [], glitches: [{ atSec: 1, style: 'gate-jump' }] });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    const strength = screen.getByLabelText(/Effect 1 strength/);
    fireEvent.change(strength, { target: { value: '0.5' } });
    fireEvent.pointerUp(strength);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 1, style: 'gate-jump', strength: 0.5 }] });
    fireEvent.change(screen.getByLabelText('Effect 1 repeats'), { target: { value: '8' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 1, style: 'gate-jump', strength: 0.5, count: 8, everySec: 1 }] });
    fireEvent.change(screen.getByLabelText('Effect 1 repeats every'), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText('Effect 1 repeats'), { target: { value: '' } });
    fireEvent.change(strength, { target: { value: '1' } });
    fireEvent.pointerUp(strength);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 1, style: 'gate-jump' }] });
    // Only a light leak offers a color and an edge.
    expect(screen.queryByLabelText('Effect 1 leak edge')).toBeNull();
    fireEvent.change(screen.getByLabelText('Effect 1 style'), { target: { value: 'light-leak' } });
    fireEvent.change(screen.getByLabelText('Effect 1 leak edge'), { target: { value: 'bottom' } });
    const color = screen.getByLabelText('Effect 1 leak color');
    fireEvent.change(color, { target: { value: '#00ff00' } });
    fireEvent.blur(color);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ atSec: 1, style: 'light-leak', edge: 'bottom', color: '#00ff00' }] });
  });

  it('adds the home-movie events: a half-strength gate jump through the shot and one soft leak, no shutter', () => {
    const onSave = vi.fn();
    render(<SceneCard scene={{ sceneId: 's1', startSec: 0, endSec: 12, takes: [] }} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: onSave }}/>);
    fireEvent.click(screen.getByRole('button', { name: /Home-movie events/ }));
    const { glitches } = onSave.mock.lastCall[1];
    expect(glitches).toEqual([
      { atSec: 0.5, style: 'gate-jump', strength: 0.5, count: 4, everySec: 3 },
      { atSec: 7.208, style: 'light-leak', strength: 0.6, color: '#ffb36b', edge: 'right' },
    ]);
  });
});

// Uniquely catches the picture picker saving the wrong layer or effect fields, or offering the effect where the render ignores it.
describe('image effect picker', () => {
  it('turns a shot into a still playing camera flash develop, sets its develop length, and back to a clip', () => {
    const onSave = vi.fn();
    function Harness({ layered = true }) {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, referenceImageId: 'burger.png', takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: layered }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    const { unmount } = render(<Harness />);
    const picture = screen.getByRole('combobox', { name: 'Picture' });
    fireEvent.change(picture, { target: { value: 'flash-develop' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { visualLayer: 'still', imageEffect: 'flash-develop', imageEffectSec: 3 });
    fireEvent.change(screen.getByLabelText('Develops in'), { target: { value: '6' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { imageEffectSec: 6 });
    expect(screen.getByText('The shot ends at 4.0s, before the photo finishes developing.')).toBeTruthy();
    fireEvent.change(picture, { target: { value: 'clip' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { visualLayer: 'footage', imageEffect: null });
    unmount();
    render(<Harness layered={false} />);
    expect(screen.queryByRole('combobox', { name: 'Picture' })).toBeNull();
  });
});

// Uniquely catches an effect shot still showing its old clip and video controls, or an end-frame effect saving the wrong fields.
describe('a still picture in the clip column', () => {
  it('previews the still playing its effect instead of the old clip, and an end-frame effect asks for its end frame', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 3, referenceImageId: 'start.png', videoHistoryId: 'clip-1', takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    const { container } = render(<Harness />);
    expect(container.querySelector('section[aria-label="Render"] video')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Picture' }), { target: { value: 'flash-develop' } });
    expect(screen.getByTestId('scene-picture-preview')).toBeTruthy();
    expect(container.querySelector('section[aria-label="Render"] video')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Render/ })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Picture' }), { target: { value: 'end-glitch' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { visualLayer: 'still', imageEffect: 'end-glitch', imageEffectSec: null });
    expect(screen.getByText(/Needs an end frame/)).toBeTruthy();
    const change = screen.getByLabelText('Changes at');
    expect([...change.options].map((o) => o.textContent)).toEqual(['Middle', '0.5s', '1s', '1.5s', '2s']);
    fireEvent.change(change, { target: { value: '1' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { imageEffectSec: 1 });
  });

  it('shows Use end frame on a still with an end-frame effect and plays the start frame when it is off', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({
        sceneId: 's1', startSec: 0, endSec: 3, visualLayer: 'still', imageEffect: 'end-flash',
        referenceImageId: 'start.png', endImageId: 'end.png', endFramePrompt: 'Door shut', takes: [],
      });
      return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} actions={{ onGenerateEndFrame: () => {}, onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    const { unmount } = render(<Harness />);
    expect(screen.queryByRole('checkbox', { name: 'Use end frame' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Frames' }));
    const toggle = screen.getByRole('checkbox', { name: 'Use end frame' });
    expect(toggle.checked).toBe(true);
    expect(screen.getByRole('textbox', { name: 'End frame prompt' })).toBeTruthy();
    fireEvent.click(toggle);
    expect(onSave).toHaveBeenLastCalledWith('s1', { endFrameOff: true });
    expect(screen.queryByRole('textbox', { name: 'End frame prompt' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Picture' }));
    expect(screen.getByText('Use end frame is off, so this shot plays its start frame only.')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Frames' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use end frame' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { endFrameOff: null });
    expect(screen.getByRole('textbox', { name: 'End frame prompt' }).value).toBe('Door shut');
    unmount();

    render(<SceneCard scene={{ sceneId: 's1', startSec: 0, endSec: 3, visualLayer: 'still', imageEffect: 'flash-develop', referenceImageId: 'start.png', endImageId: 'end.png', takes: [] }} position={{ index: 0 }} composition={{ layered: true }} actions={{ onGenerateEndFrame: () => {}, onEditLocal: () => {}, onSave: () => {} }}/>);
    fireEvent.click(screen.getByRole('tab', { name: 'Still' }));
    expect(screen.queryByRole('checkbox', { name: 'Use end frame' })).toBeNull();
  });

  // Catches a plain Still image shot hiding the end frame, so a start+end double still could never be set up.
  it('offers Use end frame on a plain still and switches it to the end fade', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 3, visualLayer: 'still', referenceImageId: 'start.png', takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true }} actions={{ onGenerateEndFrame: () => {}, onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('tab', { name: 'Still' }));
    const toggle = screen.getByRole('checkbox', { name: 'Use end frame' });
    expect(toggle.checked).toBe(false);
    expect(screen.queryByRole('textbox', { name: 'End frame prompt' })).toBeNull();
    fireEvent.click(toggle);
    expect(onSave).toHaveBeenLastCalledWith('s1', { endFrameOff: null, visualLayer: 'still', imageEffect: 'end-fade', imageEffectSec: null });
    expect(screen.getByRole('textbox', { name: 'End frame prompt' })).toBeTruthy();
  });
});

describe('clip speed and offset by hand', () => {
  function Harness({ initial, onSave }) {
    const [scene, setScene] = useState(initial);
    return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
  }

  // Uniquely catches the steppers saving something other than whole fps/frames, a zero not clearing,
  // or the inline clip ignoring the speed it will render at.
  it('steps speed in fps and offset in frames, saves them as shot settings, and plays the clip at that speed', () => {
    const onSave = vi.fn();
    const { container } = render(<Harness initial={{ sceneId: 's1', prompt: 'she dances', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] }} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Play the clip one fps faster' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play the clip one fps faster' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { speedFps: 2 });
    expect(screen.getByText('26 fps (1.08×)')).toBeTruthy();
    expect(container.querySelector('video').playbackRate).toBeCloseTo(26 / 24);
    fireEvent.click(screen.getByRole('button', { name: 'Start the clip one frame later' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { offsetFrames: -1 });
    expect(screen.getByText('clip starts 1 frame later')).toBeTruthy();
    const offset = screen.getByLabelText('Offset');
    fireEvent.change(offset, { target: { value: '0' } });
    fireEvent.blur(offset);
    expect(onSave).toHaveBeenLastCalledWith('s1', { offsetFrames: null });
    expect(screen.getByText('on the cut')).toBeTruthy();
    // An emptied field is no change, not zero: the speed stays at +2.
    const speed = screen.getByLabelText('Speed');
    const saves = onSave.mock.calls.length;
    fireEvent.change(speed, { target: { value: '' } });
    fireEvent.blur(speed);
    expect(onSave).toHaveBeenCalledTimes(saves);
    expect(speed.value).toBe('2');
  });

  it('remains editable for a video with a legacy lock', async () => {
    render(
        <SceneCard scene={{ sceneId: 's1', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, speedFps: 2, takes: [] }} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>
    );
    expect(screen.getByRole('button', { name: 'Play the clip one fps faster' }).disabled).toBe(false);
    expect(screen.getByLabelText('Speed').value).toBe('2');
  });
});

// Uniquely catches the cut effect picker saving the wrong shape, losing its
// settings on Cut, or ignoring the transition the storyboard plans.
describe('How a shot hands over to the next', () => {
  function Harness({ initial = {}, project = null, isLast = false, onSave }) {
    const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, takes: [], ...initial });
    return <SceneCard scene={scene} position={{ index: 0, isLast: isLast }} project={project} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
  }

  it('picks an effect with defaults, changes its settings and keeps them on Cut', () => {
    const onSave = vi.fn();
    render(<Harness onSave={onSave} />);
    const picker = screen.getByLabelText('Into next shot');
    fireEvent.change(picker, { target: { value: 'beat-toggle' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 1, rate: 'beat' } });
    fireEvent.change(screen.getByLabelText('Beat toggle speed'), { target: { value: 'half' } });
    fireEvent.change(screen.getByLabelText('Into next shot length'), { target: { value: '2' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 2, rate: 'half' } });
    fireEvent.change(picker, { target: { value: 'dissolve' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 2, rate: 'half' } });
    expect(screen.queryByLabelText('Beat toggle speed')).toBeNull();
    fireEvent.change(picker, { target: { value: '' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { cutEffect: { style: 'dissolve', enabled: false, overlapSec: 2, rate: 'half' } });
    expect(picker.value).toBe('');
  });

  it('shows the storyboard\'s planned Dissolve until a pick, and offers only a fade to black on the last shot', () => {
    const onSave = vi.fn();
    const project = { productionReview: { draft: { storyboard: [{ sceneId: 's1', transition: 'Slow dissolve into the dream' }] } } };
    const { unmount } = render(<Harness project={project} onSave={onSave} />);
    expect(screen.getByLabelText('Into next shot').value).toBe('dissolve');
    fireEvent.change(screen.getByLabelText('Into next shot'), { target: { value: '' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { cutEffect: { style: 'dissolve', enabled: false, overlapSec: 1, rate: 'beat' } });
    unmount();
    render(<Harness isLast onSave={onSave} />);
    const end = screen.getByLabelText('At the end');
    expect([...end.options].map((o) => o.text)).toEqual(['Cut', 'Fade to black']);
  });
});

describe('finalizing a shot\'s takes', () => {
  const take = (takeId, kind, assetId, status = 'candidate') => ({ takeId, kind, assetId, status, source: 'generated', note: null });
  const scene = { sceneId: 's1', referenceImageId: 'a.png', videoHistoryId: 'v1', startSec: 0, endSec: 4,
    takes: [take('t1', 'image', 'a.png'), take('t2', 'image', 'b.png'), take('t3', 'video', 'v1'), take('t4', 'video', 'v2'), take('t5', 'video', 'v3', 'rejected')] };

  // Uniquely catches the take in use reading like any other, and Reject unused firing without its confirm.
  it('badges the take in use, and rejects the unused ones after one confirm', () => {
    const onRejectUnusedTakes = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onRejectUnusedTakes: onRejectUnusedTakes }}/>);
    expect(screen.getAllByText('In use').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole('button', { name: 'Reject unused (2)' }));
    expect(onRejectUnusedTakes).not.toHaveBeenCalled();
    expect(screen.getByText('Reject 2 unused takes from this shot? Other shots can still use them.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reject 2' }));
    expect(onRejectUnusedTakes).toHaveBeenCalledWith(scene);
    expect(screen.queryByRole('button', { name: 'Reject 2' })).toBeNull();
  });

  it('offers nothing when every take is in use or rejected', () => {
    render(<SceneCard scene={{ ...scene, takes: scene.takes.filter((t) => ['t1', 't3', 't5'].includes(t.takeId)) }} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {}, onRejectUnusedTakes: vi.fn() }}/>);
    expect(screen.queryByRole('button', { name: /Reject unused/ })).toBeNull();
  });
});

describe('reverse a shot\'s clip', () => {
  // Uniquely catches Reverse saving the wrong shape, staying on a lip-sync shot, or leaving Loop clip on.
  it('saves Reverse as a shot setting, turns off looping, and is not offered on a lip-sync shot', () => {
    const onSave = vi.fn();
    function Harness({ initial }) {
      const [scene, setScene] = useState(initial);
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    const { unmount } = render(<Harness initial={{ sceneId: 's1', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] }} />);
    fireEvent.click(screen.getByLabelText(/^Reverse/));
    expect(onSave).toHaveBeenLastCalledWith('s1', { reverse: true });
    expect(screen.getByText('Reversed in the player')).toBeTruthy();
    expect(screen.getByLabelText('Loop clip').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/^Reverse/));
    expect(onSave).toHaveBeenLastCalledWith('s1', { reverse: null });
    unmount();
    render(<Harness initial={{ sceneId: 's2', videoHistoryId: 'clip-1', shotMode: 'performance', startSec: 0, endSec: 4, takes: [] }} />);
    expect(screen.queryByLabelText(/^Reverse/)).toBeNull();
  });
});

describe('shot timing in frames', () => {
  // Uniquely catches the shot's times shown without the 24 fps frame numbers the director counts in.
  it('shows frame numbers beside the header times and the Start and End fields', () => {
    const scene = { sceneId: 's1', startSec: 50.25, endSec: 52.125, takes: [] };
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: () => {}, onSave: () => {} }}/>);
    expect(screen.getByText(/1\.88s · .* · fr 1206–1251/)).toBeTruthy();
    expect(screen.getByText('fr 1206')).toBeTruthy();
    expect(screen.getByText('fr 1251')).toBeTruthy();
  });
});

describe('shot editor groups', () => {
  // Uniquely catches a group header not saying what is set, or a song shot offering the cold open's sound layers instead of its own clip sound.
  it('names what each group sets, with the cold open sound before the song and clip sound in it', async () => {
    // On a phone the groups start closed, each header naming what it sets.
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false });
    const props = { position: { index: 0 }, actions: { onEditLocal: () => {}, onSave: () => {} } };
    const header = (testId) => screen.getByTestId(testId).querySelector('button').textContent;
    const { unmount } = render(<SceneCard {...props} scene={{ sceneId: 's1', preMusic: { durationSec: 3 }, takes: [], transitionOut: 'vhs-tracking' }} />);
    await act(async () => {});
    expect(header('shot-group-timing')).toMatch(/before the song · 3\.00s/);
    expect(header('shot-group-sound')).toMatch(/silen/i);
    expect(header('shot-group-effects')).not.toMatch(/none/);
    expect(header('shot-group-type')).toMatch(/Cutaway/);
    unmount();
    render(<SceneCard {...props} scene={{ sceneId: 's2', startSec: 1, endSec: 3, takes: [] }} />);
    expect(header('shot-group-timing')).toMatch(/1\.00–3\.00s/);
    expect(header('shot-group-sound')).toMatch(/silent under the song/);
    expect(header('shot-group-effects')).toMatch(/none/);
    window.matchMedia.mockRestore();
  });
});

it('passes the selected LTX character references and prompt labels from the shot card', () => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }];
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  expect(screen.getByLabelText(/Use LTX reference images/)).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
  expect(screen.getByTestId('render-inputs').querySelector('pre').textContent)
    .toContain('Reference sheet: Rider.\n\nGenerated video: The rider turns');
  fireEvent.click(screen.getByRole('button', { name: 'Render' }));
  expect(onGenerateVideo).toHaveBeenCalledWith(scene, expect.objectContaining({ card: expect.objectContaining({
    ltxReferences: true, songAudio: false, endFrame: false,
    expectedClipReferenceFiles: ['rider.png'],
    expectedClipReferenceLabels: ['Rider'],
    prompt: 'Reference sheet: Rider.\n\nGenerated video: The rider turns',
  }) }));
});

describe('LTX reference box default', () => {
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }];
  const project = (scene) => ({ id: 'mv-reference', scenes: [scene],
    concept: { subjects: [{ id: 'cast-rider', kind: 'character', name: 'Rider' }] },
    visualSpec: { references: [
      { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true, catalogSubjectId: 'cast-rider' },
    ] },
  });
  const renderCard = (over) => {
    const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png', startSec: 0, endSec: 6, takes: [], ...over };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={project(scene)} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example', generationMode: 'suppliedAudio' } }}/>);
    show('Clip');
    return onGenerateVideo;
  };
  const box = () => screen.getByLabelText(/Use LTX reference images/);

  it('stays off for an auto cast and warns its references stay behind', () => {
    renderCard({ frameReferenceIds: ['rider'] });
    expect(box()).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('These references are not sent');
  });

  it('keeps the clip render available when its only saved pick was omitted', () => {
    const onGenerateVideo = renderCard({ clipReferenceIds: ['rider'], omittedCatalogSubjectIds: ['cast-rider'] });
    expect(box()).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ expectedClipReferenceFiles: [] });
  });

  it('honors unticking a picked selection and warns the references stay behind', () => {
    const onGenerateVideo = renderCard({ clipReferenceIds: ['rider'] });
    fireEvent.click(box());
    expect(box()).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('Turn on Use LTX reference images');
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ expectedClipReferenceFiles: [] });
    expect(onGenerateVideo.mock.calls[0][1].card).not.toHaveProperty('ltxReferences');
  });

  it('gives way when the director asks for song audio', () => {
    renderCard({ clipReferenceIds: ['rider'] });
    expect(box()).toBeChecked();
    const song = screen.getByRole('checkbox', { name: /^song audio/i });
    expect(song).not.toBeChecked();
    fireEvent.click(song);
    expect(box()).not.toBeChecked();
    expect(song).toBeChecked();
  });
});

describe('project LTX 2.5 References mode on the shot card (#15482)', () => {
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image', 'a2v'] }, { id: 'ltx23_example', name: 'LTX 2.3', runtime: 'ltx2', supportedModes: ['image'] }];
  const renderCard = (settings, over = {}) => {
    const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png', clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [], ...over };
    const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
      { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
    ] } };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: settings }}/>);
    show('Clip');
    return onGenerateVideo;
  };

  it('opts into Diffusion for this render without changing the saved target', () => {
    const onGenerateVideo = renderCard({ backend: 'local', modelId: 'ltx25_example' });
    const decoder = screen.getByLabelText('Video decoder');
    expect(decoder).toHaveValue('conv');
    fireEvent.change(decoder, { target: { value: 'diffusion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1]).toMatchObject({ card: { ltxVideoDecoder: 'diffusion' } });
    expect(onGenerateVideo.mock.calls[0][1]).not.toHaveProperty('target');
  });

  // Uniquely catches the project mode not turning the per-shot box on, or unticking it not reaching the request.
  it('ticks the box by default and lets this shot untick it as an override', () => {
    const onGenerateVideo = renderCard({ backend: 'local', modelId: 'ltx25_example', generationMode: 'ltxReferences' }, { clipReferenceIds: undefined, frameReferenceIds: ['rider'] });
    const box = screen.getByLabelText(/Use LTX reference images/);
    expect(box).toBeChecked();
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ ltxReferences: false });
  });

  it('does not mention LTX references when a hosted backend renders the clip', () => {
    renderCard({ backend: 'grok' });
    expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
    expect(screen.queryByText(/LTX reference images need/)).toBeNull();
  });

  // Uniquely catches the checkbox silently disappearing.
  it.each([
    ['a hosted backend in LTX References mode', { backend: 'grok', generationMode: 'ltxReferences' }, {}, /Render on set to Local/],
    ['a model that is not LTX 2.5', { backend: 'local', modelId: 'ltx23_example' }, {}, /LTX 2.5 local model/],
    ['Audio reactive mode', { backend: 'local', modelId: 'ltx25_example', generationMode: 'audioReactive' }, {}, /Audio reactive/],
    ['no start frame yet (storyboard shot)', { backend: 'local', modelId: 'ltx25_example' }, { panelId: 'panel-1', panelArt: 'panel.png', referenceImageId: null }, /Generate the storyboard frame first/],
  ])('says why References is not offered for %s', (_name, settings, over, reason) => {
    renderCard(settings, over);
    expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
    expect(screen.getByText(reason)).toBeTruthy();
  });
});

it('leaves the expected clip references empty for a frame-only Higgsfield render', () => {
  const scene = { sceneId: 's1', prompt: 'A rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['lead'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-card', scenes: [scene], visualSpec: {
    references: [{ id: 'lead', imageId: 'lead.png', role: 'character', condition: true }],
  } };
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ falVideoSettings: { backend: 'higgsfield' } }}/>);
  show('Clip');
  fireEvent.click(screen.getByRole('checkbox', { name: /tick for plain image-to-video/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Render(?: draft)?$/i }));
  expect(onGenerateVideo.mock.calls[0][1].card).toMatchObject({ frameRoute: 'image', expectedClipReferenceFiles: [] });
});

it('does not offer LTX references for a storyboard clip that cannot carry them', () => {
  const scene = { sceneId: 's1', panelId: 'panel-1', panelArt: 'panel.png', prompt: 'The rider turns',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image'] }];
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateFrame: vi.fn() }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  expect(screen.getByRole('button', { name: 'Clip from storyboard' })).toBeTruthy();
  expect(screen.queryByLabelText(/Use LTX reference images/)).toBeNull();
  expect(screen.getByText(/Generate the storyboard frame first to use LTX reference images/)).toBeTruthy();
});

it.each([[1, 25], [2, 49], [3, 73], [4, 97]])('renders a %ss local clip without changing the project renderer', (seconds, frames) => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 4, takes: [] };
  const project = { id: 'mv-short', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const model = { id: 'ltx25_mlx_q8', name: 'LTX 2.5', runtime: 'ltx25', frameStride: 8, supportedModes: ['image'] };
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: [model], falVideoSettings: { backend: 'local', modelId: model.id, generationMode: 'ltxReferences' } }}/>);
  show('Clip');
  expect(clipRenderOn().value).toBe('');
  const length = screen.getByLabelText('Clip length');
  expect(length.value).toBe('');
  expect(length.querySelector(`option[value="${frames}"]`)).toBeNull();
  expect(screen.getByText(/turn off LTX reference images/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  expect(length.querySelector(`option[value="${frames}"]`).textContent).toMatch(new RegExp(`^${seconds}s`));
  fireEvent.change(length, { target: { value: String(frames) } });
  fireEvent.click(screen.getByRole('button', { name: 'Render' }));
  expect(onGenerateVideo.mock.calls[0][1]).toMatchObject({
    target: { backend: 'local', numFrames: frames },
    card: { ltxReferences: false, expectedClipReferenceFiles: [] },
  });
  expect(onGenerateVideo.mock.calls[0][1].target).not.toHaveProperty('modelId');
});

it('shows the effective LTX reference clip length and refuses an empty motion prompt', () => {
  const scene = { sceneId: 's1', prompt: '', referenceImageId: 'start.png',
    clipReferenceIds: ['rider'], startSec: 0, endSec: 3, takes: [] };
  const project = { id: 'mv-reference', scenes: [scene], visualSpec: { references: [
    { id: 'rider', imageId: 'rider.png', role: 'character', label: 'Rider', condition: true },
  ] } };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', frameStride: 8, supportedModes: ['image'] }];
  const onGenerateVideo = vi.fn();
  render(<SceneCard scene={scene} project={project} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  fireEvent.change(clipRenderOn(), { target: { value: 'local' } });
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  fireEvent.change(screen.getByLabelText('Clip length'), { target: { value: '73' } });
  expect(screen.getByLabelText('Clip length').value).toBe('73');
  fireEvent.click(screen.getByLabelText(/Use LTX reference images/));
  expect(screen.getByLabelText('Clip length').value).toBe('121');
  expect([...screen.getByLabelText('Clip length').options].every((option) => Number(option.value) >= 121)).toBe(true);
  expect(screen.getByTestId('render-refusal')).toHaveTextContent('Add a shot prompt first');
  expect(screen.getByRole('button', { name: 'Render' })).toBeDisabled();
  expect(onGenerateVideo).not.toHaveBeenCalled();
});

it('explains why a greybox shot cannot use LTX reference images', () => {
  const scene = { sceneId: 's1', prompt: 'The rider turns', referenceImageId: 'start.png',
    setReference: { greyboxShotId: 'greybox-1' }, startSec: 0, endSec: 4, takes: [] };
  const models = [{ id: 'ltx25_example', name: 'LTX 2.5', runtime: 'ltx25', supportedModes: ['image'] }];
  render(<SceneCard scene={scene} project={{ id: 'p', scenes: [scene] }} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }} media={{ videoModels: models, falVideoSettings: { backend: 'local', modelId: 'ltx25_example' } }}/>);
  show('Clip');
  expect(screen.getByLabelText(/Use LTX reference images/)).toBeDisabled();
  expect(screen.getByText(/Clear the greybox reference to use LTX reference images/)).toBeTruthy();
});


it('lets a document shot opt out of the video look and return to inheritance', async () => {
  const onSave = vi.fn();
  function Harness() {
    const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 5, visualLayer: 'code', takes: [] });
    return <SceneCard scene={scene} position={{ index: 0 }} composition={{ layered: true, documentComposition: true }} project={{ id: 'mv-document', composition: { mode: 'document' }, filmLook: { preset: 'vhs' }, scenes: [scene] }} actions={{ onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave: onSave }}/>;
  }
  render(<Harness />);
  fireEvent.change(screen.getByLabelText('Film look'), { target: { value: 'none' } });
  await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('s1', expect.objectContaining({ filmLook: expect.objectContaining({ preset: 'none' }) })));
  expect(screen.getByLabelText('Film look').value).toBe('none');
  fireEvent.change(screen.getByLabelText('Film look'), { target: { value: 'video' } });
  await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('s1', { filmLook: null }));
  expect(screen.queryByRole('button', { name: 'Render shot' })).toBeNull();
});

it('opens the selected shot take in the upscale drawer with its saved defaults and shows upscale progress', async () => {
  const scene = { sceneId: 's1', prompt: 'A boat turns', startSec: 0, endSec: 4, videoHistoryId: 'draft-clip', takes: [] };
  const project = { id: 'mv-example', scenes: [scene], videoSettings: { upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1440p' } };
  const onUpscaleQueued = vi.fn();
  getVideoHistoryItem.mockResolvedValueOnce({ id: scene.videoHistoryId, filename: 'draft-clip.mp4' });
  getUpscalePlan.mockImplementation(async (_id, method) => method === 'fal-seedvr2' ? {
    plan: { targetResolution: '1440p', estimatedCostUsd: 0.49, runtime: { installed: true }, target: { width: 2560, height: 1440 } },
  } : {});
  upscaleVideo.mockResolvedValueOnce({ job: { jobId: 'test-upscale', status: 'queued' } });
  const props = { project, scene, position: { index: 0 }, actions: { onUpscaleQueued: onUpscaleQueued, onEditLocal: vi.fn(), onSave: vi.fn() } };
  const { rerender } = render(<SceneCard {...props} />);
  show('Clip');
  fireEvent.click(screen.getByRole('button', { name: 'Upscale' }));
  expect(await screen.findByRole('combobox', { name: 'Target resolution' })).toHaveValue('1440p');
  expect(screen.getByLabelText(/SeedVR2 cloud/i)).toBeChecked();
  const submit = screen.getByRole('button', { name: 'Start SeedVR2 upscale' });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(onUpscaleQueued).toHaveBeenCalledWith('test-upscale', 's1'));
  expect(upscaleVideo).toHaveBeenCalledWith('draft-clip', {
    method: 'fal-seedvr2', targetResolution: '1440p', musicVideoProjectId: 'mv-example', sceneId: 's1', silent: true,
  });
  rerender(<SceneCard {...props} media={{ ...props.media, upscaleJobs: [{ key: 'upscale', running: true, progress: 0.5 }] }}/>);
  expect(screen.getByRole('progressbar', { name: 'Upscale render progress' })).toHaveAttribute('aria-valuenow', '50');
  expect(screen.getByRole('button', { name: 'Upscale' })).toBeDisabled();
});

it('shows an inline Upscale clip button inside the low-res clip warning and opens the upscale drawer from it', async () => {
  const scene = { sceneId: 's1', prompt: 'A boat turns', startSec: 0, endSec: 4, videoHistoryId: 'lowres-clip', takes: [] };
  const project = { id: 'mv-example', scenes: [scene], videoSettings: { upscaleMethod: 'fal-seedvr2', upscaleTargetResolution: '1080p' } };
  getVideoHistoryItem.mockResolvedValue({ id: 'lowres-clip', filename: 'lowres-clip.mp4', width: 832, height: 480 });
  getUpscalePlan.mockImplementation(async (_id, method) => method === 'fal-seedvr2' ? {
    plan: { targetResolution: '1080p', estimatedCostUsd: 0.25, runtime: { installed: true }, target: { width: 1872, height: 1088 } },
  } : {});
  const { container } = render(<SceneCard project={project} scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>);
  show('Clip');
  const video = container.querySelector('video');
  Object.defineProperty(video, 'duration', { configurable: true, value: 5 });
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: 832 });
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });
  fireEvent.loadedMetadata(video);
  const warning = await screen.findByTestId('clip-low-res');
  expect(warning).toHaveTextContent('Low-res clip: 832×480, under 720p');
  fireEvent.click(within(warning).getByRole('button', { name: 'Upscale clip' }));
  expect(await screen.findByRole('button', { name: 'Start SeedVR2 upscale' })).toBeInTheDocument();
});

it('opens the Video Erase drawer from the Erase object button on the Clip tab', async () => {
  const scene = { sceneId: 's1', prompt: 'A boat turns', startSec: 0, endSec: 4, videoHistoryId: 'clip-erase', takes: [] };
  const project = { id: 'mv-example', scenes: [scene] };
  getVideoHistoryItem.mockResolvedValue({ id: 'clip-erase', filename: 'clip-erase.mp4', width: 1264, height: 720, fps: 24 });
  render(<SceneCard project={project} scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>);
  show('Clip');
  fireEvent.click(screen.getByRole('button', { name: 'Erase object' }));
  expect(await screen.findByRole('button', { name: 'Start VOID erase' })).toBeInTheDocument();
});

// Uniquely catches a clip in flight blocking another render on the shot, or its placeholder take
// going missing (#15128); a request still on its way holds Render so a double tap sends nothing twice.
describe('clip renders in flight', () => {
  it('keeps Render open while clips render and shows each as a placeholder take', () => {
    const scene = { sceneId: 's1', prompt: 'A boat turns', referenceImageId: 'start.png', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    const props = { scene, position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }, media: { falVideoSettings: { backend: 'grok' }, generatingVideo: true } };
    const { rerender } = render(<SceneCard {...props} media={{ ...props.media, videoJobs: [
      { key: 'r1', jobId: 'job-local', label: 'local', running: true, progress: 0.25 },
      { key: 'r2', jobId: 'job-grok', label: 'grok', running: false, progress: null },
    ] }}/>);
    const placeholders = screen.getAllByTestId('pending-take').map((tile) => tile.textContent);
    expect(placeholders).toEqual(['Rendering local…25%', 'Rendering grok…Queued']);
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    expect(onGenerateVideo).toHaveBeenCalledTimes(1);
    rerender(<SceneCard {...props} media={{ ...props.media, videoJobs: [{ key: 'r3', jobId: null, label: 'grok', running: false, progress: null }] }}/>);
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
  });

  // Catches a busy provider's resend loop being impossible to stop from the shot, or a request
  // still on its way (no queue job yet) offering a Cancel that has nothing to cancel.
  it('cancels a clip waiting to resend from the shot header', async () => {
    const scene = { sceneId: 's1', prompt: 'A boat turns', referenceImageId: 'start.png', startSec: 0, endSec: 4, takes: [] };
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }} media={{ falVideoSettings: { backend: 'grok' }, generatingVideo: true, videoJobs: [
      { key: 'r1', jobId: 'job-busy', label: 'gemini', running: true, progress: 0.03, retry: { attempt: 2, of: 4, inMs: 90_000, reason: 'busy' } },
      { key: 'r2', jobId: null, label: 'grok', running: false, progress: null },
    ] }}/>);
    expect(screen.getAllByTestId('scene-render-progress')[0].textContent).toContain('busy · retry 2/4 in 2 min');
    expect(screen.getAllByRole('button', { name: 'Cancel video (gemini) render' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel video (gemini) render' }));
    expect(cancelMediaJob).toHaveBeenCalledWith('job-busy', { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel video (gemini) render' })).toBeDisabled());
  });
});

describe('shot details', () => {
  // Catches the sheet's details being unreachable from the shot editor, an edit not saving to the shared record,
  // the switch not saving, or the details not landing in the clip prompt.
  it('edits the shot sheet details in place and adds them to the clip prompt when switched on', () => {
    const onSave = vi.fn();
    const project = { id: 'mv-1', cameras: [{ id: 'snap', name: 'Snapshot camera', kind: 'in-world' }], concept: { subjects: [{ kind: 'character', name: 'Ada' }] } };
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, prompt: 'they laugh', takes: [], shotSheet: { emotion: 'Playful' } });
      return <SceneCard scene={scene} project={{ ...project, scenes: [scene] }} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    render(<Harness />);
    const group = screen.getByTestId('shot-group-details');
    expect(within(group).getByRole('combobox', { name: 'Emotion' })).toHaveValue('Playful');
    fireEvent.change(within(group).getByLabelText('Capture camera'), { target: { value: 'snap' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { shotSheet: { emotion: 'Playful', cameraId: 'snap' } });
    fireEvent.click(within(group).getByRole('checkbox', { name: 'Use these details in the prompts' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { shotSheet: { emotion: 'Playful', cameraId: 'snap', promptFromSheet: true } });
    show('Clip');
    const inputs = screen.getByTestId('render-inputs');
    expect(within(inputs).getByRole('button', { name: '+ Emotion' })).toBeInTheDocument();
    expect(within(inputs).getByRole('button', { name: '+ Camera' })).toBeInTheDocument();
  });
});

describe('shot prompt save-on-blur', () => {
  const base = { sceneId: 's1', startSec: 0, endSec: 4, prompt: 'old prompt', takes: [] };
  function Harness({ initial, onSave }) {
    const [scene, setScene] = useState(initial);
    return <SceneCard scene={scene} project={{ id: 'mv-1', scenes: [scene] }} position={{ index: 0 }} media={{ falVideoSettings: { backend: 'local' } }} actions={{ onEditLocal: (_id, patch) => setScene((c) => ({ ...c, ...patch })), onSave: onSave }}/>;
  }
  const renderCard = (scene, onSave) => render(<Harness initial={scene} onSave={onSave} />);

  it('does not save an untouched prompt that a newer copy replaced', () => {
    const onSave = vi.fn();
    const { rerender } = renderCard(base, onSave);
    const newer = { ...base, prompt: 'newer prompt' };
    rerender(<SceneCard scene={newer} project={{ id: 'mv-1', scenes: [newer] }} position={{ index: 0 }} media={{ falVideoSettings: { backend: 'local' } }} actions={{ onEditLocal: vi.fn(), onSave: onSave }}/>);
    const box = screen.getAllByLabelText(/shot prompt|clip prompt/i).find((el) => el.tagName === 'TEXTAREA');
    fireEvent.focus(box);
    fireEvent.blur(box);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('saves the typed prompt on blur', () => {
    const onSave = vi.fn();
    renderCard(base, onSave);
    const box = screen.getAllByLabelText(/shot prompt|clip prompt/i).find((el) => el.tagName === 'TEXTAREA');
    fireEvent.change(box, { target: { value: 'typed prompt' } });
    fireEvent.blur(box);
    expect(onSave).toHaveBeenCalledWith('s1', { prompt: 'typed prompt' });
  });
});

// Catches a separate completion flag, lost sheet details, duplicate saves, and a failed save showing Done.
it('saves the shared Done marker and rolls back failed saves without losing other details', async () => {
  let settle;
  const onSave = vi.fn(() => new Promise(resolve => { settle = resolve; }));
  function Harness({ locked = false }) {
    const [scene, setScene] = useState({ sceneId: 's1', label: 'Shot 1', startSec: 0, endSec: 3, takes: [], shotSheet: { location: 'Park', checked: false } });
    return <SceneCard scene={scene} position={{ index: 0 }} locked={locked} actions={{ onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave: onSave, onSetDone: (id, checked) => onSave(id, { shotSheet: { ...scene.shotSheet, checked } }).then(saved => { if (saved) setScene(current => ({ ...current, shotSheet: { ...current.shotSheet, checked } })); return saved; }) }}/>;
  }
  const { rerender } = render(<Harness />);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Done' }));
  expect(onSave).toHaveBeenCalledWith('s1', { shotSheet: { location: 'Park', checked: true } });
  expect(screen.getByRole('checkbox', { name: 'Saving…' })).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Saving…' }));
  expect(onSave).toHaveBeenCalledTimes(1);
  await act(async () => settle(true));
  expect(screen.getByRole('checkbox', { name: 'Done' })).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Done' }));
  await act(async () => settle(false));
  expect(screen.getByRole('checkbox', { name: 'Done' })).toBeChecked();
  rerender(<Harness locked />);
  expect(screen.getByRole('checkbox', { name: 'Done' })).toBeDisabled();
});

// Uniquely catches the card losing its draft/final choice, sending a render without its tier,
// pricing both tiers alike, offering tiers on an untiered lane, or a take hiding its tier (#16136).
describe('Render draft and Render final', () => {
  const scene = { sceneId: 's1', prompt: 'A boat turns', referenceImageId: 'start.png', startSec: 0, endSec: 4,
    videoHistoryId: 'clip-d', takes: [
      { takeId: 't1', kind: 'image', assetId: 'start.png', status: 'selected' },
      { takeId: 'v1', kind: 'video', assetId: 'clip-d', status: 'selected', tier: 'draft' },
      { takeId: 'v2', kind: 'video', assetId: 'clip-f', status: 'candidate', tier: 'final' },
      { takeId: 'v3', kind: 'video', assetId: 'clip-x', status: 'candidate' },
    ] };
  const usd = (el) => Number(el.textContent.match(/\$([\d.]+)/)[1]);

  it('offers both tiers with their prices on a tiered hosted model and sends the one picked', () => {
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ lipSyncBackend: "fal", falVideoSettings: { backend: 'fal', falModelId: 'bytedance/seedance-2.5/image-to-video' } }}/>);
    const draft = screen.getByTestId('render-draft');
    const final = screen.getByTestId('render-final');
    expect(draft.textContent).toContain('480p');
    expect(final.textContent).toContain('1080p');
    expect(usd(final)).toBeGreaterThan(usd(draft));
    expect(screen.queryByRole('button', { name: /^Render( again)?$/ })).toBeNull();
    fireEvent.click(draft);
    expect(onGenerateVideo).toHaveBeenLastCalledWith(scene, expect.objectContaining({ tier: 'draft' }));
    fireEvent.click(final);
    expect(onGenerateVideo).toHaveBeenLastCalledWith(scene, expect.objectContaining({ tier: 'final' }));
    expect(screen.getAllByTestId('take-tier').map((el) => el.textContent)).toEqual(['Draft', 'Final']);
  });

  // Uniquely catches a failed Render final retrying at the saved resolution (#16178).
  it('Retry repeats the failed tier, defaulting to draft, and sends none on a local model', () => {
    const fal = { lipSyncBackend: 'fal', falVideoSettings: { backend: 'fal', falModelId: 'bytedance/seedance-2.5/image-to-video' } };
    const failed = (tier) => ({ ...scene, lastFailure: { lane: 'video', error: 'boom', at: '2026-10-05T00:00:00.000Z', ...(tier ? { tier } : {}) } });
    const onGenerateVideo = vi.fn();
    const renderCard = (sceneProp, media) => render(<SceneCard scene={sceneProp} position={{ index: 0 }} media={media} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }}/>);
    const first = renderCard(failed('final'), fal);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateVideo).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ tier: 'final' }));
    first.unmount();
    const second = renderCard(failed(null), fal);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateVideo).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ tier: 'draft' }));
    second.unmount();
    renderCard(failed('final'), { lipSyncBackend: 'local', falVideoSettings: { backend: 'local' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateVideo.mock.calls.at(-1)[1]).not.toHaveProperty('tier');
  });

  it('keeps the single Render on a local model', () => {
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo: onGenerateVideo }} media={{ lipSyncBackend: "local", falVideoSettings: { backend: 'local' } }}/>);
    expect(screen.queryByTestId('render-draft')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    expect(onGenerateVideo.mock.calls[0][1]).not.toHaveProperty('tier');
  });
});

it('edits a catalog shot plan and opens either reference picker inside Cast & Sets', async () => {
  const onSave = vi.fn(async () => true);
  const onEditLocal = vi.fn();
  const scene = {
    sceneId: 's1', startSec: 0, endSec: 4, prompt: 'The figure waits', referenceImageId: 'still.png',
    shotSheet: { characters: ['Kit'], location: 'Workshop', checked: true },
    frameReferenceIds: [], clipReferenceIds: [],
  };
  const project = {
    id: 'mv-example', scenes: [scene], castAndSets: { source: 'catalog' },
    concept: { subjects: [
      { id: 'kit', kind: 'character', name: 'Kit' },
      { id: 'lane', kind: 'character', name: 'Lane' },
      { id: 'lamp', kind: 'object', name: 'Table lamp' },
    ] },
    visualSpec: { references: [{ id: 'test-lamp', imageId: 'lamp.png', role: 'prop', label: 'Lamp image' }] },
  };
  const catalog = { checkin: { shotReferenceSubjects: { s1: { frameMode: 'Picked', clipMode: 'Picked', subjects: [] } } } };
  render(<SceneCard scene={scene} project={project} catalog={catalog} media={{ falVideoSettings: { backend: 'grok' } }} actions={{ onEditLocal: onEditLocal, onSave: onSave }}/>);
  const card = within(screen.getByRole('region', { name: 'Cast and sets for this shot' }));
  fireEvent.click(card.getByRole('button', { name: 'Edit cast, location & objects' }));
  fireEvent.click(card.getByRole('button', { name: 'Remove Kit from cast' }));
  expect(onSave).toHaveBeenLastCalledWith('s1', { shotSheetFields: { characters: [] }, omittedCatalogSubjectIds: ['kit'] });
  const addObject = card.getByRole('combobox', { name: 'Add object' });
  await waitFor(() => expect(addObject.disabled).toBe(false));
  fireEvent.change(addObject, { target: { value: 'lamp' } });
  expect(onSave).toHaveBeenLastCalledWith('s1', { shotSheetFields: { objectIds: ['lamp'] } });
  await waitFor(() => expect(addObject.disabled).toBe(false));
  fireEvent.change(card.getByLabelText('Shot-sheet location'), { target: { value: 'Pier' } });
  fireEvent.click(card.getByRole('button', { name: 'Save location' }));
  expect(onSave).toHaveBeenLastCalledWith('s1', { shotSheetFields: { location: 'Pier' } });
  await waitFor(() => expect(addObject.disabled).toBe(false));

  fireEvent.click(card.getByRole('button', { name: 'Frame references · Picked' }));
  expect(card.getByRole('group', { name: 'References selected for the frames' })).toBeTruthy();
  fireEvent.click(card.getByRole('button', { name: 'Clip references · Picked' }));
  expect(card.queryByRole('group', { name: 'References selected for the frames' })).toBeNull();
  const clipPicks = within(card.getByRole('group', { name: 'Clip references' }));
  fireEvent.click(clipPicks.getByRole('button', { name: 'Add' }));
  fireEvent.click(screen.getByRole('button', { name: 'Lamp image' }));
  await waitFor(() => expect(onSave).toHaveBeenLastCalledWith('s1', { clipReferenceIds: ['test-lamp'] }));
});
