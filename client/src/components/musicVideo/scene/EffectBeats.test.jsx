import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { measureTrackBeats } from '../../../services/apiTracks.js';
import { sceneShotGlitchFrames } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import SceneGlitches from './SceneGlitches.jsx';
import SceneTransitions from './SceneTransitions.jsx';

vi.mock('../../../services/apiTracks.js', () => ({ measureTrackBeats: vi.fn() }));

const change = (name, value) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const fieldId = name => name;
const scene = { startSec: 12, endSec: 14, glitches: [{ style: 'vhs-tear', atSec: 0.45, strength: 0.8 }] };

it('measures on request, places the peak on anchored beats and writes separate fading hits', async () => {
  const save = vi.fn();
  measureTrackBeats.mockResolvedValueOnce({ beats: [1, 1.5, 2.1, 2.6, 3], hits: [2] });
  render(<SceneGlitches scene={scene} onChange={save} fieldId={fieldId} beatTrack={{ startSec: 11, filename: 'score.wav' }} />);
  expect(measureTrackBeats).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Find score beats'));
  await screen.findByText('Manual tempo');
  change('Grid', '2');
  change('Align', 'peak');
  change('Hits', '3');
  fireEvent.click(screen.getByText('Apply timing'));
  expect(save).toHaveBeenCalledExactlyOnceWith({ glitches: [
    { style: 'vhs-tear', atSec: 0.375, strength: 0.8 },
    { style: 'vhs-tear', atSec: 0.667, strength: 0.6 },
    { style: 'vhs-tear', atSec: 0.959, strength: 0.45 },
  ] });
});

it('snaps to an explicit quarter beat and refuses hits outside the shot', () => {
  const save = vi.fn();
  render(<SceneGlitches scene={{ ...scene, endSec: 12.6 }} onChange={save} fieldId={fieldId} />);
  change('Tempo (BPM)', '120');
  change('Grid', '4');
  change('Hits', '2');
  expect(screen.getByText('Apply timing')).toBeDisabled();
  change('Hits', '1');
  fireEvent.click(screen.getByText('Apply timing'));
  expect(save).toHaveBeenCalledWith({ glitches: [{ ...scene.glitches[0], atSec: 0.5 }] });
});

it('keeps a hit on the same frame in a fractional cut and a shot-only preview', () => {
  const save = vi.fn();
  const shot = { ...scene, sceneId: 'test', startSec: 11.99 };
  render(<SceneGlitches scene={shot} onChange={save} fieldId={fieldId} />);
  change('Tempo (BPM)', '120');
  change('Beat at (timeline s)', '12');
  fireEvent.click(screen.getByText('Apply timing'));
  const [patch] = save.mock.calls[0];
  const onset = startSec => sceneShotGlitchFrames([{ ...shot, ...patch, startSec }], 24)[0].frame;
  expect(onset(shot.startSec)).toBe(300);
  expect(onset(0)).toBe(12);
});

it('edits a horizontal slit without dropping its length or height', () => {
  const save = vi.fn();
  const wipeIn = { style: 'horizontal-slit', lengthSec: 0.5, slit: { height: 25, opacity: 100 } };
  render(<SceneTransitions fieldId={fieldId} scene={{ ...scene, wipeIn }} onChange={save} />);
  change(/Slit opacity/, '50');
  expect(save).toHaveBeenCalledWith({ wipeIn: { ...wipeIn, slit: { height: 25, opacity: 50 } } });
});
