import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import FilmCameraPanel from './FilmCameraPanel.jsx';
import { filmScript } from '../../../lib/filmScript.js';
import { FILM_CAMERA_STARTERS } from '../../../../../server/lib/film/camera/filmCameraSetups.js';

const scenes = filmScript('[[SHOT a 4s]]\nThe rider leaps.\n\n[[SHOT b 3s]]\nShe lands.\n\n[[SHOT c 5s]]\nShe rides on.').scenes;
const [pov, observer, detail] = FILM_CAMERA_STARTERS;
// Default A, observer B on the middle shot, back to A; the middle shot also has its own clip sound.
const abA = {
  cameras: { setups: [pov, observer, detail], defaultId: pov.id },
  shots: { b: { clipVolume: 0.4, camera: { setupId: observer.id, reason: 'show where the rider lands' } } },
};

// The panel's edits run against live state, as useFilmFinishing applies them, so each step sees the last.
function Harness({ initial, shotId, onState }) {
  const [state, setState] = useState(initial);
  const editCameras = (edit) => setState((current) => { const next = edit(current); onState(next); return next; });
  return <FilmCameraPanel scenes={scenes} shot={scenes.find((scene) => scene.sceneId === shotId)} finishing={{ ...state, available: true, editCameras }} />;
}
const mount = (shotId, initial = abA) => {
  const onState = vi.fn();
  render(<Harness initial={initial} shotId={shotId} onState={onState} />);
  return { last: () => onState.mock.calls.at(-1)[0] };
};

describe('Film camera panel (#25113)', () => {
  it('shows the middle shot\'s reason and the fields that change on both of its cuts, explicit vs inherited', () => {
    mount('b');
    const section = screen.getByRole('region', { name: 'Camera for shot b' });
    expect(within(section).getByRole('heading')).toHaveTextContent('Shot b: Observer');
    expect(screen.getByLabelText('Why the view changes')).toHaveValue('show where the rider lands');
    expect(screen.getByLabelText('Setup')).toHaveValue(observer.id);
    expect(within(section).getByText('Chosen for this shot')).toBeInTheDocument();
    expect(within(section).queryByRole('alert')).toBeNull();
    // Height changes on both cuts: knee before, eye here, knee after.
    expect(screen.getByText('Before (a): Knee height')).toHaveTextContent('(changes at this cut)');
    expect(screen.getByText('After (c): Knee height')).toHaveTextContent('(changes at this cut)');
    expect(screen.getByLabelText('Height')).toHaveDisplayValue('From setup: Eye height');
  });

  it('lets the last shot recover A by inheriting the default, with no warning', () => {
    mount('c');
    expect(screen.getByRole('heading', { name: 'Shot c: Low handheld POV' })).toBeInTheDocument();
    expect(screen.getByText('Inherited')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset to inherited' })).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('changes the setup, overrides one field and resets it from the keyboard, keeping the shot\'s other settings', async () => {
    const user = userEvent.setup();
    const { last } = mount('b');
    await user.selectOptions(screen.getByLabelText('Setup'), detail.id);
    expect(last().shots.b).toEqual({ clipVolume: 0.4, camera: { setupId: detail.id, reason: 'show where the rider lands' } });
    await user.selectOptions(screen.getByLabelText('Angle'), 'low');
    expect(last().shots.b.camera.overrides).toEqual({ angle: 'low' });
    const reset = screen.getByRole('button', { name: 'Reset angle to the setup' });
    reset.focus();
    await user.keyboard('{Enter}');
    expect(last().shots.b.camera.overrides).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'Reset to inherited' }));
    expect(last().shots.b).toEqual({ clipVolume: 0.4 });
  });

  it('applies the shot\'s setup to a range and clears it again', async () => {
    const user = userEvent.setup();
    const { last } = mount('a', { ...abA, cameras: { ...abA.cameras, defaultId: null }, shots: { a: { camera: { setupId: detail.id } } } });
    await user.selectOptions(screen.getByLabelText('Through shot'), 'c');
    await user.click(screen.getByRole('button', { name: 'Use Detail insert for 3 shots' }));
    expect(Object.keys(last().shots)).toEqual(['a', 'b', 'c']);
    await user.click(screen.getByRole('button', { name: 'Reset 3 shots' }));
    expect(last().shots).toEqual({});
  });

  it('flags a shot naming a deleted setup without substituting the default', () => {
    mount('b', { ...abA, shots: { b: { camera: { setupId: 'cam-deleted' } } } });
    expect(screen.getByRole('alert')).toHaveTextContent('no longer exists');
    expect(screen.getByRole('heading', { name: 'Shot b: Missing setup' })).toBeInTheDocument();
    expect(screen.getByLabelText('Height')).toHaveDisplayValue('From setup: not set');
  });

  it('lists the affected shots before a shared setup is changed or removed', async () => {
    const user = userEvent.setup();
    const { last } = mount('a');
    await user.click(screen.getByRole('button', { name: 'Edit Low handheld POV' }));
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('Saving changes shots a, c.');
    await user.selectOptions(screen.getByLabelText('Height', { selector: '#film-camera-edit-height' }), 'ground');
    await user.click(screen.getByRole('button', { name: 'Save setup' }));
    expect(last().cameras.setups[0].height).toBe('ground');
    await user.click(screen.getByRole('button', { name: 'Remove Observer' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Chosen by shot b, which will then follow the default (Low handheld POV).');
    await user.click(screen.getByRole('button', { name: 'Remove setup' }));
    expect(last().shots).toEqual({ b: { clipVolume: 0.4 } });
    expect(last().cameras.setups.map((setup) => setup.id)).toEqual([pov.id, detail.id]);
  });

  it('starts empty, adds the example setups on request and picks a default', async () => {
    const user = userEvent.setup();
    const { last } = mount('a', { cameras: null, shots: {} });
    expect(screen.getByText('Add a camera setup to plan where the camera is for each shot.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add example setups' }));
    expect(last().cameras.setups.map((setup) => setup.name)).toEqual(['Low handheld POV', 'Observer', 'Detail insert']);
    fireEvent.click(screen.getByRole('radio', { name: /Observer/ }));
    expect(last().cameras.defaultId).toBe(observer.id);
    expect(screen.getByRole('heading', { name: 'Shot a: Observer' })).toBeInTheDocument();
  });
});
