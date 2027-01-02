import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

describe('FilmPrevizPanel key limits (#28678)', () => {
  const keys = (count, extra) => Array.from({ length: count }, (_, i) => ({ at: i / (count - 1), ...extra }));
  const full = () => ({
    cast: [{ id: 'ann', name: 'Ann' }],
    shots: { 'old-shot': retainedShot, door: { ...doorShot,
      blocking: [{ instanceId: 'ann', keys: keys(120, { position: [0, 0, 0], facingDegrees: 0, pose: 'stand' }) }],
      camera: keys(60, { position: [0, 1, 5], target: [0, 1, 0], focalLengthMm: 35 }) } },
  });

  it('says why a new mark or camera key is not taken between two others, and not on a key', () => {
    renderPanel(full(), { at: 0.501 });
    expect(screen.getByText('This shot has the most marks a person can have (120). Remove one first.')).toBeInTheDocument();
    expect(screen.getByText('This shot has the most camera keys it can have (60). Remove one first.')).toBeInTheDocument();
    cleanup();
    renderPanel(full(), { at: 1 });
    expect(screen.queryByText(/Remove one first/)).toBeNull();
  });
});

describe('FilmPrevizPanel keyframe strip (#24900)', () => {
  const key = (at) => ({ at, position: [at, 0, 0], facingDegrees: 0, pose: 'stand' });
  const cam = (at) => ({ at, position: [0, 1, 5], target: [0, 1, 0], focalLengthMm: 35 });
  const previz = {
    cast: [{ id: 'ann', name: 'Ann' }, { id: 'bob', name: 'Bob' }],
    shots: { 'old-shot': retainedShot, door: { ...doorShot, blocking: [{ instanceId: 'ann', keys: [key(0), key(0.5), key(1)] }, { instanceId: 'bob', keys: [key(0)] }], camera: [cam(0), cam(0.25)] } },
  };

  it('seeks to a key and removes individual keys', () => {
    const onSeek = vi.fn();
    const commit = renderPanel(previz, { onSeek });
    fireEvent.click(screen.getByRole('button', { name: 'Seek Ann to 100%' }));
    expect(onSeek).toHaveBeenCalledWith(1);
    expect(screen.getByRole('button', { name: 'Seek Ann to 50%' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Remove Ann key at 50%' }));
    expect(commit.mock.calls[0][0](previz).shots.door.blocking[0].keys.map((k) => k.at)).toEqual([0, 1]);

    fireEvent.click(screen.getByRole('button', { name: 'Remove Camera key at 25%' }));
    expect(commit.mock.calls[1][0](previz).shots.door.camera.map((k) => k.at)).toEqual([0]);
  });

  it('offers no removal for a sole actor key', () => {
    renderPanel(previz);
    expect(screen.getByRole('button', { name: 'Seek Bob to 0%' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove Bob key/ })).toBeNull();
  });
});

describe('FilmPrevizPanel side-lying poses and hands', () => {
  const key = (at, extra = {}) => ({ at, position: [0, 0, 0], facingDegrees: 0, pose: 'lie-left', ...extra });
  const previz = { cast: [{ id: 'ann', name: 'Ann' }], shots: { 'old-shot': retainedShot, door: { ...doorShot, blocking: [{ instanceId: 'ann', keys: [key(0)] }] } } };

  it('offers both side-lying poses', () => {
    renderPanel(previz);
    const pose = screen.getByLabelText('Pose');
    expect(pose).toHaveValue('lie-left');
    expect([...pose.options].map((o) => o.value)).toEqual(expect.arrayContaining(['lie-left', 'lie-right']));
  });

  it('keys a raised hand without touching the head or pose, and rests it again', () => {
    const commit = renderPanel(previz);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ann right hand raised' }));
    const raised = commit.mock.calls[0][0](previz).shots.door.blocking[0].keys.find((k) => k.at === 0.5);
    expect(raised.pose).toBe('lie-left');
    expect(raised.hands.right).toHaveLength(3);
    expect(raised.hands.left).toBeUndefined();

    const withHand = { ...previz, shots: { ...previz.shots, door: { ...previz.shots.door, blocking: [{ instanceId: 'ann', keys: [key(0, { hands: { left: [0, 1, 0.2], right: [0, 1, 0.3] } })] }] } } };
    cleanup();
    const next = renderPanel(withHand);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Ann left hand raised' }));
    expect(next.mock.calls[0][0](withHand).shots.door.blocking[0].keys.find((k) => k.at === 0.5).hands).toEqual({ right: [0, 1, 0.3] });
  });
});
