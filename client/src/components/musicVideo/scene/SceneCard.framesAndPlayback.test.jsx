import { clipRenderOn, show } from './SceneCard.testFixtures.jsx';
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SceneCard from './SceneCard.jsx';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { previewVideoPrompt, getUpscalePlan, getVideoHistoryItem, upscaleVideo } from '../../../services/apiImageVideo.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

beforeAll(warmSceneCard, 30000);

// Each test starts from the project setting for the last Render on pick.
beforeEach(() => {
  localStorage.clear();
  useVideoFileSrc.mockReturnValue({});
  previewVideoPrompt.mockClear();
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

  // Catches Trim to clip writing a bare end through the generic patch, which leaves a gap before the next
  // shot and never reaches a linked storyboard; the cut move closes the gap and tells the board.
  it('trims a timed shot by moving its cut instead of patching the end', async () => {
    const onSave = vi.fn();
    const onEditLocal = vi.fn();
    const onMoveEnd = vi.fn(() => Promise.resolve(true));
    const props = { position: { index: 0 }, actions: { onSave: onSave, onEditLocal: onEditLocal, onMoveEnd: onMoveEnd } };
    const midSong = { ...scene, startSec: 8, endSec: 12 };
    const { container } = render(<SceneCard {...props} scene={midSong} project={{ id: 'mv-1', scenes: [midSong] }} />);
    metadata(container.querySelector('video'), 3);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Trim to clip' })); });
    expect(onMoveEnd).toHaveBeenCalledWith('s1', 11);
    expect(onSave).not.toHaveBeenCalled();
    expect(onEditLocal).not.toHaveBeenCalled();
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

describe('mirror a shot', () => {
  // Uniquely catches Mirror saving the wrong shape, or the source clip preview not matching the flipped render.
  it('saves Mirror as a shot setting and flips the source clip preview, also on a lip-sync shot', () => {
    const onSave = vi.fn();
    function Harness({ initial }) {
      const [scene, setScene] = useState(initial);
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene((current) => ({ ...current, ...patch })), onSave: onSave }}/>;
    }
    const { unmount } = render(<Harness initial={{ sceneId: 's1', videoHistoryId: 'clip-1', startSec: 0, endSec: 4, takes: [] }} />);
    const preview = () => screen.getByLabelText('Scene clip preview video');
    expect(preview().style.transform).toBe('');
    fireEvent.click(screen.getByLabelText(/^Mirror/));
    expect(onSave).toHaveBeenLastCalledWith('s1', { mirror: true });
    expect(preview().style.transform).toBe('scaleX(-1)');
    fireEvent.click(screen.getByLabelText(/^Mirror/));
    expect(onSave).toHaveBeenLastCalledWith('s1', { mirror: null });
    expect(preview().style.transform).toBe('');
    unmount();
    render(<Harness initial={{ sceneId: 's2', videoHistoryId: 'clip-1', shotMode: 'performance', startSec: 0, endSec: 4, takes: [] }} />);
    expect(screen.getByLabelText(/^Mirror/)).toBeTruthy();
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
