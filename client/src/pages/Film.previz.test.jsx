import { describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, open, openFilm, openPanel, previzFrame, previzStage, slotsSaved, stepShot } from '../test/filmPageMocks.jsx';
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

  describe('directing in the orbit view', () => {
    const stand = (x, at = 0) => ({ at, position: [x, 0, 0], facingDegrees: 0, pose: 'stand' });
    const cast = [{ id: 'i-ann', name: 'Ann' }, { id: 'i-bob', name: 'Bob' }];
    const pier = (extra) => ({ blocking: [{ instanceId: 'i-ann', keys: [stand(-1)] }, { instanceId: 'i-bob', keys: [stand(1)] }], ...extra });
    const keepButton = () => screen.getByRole('button', { name: 'Use this view as the camera' });
    const note = () => document.getElementById('film-orbit-note');
    const card = (name) => screen.getByRole('button', { name: `Leave ${name} out` }).closest('li');
    const field = (id, axis) => screen.getByLabelText(axis, { selector: `#film-person-${id}-pos-${axis}` });
    const direct = (action) => act(async () => action(previzStage.people));
    const grab = async (id) => {
      let allowed;
      await direct((people) => { allowed = people.onGrab(id); });
      return allowed;
    };

    async function openOrbit(shot) {
      let rev = 9;
      saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: `p${++rev}`, ...previz }));
      await openFilm({ ...work, drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast, shots: { pier: shot, cabin: { blocking: [] } } } }] }, '/film/example/shot/pier');
      saveWritersRoomPreviz.mockClear();
      fireEvent.click(screen.getByRole('button', { name: '3D' }));
      await waitFor(() => expect(previzFrame()).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Orbit' }));
      expect(screen.getByRole('button', { name: 'Orbit' })).toHaveAttribute('title', 'Look around the set; drag a person to move them');
    }

    it('opens the card of a clicked person, and saves a dragged one once with an Undo step that names them', async () => {
      await openOrbit(pier());
      await direct((people) => people.onSelect('i-bob'));
      expect(card('Bob')).toHaveAttribute('aria-current', 'true');
      expect(card('Ann')).not.toHaveAttribute('aria-current');
      expect(saveWritersRoomPreviz).not.toHaveBeenCalled();

      expect(await grab('i-ann')).toBe(true);
      await direct((people) => people.onMove('i-ann', [1, 0, 0.5]));
      await slotsSaved();
      expect(saveWritersRoomPreviz).toHaveBeenCalledTimes(1);
      expect(saved().previz.shots.pier.blocking[0].keys).toEqual([{ ...stand(1), position: [1, 0, 0.5] }]);
      expect([field('i-ann', 'x').value, field('i-ann', 'z').value]).toEqual(['1', '0.5']);
      expect(card('Ann')).toHaveAttribute('aria-current', 'true');
      expect(note()).toHaveTextContent('Ann stands here for the whole shot.');

      await act(async () => { fireEvent.keyDown(window, { key: 'z', metaKey: true }); });
      await slotsSaved();
      expect(screen.getByRole('status', { name: 'Undo status' })).toHaveTextContent('Move Ann');
      expect(saved().previz.shots.pier.blocking[0].keys).toEqual([stand(-1)]);
    });

    it('adds a mark at the playhead when the person is moved later in the shot, and goes back when the save is refused', async () => {
      await openOrbit(pier({ blocking: [{ instanceId: 'i-ann', keys: [stand(-1)] }, { instanceId: 'i-bob', keys: [stand(1), stand(2, 0.5)] }] }));
      openPanel('blocking');
      fireEvent.click(screen.getByRole('button', { name: 'Seek Bob to 50%' }));
      await direct((people) => people.onMove('i-ann', [3, 0, 0]));
      await slotsSaved();
      expect(saved().previz.shots.pier.blocking[0].keys).toMatchObject([stand(-1), stand(3, 0.5)]);
      expect(note()).toHaveTextContent('Ann has a mark here now and moves between 2 marks.');

      let refuse;
      saveWritersRoomPreviz.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
      await direct((people) => people.onMove('i-bob', [9, 0, 0]));
      expect(field('i-bob', 'x')).toHaveValue(9);
      await act(async () => refuse(Object.assign(new Error('Blocking changed elsewhere'), { status: 409 })));
      await waitFor(() => expect(field('i-bob', 'x')).toHaveValue(2));
    });

    it('keys the view at the playhead as one step, turns Orbit off and shows it with the lens of the shot', async () => {
      await openOrbit(pier({ aimId: 'i-bob' }));
      expect(previzFrame()).toHaveAttribute('data-orbit-lens', '35');
      expect(note()).toHaveTextContent('The camera no longer turns to keep Bob in frame.');
      previzStage.view = { position: [4.12345, 1.5, 6], target: [0, 1, 0] };
      fireEvent.click(keepButton());
      await slotsSaved();
      expect(saveWritersRoomPreviz).toHaveBeenCalledTimes(1);
      expect(saved().previz.shots.pier).toMatchObject({ aimId: null, camera: [{ at: 0, position: [4.123, 1.5, 6], target: [0, 1, 0], focalLengthMm: 35 }] });
      expect(previzFrame()).toHaveAttribute('data-orbit', 'false');
      expect(previzFrame()).toHaveTextContent(/ at 4\.12 1\.50 6\.00$/);
      expect(screen.queryByRole('button', { name: 'Use this view as the camera' })).not.toBeInTheDocument();

      await act(async () => { fireEvent.keyDown(window, { key: 'z', metaKey: true }); });
      await slotsSaved();
      expect(screen.getByRole('status', { name: 'Undo status' })).toHaveTextContent('Use this view as the camera of shot pier and stop keeping Bob in frame');
      expect(saved().previz.shots.pier).toMatchObject({ aimId: 'i-bob' });
      expect(saved().previz.shots.pier.camera ?? []).toEqual([]);
    });

    it('gives the reason and changes nothing for a point of view, a full shot and a view outside the space', async () => {
      await openOrbit(pier({ holderId: 'i-ann' }));
      const reason = 'Ann holds the camera in this shot. Set Point of view to None to keep a view of your own.';
      expect(keepButton()).toBeDisabled();
      expect(keepButton()).toHaveAttribute('title', reason);
      expect(note()).toHaveTextContent(reason);

      const keys = Array.from({ length: 120 }, (_, i) => stand(i / 10, (i + 1) / 121));
      cleanup();
      await openOrbit(pier({ blocking: [{ instanceId: 'i-ann', keys }] }));
      expect(await grab('i-ann')).toBe(false);
      expect(note()).toHaveTextContent('This shot has the most marks a person can have (120). Remove one first.');

      previzStage.view = { position: [0, 1500, 0], target: [0, 1, 0] };
      fireEvent.click(keepButton());
      expect(note()).toHaveTextContent('This view is too far from the set to keep. Move closer.');
      expect(previzFrame()).toHaveAttribute('data-orbit', 'true');
      expect(saveWritersRoomPreviz).not.toHaveBeenCalled();
    });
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

