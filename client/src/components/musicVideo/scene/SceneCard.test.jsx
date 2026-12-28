import { show } from './SceneCard.testFixtures.jsx';
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SceneCard from './SceneCard.jsx';
import { previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { cancelMediaJob } from '../../../services/apiMediaJobs.js';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

beforeAll(warmSceneCard, 30000);

// Each test starts from the project setting for the last Render on pick.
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
  const alternateCard = screen.getByRole('button', { name: `Use ${kind === 'image' ? 'frame' : 'clip'} take 1` }).closest('li');
  fireEvent.click(within(alternateCard).getByRole('button', { name: `More actions for ${kind === 'image' ? 'frame' : 'clip'} take 1` }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move', exact: true }));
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
    musicVideo: expect.objectContaining({ projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true, songAudio: false }),
  }), { silent: true }));
});

// #24586: every renderer's "Sent to the model" is the server's preview of the body Render posts.
it.each(['fal', 'runway', 'higgsfield', 'google', 'gemini'])('previews the %s shot from the server with the body Render posts', async (backend) => {
  const scene = { sceneId: 's1', startSec: 0, endSec: 8, prompt: 'A person waves', referenceImageId: 'still.png', takes: [] };
  render(<SceneCard scene={scene} project={{ id: 'mv-1', scenes: [scene] }} position={{ index: 0 }} media={{ lipSyncBackend: backend, falVideoSettings: { backend } }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn() }}/>);
  await waitFor(() => expect(previewVideoPrompt).toHaveBeenCalledWith(expect.objectContaining({
    backend, prompt: 'A person waves', sourceImageFile: 'still.png',
    musicVideo: expect.objectContaining({ projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true }),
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

  it('names an end-frame failure and Retry renders the end frame, not the start frame (#24607)', () => {
    const onGenerateFrame = vi.fn();
    const onGenerateEndFrame = vi.fn();
    const scene = { sceneId: 's1', shotMode: 'performance', startSec: 0, endSec: 5, referenceImageId: 'frame.png', endFramePrompt: 'pencil sketch', takes: [],
      lastFailure: { lane: 'image', slot: 'end', error: 'sketch broke', at: '2026-10-05T00:00:00.000Z' } };
    render(<SceneCard scene={scene} position={{ index: 0 }} media={{ lipSyncBackend: 'fal' }} composition={{ songDurationSec: 30 }}
      actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateFrame, onGenerateEndFrame }} />);
    expect(screen.getByRole('alert').textContent).toMatch(/^End frame render failed: sketch broke/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateEndFrame).toHaveBeenCalledWith(expect.objectContaining({ sceneId: 's1' }));
    expect(onGenerateFrame).not.toHaveBeenCalled();
  });

  it('reads a failure with no slot as a start-frame failure (#24607)', () => {
    const onGenerateFrame = vi.fn();
    const onGenerateEndFrame = vi.fn();
    const scene = { sceneId: 's1', shotMode: 'performance', startSec: 0, endSec: 5, referenceImageId: 'frame.png', takes: [],
      lastFailure: { lane: 'image', error: 'frame broke', at: '2026-10-05T00:00:00.000Z' } };
    render(<SceneCard scene={scene} position={{ index: 0 }} media={{ lipSyncBackend: 'fal' }} composition={{ songDurationSec: 30 }}
      actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateFrame, onGenerateEndFrame }} />);
    expect(screen.getByRole('alert').textContent).toMatch(/^Frame failed: frame broke/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onGenerateFrame).toHaveBeenCalledTimes(1);
    expect(onGenerateEndFrame).not.toHaveBeenCalled();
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
    expect(screen.getByTestId('practice-offer').parentElement).toContainElement(screen.getAllByTestId('scene-render-progress')[0]);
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
