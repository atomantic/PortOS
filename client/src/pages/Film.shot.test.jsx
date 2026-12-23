import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import {
  cabinLine, gradedStage, kodakTile, open, openFilm, openPanel, openPromptTools, savedWork, stepShot, visualPrompt,
} from '../test/filmPageMocks.jsx';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import { filmLookPreset } from '../lib/filmLook.js';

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
  const savedPier = (shot, rest) => waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
    ...rest, shots: expect.objectContaining({ pier: expect.objectContaining(shot) }),
  }), { silent: true }));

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
    expect(document.querySelector('[data-testid="animatic-glitch"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="film-cut-fade"]')).not.toBeNull();

    // Per-shot film look override lets one shot use a different film stock (e.g. Super 8 Tri-X B&W).
    openPanel('look');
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

