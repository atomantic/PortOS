import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../services/apiTracks.js', () => ({
  listTrackSummaries: vi.fn(async () => [{ id: 'tape', title: 'Tape room' }]),
}));
const { PreMusicSound, PreMusicTiming } = await import('./ScenePreMusic.jsx');
// The shot editor shows the two halves in its Timing and Sound groups.
const ScenePreMusic = (props) => <><PreMusicTiming {...props} /><PreMusicSound {...props} /></>;

const fieldId = (name) => `field-${name}`;

describe('ScenePreMusic', () => {
  // Uniquely catches a cold-open shot losing its length to the 4 s default, or a layer saved with both sound kinds.
  it('moves a timed shot before the song at its own length, then sets its sound', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<ScenePreMusic fieldId={fieldId} scene={{ sceneId: 's', startSec: 2, endSec: 4.5 }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Before the song' }));
    expect(onChange).toHaveBeenLastCalledWith({ preMusic: { durationSec: 2.5 } });

    const scene = { sceneId: 's', preMusic: { durationSec: 2.5 } };
    rerender(<ScenePreMusic fieldId={fieldId} scene={scene} onChange={onChange} />);
    expect(screen.getByText('Silent')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Clip sound' }));
    expect(onChange).toHaveBeenLastCalledWith({ preMusic: { durationSec: 2.5, clipVolume: 1, layers: [] } });
    fireEvent.click(screen.getByRole('button', { name: /Add sound/ }));
    expect(onChange).toHaveBeenLastCalledWith({ preMusic: { durationSec: 2.5, clipVolume: null,
      layers: [{ effect: 'play-button', atSec: 0, durationSec: null, volume: 1 }] } });

    rerender(<ScenePreMusic fieldId={fieldId} scene={{ sceneId: 's', preMusic: { durationSec: 2.5, layers: [{ effect: 'play-button' }] } }} onChange={onChange} />);
    await screen.findByRole('option', { name: /^Tape room/ });
    fireEvent.change(screen.getByLabelText('Sound 1'), { target: { value: 'track:tape' } });
    expect(onChange).toHaveBeenLastCalledWith({ preMusic: { durationSec: 2.5, clipVolume: null,
      layers: [{ trackId: 'tape', atSec: 0, durationSec: null, volume: 1 }] } });
    fireEvent.click(screen.getByRole('switch', { name: 'Before the song' }));
    expect(onChange).toHaveBeenLastCalledWith({ preMusic: null });
  });

  it('keeps split sound in-points until a source is replaced, then starts just that sound from the beginning', async () => {
    const onChange = vi.fn();
    const track = { trackId: 'tape', atSec: 0.25, sourceInSec: 3, durationSec: 1, volume: 0.5 };
    const effect = { effect: 'room-tone', atSec: 0, sourceInSec: 2, durationSec: 2, volume: 1 };
    const scene = { sceneId: 's', preMusic: { durationSec: 2, layers: [track, effect] } };
    render(<ScenePreMusic fieldId={fieldId} scene={scene} onChange={onChange} />);
    await screen.findAllByRole('option', { name: /^Tape room/ });
    const lastLayers = () => onChange.mock.lastCall[0].preMusic.layers;
    const volume = screen.getByRole('slider', { name: 'level 50%' });
    fireEvent.change(volume, { target: { value: '0.7' } });
    fireEvent.pointerUp(volume);
    expect(lastLayers()).toStrictEqual([{ ...track, volume: 0.7 }, effect]);
    fireEvent.change(screen.getByLabelText('Sound 1'), { target: { value: 'effect:play-button' } });
    expect(lastLayers()).toStrictEqual([{ effect: 'play-button', atSec: 0.25, durationSec: 1, volume: 0.5 }, effect]);
    fireEvent.change(screen.getByLabelText('Sound 2'), { target: { value: 'track:tape' } });
    expect(lastLayers()).toStrictEqual([track, { trackId: 'tape', atSec: 0, durationSec: 2, volume: 1 }]);
  });
});
