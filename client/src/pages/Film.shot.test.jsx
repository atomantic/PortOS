import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  cabinLine, closeButton, closeShotEditor, expectShotEditor, gradedStage, kodakTile, open, openFilm, openPanel, openPromptTools, openShotEditor, panel, savedWork, settleFilm, shotEditor, slotsSaved, stepShot, visualPrompt,
} from '../test/filmPageMocks.jsx';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import { filmLookPreset } from '../lib/filmLook.js';

it('moves a crop in the live cut, saves it once and returns to project framing without touching the source', async () => {
  const frame = { aspect: '9:16', height: 1920, fit: 'crop', sourceAspect: '16:9' };
  const shots = { pier: { mirror: true } };
  let rev = 0;
  saveWritersRoomFinishing.mockImplementation(async (_id, _draft, data) => ({ ...data, revision: `f${++rev}` }));
  await openFilm(savedWork({ finishing: { frame, shots } }));
  const stage = panel('stage').getByRole('img', { name: 'Frame' });
  expect(stage).toHaveStyle({ objectFit: 'cover', objectPosition: '50% 50%' });
  const drawer = openShotEditor();
  const picture = drawer.getByRole('img', { name: 'Frame' });
  Object.defineProperties(picture, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
  fireEvent.load(picture);
  const control = drawer.getByLabelText('Shot framing');
  const slider = drawer.getByRole('slider', { name: 'Horizontal' });
  fireEvent.change(slider, { target: { value: '100' } });
  expect(control).toHaveValue('crop');
  expect(picture).toHaveStyle({ objectPosition: '0% 50%', transform: 'scaleX(-1)' });
  expect(stage).toHaveStyle({ objectPosition: '0% 50%' });
  expect(saveWritersRoomFinishing).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider);
  await slotsSaved();
  expect(saveWritersRoomFinishing).toHaveBeenCalledExactlyOnceWith('example', 'one', expect.objectContaining({
    frame, shots: { pier: { mirror: true, framing: { fit: 'crop', x: 100, y: 50 } } },
  }), { silent: true });
  fireEvent.click(drawer.getByRole('button', { name: 'Center' }));
  await slotsSaved();
  expect(stage).toHaveStyle({ objectPosition: '50% 50%' });
  fireEvent.change(control, { target: { value: 'fit' } });
  await slotsSaved();
  expect(stage.style.objectFit).toBe('');
  // It keeps its place, so that choosing a crop or a move shifts nothing below.
  expect(drawer.getByRole('slider', { name: 'Horizontal' })).toBeDisabled();
  fireEvent.change(control, { target: { value: 'project' } });
  await slotsSaved();
  expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', expect.objectContaining({ frame, shots }), { silent: true });
  expect(stage).toHaveStyle({ objectFit: 'cover', objectPosition: '50% 50%' });
});

it('saves a move of the crop once per change, and takes it back with one Undo (#28325)', async () => {
  let rev = 0;
  saveWritersRoomFinishing.mockImplementation(async (_id, _draft, data) => ({ ...data, revision: `f${++rev}` }));
  await openFilm(savedWork());
  const stage = panel('stage').getByRole('img', { name: 'Frame' });
  const drawer = openShotEditor();
  const picture = drawer.getByRole('img', { name: 'Frame' });
  Object.defineProperties(picture, { naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 } });
  fireEvent.load(picture);
  const savedFraming = () => saveWritersRoomFinishing.mock.lastCall[2].shots.pier?.framing;
  fireEvent.click(drawer.getByRole('checkbox', { name: 'Move during the shot' }));
  await slotsSaved();
  expect(savedFraming()).toEqual({ fit: 'crop', x: 50, y: 50, to: { x: 50, y: 50, zoom: 1 } });
  // Changes in quick succession are one Undo step.
  const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  const zoom = drawer.getByRole('slider', { name: 'Zoom at the end' });
  for (const value of ['110', '120', '130']) fireEvent.change(zoom, { target: { value } });
  expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1);
  // The Stage is parked on the start, the editor rests on the end.
  expect(stage.style.transform).toBe('');
  expect(Number(picture.style.transform.slice(6, -1))).toBeGreaterThan(1.299);
  fireEvent.pointerUp(zoom);
  await slotsSaved();
  expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2);
  expect(savedFraming().to.zoom).toBe(1.3);
  fireEvent.click(drawer.getByRole('button', { name: /^Undo/ }));
  await slotsSaved();
  expect(savedFraming().to.zoom).toBe(1);
  later.mockRestore();
});

describe('Film shot prompt', () => {
  it('saves an edited prompt on blur, keeps it across a shot change and clears it on Reset to script', async () => {
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f1', filmLook, shots }));
    open('/film/example/shot/cabin', savedWork());
    await waitFor(cabinLine);
    openPromptTools();
    const input = visualPrompt();
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.blur(input);
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: null, shots: { cabin: { prompt: 'Slow push in.' } }, baseRevision: null,
    }, { silent: true }));
    stepShot('previous');
    stepShot('next');
    openPromptTools();
    expect(visualPrompt().value).toBe('Slow push in.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to script' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', {
      filmLook: null, shots: {}, baseRevision: 'f1',
    }, { silent: true }));
    expect(visualPrompt().value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
  });
});

describe('Film look and start/mid/end shot effects', () => {
  // A finishing save that carries `shot` for the pier shot.
  const savedPier = async (shot, rest) => {
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      ...rest, shots: expect.objectContaining({ pier: expect.objectContaining(shot) }),
    }), { silent: true }));
    await slotsSaved();
  };

  it('keeps effects open across shot steps and lets the editor retry a failed settings save', async () => {
    saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Save interrupted'))
      .mockImplementation(async (_id, _draft, data) => ({ ...data, revision: 'f1' }));
    await openFilm(savedWork());
    openPanel('shots');
    fireEvent.click(screen.getByRole('button', { name: 'Review takes for shot 1' }));
    fireEvent.click(shotEditor().getByRole('button', { name: /Shot effects/ }));
    fireEvent.keyDown(closeButton(), { key: 'ArrowRight' });
    await expectShotEditor('cabin');
    const drawer = shotEditor();
    expect(drawer.getByRole('button', { name: /Shot effects/ })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(drawer.getByRole('button', { name: 'Add effect' }));
    const error = await drawer.findByText(/Shot settings not saved/);
    expect(error).toHaveTextContent('Save interrupted');
    fireEvent.click(drawer.getByRole('button', { name: 'Retry' }));
    await slotsSaved();
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2);
    expect(saveWritersRoomFinishing.mock.calls[1][2].shots.cabin.glitches).toEqual([{ atSec: 3, style: 'color-block' }]);
    expect(error).not.toBeInTheDocument();
  });

  it('repaints a paused signal as the dock and shot editor sliders move, saving only on release', async () => {
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draft, data) => ({ ...data, revision: `f${++rev}` }));
    await openFilm(savedWork());
    openPanel('effects');
    fireEvent.click(screen.getByRole('button', { name: 'Add Signal tuning at the playhead' }));
    const signal = { atSec: 0, style: 'signal-tune', wholeShot: true };
    await savedPier({ glitches: [signal] });
    const stage = panel('stage');
    expect(stage.getByTestId('animatic-glitch')).toBeInTheDocument();
    const strength = screen.getByRole('slider', { name: /Effect 1 strength/ });
    fireEvent.change(strength, { target: { value: '0' } });
    expect(stage.queryByTestId('animatic-glitch')).toBeNull();
    fireEvent.change(strength, { target: { value: '0.8' } });
    expect(stage.getByTestId('animatic-glitch')).toBeInTheDocument();
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(strength);
    await savedPier({ glitches: [{ ...signal, strength: 0.8 }] });

    openPanel('shots');
    fireEvent.click(screen.getByRole('button', { name: 'Edit effects for shot 1' }));
    const drawer = shotEditor();
    expect(drawer.getByTestId('animatic-glitch')).toBeInTheDocument();
    const slider = drawer.getByRole('slider', { name: /Effect 1 strength/ });
    fireEvent.change(slider, { target: { value: '0' } });
    expect(drawer.queryByTestId('animatic-glitch')).toBeNull();
    expect(stage.getByTestId('animatic-glitch')).toBeInTheDocument();
    fireEvent.change(slider, { target: { value: '0.6' } });
    expect(drawer.getByTestId('animatic-glitch')).toBeInTheDocument();
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2);
    fireEvent.pointerUp(slider);
    await savedPier({ glitches: [{ ...signal, strength: 0.6 }] });
  });

  it('keeps the outgoing picture in a Sync roll when Field stack starts on the first incoming frame', async () => {
    const shots = {
      pier: { wipeOut: { style: 'sync-roll', lengthSec: 0.5 } },
      cabin: { glitches: [{ atSec: 0, style: 'field-stack' }] },
    };
    const activeDraftBody = 'EXT. PIER - DAY\n\n[[SHOT pier 4s]]\n[[TAKE pier.png]]\nA boat drifts.\n\nINT. CABIN - DAY\n\n[[SHOT cabin 3s]]\n[[TAKE cabin.png]]\nA door opens.';
    // Trace the first picture copied into each canvas, including the wipe's two offscreen buffers.
    const first = new WeakMap();
    const spies = [
      vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true),
      vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(320),
      vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(180),
      vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 }),
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
        return {
          fillRect() {}, save() {}, restore() {}, setTransform() {}, translate() {}, scale() {}, rotate() {},
          drawImage: (source) => { if (!first.has(this)) first.set(this, source); },
        };
      }),
    ];
    try {
      open('/film/example/shot/cabin', savedWork({ finishing: { shots } }, { activeDraftBody }));
      const glitch = await screen.findByTestId('animatic-glitch');
      await settleFilm();
      const wipe = screen.getByTestId('animatic-wipe');
      expect(glitch.style.visibility).toBe('visible');
      expect(first.get(glitch)).toBe(wipe);
      expect(first.get(first.get(wipe)).src).toMatch(/pier\.png$/);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('centers three editable signal faults on the Film shot and keeps their timing when switching a style', async () => {
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({
      revision: `f${++rev}`, filmLook, shots,
    }));
    await openFilm(savedWork());
    openPanel('shots');
    fireEvent.click(screen.getByRole('button', { name: 'Edit effects for shot 1' }));
    const drawer = shotEditor();
    fireEvent.click(drawer.getByRole('button', { name: 'Signal loss' }));
    const glitches = [
      { atSec: 1.5, style: 'sync-fold', lengthSec: 0.25, strength: 0.6 },
      { atSec: 1.75, style: 'field-stack', lengthSec: 0.5, strength: 0.9 },
      { atSec: 2.25, style: 'chroma-unlock', lengthSec: 0.25, strength: 0.65 },
    ];
    await savedPier({ glitches });
    const style = drawer.getByLabelText('Effect 2 style');
    expect(style).toHaveAccessibleDescription(/same shot wraps vertically/);
    fireEvent.change(style, { target: { value: 'raster-contour' } });
    await savedPier({ glitches: [glitches[0], { ...glitches[1], style: 'raster-contour' }, glitches[2]] });
    expect(style).toHaveAccessibleDescription(/bend the scanlines/);
  });

  it('edits the selected shot’s entry, middle and exit from Shots and keeps them in sync with the Stage and Effects panel', async () => {
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({
      revision: `f${++rev}`, filmLook, shots,
    }));
    open('/film/example/shot/cabin', savedWork());
    await waitFor(cabinLine);
    openPanel('shots');
    const effects = () => screen.getByRole('button', { name: 'Edit effects for shot 1' });
    fireEvent.click(effects());
    const drawer = shotEditor();
    fireEvent.change(drawer.getByLabelText('Effect in'), { target: { value: 'vhs-tear' } });
    await savedPier({ transitionIn: 'vhs-tear' });
    fireEvent.click(drawer.getByRole('button', { name: 'Add effect' }));
    await savedPier({ glitches: [{ atSec: 2, style: 'color-block' }] });
    fireEvent.change(drawer.getByLabelText('Effect 1 style'), { target: { value: 'camera-flash' } });
    await savedPier({ glitches: [{ atSec: 2, style: 'camera-flash' }] });
    fireEvent.change(drawer.getByLabelText('Effect out'), { target: { value: 'focus-smear' } });
    await savedPier({ transitionOut: 'focus-smear' });
    fireEvent.change(drawer.getByLabelText('Into next shot'), { target: { value: 'fade-black' } });
    await savedPier({
      transitionIn: 'vhs-tear', transitionOut: 'focus-smear', glitches: [{ atSec: 2, style: 'camera-flash' }],
      cutEffect: expect.objectContaining({ style: 'fade-black', enabled: true }),
    });
    closeShotEditor();
    expect(effects()).toHaveTextContent('4');
    expect(screen.getByTestId('film-cut-fade')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review takes for shot 2' }));
    fireEvent.click(shotEditor().getByRole('button', { name: /Shot effects/ }));
    expect(shotEditor().getByLabelText('At the end')).toHaveValue('');
    expect(shotEditor().queryByLabelText('Effect 1 style')).toBeNull();
    closeShotEditor();
    stepShot('previous');
    openPanel('effects');
    expect(screen.getByRole('tab', { name: /Effects/ })).toHaveTextContent('4');
  });

  it('applies a shared Kodak film look to the Stage, supports per-shot overrides, and saves start/mid/end shot effects', async () => {
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({
      revision: `f${++rev}`, filmLook, shots,
    }));
    await openFilm(savedWork());

    // Open Film Look tab, pick Kodak Vision3 500T from visual preset previews, and verify live Stage filter.
    openPanel('look');
    fireEvent.click(kodakTile());
    const vision500t = filmLookPreset('kodak-vision3-500t');
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: vision500t, shots: {}, baseRevision: null,
    }, { silent: true }));
    expect(gradedStage()).not.toBeNull();
    // Stage toggle lets the editor compare clean vs graded.
    const stageToggle = screen.getByRole('button', { name: 'Film look' });
    expect(stageToggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(stageToggle);
    expect(stageToggle).toHaveAttribute('aria-pressed', 'false');
    expect(gradedStage()).toBeNull();
    fireEvent.click(stageToggle);
    expect(gradedStage()).not.toBeNull();

    // Open Effects tab, add a mid-shot effect at the playhead and configure start/end cut effects.
    openPanel('effects');
    fireEvent.click(screen.getByRole('button', { name: 'Add Camera flash at the playhead' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: vision500t,
      shots: { pier: { glitches: [{ atSec: 0, style: 'camera-flash' }] } },
      baseRevision: 'f1',
    }, { silent: true }));
    // In-shot selection opens the shot's full start/mid/end effect controls (transitions, wipes, cut handover).
    expect(screen.getByLabelText('Effect in')).toBeInTheDocument();
    expect(screen.getByLabelText('Effect out')).toBeInTheDocument();
    expect(screen.getByLabelText('Into next shot')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Effect in'), { target: { value: 'push-left' } });
    await savedPier({ wipeIn: { style: 'push-left' } });
    fireEvent.change(screen.getByLabelText('Into next shot'), { target: { value: 'fade-black' } });
    await savedPier({ cutEffect: expect.objectContaining({ style: 'fade-black', enabled: true }) });
    // Stage renders both the glitch canvas and the cut-fade overlay for the saved shot effects.
    const glitch = screen.getByTestId('animatic-glitch');
    // The glitch paints an opaque picture. Both cut handovers must paint over it.
    for (const id of ['film-cut-incoming', 'film-cut-fade']) {
      const overlay = screen.getByTestId(id);
      expect(overlay.parentElement).toBe(glitch.parentElement);
      expect(glitch.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // Per-shot film look override lets one shot use a different film stock (e.g. Super 8 Tri-X B&W).
    openPanel('look');
    fireEvent.click(screen.getByRole('button', { name: 'This shot' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Film look' }), { target: { value: 'super8-trix' } });
    await savedPier({ filmLook: filmLookPreset('super8-trix') }, { filmLook: vision500t });
  });

  it('captures the live playhead video take frame for Film Look previews and preset tiles on video-only shots', async () => {
    const videoOnlyDraft = {
      id: 'video-only',
      title: 'Night Drive',
      activeDraftVersionId: 'one',
      drafts: [{ id: 'one' }],
      activeDraftBody: `Title: Night Drive

EXT. HIGHWAY - NIGHT

[[SHOT road 5s | Tracking shot.]]
[[TAKE highway.mp4 | Driving clip]]
Headlights sweep the asphalt.`,
    };
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,FILMPLAYHEAD');
    try {
      open('/film/video-only', videoOnlyDraft);
      const video = await screen.findByLabelText('Driving clip');
      Object.defineProperties(video, {
        readyState: { value: 4, configurable: true },
        videoWidth: { value: 1920, configurable: true },
        videoHeight: { value: 1080, configurable: true },
      });
      fireEvent.loadedData(video);

      openPanel('look');
      expect(await screen.findByTestId('film-look-image')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
      expect(screen.getByLabelText('Sample')).toHaveValue('');
      expect(kodakTile().querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
    } finally {
      toDataURL.mockRestore();
    }
  });
});

