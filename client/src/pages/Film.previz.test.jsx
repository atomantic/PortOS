import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, open, openFilm, openPanel, previzFrame, slotsSaved, stepShot } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, saveWritersRoomPreviz } from '../services/apiFilm.js';
import { listCatalogIngredientsMedia } from '../services/apiCatalog.js';

describe('Film 3D blocking', () => {
  const hash = 'a'.repeat(64);
  const work = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: hash }] };
  const saved = () => saveWritersRoomPreviz.mock.calls.at(-1)[2];

  it('builds cuts for every shot, plays them in 3D at the Stage playhead and keys people, a point of view and a camera', async () => {
    let rev = 0;
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: `p${++rev}`, ...previz }));
    await openFilm(work);

    openPanel('blocking');
    expect(await screen.findByText('0 of 2 shots blocked')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Build all cuts' }));
    await waitFor(() => expect(saveWritersRoomPreviz).toHaveBeenCalledWith('example', 'one', expect.objectContaining({ baseRevision: null, baseContentHash: hash }), { silent: true }));
    await slotsSaved();
    const built = saved().previz;
    expect(built.cast).toEqual([expect.objectContaining({ name: 'Captain', ingredientId: 'c-1' })]);
    expect(Object.keys(built.shots)).toEqual(['pier', 'cabin']);
    expect(await screen.findByText('2 of 2 shots blocked')).toBeInTheDocument();

    // A second instance of the same Catalog character gets its own ID and figure scale.
    fireEvent.change(screen.getByLabelText('Add from Cast'), { target: { value: 'c-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add instance' }));
    await waitFor(() => expect(saved().previz.cast).toHaveLength(2));
    await slotsSaved();
    expect(saved().baseRevision).toBe('p1');
    const [first, extra] = saved().previz.cast;
    expect(extra.id).not.toBe(first.id);
    fireEvent.change(screen.getByLabelText('Scale', { selector: `#film-cast-scale-${extra.id}` }), { target: { value: '0.5' } });
    fireEvent.blur(screen.getByLabelText('Scale', { selector: `#film-cast-scale-${extra.id}` }));
    await waitFor(() => expect(saved().previz.cast[1].scale).toBe(0.5));
    await slotsSaved();

    // Both Film instances use the same Catalog media and keep their own blocking and scale.
    listCatalogIngredientsMedia.mockResolvedValueOnce({ 'c-1': [
      { kind: 'model', role: 'humanoid-avatar', mediaKey: 'captain.glb', createdAt: '2026-12-24T00:00:00Z' },
      { kind: 'model', role: 'prop', mediaKey: 'other.glb', createdAt: '2026-12-25T00:00:00Z' },
    ] });
    // The Stage switches to 3D at the same shot and steps with the shared transport.
    fireEvent.click(screen.getByRole('button', { name: '3D' }));
    await waitFor(() => expect(previzFrame()).toHaveTextContent(/^pier: Captain at /));
    await waitFor(() => expect(JSON.parse(previzFrame().dataset.castModels)).toEqual({ [first.id]: 'captain.glb', [extra.id]: 'captain.glb' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bring in Captain 2' }));
    await waitFor(() => expect(saved().previz.shots.pier.blocking.map((track) => track.instanceId)).toEqual([first.id, extra.id]));
    await slotsSaved();
    expect(previzFrame()).toHaveTextContent(/^pier: Captain, Captain 2 at /);

    // The first Captain holds the camera: a standing point of view at eye height, its holder hidden.
    fireEvent.change(screen.getByLabelText('Point of view'), { target: { value: first.id } });
    await waitFor(() => expect(saved().previz.shots.pier.holderId).toBe(first.id));
    await slotsSaved();
    expect(previzFrame()).toHaveTextContent(/^pier: Captain 2 at /);
    expect(screen.getByText(/POV: Captain \(standing\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Key camera here' })).toBeDisabled();

    // A head-only glance keys at the playhead without turning the body.
    const turn = screen.getByLabelText('Head turn°', { selector: `#film-person-${extra.id}-head-yaw` });
    fireEvent.change(turn, { target: { value: '45' } });
    fireEvent.blur(turn);
    await waitFor(() => expect(saved().previz.shots.pier.blocking[1].keys[0]).toEqual(expect.objectContaining({ at: 0, facingDegrees: 0, head: { yaw: 45, pitch: 0, roll: 0 } })));
    await slotsSaved();

    // Leaving the holder out of the shot also ends their point of view, so the camera can be keyed again.
    fireEvent.click(screen.getByRole('button', { name: 'Leave Captain out' }));
    await waitFor(() => expect(saved().previz.shots.pier).toEqual(expect.objectContaining({ holderId: null, blocking: [expect.objectContaining({ instanceId: extra.id })] })));
    await slotsSaved();
    expect(screen.getByRole('button', { name: 'Key camera here' })).toBeEnabled();

    // Orbit looks around the set without changing the shot's camera; Take returns to the picture.
    fireEvent.click(screen.getByRole('button', { name: 'Orbit' }));
    expect(previzFrame()).toHaveAttribute('data-orbit', 'true');
    stepShot('next');
    await waitFor(() => expect(previzFrame()).toHaveTextContent(/^cabin: /));
    fireEvent.change(screen.getByLabelText('Point of view'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('z', { selector: '#film-camera-pos-z' }), { target: { value: '9' } });
    fireEvent.blur(screen.getByLabelText('z', { selector: '#film-camera-pos-z' }));
    await waitFor(() => expect(saved().previz.shots.cabin.camera).toEqual([expect.objectContaining({ at: 0 })]));
    await slotsSaved();
    expect(saved().previz.shots.cabin.camera[0].position[2]).toBe(9);
    expect(previzFrame()).toHaveTextContent(/ 9\.00$/);
    fireEvent.click(screen.getByRole('button', { name: 'Take' }));
    expect(previzFrame()).not.toBeInTheDocument();
    expect(screen.getByText('A door opens.')).toBeInTheDocument();
  });

  it('draws a vertical film as a vertical picture and follows a change of its shape while the 3D view is open', async () => {
    saveWritersRoomFinishing.mockImplementation(async (_work, _draft, body) => ({ ...body, revision: 'f2' }));
    await openFilm({ ...work, drafts: [{
      id: 'one', contentHash: hash,
      previz: { revision: 'p9', cast: [], shots: { pier: { blocking: [] } } },
      finishing: { revision: 'f1', frame: { aspect: '9:16', height: 1920 }, shots: {} },
    }] });
    const box = () => screen.getByTestId('film-previz-view');
    fireEvent.click(screen.getByRole('button', { name: '3D' }));
    await waitFor(() => expect(previzFrame()).toHaveAttribute('data-aspect', '9:16'));
    expect(parseFloat(box().style.aspectRatio)).toBe(9 / 16);

    fireEvent.click(screen.getByRole('button', { name: 'Project frame 9:16 · 1080×1920' }));
    fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '2.39:1' } });
    await waitFor(() => expect(previzFrame()).toHaveAttribute('data-aspect', '2.39:1'));
    expect(parseFloat(box().style.aspectRatio)).toBe(2.39);

    // Orbit keeps its own wide view; only the drawn camera has the film's shape.
    fireEvent.click(screen.getByRole('button', { name: 'Orbit' }));
    expect(parseFloat(box().style.aspectRatio)).toBe(16 / 9);
    expect(previzFrame()).toHaveAttribute('data-drawn-aspect', '2.39:1');
  });

  it('does not play provisional blocking and relinks it only to the selected explicit shot', async () => {
    const legacy = { camera: [{ at: 0, position: [10, 2, 9], target: [0, 1, 0], focalLengthMm: 57 }], blocking: [] };
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: 'p10', ...previz }));
    const before = saveWritersRoomPreviz.mock.calls.length;
    open('/film/example/shot/auto-1', { ...work, activeDraftBody: 'EXT. STAIRS\n\nA figure climbs.\n\n' + draft.activeDraftBody.slice(draft.activeDraftBody.indexOf('EXT. HARBOUR')),
      drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast: [], shots: { 'auto-1': legacy } } }] });
    await waitFor(() => openPanel('blocking'));
    expect(screen.getByText(/Saved blocking is kept off the Stage/)).toHaveTextContent('auto-1');
    expect(screen.getByText(/Before blocking these shots, add a unique note/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '3D' }));
    expect(previzFrame()).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Block this shot' })).not.toBeInTheDocument();
    expect(saveWritersRoomPreviz.mock.calls).toHaveLength(before);

    stepShot('next');
    fireEvent.change(await screen.findByLabelText('Saved blocking'), { target: { value: 'auto-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Relink to this shot' }));
    await waitFor(() => expect(saved()).toEqual({ previz: { cast: [], shots: { pier: legacy } }, baseRevision: 'p9', baseContentHash: hash }));
    await waitFor(() => expect(previzFrame()).toHaveTextContent(/^pier: nobody at 10.00 2.00 9.00$/));
  });

  it('discards only the confirmed unassigned entry even when no destination shot exists', async () => {
    const cast = [{ id: 'i-captain', name: 'Captain' }];
    const other = { blocking: [] };
    const shots = { 'auto-1': { holderId: 'i-captain', blocking: [] }, 'auto-2': other };
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: 'p10', ...previz }));
    const before = saveWritersRoomPreviz.mock.calls.length;
    open('/film/example/shot/auto-1', { ...work, activeDraftBody: 'EXT. STAIRS\n\nA figure climbs.',
      drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast, shots } }] });
    await waitFor(() => openPanel('blocking'));
    expect(screen.getByRole('button', { name: 'Remove Captain' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Relink to this shot' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Unassigned blocking'), { target: { value: 'auto-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard selected blocking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(saveWritersRoomPreviz.mock.calls).toHaveLength(before);
    fireEvent.click(screen.getByRole('button', { name: 'Discard selected blocking' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard blocking' }));
    await waitFor(() => expect(saved().previz).toEqual({ cast, shots: { 'auto-2': other } }));
    expect(screen.getByRole('button', { name: 'Remove Captain' })).toBeEnabled();
  });

  it('reloads the draft when a blocking save is refused as stale and offers to remove blocking for shots that left the script', async () => {
    saveWritersRoomPreviz.mockRejectedValueOnce(Object.assign(new Error('Blocking changed elsewhere'), { status: 409 }));
    await openFilm({ ...work, drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast: [], shots: { gone: { blocking: [] } } } }] });
    openPanel('blocking');
    expect(await screen.findByText(/Blocking for shots no longer in this draft: gone/)).toBeInTheDocument();
    const reads = getWritersRoomWork.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(saveWritersRoomPreviz).toHaveBeenCalledWith('example', 'one', { previz: { cast: [], shots: {} }, baseRevision: 'p9', baseContentHash: hash }, { silent: true }));
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(reads));
  });
});

