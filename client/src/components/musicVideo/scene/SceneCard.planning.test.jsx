import { GROK_MAX, show } from './SceneCard.testFixtures.jsx';
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import SceneCard from './SceneCard.jsx';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

beforeAll(warmSceneCard, 30000);

// Each test starts from the project setting for the last Render on pick.
beforeEach(() => {
  localStorage.clear();
  useVideoFileSrc.mockReturnValue({});
  previewVideoPrompt.mockClear();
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

describe('failure banner names the backend and opens the job (#24582)', () => {
  it('shows mode/model and an Open job link beside Retry; omits both for legacy failures', () => {
    const scene = { sceneId: 's1', startSec: 0, endSec: 5, referenceImageId: 'frame.png', takes: [],
      lastFailure: { lane: 'video', error: 'boom', at: '2026-10-05T00:00:00.000Z', jobId: 'job-123', mode: 'fal', model: 'example-model' } };
    const props = { position: { index: 0 }, actions: { onEditLocal: vi.fn(), onSave: vi.fn() } };
    const { rerender } = render(<MemoryRouter><SceneCard scene={scene} {...props} /></MemoryRouter>);
    expect(screen.getByTestId('scene-failure-backend')).toHaveTextContent('fal · example-model');
    expect(screen.getByRole('link', { name: 'Open job' })).toHaveAttribute('href', '/media/video?job=job-123');
    const { jobId: _j, mode: _m, model: _mo, ...legacy } = scene.lastFailure;
    rerender(<MemoryRouter><SceneCard scene={{ ...scene, lastFailure: legacy }} {...props} /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Open job' })).toBeNull();
    expect(screen.queryByTestId('scene-failure-backend')).toBeNull();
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
  it('cuts on film time, sends the correct media time and never merges across the music cue', async () => {
    const intro = { sceneId: 'before', preMusic: { durationSec: 3 }, takes: [] };
    const intro2 = { ...intro, sceneId: 'before2', preMusic: { durationSec: 5 } };
    const project = { scenes: [intro, intro2, scene] };
    const actions = { ...props.actions, onMove: vi.fn(), onSplit: vi.fn(), onMergeNext: vi.fn(), onMergePrevious: vi.fn() };
    const card = (index) => <SceneCard key={index} project={project} scene={project.scenes[index]} position={{ index }} actions={actions} />;
    const { rerender } = render(card(1));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Merge over previous' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Merge with next' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Move later' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Split shot' }));
    expect(screen.getByRole('slider', { name: 'Split at' })).toHaveAttribute('min', '3.5');
    fireEvent.click(screen.getByRole('button', { name: 'Split here' }));
    expect(actions.onSplit).toHaveBeenLastCalledWith('before2', null, 5.5);
    rerender(card(2));
    expect(screen.queryByRole('button', { name: 'Merge over previous' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Split shot' }));
    expect(screen.getByRole('slider', { name: 'Split at' })).toHaveValue('10');
    fireEvent.click(screen.getByRole('button', { name: 'Split here' }));
    expect(actions.onSplit).toHaveBeenLastCalledWith('s1', null, 2);
  });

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
