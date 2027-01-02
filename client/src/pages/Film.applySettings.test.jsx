// "Apply settings to other shots" (#28329) on the Film page: what a copy saves, its Undo and Redo, and the panel's keys.
// Which fields each tick copies is in components/film/apply/shotSettingGroups.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { draft, openFilm, openPanel, openShotEditor, panel, pushWorkChanged, settleFilm, shotEditor, slotsSaved } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing } from '../services/apiFilm.js';
import { filmLookPreset } from '../lib/filmLook.js';
import { Toaster } from '../components/ui/Toast';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../components/musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));

const SCRIPT = `EXT. HARBOUR - DAY

[[SHOT pier 4s]]
[[TAKE pier.mp4 | Motion]]
A boat drifts.

[[SHOT gulls 4s]]
[[TAKE gulls.mp4 | Motion]]
Gulls turn.

[[SHOT buoy 4s]]
[[TAKE buoy.mp4 | Motion]]
A buoy rolls.

INT. CABIN - DAY

[[SHOT cabin 6s]]
[[TAKE cabin.mp4 | Motion]]
A door opens.

[[SHOT lamp 4s]]
[[TAKE lamp.png | Frame]]
A lamp swings.`;
const LOOK = { ...filmLookPreset('kodak-vision3-500t'), grain: 0.4, preset: 'custom' };
const PIER = {
  filmLook: LOOK, framing: { fit: 'crop', x: 20, y: 50 }, clipVolume: 1.5, clipStartSec: 2, glitches: [{ atSec: 1, style: 'glitch', strength: 0.3 }],
};
let stored;
function serve(shots) {
  stored = { revision: 'f0', filmLook: null, shots };
  getWritersRoomWork.mockImplementation(async () => structuredClone({ ...draft, activeDraftBody: SCRIPT, activeDraftVersionId: 'one',
    drafts: [{ id: 'one', label: 'First', contentHash: 'h', finishing: stored }] }));
  saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { baseRevision, ...finishing }) => {
    expect(baseRevision).toBe(stored.revision);
    stored = { ...structuredClone(finishing), revision: `f${Number(stored.revision.slice(1)) + 1}` };
    return structuredClone(stored);
  });
}
const settled = async () => { await slotsSaved(); await settleFilm(); };
const openAt = async (shots) => {
  serve(shots);
  render(<Toaster />);
  await openFilm(undefined, '/film/example/shot/pier');
};
const dialog = () => screen.queryByRole('dialog', { name: 'Apply settings to other shots' });
const apply = () => within(dialog());
const box = (name) => apply().getByRole('checkbox', { name });
const tick = (...names) => { for (const name of names) fireEvent.click(box(name)); };
const tickedBoxes = () => apply().getAllByRole('checkbox', { checked: true }).map((item) => item.labels[0].textContent);
const applyButton = () => apply().getByRole('button', { name: /^Apply to/ });
const moreActions = () => panel('shots').getByRole('button', { name: 'More shot actions' });
const openFromShots = () => {
  openPanel('shots');
  fireEvent.click(moreActions());
  fireEvent.click(screen.getByRole('menuitem', { name: 'Apply settings to other shots…' }));
};
const press = async (button) => { fireEvent.click(button); await settled(); };
const key = async (init) => {
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, ...init })); });
  await settled();
};

describe('Film: apply settings to other shots (#28329)', () => {
  beforeEach(() => { saveWritersRoomFinishing.mockReset(); });
  afterEach(() => {
    cleanup();
    for (const mock of [getWritersRoomWork, saveWritersRoomFinishing]) mock.mockReset();
  });

  it('copies only the look to three shots in one save, and one Undo and one Redo cover all three', async () => {
    const before = {
      pier: PIER,
      gulls: { framing: { fit: 'crop', x: 80, y: 10 }, clipVolume: 0.3, clipStartSec: 0.5 },
      buoy: { filmLook: filmLookPreset('vhs'), glitches: [{ atSec: 3, style: 'camera-flash', strength: 0.5 }] },
    };
    await openAt(before);
    openFromShots();
    expect(tickedBoxes()).toEqual([expect.stringMatching(/^Look /), 'Framing and mirror Shot framing Crop, horizontal 20%, vertical 50%', 'Clip sound 150%']);
    expect(apply().queryByRole('checkbox', { name: /^pier/ })).toBeNull();
    expect(applyButton()).toBeDisabled();
    tick(/^Framing/, /^Clip sound/, /^gulls/, /^buoy/, /^lamp/);
    expect(applyButton()).toHaveAccessibleName('Apply to 3 shots');
    await press(applyButton());
    expect(dialog()).toBeNull();
    const look = stored.shots.gulls.filmLook;
    expect(look).toMatchObject({ grain: 0.4 });
    const after = { pier: before.pier, gulls: { ...before.gulls, filmLook: look }, buoy: { ...before.buoy, filmLook: look }, lamp: { filmLook: look } };
    expect(stored.shots).toEqual(after);
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1);

    const message = screen.getByText('Change look of 3 shots');
    await press(within(message.parentElement).getByRole('button', { name: 'Undo' }));
    expect(stored.shots).toEqual(before);
    expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2);
    await key({ shiftKey: true });
    expect(stored.shots).toEqual(after);

    // A shot whose look was changed on another page since keeps that look, and the other two get theirs back.
    const changed = { ...after.gulls, filmLook: filmLookPreset('vhs'), mirror: true };
    stored = { ...stored, revision: 'f9', shots: { ...after, gulls: changed } };
    await pushWorkChanged({ draftId: 'one', part: 'finishing' });
    await settled();
    await key();
    expect(stored.shots).toEqual({ ...before, gulls: changed });
  });

  it('is one step that no other joins, before an edit by hand in the undo order', async () => {
    await openAt({ pier: { mirror: true } });
    openFromShots();
    tick(/^gulls/);
    await press(applyButton());
    await act(async () => { timeline.props.onEditShot('gulls', { mirror: null }); });
    await settled();
    await key();
    expect(stored.shots).toEqual({ pier: { mirror: true }, gulls: { mirror: true } });
    await key();
    expect(stored.shots).toEqual({ pier: { mirror: true } });
  });

  it('takes the transitions off every shot of this scene when the source has none', async () => {
    const before = {
      pier: { clipStartSec: 1, glitches: PIER.glitches, mirror: true },
      gulls: { transitionOut: 'fade', transitionIn: 'shutter' }, buoy: { wipeOut: { style: 'iris', lengthSec: 1 }, cutEffect: { style: 'dissolve', enabled: true } },
      cabin: { transitionOut: 'fade' },
    };
    await openAt(before);
    fireEvent.click(openShotEditor().getByRole('button', { name: 'Apply settings to other shots…' }));
    fireEvent.click(apply().getByRole('button', { name: 'All' }));
    expect(tickedBoxes()).toHaveLength(5);
    fireEvent.click(apply().getByRole('button', { name: 'This scene' }));
    expect(tickedBoxes()).toEqual(['Framing and mirror Mirror on', 'gulls · EXT. HARBOUR - DAY', 'buoy · EXT. HARBOUR - DAY']);
    tick(/^Framing/, /^Way out/);
    await press(applyButton());
    expect(stored.shots).toEqual({ pier: before.pier, gulls: { transitionIn: 'shutter' }, cabin: before.cabin });
    expect(shotEditor().getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('says how many shots change and why others do not, and keeps the ticks the filter hides', async () => {
    await openAt({ pier: PIER, gulls: { clipVolume: 1.5 } });
    openFromShots();
    tick(/^Look/, /^Framing/);
    fireEvent.click(apply().getByRole('button', { name: 'All' }));
    expect(applyButton()).toHaveAccessibleName('Apply to 2 shots');
    expect(box(/^Clip sound/)).toHaveAccessibleDescription('Left out on 1 shot: no clip in the cut.');
    expect(apply().getByRole('status')).toHaveTextContent('2 of 4 ticked shots will change.');
    fireEvent.change(apply().getByRole('combobox', { name: 'Filter shots' }), { target: { value: 'still' } });
    expect(apply().getAllByRole('checkbox', { name: /·/ }).map((item) => item.labels[0].textContent)).toEqual(['lamp · INT. CABIN - DAY']);
    expect(apply().getByRole('status')).toHaveTextContent('The filter hides 3 ticked shots.');
    fireEvent.click(apply().getByRole('button', { name: 'None' }));
    expect(applyButton()).toBeDisabled();
    fireEvent.click(apply().getByRole('button', { name: 'All' }));
    fireEvent.change(apply().getByRole('combobox', { name: 'Filter shots' }), { target: { value: 'all' } });
    expect(tickedBoxes()).toEqual(['Clip sound 150%', 'lamp · INT. CABIN - DAY']);
  });

  it.each([
    ['the shot editor', () => { openShotEditor(); }, () => shotEditor().getByRole('button', { name: 'Apply settings to other shots…' }), (button) => fireEvent.click(button)],
    ['More shot actions', () => openPanel('shots'), moreActions, (button) => {
      fireEvent.click(button);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Apply settings to other shots…' }));
    }],
  ])('moves the focus into the panel from %s, and back on Escape', async (_name, prepare, opener, open) => {
    await openAt({ pier: PIER });
    prepare();
    act(() => opener().focus());
    open(opener());
    await waitFor(() => expect(dialog()).toContainElement(document.activeElement));
    await act(async () => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement).toBe(opener());
    expect(saveWritersRoomFinishing).not.toHaveBeenCalled();
  });

  it('does not play the clip of the shot editor behind it on Space', async () => {
    await openAt({ pier: PIER });
    fireEvent.click(openShotEditor().getByRole('button', { name: 'Apply settings to other shots…' }));
    await waitFor(() => expect(dialog()).toContainElement(document.activeElement));
    const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    await act(async () => { dialog().dispatchEvent(space); });
    expect(space.defaultPrevented).toBe(false);
  });
});
