import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ShotColorMatch from './ShotColorMatch.jsx';
import { measureMusicVideoColorMatch, updateMusicVideoTakeColorMatch } from '../../../services/apiMusicVideo.js';

vi.mock('../../../services/apiMusicVideo.js', () => ({ measureMusicVideoColorMatch: vi.fn(), updateMusicVideoTakeColorMatch: vi.fn() }));

// The shot-level measurement shares the board's stale response boundary.
it('keeps newer take decisions when a shot measurement finishes', async () => {
  let finish;
  measureMusicVideoColorMatch.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const scene = { sceneId: 's', referenceImageId: 'frame.png', shotSheet: { cameraId: 'cam', location: 'Set', timeOfDay: 'Day' },
    takes: [{ takeId: 'a', kind: 'image', assetId: 'frame.png', status: 'candidate' }] };
  const project = { id: 'mv-example', cameras: [{ id: 'cam', name: 'Main' }], scenes: [scene] };
  const onApplied = vi.fn();
  const { rerender } = render(<ShotColorMatch project={project} scene={scene} onApplied={onApplied} />);
  fireEvent.click(screen.getByRole('button', { name: 'Measure this shot' }));
  const newest = { ...scene, takes: [{ ...scene.takes[0], status: 'rejected' }, { takeId: 'b', kind: 'image', assetId: 'new.png', status: 'candidate' }] };
  rerender(<ShotColorMatch project={project} scene={newest} onApplied={onApplied} />);
  const colorMatch = { enabled: true, strength: 0.5 };
  await act(async () => finish({ scenes: [{ ...scene, takes: [{ ...scene.takes[0], colorMatch }] }] }));
  await waitFor(() => expect(onApplied).toHaveBeenCalledWith({ takes: [{ ...newest.takes[0], colorMatch }, newest.takes[1]] }));
});

describe('a tap that leaves a number and presses another control', () => {
  const correction = { black: 0, white: 1, gamma: 1, balanceR: 1, balanceB: 1, saturation: 1 };
  let held;
  let clock;
  // The stand-in merges each patch into the stored match when the request arrives, as the project's write queue does.
  beforeEach(() => {
    held = [];
    clock = 0;
    let stored = { enabled: true, strength: 1, correction };
    updateMusicVideoTakeColorMatch.mockReset().mockImplementation((_project, sceneId, takeId, patch) => new Promise((resolve, reject) => {
      const refused = patch.correction?.black === 0.09;
      if (!refused) stored = { ...stored, ...patch, correction: { ...stored.correction, ...patch.correction } };
      clock += 1;
      const answer = { scene: { sceneId, takes: [{ takeId, colorMatch: stored }] }, updatedAt: `2026-01-01T00:00:0${clock}.000Z` };
      held.push(() => act(async () => (refused ? reject(new Error('Not saved')) : resolve(answer))));
    }));
    function Shot() {
      const [scene, setScene] = useState({
        sceneId: 's', referenceImageId: 'frame.png', shotSheet: { cameraId: 'cam', location: 'Set', timeOfDay: 'Day' },
        takes: [{ takeId: 'a', kind: 'image', assetId: 'frame.png', status: 'candidate', colorMatch: stored }],
      });
      return <ShotColorMatch project={{ id: 'mv-example', cameras: [{ id: 'cam', name: 'Main' }], scenes: [scene] }} scene={scene}
        onApplied={(patch) => setScene((current) => ({ ...current, ...patch }))} />;
    }
    render(<Shot />);
  });
  const field = (label) => screen.getByLabelText(label);
  const on = () => screen.getByRole('checkbox', { name: 'On' });
  const type = async (label, value) => {
    await userEvent.click(field(label));
    fireEvent.change(field(label), { target: { value } });
  };
  const sent = () => updateMusicVideoTakeColorMatch.mock.calls.map(([, , , patch]) => patch);

  it('saves the number and the switch, and drops an older answer that lands last', async () => {
    await type('Black', '0.05');
    await userEvent.click(on());
    expect(sent()).toEqual([{ correction: { black: 0.05 } }, { enabled: false }]);
    await held[1]();
    await held[0]();
    expect(field('Black')).toHaveValue(0.05);
    expect(on()).not.toBeChecked();
  });

  it('keeps the number being typed when the save of the one before it is answered', async () => {
    await type('Black', '0.05');
    await type('White', '0.95');
    await held[0]();
    expect(field('White')).toHaveValue(0.95);
    await userEvent.tab();
    await held[1]();
    expect(sent()).toEqual([{ correction: { black: 0.05 } }, { correction: { white: 0.95 } }]);
    expect(field('Black')).toHaveValue(0.05);
    expect(field('White')).toHaveValue(0.95);
  });

  it('goes back to the stored number when its save fails, and keeps the switch', async () => {
    await type('Black', '0.09');
    await userEvent.click(on());
    await held[0]();
    await held[1]();
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved');
    expect(field('Black')).toHaveValue(0);
    expect(on()).not.toBeChecked();
  });

  it('sends the amount once for the drag and the tap that follows it', async () => {
    const amount = field('Color match amount');
    await userEvent.click(amount);
    fireEvent.change(amount, { target: { value: '0.5' } });
    fireEvent.pointerUp(amount);
    await userEvent.click(field('Black'));
    expect(sent()).toEqual([{ strength: 0.5 }]);
    await held[0]();
    expect(amount).toHaveValue('0.5');
  });
});
