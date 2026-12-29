import { clipRenderOn } from './SceneCard.testFixtures.jsx';
import { useState } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SceneCard from './SceneCard.jsx';
import { previewVideoPrompt } from '../../../services/apiImageVideo.js';
import { useVideoFileSrc } from '../../../hooks/useVideoFileSrc.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';

beforeAll(warmSceneCard, 30000);

// Each test starts from the project setting for the last Render on pick.
beforeEach(() => {
  localStorage.clear();
  useVideoFileSrc.mockReturnValue({});
  previewVideoPrompt.mockClear();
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

  // Uniquely catches a clip whose house rules cannot be left out, or stay out of the clip after it (#25770).
  it('leaves the house rules out of one clip render only', async () => {
    const usual = previewVideoPrompt.getMockImplementation();
    previewVideoPrompt.mockImplementation(async (body) => ({ backend: 'grok', sentPrompt: 'p', promptAdditions: body.musicVideo.houseRules === false ? [] : [{ id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' }] }));
    const scene = { sceneId: 's1', prompt: 'A rider turns', referenceImageId: 'frame.png', startSec: 0, endSec: 4, takes: [] };
    const onGenerateVideo = vi.fn();
    render(<SceneCard scene={scene} project={{ id: 'mv-1', scenes: [scene] }} position={{ index: 0 }} media={{ falVideoSettings: { backend: 'grok' } }} actions={{ onEditLocal: vi.fn(), onSave: vi.fn(), onGenerateVideo }}/>);
    fireEvent.click(await within(screen.getByTestId('render-inputs')).findByRole('checkbox', { name: 'House rules' }));
    await waitFor(() => expect(previewVideoPrompt).toHaveBeenLastCalledWith(expect.objectContaining({ musicVideo: expect.objectContaining({ houseRules: false }) }), { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(onGenerateVideo.mock.calls.map(([, { card }]) => card.houseRules)).toEqual([false, undefined]);
    previewVideoPrompt.mockImplementation(usual);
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
  it('keeps a tracking tear on the cut while switching a timed effect to focus smear', () => {
    const onSave = vi.fn();
    const event = { atSec: 1, style: 'vhs-tear', lengthSec: 0.5, strength: 0.65 };
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 4, takes: [], glitches: [event] });
      return <SceneCard scene={scene} position={{ index: 0 }}
        actions={{ onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave }} />;
    }
    render(<Harness />);
    const out = screen.getByLabelText('Effect out');
    const mid = screen.getByLabelText('Effect 1 style');
    expect([...out.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'VHS and tape', 'Light leaks and film', 'Camera and optics', 'CRT display', 'Shape wipes', 'Pattern wipes', 'Move wipes',
    ]);
    expect([...mid.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      'VHS and tape', 'Light leaks and film', 'Camera and optics', 'CRT display',
    ]);
    for (const field of [out, mid]) {
      expect(within(field).getByText('Tracking tear').value).toBe('vhs-tear');
      expect(within(field).getByText('Focus smear').value).toBe('focus-smear');
    }
    fireEvent.change(out, { target: { value: 'vhs-tear' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { transitionOut: 'vhs-tear' });
    fireEvent.change(mid, { target: { value: 'focus-smear' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ ...event, style: 'focus-smear' }] });
    expect(out.value).toBe('vhs-tear');
    fireEvent.change(out, { target: { value: 'sync-roll' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { transitionOut: null, wipeOut: { style: 'sync-roll' } });
    expect(out).toHaveAccessibleDescription(/incoming shot rolls up/);
    expect(mid).toHaveValue('focus-smear');
    expect(within(mid).queryByText('Sync roll')).toBeNull();
  });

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
  it('adds a full-shot signal, then limits the selected color to a two-frame accent', () => {
    const onSave = vi.fn();
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 0, endSec: 2, takes: [] });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave }} />;
    }
    render(<Harness />);
    const controls = within(screen.getByTestId('scene-glitches'));
    fireEvent.click(controls.getByRole('button', { name: 'Signal tuning' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ style: 'signal-tune', atSec: 0, wholeShot: true }] });
    expect(controls.queryByLabelText('Effect 1 length')).toBeNull();
    fireEvent.change(controls.getByLabelText('Effect 1 Preset'), { target: { value: 'green' } });
    fireEvent.click(controls.getByRole('checkbox', { name: /Whole shot/ }));
    expect(Number(controls.getByLabelText(/^at 0.00s$/).max)).toBeCloseTo(47 / 24, 6);
    fireEvent.change(controls.getByLabelText('Effect 1 length'), { target: { value: '0.083' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [
      { style: 'signal-tune', atSec: 0, lengthSec: 0.083, tuning: expect.objectContaining({ color: '#429469', mix: 94 }) },
    ] });
    fireEvent.change(controls.getByLabelText('Effect 1 style'), { target: { value: 'gate-jump' } });
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ style: 'gate-jump', atSec: 0, lengthSec: 0.083 }] });
  });

  it('fits Signal loss inside a short shot, preserving existing trims and leaving room for individual effects', () => {
    const onSave = vi.fn();
    const existing = { style: 'raster-contour', atSec: 0, lengthSec: 0.208, strength: 0.35 };
    function Harness() {
      const [scene, setScene] = useState({ sceneId: 's1', startSec: 12, endSec: 12.5, takes: [], glitches: [existing] });
      return <SceneCard scene={scene} position={{ index: 0 }} actions={{ onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave }} />;
    }
    render(<Harness />);
    const controls = within(screen.getByTestId('scene-glitches'));
    expect(controls.getByLabelText('Effect 1 length')).toHaveValue('0.208');
    fireEvent.click(controls.getByRole('button', { name: 'Signal loss' }));
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [
      existing,
      { atSec: 0, style: 'sync-fold', lengthSec: 0.125, strength: 0.6 },
      { atSec: 0.125, style: 'field-stack', lengthSec: 0.25, strength: 0.9 },
      { atSec: 0.375, style: 'chroma-unlock', lengthSec: 0.125, strength: 0.65 },
    ] });
    fireEvent.click(controls.getByRole('button', { name: 'Signal loss' }));
    expect(controls.queryByRole('button', { name: 'Signal loss' })).toBeNull();
    expect(controls.getByRole('button', { name: 'Add effect' })).toBeEnabled();
  });

  it('opts an in-shot rewind into picture movement on footage only and preserves the other settings', () => {
    const onSave = vi.fn();
    const glitch = { atSec: 1, style: 'vhs-rewind', lengthSec: 0.5, strength: 0.6 };
    function Harness({ mode, layer, shotMode }) {
      const [glitches, setGlitches] = useState([glitch]);
      const scene = { sceneId: 's1', startSec: 0, endSec: 4, takes: [], visualLayer: layer, shotMode, glitches };
      return <SceneCard scene={scene} project={{ id: 'p1', composition: { mode }, scenes: [scene] }} position={{ index: 0 }}
        actions={{ onEditLocal: (_id, patch) => setGlitches(patch.glitches), onSave }} />;
    }
    const option = /Rewind footage and catch up/;
    const { rerender } = render(<Harness mode="composed" layer="footage" />);
    const control = screen.getByRole('checkbox', { name: option });
    expect(control).toBeEnabled();
    expect(control.checked).toBe(false);
    fireEvent.click(control);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [{ ...glitch, rewindFootage: true }] });
    fireEvent.click(control);
    expect(onSave).toHaveBeenLastCalledWith('s1', { glitches: [glitch] });

    rerender(<Harness mode="composed" layer="still" />);
    const stillControl = screen.getByRole('checkbox', { name: option });
    expect(stillControl).toBeDisabled();
    expect(stillControl).not.toBeChecked();
    expect(screen.getByText(/Unavailable on still shots/)).toBeInTheDocument();

    rerender(<Harness mode="concat" shotMode="performance" />);
    const perfControl = screen.getByRole('checkbox', { name: option });
    expect(perfControl).toBeDisabled();
    expect(perfControl).not.toBeChecked();
    expect(screen.getByText(/Unavailable on lip-sync performance shots/)).toBeInTheDocument();

    rerender(<Harness mode="document" layer="footage" />);
    const docControl = screen.getByRole('checkbox', { name: option });
    expect(docControl).toBeDisabled();
    expect(docControl).not.toBeChecked();
    expect(screen.getByText(/Unavailable in this render mode/)).toBeInTheDocument();
  });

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

it('keeps a shot from moving before the song in a code render style, and says why (#24987)', () => {
  const props = (mode, scene) => ({ scene, position: { index: 0 }, composition: { layered: true }, project: { id: 'mv-x', composition: { mode }, scenes: [scene] }, actions: { onEditLocal: () => {}, onSave: () => {} } });
  const scene = { sceneId: 's1', startSec: 0, endSec: 5, visualLayer: 'code', takes: [] };
  const { unmount } = render(<SceneCard {...props('code', scene)} />);
  expect(screen.getByRole('switch', { name: 'Before the song' }).disabled).toBe(true);
  expect(screen.getByText(/no footage to cut a cold open into/)).toBeTruthy();
  unmount();
  render(<SceneCard {...props('composed', scene)} />);
  expect(screen.getByRole('switch', { name: 'Before the song' }).disabled).toBe(false);
});
