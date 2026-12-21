import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import { filmLookPreset } from '../lib/filmLook.js';

describe('Film shot prompt', () => {
  it('saves an edited prompt on blur, keeps it across a shot change and clears it on Reset to script', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f1', filmLook, shots }));
    open('/film/example/shot/cabin');
    await screen.findByText('Come in.', { selector: 'blockquote' });
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    const input = screen.getByLabelText('Visual prompt for this shot');
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.blur(input);
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: null, shots: { cabin: { prompt: 'Slow push in.' } }, baseRevision: null,
    }, { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    expect(screen.getByLabelText('Visual prompt for this shot').value).toBe('Slow push in.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to script' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', {
      filmLook: null, shots: {}, baseRevision: 'f1',
    }, { silent: true }));
    expect(screen.getByLabelText('Visual prompt for this shot').value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
  });
});

describe('Film look and start/mid/end shot effects', () => {
  it('applies a shared Kodak film look to the Stage, supports per-shot overrides, and saves start/mid/end shot effects', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({
      revision: `f${++rev}`, filmLook, shots,
    }));
    open('/film/example');
    await screen.findByText('A boat drifts.');

    // Open Film Look tab, pick Kodak Vision3 500T from visual preset previews, and verify live Stage filter.
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 500T' }));
    const vision500t = filmLookPreset('kodak-vision3-500t');
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: vision500t, shots: {}, baseRevision: null,
    }, { silent: true }));
    expect(document.querySelector('[data-film-look="exact"]')).not.toBeNull();
    // Stage toggle lets the editor compare clean vs graded.
    const stageToggle = screen.getByRole('button', { name: 'Film look' });
    expect(stageToggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(stageToggle);
    expect(stageToggle).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelector('[data-film-look="exact"]')).toBeNull();
    fireEvent.click(stageToggle);
    expect(document.querySelector('[data-film-look="exact"]')).not.toBeNull();

    // Open Effects tab, add a mid-shot effect at the playhead and configure start/end cut effects.
    fireEvent.click(screen.getByRole('tab', { name: /Effects/ }));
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
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          wipeIn: { style: 'push-left' },
        }),
      }),
    }), { silent: true }));
    fireEvent.change(screen.getByLabelText('Into next shot'), { target: { value: 'fade-black' } });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          cutEffect: expect.objectContaining({ style: 'fade-black', enabled: true }),
        }),
      }),
    }), { silent: true }));
    // Stage renders both the glitch canvas and the cut-fade overlay for the saved shot effects.
    expect(document.querySelector('[data-testid="animatic-glitch"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="film-cut-fade"]')).not.toBeNull();

    // Per-shot film look override lets one shot use a different film stock (e.g. Super 8 Tri-X B&W).
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Film look' }), { target: { value: 'super8-trix' } });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      filmLook: vision500t,
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          filmLook: filmLookPreset('super8-trix'),
        }),
      }),
    }), { silent: true }));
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
      getWritersRoomWork.mockResolvedValue(videoOnlyDraft);
      open('/film/video-only');
      const video = await screen.findByLabelText('Driving clip');
      Object.defineProperties(video, {
        readyState: { value: 4, configurable: true },
        videoWidth: { value: 1920, configurable: true },
        videoHeight: { value: 1080, configurable: true },
      });
      fireEvent.loadedData(video);

      fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
      expect(await screen.findByTestId('film-look-image')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
      expect(screen.getByLabelText('Sample')).toHaveValue('');
      const kodakTile = screen.getByRole('button', { name: 'Kodak Vision3 500T' });
      expect(kodakTile.querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
    } finally {
      toDataURL.mockRestore();
    }
  });
});

