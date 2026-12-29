import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import RealShotSheetPanel from './ShotSheetPanel.jsx';

const ShotSheetPanel = (props) => <MemoryRouter><RealShotSheetPanel {...props} /></MemoryRouter>;

const boardFor = (over = {}) => ({
  project: {
    id: 'p',
    cameras: [
      { id: 'vhs', name: 'VHS', kind: 'in-world', owner: 'Ben' },
      { id: 'obs', name: 'Observer', kind: 'observer' },
    ],
    concept: { subjects: [{ kind: 'character', name: 'Ada' }, { kind: 'character', name: 'Ben' }] },
    lyricCues: [{ id: 'c', text: 'Stay a while', startSec: 0, endSec: 2 }],
    scenes: [
      { sceneId: 'a', label: 'Shot 1', startSec: 0, endSec: 2, framePrompt: 'New wording', prompt: 'She rides', referenceImageId: 'a.png',
        takes: [{ kind: 'image', assetId: 'a.png', prompt: 'Old wording' }], shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Focused' } },
      { sceneId: 'b', label: 'Shot 2', startSec: 2, endSec: 4, framePrompt: 'Empty lot', prompt: '' },
    ],
    ...over,
  },
  locked: false, editSceneLocal: vi.fn(), saveScene: vi.fn().mockResolvedValue(true), editProjectLocal: vi.fn(), saveProjectFields: vi.fn(), onEditShot: vi.fn(),
});

const openPanel = () => fireEvent.click(screen.getByText('Shot sheet'));

describe('ShotSheetPanel', () => {
  // Catches a missing column the director reads the story from, or the outdated-frame warning not reaching the row.
  it('shows each shot with its time, lyric, camera and outdated frame warning', () => {
    render(<ShotSheetPanel board={boardFor()} />);
    openPanel();
    expect(screen.getByText('0 of 2 shots done · 2 incomplete · 1 frame older than its prompt')).toBeInTheDocument();
    const row = screen.getByRole('button', { name: 'Open Shot 1' }).closest('tr');
    expect(within(row).getByText('Stay a while')).toBeInTheDocument();
    expect(within(row).getByText('Details changed since this frame')).toBeInTheDocument();
    expect(within(row).getByLabelText('Shot 1 camera')).toHaveValue('vhs');
    expect(within(row).getByLabelText('Shot 1 emotion')).toHaveValue('Focused');
  });

  // #16136: catches the shot sheet column offering no Approve for final, or offering it on a final clip.
  it('ticks a draft clip for final from its row and marks a final clip as final', () => {
    const clip = (sceneId, tier) => ({ videoHistoryId: `v-${sceneId}`, takes: [{ takeId: `t-${sceneId}`, kind: 'video', assetId: `v-${sceneId}`, tier }] });
    const board = { ...boardFor(), approveFinal: vi.fn() };
    board.project = { ...board.project, scenes: [{ ...board.project.scenes[0], ...clip('a', 'draft') }, { ...board.project.scenes[1], ...clip('b', 'final') }] };
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.click(screen.getByLabelText('Shot 1 approved for final'));
    expect(board.approveFinal).toHaveBeenCalledWith(['a'], true);
    const finalRow = screen.getByRole('button', { name: 'Open Shot 2' }).closest('tr');
    expect(within(finalRow).queryByLabelText('Shot 2 approved for final')).toBeNull();
    expect(within(finalRow).getByText('Final')).toBeInTheDocument();
  });

  // Catches the frame preview not opening the shot editor, the phone path to a shot.
  it('opens the shot editor from the frame preview', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Open Shot 1 from preview' }));
    expect(board.onEditShot).toHaveBeenCalledWith('a');
  });

  // Catches a sheet edit dropping sibling fields, or saving when nothing changed.
  it('saves a changed field with the rest of the sheet, and nothing when unchanged', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    const emotion = screen.getByLabelText('Shot 1 emotion');
    fireEvent.blur(emotion);
    expect(board.saveScene).not.toHaveBeenCalled();
    fireEvent.change(emotion, { target: { value: 'Scared' } });
    fireEvent.blur(emotion);
    expect(board.saveScene).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Scared' } });
    expect(board.editSceneLocal).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Scared' } });
  });

  // Catches View going back to a one-line pick box: it holds a sentence, so it's a growing text box that saves on leave.
  it('edits the view as free text in a text box', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    const view = screen.getByLabelText('Shot 1 view');
    expect(view.tagName).toBe('TEXTAREA');
    expect(view).not.toHaveAttribute('list');
    fireEvent.change(view, { target: { value: 'Crooked snapshot from behind and to the right' } });
    fireEvent.blur(view);
    expect(board.saveScene).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Focused', view: 'Crooked snapshot from behind and to the right' } });
  });

  // Catches a typed cell being dropped when the panel unmounts (a stage switch) before any blur.
  it('saves pending typed and picked cells when the panel unmounts, once even after a blur', () => {
    const board = boardFor();
    const { unmount } = render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.change(screen.getByLabelText('Shot 1 view'), { target: { value: 'Wide from the road' } });
    fireEvent.change(screen.getByLabelText('Shot 1 emotion'), { target: { value: 'Scared' } });
    unmount();
    expect(board.saveScene).toHaveBeenCalledTimes(2);
    expect(board.saveScene).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Focused', view: 'Wide from the road' } });
    expect(board.saveScene).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'vhs', holder: 'Ben', emotion: 'Scared' } });

    const blurred = boardFor();
    const second = render(<ShotSheetPanel board={blurred} />);
    openPanel();
    const view = screen.getByLabelText('Shot 1 view');
    fireEvent.change(view, { target: { value: 'Close up' } });
    fireEvent.blur(view);
    second.unmount();
    expect(blurred.saveScene).toHaveBeenCalledTimes(1);
  });

  // Catches an observer keeping a holder: it isn't in their world, so nobody holds it.
  it('clears the holder when a shot changes to the observer and hides the held-by picker', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.change(screen.getByLabelText('Shot 1 camera'), { target: { value: 'obs' } });
    expect(board.saveScene).toHaveBeenCalledWith('a', { shotSheet: { cameraId: 'obs', emotion: 'Focused' } });
  });

  // Catches the human review not saving with the plan, or the filters ignoring it.
  it('saves a Done tick with the sheet and narrows to not-done and incomplete shots', () => {
    const board = boardFor();
    board.project.scenes[0].shotSheet = { cameraId: 'vhs', holder: 'Ben', location: 'Street', timeOfDay: 'Dusk', emotion: 'Focused', action: 'Rides', characters: ['Ada'], checked: true };
    render(<ShotSheetPanel board={board} />);
    openPanel();
    expect(screen.getByLabelText('Shot 1 done')).toBeChecked();
    fireEvent.click(screen.getByLabelText('Shot 2 done'));
    expect(board.saveScene).toHaveBeenCalledWith('b', { shotSheet: { checked: true } });
    fireEvent.click(screen.getByLabelText('Only not done'));
    expect(screen.queryByRole('button', { name: 'Open Shot 1' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Only not done'));
    fireEvent.click(screen.getByLabelText('Only incomplete'));
    expect(screen.queryByRole('button', { name: 'Open Shot 1' })).not.toBeInTheDocument();
    expect(screen.getByText(/Missing camera, location/)).toBeInTheDocument();
  });

  // Catches Mark all done dropping a shot's plan, re-saving shots already done, or ticking shots a filter hides.
  it('marks every listed shot done in one tap, keeping each plan', async () => {
    const board = boardFor();
    board.project.scenes.push({ sceneId: 'c', label: 'Shot 3', startSec: 4, endSec: 6, shotSheet: { checked: true } });
    const { rerender } = render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Mark all done' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark all done' })).toBeEnabled());
    expect(board.saveScene.mock.calls).toEqual([
      ['a', { shotSheet: { checked: true } }],
      ['b', { shotSheet: { checked: true } }],
    ]);
    board.saveScene.mockClear();
    fireEvent.change(screen.getByLabelText('Filter by camera'), { target: { value: 'vhs' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark 1 shown done' })); });
    expect(board.saveScene.mock.calls.map(([sceneId]) => sceneId)).toEqual(['a']);
    board.project.scenes.forEach((scene) => { scene.shotSheet = { ...scene.shotSheet, checked: true }; });
    rerender(<ShotSheetPanel board={{ ...board, project: { ...board.project } }} />);
    expect(screen.queryByRole('button', { name: /Mark .*done/ })).not.toBeInTheDocument();
  });

  it('serializes bulk saves and leaves a failed row eligible for retry', async () => {
    const board = boardFor();
    const first = Promise.withResolvers();
    board.saveScene.mockReturnValueOnce(first.promise);
    const { rerender } = render(<ShotSheetPanel board={board} />);
    openPanel();
    const mark = screen.getByRole('button', { name: 'Mark all done' });
    fireEvent.click(mark);
    fireEvent.click(mark);
    expect(mark).toBeDisabled();
    expect(screen.getByLabelText('Value to set')).toBeDisabled();
    expect(screen.getByLabelText('Shot 1 emotion')).toBeDisabled();
    expect(board.saveScene.mock.calls).toEqual([['a', { shotSheet: { checked: true } }]]);
    await act(async () => first.resolve(false));
    expect(board.saveScene.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(board.editSceneLocal).not.toHaveBeenCalled();

    // The board consumes the server response for B, while A has no saved change.
    const [a, b] = board.project.scenes;
    rerender(<ShotSheetPanel board={{ ...board, project: { ...board.project, scenes: [a, { ...b, shotSheet: { checked: true } }] } }} />);
    expect(screen.getByText(/1 of 2 shots done/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all done' })); });
    expect(board.saveScene.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a']);
  });

  // Catches a column losing its pick list.
  it('offers the project\u2019s places and earlier wording as pick lists', () => {
    const board = boardFor();
    board.project.concept.subjects.push({ kind: 'place', name: 'Old station' });
    board.project.scenes[0].shotSheet.light = 'Sodium streetlight';
    const { container } = render(<ShotSheetPanel board={board} />);
    openPanel();
    expect(screen.getByLabelText('Shot 2 location')).toHaveAttribute('list', 'mv-sheet-location');
    expect(container.querySelector('#mv-sheet-location option[value="Old station"]')).not.toBeNull();
    expect(container.querySelector('#mv-sheet-light option[value="Sodium streetlight"]')).not.toBeNull();
    expect(container.querySelector('#mv-sheet-emotion option[value="Contemplative"]')).not.toBeNull();
  });

  // Catches a bar missing from the map, a bar not following the sheet, or a stretch not narrowing the list.
  it('maps location, camera and time of day and filters to a tapped stretch', () => {
    const board = boardFor();
    Object.assign(board.project.scenes[0].shotSheet, { location: 'Street', timeOfDay: 'Dusk' });
    board.project.scenes[1].shotSheet = { location: 'Old station', timeOfDay: 'Dusk', cameraId: 'obs' };
    render(<ShotSheetPanel board={board} />);
    openPanel();
    const station = within(screen.getByRole('group', { name: 'Location' })).getByRole('button', { name: /^Location Old station, 0:02/ });
    expect(station.style.flex).toContain('2');
    within(screen.getByRole('group', { name: 'Camera' })).getByRole('button', { name: /^Camera VHS · Ben, 0:00/ });
    const observer = within(screen.getByRole('group', { name: 'Camera' })).getByRole('button', { name: /^Camera Observer, 0:02/ });
    // One stretch across both shots: the light didn't change.
    within(screen.getByRole('group', { name: 'Time of day' })).getByRole('button', { name: /^Time of day Dusk, 0:00.*2 shots/ });
    fireEvent.click(observer);
    expect(observer).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Open Shot 1' })).not.toBeInTheDocument();
    fireEvent.click(observer);
    expect(screen.getByRole('button', { name: 'Open Shot 1' })).toBeInTheDocument();
  });

  it('renders distinct stretches that share a start time', () => {
    const board = boardFor();
    board.project.scenes[1].startSec = 0;
    const consoleError = vi.spyOn(console, 'error');
    try {
      render(<ShotSheetPanel board={board} />);
      openPanel();
      const camera = within(screen.getByRole('group', { name: 'Camera' }));
      expect(camera.getAllByRole('button')).toHaveLength(2);
      expect(consoleError.mock.calls.flat().join(' ')).not.toContain('same key');
    } finally {
      consoleError.mockRestore();
    }
  });

  // Catches ruler marks drifting from the bars' shared time scale.
  it('marks the song\u2019s time above the bars', () => {
    const board = boardFor();
    board.project.scenes[1].endSec = 80;
    render(<ShotSheetPanel board={board} />);
    openPanel();
    const marks = [...screen.getByTestId('map-ruler').children];
    expect(marks.map((mark) => mark.textContent)).toEqual(['0:00', '0:30', '1:00']);
    expect(marks[2].style.left).toBe('75%');
  });

  // Catches a borrowed camera changing color, which would read as a different camera.
  it('keeps one color per camera whoever holds it', () => {
    const board = boardFor();
    board.project.scenes[1].shotSheet = { cameraId: 'vhs', holder: 'Ada' };
    render(<ShotSheetPanel board={board} />);
    openPanel();
    const bar = within(screen.getByRole('group', { name: 'Camera' }));
    const color = (button) => button.className.match(/bg-port-\S+/)[0];
    expect(color(bar.getByRole('button', { name: /VHS · Ada/ }))).toBe(color(bar.getByRole('button', { name: /VHS · Ben/ })));
  });

  // Catches the storyboard sketch standing in for the selected render, which the warning beside it describes.
  it('shows the selected frame ahead of the storyboard sketch', () => {
    const board = boardFor();
    Object.assign(board.project.scenes[1], { referenceImageId: 'selected.png', panelArt: 'storyboard.png' });
    const { container } = render(<ShotSheetPanel board={board} />);
    openPanel();
    const images = [...container.querySelectorAll('img')].map((image) => image.getAttribute('src'));
    expect(images).toContain('/data/image-thumbnails/selected.webp');
    expect(images.some((src) => src.includes('storyboard.'))).toBe(false);
  });

  // Catches a bulk set reaching shots outside the list, overwriting the director's values, or not saving.
  it('sets a column across the listed shots, leaving set values unless told otherwise', async () => {
    const board = boardFor();
    board.project.scenes[0].shotSheet.location = 'Street';
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.change(screen.getByLabelText('Value to set'), { target: { value: 'Mall' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set on 1 listed shot' }));
    expect(board.saveScene).toHaveBeenCalledTimes(1);
    expect(board.saveScene).toHaveBeenCalledWith('b', { shotSheetFields: { location: 'Mall' } });
    await waitFor(() => expect(screen.getByLabelText('Value to set')).toHaveValue(''));
  });

  // Catches a shot's medium not following its camera, or the match not saving both the plan and the layer.
  it('flags a shot that disagrees with its camera and matches it on request', async () => {
    const board = boardFor();
    board.treatment = { save: vi.fn(async () => ({})) };
    board.project.cameras[0].output = 'image';
    board.project.treatment = { shotDirections: [{ sceneId: 'a', medium: 'generated-footage' }] };
    render(<ShotSheetPanel board={board} />);
    openPanel();
    expect(screen.getByText('VHS shoots photos, but this shot is set to video')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Match 1 shot to its camera' }));
    await waitFor(() => expect(board.saveScene).toHaveBeenCalledWith('a', { visualLayer: 'still' }));
    expect(board.treatment.save).toHaveBeenCalledWith({ shotDirections: [{ sceneId: 'a', medium: 'still', mediumPinned: true }] });
  });

  // Catches a camera's do-not-match flag not saving with the rest of the camera.
  it('saves a camera that should not be color matched', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.click(screen.getByRole('checkbox', { name: 'VHS: do not match' }));
    const saved = board.saveProjectFields.mock.calls[0][0].cameras;
    expect(saved.find((camera) => camera.id === 'vhs')).toMatchObject({ doNotMatch: true });
    expect(saved.find((camera) => camera.id === 'obs').doNotMatch).toBeUndefined();
  });

  // Catches a camera's picture style not saving, or the helper text naming the wrong behavior.
  it('saves a camera picture style that replaces the project style', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    expect(screen.getAllByText("Replaces the project style for this camera's shots").length).toBeGreaterThan(0);
    const field = screen.getByLabelText('VHS picture style');
    fireEvent.change(field, { target: { value: ' sepia flashback ' } });
    fireEvent.blur(field);
    const saved = board.saveProjectFields.mock.calls[0][0].cameras;
    expect(saved.find((camera) => camera.id === 'vhs')).toMatchObject({ style: 'sepia flashback' });
    expect(saved.find((camera) => camera.id === 'obs').style).toBeUndefined();
  });

  // Catches a camera edit not persisting to the project.
  it('adds a camera to the project', () => {
    const board = boardFor();
    render(<ShotSheetPanel board={board} />);
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Add camera' }));
    const saved = board.saveProjectFields.mock.calls[0][0].cameras;
    expect(saved).toHaveLength(3);
    expect(saved[2]).toMatchObject({ name: 'Camera 3', kind: 'in-world' });
  });

  // Catches the prompts being unavailable beside the plan, or filters not narrowing the list.
  it('shows the real prompts on request and narrows by search and outdated frames', () => {
    render(<ShotSheetPanel board={boardFor()} />);
    openPanel();
    expect(screen.queryByText('She rides')).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Show prompts'));
    expect(screen.getByText('She rides')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Only frames older than their prompt'));
    expect(screen.queryByRole('button', { name: 'Open Shot 2' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Only frames older than their prompt'));
    fireEvent.change(screen.getByLabelText('Search shots'), { target: { value: 'empty lot' } });
    expect(screen.queryByRole('button', { name: 'Open Shot 1' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Shot 2' })).toBeInTheDocument();
  });

  it('groups camera default effect selects into four transition categories', () => {
    render(<ShotSheetPanel board={boardFor()} />);
    openPanel();
    const expected = ['VHS and tape', 'Light leaks and film', 'Camera and optics', 'CRT display'];
    for (const label of ['VHS effect in', 'VHS effect out', 'VHS default glitch']) {
      const select = screen.getByLabelText(label);
      expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(expected);
      expect(select.querySelectorAll('optgroup option')).toHaveLength(29);
      expect(within(select).getByText('Signal tuning')).toHaveValue('signal-tune');
      expect(within(select).getByText('Field stack')).toHaveValue('field-stack');
      expect(within(select).getByText('Raster contour')).toHaveValue('raster-contour');
    }
  });
});
