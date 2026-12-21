import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import FilmPrevizPanel from './FilmPrevizPanel.jsx';

const scene = { sceneId: 'door', heading: 'door' };
const catalog = { status: 'ready', characters: [], places: {}, placeIds: [], placeNames: {}, sets: [] };
const problems = { removedShotIds: [], provisionalShotIds: [], unresolvedShotIds: ['old-shot'], missingSets: [], missingViews: [], unresolvedCast: [] };
const retainedShot = { holderId: null, blocking: [{ instanceId: 'bob' }], camera: [] };
const frameCamera = { position: [0, 1.2, 0.5], target: [0, 1.2, 0], focalLengthMm: 35 };

function renderPanel(previz, props = {}) {
  const commit = vi.fn();
  render(<FilmPrevizPanel scenes={[scene]} stableIds={new Set(['door'])} scene={scene} previz={previz} catalog={catalog} problems={problems}
    at={0.5} frameCamera={frameCamera} commit={commit} available busy={false} error={null} onRetry={vi.fn()} loop={false} onToggleLoop={vi.fn()} {...props} />);
  return commit;
}

const doorShot = { sceneId: 'door', holderId: null, aimId: null, visibleIds: null, blocking: [], camera: [], set: null, viewShotId: null };

describe('FilmPrevizPanel cast removal (#24898)', () => {
  it('leaves a retained shot that never named the removed actor as the same object', () => {
    const retained = retainedShot;
    const previz = { cast: [{ id: 'ann', name: 'Ann' }, { id: 'bob', name: 'Bob' }], shots: { door: doorShot, 'old-shot': retained } };
    const commit = renderPanel(previz);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Ann' }));
    const next = commit.mock.calls[0][0](previz);
    expect(next.cast.map((item) => item.id)).toEqual(['bob']);
    expect(next.shots['old-shot']).toBe(retained);
  });
});

describe('FilmPrevizPanel camera guard (#24898)', () => {
  it('keeps a zero-length look local and warns instead of saving', () => {
    const commit = renderPanel({ cast: [], shots: { door: doorShot, 'old-shot': retainedShot } });
    const z = screen.getByLabelText('z', { selector: '#film-camera-pos-z' });
    fireEvent.change(z, { target: { value: '0' } });
    fireEvent.blur(z);
    expect(commit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Camera position and aim must be different points.');
  });

  it('saves a valid camera edit and clears the warning', () => {
    const commit = renderPanel({ cast: [], shots: { door: doorShot, 'old-shot': retainedShot } });
    const z = screen.getByLabelText('z', { selector: '#film-camera-pos-z' });
    fireEvent.change(z, { target: { value: '0' } });
    fireEvent.blur(z);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.change(z, { target: { value: '3' } });
    fireEvent.blur(z);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
