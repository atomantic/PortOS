import { plateReviewEvidence, plateRequirements } from '../../../../../server/lib/musicVideo/musicVideoPlateEvidence.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Drawer from '../../Drawer.jsx';
import SceneTakeStrip from './SceneTakeStrip.jsx';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('../../../services/apiMedia.js', async (original) => ({ ...await original(), lookupMediaUsages: lookup }));

const take = (takeId, assetId, extra = {}) => ({ takeId, kind: 'image', assetId, status: 'candidate', source: 'generated', ...extra });
const scene = { sceneId: 's1', order: 0, referenceImageId: 'a.png', takes: [take('t1', 'a.png'), take('t2', 'b.png', { status: 'rejected' })] };
const openTakeMenu = (scope = screen) => fireEvent.click(scope.getByRole('button', { name: /^More actions for (frame|clip) take/ }));

it('flags a clip whose external cast guides cannot be tracked', () => {
  const clip = { takeId: 'v1', kind: 'video', assetId: 'clip', status: 'candidate',
    dependencies: { version: 1, references: [{ role: 'clipReferences', untrackedCastGuides: true }] } };
  render(<SceneTakeStrip scene={{ ...scene, takes: [clip] }} kind="video" />);
  expect(screen.getByText(/Cast guide changes are not tracked/)).toBeTruthy();
});

it('keeps legacy takes without an ID out of the note editor', () => {
  render(<SceneTakeStrip scene={{ ...scene, takes: [] }} kind="image" />);
  expect(screen.getByRole('button', { name: 'Frame take 1, in use: view frame full size' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
});

describe('rejecting a take versus marking it bad', () => {
  it('focuses the note when rejecting or editing and saves it on Enter', () => {
    const onReview = vi.fn();
    const shot = { ...scene, takes: [scene.takes[0], { ...scene.takes[1], note: 'Existing note' }] };
    render(<SceneTakeStrip scene={shot} kind="image" onReview={onReview} />);
    fireEvent.click(screen.getByRole('button', { name: /^Reject .*take/ }));
    expect(onReview).toHaveBeenCalledWith(shot.takes[0], { status: 'rejected' });

    const input = screen.getByRole('textbox', { name: 'Take note' });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '  Try another angle  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onReview).toHaveBeenCalledWith(shot.takes[0], { note: 'Try another angle' });
    expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /view frame full size$/ })[0]).toHaveFocus();

    const rejectedCard = within(screen.getByRole('button', { name: /^Restore .*take/ }).closest('li'));
    openTakeMenu(rejectedCard);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit take note' }));
    expect(screen.getByRole('textbox', { name: 'Take note' })).toHaveFocus();
    expect(screen.getByRole('textbox', { name: 'Take note' })).toHaveValue('Existing note');
  });

  // Uniquely catches a reason press closing the note it sits beside, or a reason being needed to reject.
  it('takes reasons with one press each beside the open note, for a rejected and for a bad take', async () => {
    const user = userEvent.setup();
    const onReview = vi.fn();
    const onMark = vi.fn();
    const view = (extra, marks = {}) => <SceneTakeStrip scene={{ ...scene, takes: [{ ...scene.takes[0], ...extra }] }} kind="image" onReview={onReview} onMark={onMark} marks={marks} />;
    const { rerender } = render(view({}));
    await user.click(screen.getByRole('button', { name: /^Reject .*take/ }));
    rerender(view({ status: 'rejected' }));
    await user.type(screen.getByRole('textbox', { name: 'Take note' }), 'Two more men');
    await user.click(screen.getByRole('button', { name: 'Extra people' }));
    expect(onReview).toHaveBeenLastCalledWith(expect.objectContaining({ takeId: 't1' }), { reasons: ['extra-people'] });
    rerender(view({ status: 'rejected', reasons: ['extra-people'] }));
    expect(screen.getByRole('textbox', { name: 'Take note' })).toHaveValue('Two more men');
    await user.click(document.body);
    expect(onReview).toHaveBeenLastCalledWith(expect.objectContaining({ takeId: 't1' }), { note: 'Two more men' });
    expect(screen.queryByRole('group', { name: 'Frame take 1: why not?' })).toBeNull();
    expect(screen.getByText('Extra people')).toBeInTheDocument();

    rerender(view({}));
    openTakeMenu();
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Bad' }));
    rerender(view({}, { 'image:a.png': 'bad' }));
    await user.click(screen.getByRole('button', { name: 'Talking mouth' }));
    expect(onReview).toHaveBeenLastCalledWith(expect.objectContaining({ takeId: 't1' }), { reasons: ['talking-mouth'] });
  });

  // Uniquely catches the row closing under a pressed button: Render sits below it, moves up and misses the click.
  it('names the take it asks about, and closes only once the press outside it has landed', () => {
    const onReview = vi.fn();
    const three = { ...scene, takes: [scene.takes[1], ...['c.png', 'd.png'].map((id) => take(id, id))] };
    render(<><SceneTakeStrip scene={three} kind="image" onReview={onReview} /><button type="button">Render</button></>);
    const [first, second] = screen.getAllByRole('button', { name: /^Reject .*take/ });
    fireEvent.click(first);
    const note = screen.getByRole('textbox', { name: 'Take note' });
    fireEvent.change(note, { target: { value: 'Too dark' } });
    expect(screen.getByText('Frame take 2')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Render' }));
    note.blur();
    expect(onReview).toHaveBeenLastCalledWith(three.takes[1], { note: 'Too dark' });
    expect(note).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Render' }));
    expect(note).not.toBeInTheDocument();
    // Another take's Reject opens that take's row instead of closing with this one.
    fireEvent.click(first);
    fireEvent.mouseDown(second);
    screen.getByRole('textbox', { name: 'Take note' }).blur();
    fireEvent.click(second);
    expect(screen.getByText('Frame take 3')).toBeInTheDocument();
  });

  // Uniquely catches a take rejected from this shot reading as bad, or the Bad toggle not reaching the project-wide mark.
  it('offers Restore on a rejected take without a label, and marks or clears bad on its own', () => {
    const onMark = vi.fn();
    const { rerender } = render(<SceneTakeStrip scene={scene} kind="image" marks={{}} onMark={onMark} />);
    expect(screen.queryByText('Not for this shot')).toBeNull();
    expect(screen.getByRole('button', { name: /^Restore .*take/ })).toBeTruthy();
    expect(screen.queryByText(/generated/)).toBeNull();
    expect(screen.queryByText('Bad', { selector: 'span' })).toBeNull();
    const secondCard = within(screen.getAllByRole('listitem')[1]);
    openTakeMenu(secondCard);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Bad' }));
    expect(onMark).toHaveBeenCalledWith(scene.takes[1], 'bad');
    rerender(<SceneTakeStrip scene={scene} kind="image" marks={{ 'image:b.png': 'bad' }} onMark={onMark} />);
    // The checked menu item carries the mark; the frame itself wears no Bad label.
    expect(screen.queryByText('Bad', { selector: 'span' })).toBeNull();
    openTakeMenu(secondCard);
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Bad' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(onMark).toHaveBeenLastCalledWith(scene.takes[1], null);
  });
});

// Uniquely pins the displayed defect and exact acknowledgement payload on the take the operator saw.
it('shows a rendering defect with an acknowledgement bound to that image and note', () => {
  const selected = { ...scene, framePrompt: 'A desk with a chair', takes: [take('t1', 'a.png')] };
  selected.takes[0].plateEvidence = plateReviewEvidence(selected, 'a.png', 'run-example', JSON.stringify({ checks: plateRequirements(selected).map(({ id }) => ({
    id, status: id === 'render-quality' ? 'fail' : 'pass', note: id === 'render-quality' ? 'The chair is fused into the desk.' : 'Matches',
  })) }));
  const onReview = vi.fn();
  render(<SceneTakeStrip scene={selected} kind="image" onReview={onReview} />);
  expect(screen.getByText('Rendering defect: The chair is fused into the desk.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Acknowledge rendering defect for frame take 1' }));
  expect(onReview).toHaveBeenCalledWith(selected.takes[0], { acknowledgeRenderQuality: { basis: selected.takes[0].plateEvidence.basis, note: 'The chair is fused into the desk.' } });
});

// Uniquely catches an unchecked frame wearing a verdict badge, the Check action not reaching its handler,
// or a check's misses staying hidden behind the badge.
it('shows a verdict only after a check, opens it to the misses, and checks a frame in place', () => {
  const onCheck = vi.fn();
  const fresh = { ...scene, framePrompt: 'A desk with a chair', takes: [take('t1', 'a.png')] };
  const { rerender } = render(<SceneTakeStrip scene={fresh} kind="image" onCheck={onCheck} checking={new Set()} />);
  expect(screen.queryByText(/Unverified|Unclear|Issues|Checked/)).toBeNull();
  openTakeMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Check' }));
  expect(onCheck).toHaveBeenCalledWith(fresh.takes[0]);

  rerender(<SceneTakeStrip scene={fresh} kind="image" onCheck={onCheck} checking={new Set(['t1'])} />);
  openTakeMenu();
  expect(screen.getByRole('menuitem', { name: 'Checking' })).toBeDisabled();
  fireEvent.keyDown(document, { key: 'Escape' });

  fresh.takes[0].plateEvidence = plateReviewEvidence(fresh, 'a.png', 'manual-example', JSON.stringify({ checks: plateRequirements(fresh).map(({ id }) => ({
    id, status: id === 'plate-prompt' ? 'fail' : 'pass', note: id === 'plate-prompt' ? 'There is no chair.' : 'Clean',
  })) }));
  rerender(<SceneTakeStrip scene={{ ...fresh }} kind="image" onCheck={onCheck} checking={new Set()} />);
  expect(screen.queryByText('There is no chair.')).toBeNull();
  const verdict = screen.getByRole('button', { name: 'Issues (1) for frame take 1' });
  expect(verdict).toHaveClass('pointer-coarse:min-h-11');
  fireEvent.click(verdict);
  expect(screen.getByText('There is no chair.')).toBeInTheDocument();
});

// Uniquely catches takes sharing one accessible name, or a take's state being shown only visually.
it('names every take and its controls apart, and says which is in use, rejected, bad and of what tier', () => {
  const clip = (takeId, assetId, extra = {}) => ({ takeId, kind: 'video', assetId, status: 'candidate', source: 'generated', ...extra });
  const shot = { sceneId: 's1', order: 0, videoHistoryId: 'one', takes: [clip('v1', 'one', { tier: 'final' }), clip('v2', 'two', { status: 'rejected', tier: 'draft' })] };
  render(<SceneTakeStrip scene={shot} kind="video" marks={{ 'video:two': 'bad' }} onSelect={vi.fn()} onReview={vi.fn()} onDelete={vi.fn()} />);
  const names = (number) => within(screen.getByRole('group', { name: `Clip take ${number}` })).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
  expect(names(1)).toEqual(['Clip take 1, in use, final: view clip full size', 'Reject clip take 1', 'Delete clip take 1', 'More actions for clip take 1']);
  expect(names(2)).toEqual(['Clip take 2, rejected, bad, draft: view clip full size', 'Use clip take 2', 'Restore clip take 2', 'Delete clip take 2', 'More actions for clip take 2']);
});

// Keeps at most three visible actions on a take card and groups secondary actions in OverflowMenu.
it('limits visible take actions to three and groups secondary actions in the overflow menu', async () => {
  const user = userEvent.setup();
  const project = { id: 'mv-example', scenes: [scene, { sceneId: 's2', order: 1 }] };
  const candidate = take('t2', 'b.png');
  const shot = { ...scene, takes: [take('t1', 'a.png'), candidate] };
  render(
    <SceneTakeStrip
      scene={shot}
      project={project}
      kind="image"
      onSelect={vi.fn()}
      onReview={vi.fn()}
      onMark={vi.fn()}
      onCheck={vi.fn()}
      onMove={vi.fn()}
      onRefine={vi.fn()}
    />
  );

  const secondCard = within(screen.getAllByRole('listitem')[1]);
  const actionButtons = secondCard.getAllByRole('button')
    .filter((button) => !button.getAttribute('aria-label').endsWith('full size'));
  expect(actionButtons).toHaveLength(3);
  expect(secondCard.getByRole('button', { name: /^Use .*take/ })).toBeInTheDocument();
  expect(secondCard.getByRole('button', { name: /^Reject .*take/ })).toBeInTheDocument();
  const trigger = secondCard.getByRole('button', { name: 'More actions for frame take 2' });
  expect(trigger).toHaveAttribute('aria-haspopup', 'menu');

  trigger.focus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('group', { name: 'Create' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Review' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Reference' })).toBeInTheDocument();
  expect(screen.getAllByRole('separator')).toHaveLength(2);
  expect(screen.getByRole('menuitem', { name: 'Refine take' })).toBeInTheDocument();
  expect(screen.getByRole('menuitemcheckbox', { name: 'Bad' })).toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Check' })).toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Move' })).toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Edit take note' })).toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Copy ID' })).toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: 'Copy URL' })).toBeInTheDocument();
});

// A camera-bound review must stay visible for its exact project camera and retire when its rule changes.
it('keeps camera-bound verdict badges current against the project camera rule', () => {
  const selected = { ...scene, shotSheet: { cameraId: 'camera' }, framePrompt: 'A view across the room', takes: [take('t1', 'a.png')] };
  const project = { cameras: [{ id: 'camera', name: 'Main', kind: 'observer', rule: 'Stay at the doorway' }] };
  selected.takes[0].plateEvidence = plateReviewEvidence(selected, 'a.png', 'camera-review', JSON.stringify({ checks: plateRequirements(selected, [], 'start', project).map(({ id }) => ({ id, status: 'pass', note: 'Matches the inspected frame' })) }), {}, [], 'start', project);
  const { rerender } = render(<SceneTakeStrip scene={selected} project={project} kind="image" />);
  expect(screen.getByText('Checked')).toBeInTheDocument();
  rerender(<SceneTakeStrip scene={selected} project={{ cameras: [{ ...project.cameras[0], rule: 'Stay behind the subject' }] }} kind="image" />);
  expect(screen.queryByText('Checked')).toBeNull();
});

// Uniquely catches a stale selected frame offering no way to keep it, the confirmation reaching the wrong take,
// or an unselected stale frame offering it.
it('offers Still matches on the selected frame made for an earlier version of the shot', () => {
  const stale = { status: 'stale', reasons: ['Frame prompt changed'] };
  const shot = { ...scene, takes: [take('t1', 'a.png', { dependencyState: stale }), take('t2', 'b.png', { dependencyState: stale })] };
  const onReview = vi.fn();
  render(<SceneTakeStrip scene={shot} kind="image" onReview={onReview} />);
  expect(screen.getByText('Made for an earlier version of this shot: Frame prompt changed')).toBeInTheDocument();
  const buttons = screen.getAllByRole('button', { name: 'Still matches for frame take 1' });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  expect(onReview).toHaveBeenCalledWith(shot.takes[0], { confirmFrame: true });
});

// Uniquely catches the older-character-reference warning (#16473) not reaching the selected clip, its Still matches
// sending another revision than the warning showed, or an unselected take offering it.
it('offers Still matches on a selected clip rendered from an older character reference, bound to its revision', () => {
  const warning = { code: 'character-reference-changed', reasons: ['Started from a frame rendered with an older character reference: Ada'], characters: [{ subjectId: 'a', name: 'Ada' }], revision: 'rev-7', inherited: true };
  const clip = (takeId, assetId) => ({ takeId, kind: 'video', assetId, status: 'candidate', source: 'generated', characterReferenceState: warning });
  const shot = { ...scene, videoHistoryId: 'clip-1', takes: [clip('v1', 'clip-1'), clip('v2', 'clip-2')] };
  const onReview = vi.fn();
  render(<SceneTakeStrip scene={shot} kind="video" onReview={onReview} />);
  expect(screen.getByText('Started from a frame rendered with an older character reference: Ada')).toBeInTheDocument();
  const buttons = screen.getAllByRole('button', { name: 'Still matches the character references for clip take 1' });
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);
  expect(onReview).toHaveBeenCalledWith(shot.takes[0], { acceptCharacterReferences: { revision: 'rev-7' } });
});

// #16128: a take shared by a run of shots says where this shot's window starts.
it('labels a sequence take with its place in the run and this shot\'s in-point', () => {
  const clip = { takeId: 'v1', kind: 'video', assetId: 'clip', status: 'candidate', source: 'generated',
    sequence: { sceneIds: ['s0', 's1', 's2'], index: 1, offsetFrames: 53, from: 'cut' } };
  const project = { scenes: [{ sceneId: 's0', label: 'Diner wide' }, { sceneId: 's1', label: 'Booth' }, { sceneId: 's2', label: 'Exit' }] };
  render(<SceneTakeStrip project={project} scene={{ sceneId: 's1', order: 1, takes: [clip] }} kind="video" />);
  const label = screen.getByTestId('sequence-take-label');
  expect(label.textContent).toBe('One take · 2/3 · in 2.21s');
  expect(label.getAttribute('title')).toBe('One take across Diner wide, Booth, Exit. This shot plays from 2.21s, at its detected cut; nudge its Offset to move the window.');
});

// Uniquely catches Move offered on the take the shot is using, the picker listing this shot, or the pick not reaching its handler.
it('moves an unused take (a rejected one included) to another shot picked by number', () => {
  const onMove = vi.fn();
  const project = { id: 'mv-example', scenes: [scene, { sceneId: 's3', order: 2, label: 'Waves' }, { sceneId: 's2', order: 1 }] };
  render(<SceneTakeStrip scene={scene} project={project} kind="image" onMove={onMove} />);
  const [firstCard, secondCard] = screen.getAllByRole('listitem').map((item) => within(item));
  openTakeMenu(firstCard);
  expect(screen.queryByRole('menuitem', { name: 'Move' })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });

  openTakeMenu(secondCard);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
  const picker = screen.getByLabelText('Move take to shot');
  expect([...picker.options].map((option) => option.textContent)).toEqual(['Move to shot…', 'Shot 2', 'Shot 3 · Waves']);
  fireEvent.change(picker, { target: { value: 's3' } });
  expect(onMove).toHaveBeenCalledWith(scene.takes[1], 's3');
  expect(screen.queryByLabelText('Move take to shot')).toBeNull();
});

it('keeps the greybox guide out of timeline selection and flags a changed source layout', () => {
  const guide = { takeId: 'guide-take', kind: 'video', assetId: 'guide-video', use: 'motion-reference',
    greyboxMotion: { placeId: 'cat-rink', placeRevision: 'older', firstFrameId: 'first.png', lastFrameId: 'last.png' } };
  const onRefine = vi.fn();
  render(<SceneTakeStrip scene={{ ...scene, takes: [guide] }} kind="video" onSelect={vi.fn()} onRefine={onRefine}
    greyboxPlaces={{ 'cat-rink': { ingredient: { greyboxRevision: 'newer' } } }} />);
  expect(screen.getByText('Motion Ref')).toBeInTheDocument();
  expect(screen.getByText('Outdated layout')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Use .*take/ })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'First still' })).toHaveAttribute('href', '/data/images/first.png');
  expect(screen.getByRole('link', { name: 'Last still' })).toHaveAttribute('href', '/data/images/last.png');
  openTakeMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Refine from guide' }));
  expect(onRefine).toHaveBeenCalledWith(guide);
});

// #24585: a clip or still delivered short of its request says so on the take; a clean delivery shows nothing.
it('shows a visible chip for each delivery shortfall and none for a clean take or an older record', () => {
  const shorted = { takeId: 'v1', kind: 'video', assetId: 'clip-1', status: 'candidate', source: 'generated',
    deliveryShortfall: { resolution: { asked: '720p', width: 720, height: 416 }, seconds: { asked: 10, delivered: 6 } } };
  const cropped = take('t9', 'c.png', { deliveryShortfall: { aspectCrop: { from: '1536x1024', to: '1820x1024' } } });
  const clean = { takeId: 'v2', kind: 'video', assetId: 'clip-2', status: 'candidate', source: 'generated' };
  const { unmount } = render(<SceneTakeStrip scene={{ ...scene, takes: [shorted, clean] }} kind="video" />);
  expect(screen.getAllByTestId('take-delivery-shortfall').map((el) => el.textContent)).toEqual([
    '720p asked · 480p delivered', '10 s asked · 6 s delivered',
  ]);
  unmount();
  render(<SceneTakeStrip scene={{ ...scene, takes: [cropped, take('t10', 'd.png')] }} kind="image" />);
  expect(screen.getAllByTestId('take-delivery-shortfall').map((el) => el.textContent)).toEqual(['Cropped from 1536x1024']);
});

// Uniquely catches Delete acting without its question, or on another take than the one pressed.
it('asks before deleting a take, and forces only while every use was shown', async () => {
  const onDelete = vi.fn();
  const project = { id: 'mv-1', scenes: [scene] };
  const shot = (number) => ({ source: 'music-video', id: 'mv-1', label: 'Music video', role: `Shot ${number}`, href: `/music-video/mv-1/scene/s${number}` });
  const uses = (...numbers) => lookup.mockResolvedValueOnce({ items: { 'image:a.png': numbers.map(shot) } });
  render(<SceneTakeStrip scene={scene} project={project} kind="image" onDelete={onDelete} />);
  const [first, second] = screen.getAllByRole('button', { name: /^Delete .*take/ });
  lookup.mockResolvedValueOnce({ items: {} });
  fireEvent.click(second);
  fireEvent.click(await within(screen.getByRole('group', { name: 'Delete Frame take 2' })).findByRole('button', { name: 'Delete' }));
  expect(onDelete.mock.calls[0][0]).toBe(scene.takes[1]);
  expect(await onDelete.mock.calls[0][1]).toEqual({ force: false });
  const removeUsed = async () => {
    fireEvent.click(first);
    const question = within(screen.getByRole('group', { name: 'Delete Frame take 1' }));
    const confirm = await question.findByRole('button', { name: 'Delete' });
    await act(async () => { fireEvent.click(confirm); });
    return onDelete.mock.lastCall[1];
  };
  uses(1); uses(1);
  expect(await removeUsed()).toEqual({ force: true });
  // Another shot picks the file while the question is open.
  uses(1); uses(1, 2);
  expect(await removeUsed()).toEqual({ force: false });
});

// Keys in the take note, pressed for real (userEvent). Enter and Escape must not open the viewer, and Escape must not close the shot.
describe('keys in the take note', () => {
  const openNote = async (user, { onReview = vi.fn(), onOpenPreview = vi.fn(), wrap = (node) => node } = {}) => {
    render(wrap(<SceneTakeStrip scene={scene} kind="image" onReview={onReview} onOpenPreview={onOpenPreview} />));
    await user.click(screen.getByRole('button', { name: /^Reject .*take/ }));
    expect(screen.getByRole('textbox', { name: 'Take note' })).toHaveFocus();
    return { onReview, onOpenPreview };
  };
  const thumb = () => screen.getAllByRole('button', { name: /view frame full size$/ })[0];

  it('Enter saves the note, closes the row and focuses the take without opening the viewer', async () => {
    const user = userEvent.setup();
    const { onReview, onOpenPreview } = await openNote(user);
    await user.type(screen.getByRole('textbox', { name: 'Take note' }), 'Too dark{Enter}');
    expect(onReview).toHaveBeenLastCalledWith(scene.takes[0], { note: 'Too dark' });
    expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
    expect(thumb()).toHaveFocus();
    expect(onOpenPreview).not.toHaveBeenCalled();
  });

  it('Enter that confirms an input-method composition leaves the note open', async () => {
    const user = userEvent.setup();
    const { onReview, onOpenPreview } = await openNote(user);
    onReview.mockClear();
    const input = screen.getByRole('textbox', { name: 'Take note' });
    await user.type(input, 'Caf');
    // userEvent cannot express a composition, so the composing keydown is dispatched directly.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(screen.getByRole('textbox', { name: 'Take note' })).toHaveFocus();
    expect(onReview).not.toHaveBeenCalled();
    expect(onOpenPreview).not.toHaveBeenCalled();
  });

  it('Escape in the note saves it and leaves the shot open; a second Escape closes the shot', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { onReview, onOpenPreview } = await openNote(user, {
      wrap: (node) => <Drawer open title="Shot" onClose={onClose}>{node}</Drawer>,
    });
    await user.type(screen.getByRole('textbox', { name: 'Take note' }), 'Keep the lamp{Escape}');
    expect(onReview).toHaveBeenLastCalledWith(scene.takes[0], { note: 'Keep the lamp' });
    expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
    expect(thumb()).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    expect(onOpenPreview).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape on a reason button saves the note and leaves the shot open', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onReview = vi.fn();
    const onOpenPreview = vi.fn();
    const shot = (takes) => ({ ...scene, takes });
    const view = (extra = {}) => (
      <Drawer open title="Shot" onClose={onClose}>
        <SceneTakeStrip scene={shot([{ ...scene.takes[0], ...extra }])} kind="image" onReview={onReview} onOpenPreview={onOpenPreview} />
      </Drawer>
    );
    const { rerender } = render(view());
    await user.click(screen.getByRole('button', { name: /^Reject .*take/ }));
    rerender(view({ status: 'rejected' }));
    await user.type(screen.getByRole('textbox', { name: 'Take note' }), 'Too wide');
    await user.tab({ shift: true });
    expect(screen.getByRole('group', { name: 'Frame take 1: why not?' }).contains(document.activeElement)).toBe(true);
    expect(document.activeElement.tagName).toBe('BUTTON');
    await user.keyboard('{Escape}');
    expect(onReview).toHaveBeenLastCalledWith(expect.objectContaining({ takeId: 't1' }), { note: 'Too wide' });
    expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onOpenPreview).not.toHaveBeenCalled();
  });

  it('Tab out of the note still saves it and closes the row', async () => {
    const user = userEvent.setup();
    const { onReview, onOpenPreview } = await openNote(user);
    await user.type(screen.getByRole('textbox', { name: 'Take note' }), 'Softer light');
    await user.tab();
    expect(onReview).toHaveBeenLastCalledWith(scene.takes[0], { note: 'Softer light' });
    expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
    expect(onOpenPreview).not.toHaveBeenCalled();
  });
});

describe('clip take preview under prefers-reduced-motion', () => {
  const clip = { takeId: 'v1', kind: 'video', assetId: 'clip', status: 'candidate', source: 'generated' };
  const clipCard = () => screen.getByRole('button', { name: /view clip full size$/ });
  let reduce;
  let listeners;
  let originalMatchMedia;
  const setReduceMotion = (matches) => {
    reduce = matches;
    act(() => { for (const fn of listeners) fn({ matches }); });
  };

  beforeEach(() => {
    reduce = false;
    listeners = new Set();
    originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn(() => ({
      get matches() { return reduce; },
      addEventListener: (_, fn) => listeners.add(fn),
      removeEventListener: (_, fn) => listeners.delete(fn),
    }));
  });
  afterEach(() => { window.matchMedia = originalMatchMedia; });

  it('plays the hover and focus preview when reduced motion is off', () => {
    const { container } = render(<SceneTakeStrip scene={{ ...scene, takes: [clip] }} kind="video" />);
    fireEvent.focus(clipCard());
    expect(container.querySelector('video')).not.toBeNull();
  });

  it('renders no video on focus or hover with reduced motion, and pressing the take still opens the viewer', () => {
    const onOpenPreview = vi.fn();
    setReduceMotion(true);
    const { container } = render(<SceneTakeStrip scene={{ ...scene, takes: [clip] }} kind="video" onOpenPreview={onOpenPreview} />);
    fireEvent.focus(clipCard());
    expect(container.querySelector('video')).toBeNull();
    fireEvent.mouseEnter(clipCard());
    expect(container.querySelector('video')).toBeNull();
    fireEvent.click(clipCard());
    expect(onOpenPreview).toHaveBeenCalledWith(expect.any(String));
  });

  it('removes a playing preview when reduced motion turns on, and restores it when it turns off', () => {
    const { container } = render(<SceneTakeStrip scene={{ ...scene, takes: [clip] }} kind="video" />);
    fireEvent.focus(clipCard());
    expect(container.querySelector('video')).not.toBeNull();
    setReduceMotion(true);
    expect(container.querySelector('video')).toBeNull();
    setReduceMotion(false);
    expect(container.querySelector('video')).not.toBeNull();
  });
});
