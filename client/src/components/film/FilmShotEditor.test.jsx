import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../../services/apiImageVideo.js', () => ({
  getGalleryImages: vi.fn().mockResolvedValue([]),
  getVideoHistoryByIds: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../services/apiMedia.js', () => ({
  lookupMediaUsages: vi.fn().mockResolvedValue({ items: {} }),
}));
const pinRead = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: pinRead }) }));
vi.mock('../../services/apiContinuity.js', () => ({
  getContinuityLedger: vi.fn().mockResolvedValue({
    universeId: null, draftId: 'draft-1', shotIds: ['door'], entities: [], bindings: [], rangeIssues: [],
  }),
}));
const { getContinuityLedger } = await import('../../services/apiContinuity.js');

const { default: FilmShotEditor } = await import('./FilmShotEditor.jsx');

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: '', heading: 'door', action: '', takes: [] };
const saved = (review) => ({ name: 'Still', filename: 'door.png', src: '/data/images/door.png', video: false, review });

function renderEditor(choices, props = {}) {
  return render(<FilmShotEditor shot={shot} scenes={[shot]} choices={choices} shortfalls={new Map()}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} {...props} />);
}

describe('FilmShotEditor default take (#24803)', () => {
  it.each([['rejected', false], [null, false], ['approved', true]])('offers Use in cut for a take marked %s: %s', (review, offered) => {
    const playing = { ...saved(null), filename: 'playing.png', src: '/data/images/playing.png' };
    renderEditor([saved(review)], { shot: { ...shot, takes: [playing] } });
    expect(screen.queryAllByRole('button', { name: 'Use in cut' })).toHaveLength(offered ? 1 : 0);
  });

  it('keeps Undo in its footer and asks for a save only when the script is unsaved', () => {
    const undo = vi.fn();
    const props = { dirty: true, lastEdit: { label: 'Reject take', undo } };
    const { unmount } = renderEditor([saved(null)], { ...props, autosaving: true });
    expect(screen.queryByRole('button', { name: 'Save script' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledOnce();
    unmount();
    renderEditor([saved(null)], props);
    expect(screen.getByRole('button', { name: 'Save script' })).toBeEnabled();
  });

  it('offers Redo in its footer, also with nothing left to undo', () => {
    const redo = vi.fn();
    renderEditor([saved(null)], { nextEdit: { label: 'Reject take', redo } });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(redo).toHaveBeenCalledOnce();
  });
});

const clip = { name: 'Motion', filename: 'door.mp4', src: '/data/videos/door.mp4', video: true };
const secondStill = { ...saved(null), name: 'Alternate', filename: 'alternate.png', src: '/data/images/alternate.png' };
const secondClip = { ...clip, name: 'Alternate motion', filename: 'alternate.mp4', src: '/data/videos/alternate.mp4' };

it('applies vertical framing in the cut and compare panes and opens the full clip without a crop', () => {
  const crop = { x: 50, y: 0 };
  const onPatchFinishing = vi.fn();
  renderEditor([clip, secondStill], { shot: { ...shot, crop }, onPatchFinishing, projectFit: 'crop', frameAspect: '4:3' });
  const video = screen.getByLabelText('Motion');
  Object.defineProperties(video, { videoWidth: { value: 1080 }, videoHeight: { value: 1920 } });
  fireEvent.loadedMetadata(video);
  expect(video).toHaveStyle({ objectFit: 'cover', objectPosition: '50% 0%' });
  fireEvent.change(screen.getByRole('slider', { name: 'Vertical' }), { target: { value: '75' } });
  expect(onPatchFinishing).toHaveBeenCalledWith('door', { framing: { fit: 'crop', x: 50, y: 75 } });
  fireEvent.click(screen.getByRole('button', { name: 'Full source' }));
  expect(video.style.objectFit).toBe('');
  expect(screen.queryByLabelText('Shot framing')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  expect(screen.getByLabelText('Motion')).toHaveStyle({ objectPosition: '50% 0%' });
  expect(screen.getByRole('img', { name: 'Alternate' })).toHaveStyle({ objectPosition: '50% 0%' });
});

it('rests the picture on the end of a move that is edited, and plays a still through its move (#28325)', () => {
  const frames = [];
  vi.stubGlobal('requestAnimationFrame', (run) => frames.push(run));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const framing = { fit: 'crop', x: 50, y: 50, to: { x: 50, y: 50, zoom: 2 } };
  renderEditor([saved(null)], { shot: { ...shot, framing, crop: framing }, onPatchFinishing: vi.fn(), projectFit: 'fit', frameAspect: '16:9', frameHeight: 1080 });
  const picture = screen.getByRole('img', { name: 'Still' });
  Object.defineProperties(picture, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
  fireEvent.load(picture);
  expect(picture.style.transform).toBe('');
  const scale = () => Number(picture.style.transform.match(/^scale\((.+)\)$/)[1]);
  fireEvent.change(screen.getByRole('slider', { name: 'Horizontal at the end' }), { target: { value: '60' } });
  // The last frame of the shot, not the moment after it.
  expect(scale()).toBeGreaterThan(1.999);
  fireEvent.change(screen.getByRole('slider', { name: 'Zoom' }), { target: { value: '110' } });
  expect(picture.style.transform).toBe('');
  fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
  act(() => { frames.splice(0).forEach((run) => run(2000)); });
  expect(scale()).toBe(1.5);
  fireEvent.click(screen.getByRole('button', { name: 'Pause move' }));
  expect(scale()).toBe(1.5);
  expect(screen.getByRole('button', { name: 'Play move' })).toBeVisible();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('compares any pair, with independent review, promotion and removal actions', () => {
  const still = saved(null);
  const onReview = vi.fn(), onChoose = vi.fn(), onRemove = vi.fn();
  const approvedStill = { ...secondStill, review: 'approved' };
  renderEditor([still, clip, approvedStill, secondClip], { onReview, onChoose, onRemove });
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  const left = within(screen.getByRole('region', { name: 'Left take' }));
  const right = within(screen.getByRole('region', { name: 'Right take' }));
  expect(left.getByRole('img', { name: 'Still' })).toBeVisible();
  expect(right.getByLabelText('Motion')).not.toHaveAttribute('controls');
  fireEvent.click(left.getByRole('button', { name: 'Approve' }));
  fireEvent.click(right.getByRole('button', { name: 'Reject' }));
  expect(onReview.mock.calls).toEqual([[still, 'approved'], [clip, 'rejected']]);
  fireEvent.change(right.getByRole('combobox'), { target: { value: '2' } });
  expect(right.getByRole('img', { name: 'Alternate' })).toBeVisible();
  fireEvent.click(right.getByRole('button', { name: 'Use in cut' }));
  expect(onChoose).toHaveBeenCalledWith(approvedStill);
  fireEvent.change(left.getByRole('combobox'), { target: { value: '1' } });
  fireEvent.change(right.getByRole('combobox'), { target: { value: '3' } });
  expect(left.getByLabelText('Motion')).not.toHaveAttribute('controls');
  expect(right.getByLabelText('Alternate motion')).not.toHaveAttribute('controls');
  fireEvent.click(left.getByRole('button', { name: 'More actions for left take' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from shot' }));
  expect(onRemove).toHaveBeenCalledWith(clip);
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  expect(screen.queryByRole('region', { name: 'Right take' })).not.toBeInTheDocument();
});

it('keeps asking why about the take just rejected after the next take comes on screen', () => {
  const onReview = vi.fn();
  const still = saved(null);
  const editor = (choices) => <FilmShotEditor shot={shot} scenes={[shot]} choices={choices} shortfalls={new Map()} onReview={onReview}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />;
  const { rerender } = render(editor([still, secondStill]));
  fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
  expect(onReview).toHaveBeenLastCalledWith(still, 'rejected');
  const rejected = { ...still, review: 'rejected', reasons: ['extra-people'] };
  rerender(editor([secondStill, rejected]));
  const why = within(screen.getByRole('group', { name: 'Why not Still?' }));
  expect(why.getByRole('button', { name: 'Extra people' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(why.getByRole('button', { name: 'Wrong direction' }));
  expect(onReview).toHaveBeenLastCalledWith(rejected, 'rejected', ['extra-people', 'wrong-direction']);
});

it('steps within the modal and leaves select, video and repeated keys alone', () => {
  const next = { ...shot, sceneId: 'next', startSec: 4, endSec: 8 };
  const onSelect = vi.fn();
  renderEditor([saved(null), clip], { scenes: [shot, next], onSelect });
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Left take' }), { key: 'ArrowRight' });
  fireEvent.keyDown(screen.getByLabelText('Motion'), { key: 'ArrowRight' });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'ArrowRight', repeat: true });
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'ArrowRight' });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(next);
});

it('disables comparison for a single take', () => {
  renderEditor([saved(null)]);
  expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();
});

it('opens the shot\'s continuity ledger on the saved draft and holds binding while the script is unsaved', async () => {
  renderEditor([], { continuity: { workId: 'work-1', draftId: 'draft-1', stable: true }, dirty: true });
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  expect(await screen.findByText('Save the script to bind continuity: bindings follow the saved script.')).toBeInTheDocument();
  expect(getContinuityLedger).toHaveBeenCalledWith({ kind: 'film', id: 'work-1', draftId: 'draft-1' }, { silent: true });
});

// #25120: Edit clip edits a saved clip take; the request is checked against the saved script.
it('offers Edit clip on a saved clip take only, and waits for unsaved script edits', () => {
  const onRefine = vi.fn();
  const { unmount } = renderEditor([clip, saved(null)], { onRefine });
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit clip' }));
  expect(onRefine).toHaveBeenCalledWith(clip);
  unmount();
  const stillOnly = renderEditor([saved(null)], { onRefine });
  expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  stillOnly.unmount();
  renderEditor([clip], { onRefine, dirty: true });
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.getByRole('menuitem', { name: 'Edit clip' })).toHaveAttribute('title', 'Save the script before editing a clip.');
  expect(screen.getByRole('menuitem', { name: 'Edit clip' })).toBeDisabled();
});

const priorClip = { ...clip, name: 'Prior motion', filename: 'prior.mp4', src: '/data/videos/prior.mp4' };
const nextClip = { ...clip, name: 'Next motion', filename: 'next.mp4', src: '/data/videos/next.mp4' };
const prior = { ...shot, sceneId: 'prior', startSec: 0, endSec: 4, takes: [priorClip] };
const middle = { ...shot, startSec: 4, endSec: 8, takes: [clip, secondClip] };
const following = { ...shot, sceneId: 'following', startSec: 8, endSec: 12, takes: [nextClip] };

function openCompare() {
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  fireEvent.change(screen.getByLabelText('Handles'), { target: { value: '1.5' } });
}

const onFrame = (video) => Math.floor(video.currentTime * 24);

function loadClip(name, duration) {
  const video = screen.getByLabelText(name);
  let paused = true;
  Object.defineProperties(video, {
    duration: { value: duration, configurable: true }, readyState: { value: 4, configurable: true }, paused: { get: () => paused },
    currentTime: { value: 0, writable: true },
    play: { value: vi.fn(async () => { paused = false; }) },
    pause: { value: vi.fn(() => { paused = true; }) },
  });
  fireEvent.loadedMetadata(video);
  return video;
}

it.each([
  [0, 0, false, 8, { endSec: 4 }],
  [2, 0, false, 6, { startSec: 2 }],
  [0.125, 12, true, 8, { startSec: 0.125, endSec: 6.125 }],
])('trims from %s with speed offset %i (reverse %s) without sending untouched edges', async (clipStartSec, speedFps, reverse, duration, range) => {
  const onTrimTake = vi.fn();
  renderEditor([clip], { shot: middle, finishingShots: { door: { clipStartSec, speedFps, reverse } }, onTrimTake, onPatchFinishing: vi.fn() });
  expect(screen.queryByText('Trim clip into a new take')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Trim to new take' })).toBeNull();
  loadClip('Motion', duration);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Trim to new take' })); });
  expect(onTrimTake).toHaveBeenCalledExactlyOnceWith(clip, range);
});

it.each([[4, /already uses the whole clip/], [3, /Fit the cut inside/]])('explains when a %s s source cannot be trimmed to the shot', (duration, reason) => {
  renderEditor([clip], { shot: middle, onTrimTake: vi.fn(), onPatchFinishing: vi.fn() });
  loadClip('Motion', duration);
  expect(screen.getByRole('button', { name: 'Trim to new take' })).toBeDisabled();
  expect(screen.getByText(reason)).toBeVisible();
});

it.each([false, true])('plays film audio forward across a retimed clip, held tail and loop (reverse %s)', (reverse) => {
  const cutAudio = { enabled: true, playAt: vi.fn(), stop: vi.fn() };
  const finishingShots = { door: { clipStartSec: 1, speedFps: 24, holdLastFrame: true, reverse } };
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    renderEditor([clip], { shot: middle, finishingShots, cutAudio });
    const video = loadClip('Motion', 5);
    const time = () => cutAudio.playAt.mock.lastCall[0];
    const advance = ms => act(() => { vi.advanceTimersByTime(ms); });
    fireEvent.click(screen.getByRole('button', { name: 'Play cut' }));
    expect(time()).toBeCloseTo(0, 2);
    if (!reverse) video.currentTime = 3;
    advance(1000);
    expect(time()).toBeCloseTo(1, 1);
    advance(990);
    if (!reverse) video.currentTime = 5;
    advance(20);
    advance(1000);
    expect(time()).toBeCloseTo(3, 1);
    expect(video.currentTime).toBeCloseTo(reverse ? 1 : 5);
    advance(1010);
    expect(time()).toBeCloseTo(0, 1);
    expect(cutAudio.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Full source' }));
    expect(cutAudio.stop).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('Film audio')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the paused frame silent and ends the mix when a non-looping cut ends', () => {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    const cutAudio = { enabled: true, playAt: vi.fn(), stop: vi.fn() };
    renderEditor([clip], { shot: { ...middle, glitches: [{ atSec: 1, style: 'camera-flash' }] }, cutAudio });
    const video = loadClip('Motion', 6);
    fireEvent.change(screen.getByRole('combobox', { name: 'Jump to effect' }), { target: { value: '0' } });
    expect(cutAudio.playAt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Loop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play cut' }));
    expect(cutAudio.playAt.mock.lastCall[0]).toBeCloseTo(1, 1);
    video.currentTime = 4;
    act(() => { vi.advanceTimersByTime(20); });
    expect(cutAudio.stop).toHaveBeenCalledOnce();
    expect(video.paused).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('previews a timed effect on the reversed cut and clears only the preview without changing the shot', () => {
  const onPatchFinishing = vi.fn();
  const glitches = [{ atSec: 0, style: 'signal-tune', wholeShot: true }, { atSec: 1, style: 'camera-flash' }];
  const finishingShots = { door: { clipStartSec: 1, speedFps: 12, reverse: true, mirror: true } };
  renderEditor([clip], { shot: { ...middle, glitches }, finishingShots, onPatchFinishing });
  const video = loadClip('Motion', 8);
  const toggle = screen.getByRole('checkbox', { name: 'Preview effects' });
  expect(screen.getByRole('button', { name: /Shot effects/ })).toHaveTextContent('Signal tuning · Camera flash');
  fireEvent.change(screen.getByRole('combobox', { name: 'Jump to effect' }), { target: { value: '1' } });
  const time = video.currentTime;
  expect(time).toBeCloseTo(7 - 1.5 * (1 + 0.5 / 24));
  fireEvent.click(toggle);
  expect(screen.queryByTestId('animatic-glitch')).toBeNull();
  expect(video.currentTime).toBe(time);
  expect(video.style.transform).toBe('scaleX(-1)');
  fireEvent.click(toggle);
  expect(screen.getByTestId('animatic-glitch')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Full source' }));
  expect(screen.queryByLabelText('Preview effects')).toBeNull();
  expect(screen.queryByTestId('animatic-glitch')).toBeNull();
  expect(onPatchFinishing).not.toHaveBeenCalled();
});

it.each([['Add effect', 48], ['Home-movie events', 12], ['Signal loss', 36]])('shows what %s adds to a paused shot at once, and then leaves the playhead free (#28721)', (add, frame) => {
  function Editor() {
    const [glitches, setGlitches] = useState(null);
    return <FilmShotEditor shot={{ ...middle, glitches }} scenes={[middle]} choices={[clip]} shortfalls={new Map()} effectsOpen
      finishingShots={{ door: { clipStartSec: 1 } }} onPatchFinishing={(_id, patch) => setGlitches(patch.glitches)}
      onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />;
  }
  render(<Editor />);
  const video = loadClip('Motion', 8);
  expect(onFrame(video)).toBe(24);
  fireEvent.click(screen.getByRole('button', { name: add }));
  expect(onFrame(video)).toBe(24 + frame);
  expect(screen.getByTestId('animatic-glitch')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Previous preview frame' }));
  expect(onFrame(video)).toBe(24 + frame - 1);
});

it('describes a centred Film dissolve and offers score-beat analysis for a timed effect', () => {
  renderEditor([clip], { shot: { ...middle, cutEffect: { style: 'dissolve', enabled: true, overlapSec: 1 },
    glitches: [{ style: 'vhs-tear', atSec: 0.5, strength: 0.8 }] }, scenes: [middle, following], effectsOpen: true,
    beatTrack: { startSec: 0, filename: 'score.wav' }, onPatchFinishing: vi.fn() });
  expect(screen.getByLabelText('Into next shot')).toHaveAttribute('title', 'The two shots blend, half the length on each side of the cut');
  fireEvent.click(screen.getByText('Snap to beat'));
  expect(screen.getByRole('button', { name: 'Find score beats' })).toBeVisible();
});

it('says the beat toggle is Stage only, and offers a saved footage rewind only so it can be removed', () => {
  const rewind = { atSec: 0.5, style: 'vhs-rewind' };
  renderEditor([clip], { shot: { ...middle, glitches: [rewind, { ...rewind, atSec: 1, rewindFootage: true }] },
    scenes: [middle, following], effectsOpen: true, onPatchFinishing: vi.fn() });
  expect(screen.getByRole('option', { name: 'Beat toggle (Stage only)' })).toBeInTheDocument();
  const box = screen.getByRole('checkbox', { name: /Rewind footage/ });
  expect(box).toBeChecked();
  expect(box).toBeEnabled();
});

it.each([
  ['first', prior, [{ ...middle, takes: [] }], 'Previous cut: sequence boundary', 'Next cut: door · no default clip'],
  ['last', following, [{ ...middle, takes: [] }], 'Previous cut: door · no default clip', 'Next cut: sequence boundary'],
])('names the sequence boundary and missing clip for the %s shot', (position, current, neighbors, previousNote, nextNote) => {
  const scenes = position === 'first' ? [current, ...neighbors] : [...neighbors, current];
  renderEditor([clip, secondClip], { shot: current, scenes });
  openCompare();
  const cuts = within(screen.getByRole('region', { name: 'Adjacent cuts' }));
  expect(cuts.getByText(previousNote)).toBeVisible();
  expect(cuts.getByText(nextNote)).toBeVisible();
});

it('plays both comparisons and adjacent default clips on one film clock with offsets and holds', () => {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    const { unmount } = renderEditor([clip, secondClip], { shot: middle, scenes: [prior, middle, following],
      finishingShots: { prior: { clipStartSec: 2 }, door: { clipStartSec: 1, holdLastFrame: true }, following: { clipStartSec: 0.5 } } });
    openCompare();
    const before = loadClip('Prior motion', 8);
    const left = loadClip('Motion', 3);
    const right = loadClip('Alternate motion', 8);
    const after = loadClip('Next motion', 8);
    expect(onFrame(before)).toBe(4.5 * 24);
    expect(onFrame(left)).toBe(24);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(before.paused).toBe(false);
    expect(left.paused).toBe(true);
    act(() => { vi.advanceTimersByTime(1600); });
    expect(before.paused).toBe(true);
    expect(left.paused).toBe(false);
    expect(right.paused).toBe(false);
    expect(left.currentTime).toBeCloseTo(1.1, 1);
    act(() => { vi.advanceTimersByTime(2200); });
    expect(left.paused).toBe(true);
    expect(left.currentTime).toBeCloseTo(2.999);
    expect(right.paused).toBe(false);
    act(() => { vi.advanceTimersByTime(1900); });
    expect(right.paused).toBe(true);
    expect(after.paused).toBe(false);
    expect(after.currentTime).toBeCloseTo(0.7, 1);
    act(() => { vi.advanceTimersByTime(1500); });
    expect(after.paused).toBe(true);
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
    expect(Number(screen.getByLabelText('Film time').value)).toBe(9.5);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(before.paused).toBe(false);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      fireEvent(document, new Event('visibilitychange'));
      expect(before.paused).toBe(true);
      expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
      act(() => { vi.advanceTimersByTime(2000); });
      expect(Number(screen.getByLabelText('Film time').value)).toBe(2.5);
    } finally {
      hidden.mockRestore();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(before.paused).toBe(false);
    unmount();
    expect(before.paused).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('maps repair check source times to the shared film time and seeks both clips', async () => {
  pinRead.mockResolvedValue({ pins: { door: {
    media: { kind: 'clip', id: clip.filename, label: clip.name }, preserve: [], fault: '', request: {}, checks: [],
    revision: 'r1', pinnedAt: '2026-01-01T00:00:00.000Z', range: { inSec: 1, outSec: 4 },
  } } });
  renderEditor([clip, secondClip], { shot: middle, scenes: [prior, middle, following],
    repairOwner: { workId: 'work', version: 'draft' }, finishingShots: { door: { clipStartSec: 1 } } });
  openCompare();
  const left = loadClip('Motion', 6);
  const right = loadClip('Alternate motion', 6);
  const panel = within(await screen.findByRole('region', { name: 'Baseline' }));
  for (const [label, source] of [['In edge', 1], ['Middle', 2.5], ['Out edge', 4 - 1 / 24]]) {
    fireEvent.click(panel.getByRole('button', { name: new RegExp(label) }));
    expect(Number(screen.getByLabelText('Film time').value)).toBeCloseTo(4 + source - 1);
    expect([onFrame(left), onFrame(right)]).toEqual([Math.round(source * 24), Math.round(source * 24)]);
  }
});

it('scrubs through a short clip without concealing its coverage gap, on the frames of the finished film', () => {
  // 0.458 s is frame 11, saved with three decimals.
  renderEditor([clip, secondClip], { shot: middle, scenes: [prior, middle, following], finishingShots: { door: { clipStartSec: 0.458 } } });
  openCompare();
  const left = loadClip('Motion', 2);
  const right = loadClip('Alternate motion', 6);
  fireEvent.change(screen.getByLabelText('Film time'), { target: { value: '7' } });
  expect(left.currentTime).toBeCloseTo(1.999);
  expect(onFrame(right)).toBe(11 + 3 * 24);
  expect(within(screen.getByRole('region', { name: 'Left take' })).getByText('Coverage gap · no source frame')).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Right take' })).queryByText('Coverage gap · no source frame')).not.toBeInTheDocument();
  Object.defineProperty(left, 'duration', { value: 6 });
  fireEvent.durationChange(left);
  expect(onFrame(left)).toBe(11 + 3 * 24);
  expect(within(screen.getByRole('region', { name: 'Left take' })).queryByText('Coverage gap · no source frame')).not.toBeInTheDocument();
});

it('shows cut boundaries on a still comparison as well as on a clip', () => {
  renderEditor([saved(null), clip], { shot: middle, scenes: [prior, middle, following] });
  openCompare();
  const left = within(screen.getByRole('region', { name: 'Left take' }));
  expect(left.getByText('Before cut')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Film time'), { target: { value: '6' } });
  expect(left.queryByText('Before cut')).not.toBeInTheDocument();
  expect(left.getByRole('img', { name: 'Still' })).toBeVisible();
  fireEvent.change(screen.getByLabelText('Film time'), { target: { value: '9' } });
  expect(left.getByText('After cut')).toBeVisible();
});

it('holds the film clock while either active clip buffers and resumes together', () => {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    renderEditor([clip, secondClip], { shot: middle, scenes: [prior, middle, following] });
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    const left = loadClip('Motion', 6);
    const right = loadClip('Alternate motion', 6);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(left.paused).toBe(false);
    expect(right.paused).toBe(false);
    Object.defineProperty(right, 'readyState', { value: 2 });
    fireEvent.waiting(right);
    expect(screen.getByText('Buffering clips…')).toBeVisible();
    expect(left.paused).toBe(true);
    expect(right.paused).toBe(true);
    act(() => { vi.advanceTimersByTime(1500); });
    expect(Number(screen.getByLabelText('Film time').value)).toBe(4);
    Object.defineProperty(right, 'readyState', { value: 4 });
    fireEvent.canPlay(right);
    expect(left.paused).toBe(false);
    expect(right.paused).toBe(false);
    act(() => { vi.advanceTimersByTime(500); });
    expect(Number(screen.getByLabelText('Film time').value)).toBeCloseTo(4.5, 1);
    expect(left.currentTime).toBeCloseTo(right.currentTime);
  } finally {
    vi.useRealTimers();
  }
});

it('inspects the exact pinned source frame outside the cut and returns to film time', async () => {
  pinRead.mockResolvedValue({ pins: { door: {
    media: { kind: 'clip', id: clip.filename, label: clip.name }, preserve: [], fault: '', request: {}, checks: [],
    revision: 'r1', pinnedAt: '2026-01-01T00:00:00.000Z', range: { inSec: 0, outSec: 6 },
  } } });
  renderEditor([clip, secondClip], { shot: middle, scenes: [prior, middle, following],
    repairOwner: { workId: 'work', version: 'draft' }, finishingShots: { door: { clipStartSec: 1 } } });
  openCompare();
  const left = loadClip('Motion', 6);
  const right = loadClip('Alternate motion', 6);
  const panel = within(await screen.findByRole('region', { name: 'Baseline' }));
  fireEvent.click(panel.getByRole('button', { name: /In edge.*outside cut/ }));
  expect(left.currentTime).toBe(0);
  expect(right.currentTime).toBe(0);
  expect(screen.getByText(/Inspecting source time/)).toBeVisible();
  fireEvent.click(panel.getByRole('button', { name: /Out edge.*outside cut/ }));
  expect(left.currentTime).toBeCloseTo(6 - 1 / 24);
  expect(right.currentTime).toBeCloseTo(6 - 1 / 24);
  fireEvent.click(screen.getByRole('button', { name: 'Return to cut' }));
  expect([onFrame(left), onFrame(right)]).toEqual([5 * 24 - 1, 5 * 24 - 1]);
  expect(screen.queryByText(/Inspecting source time/)).not.toBeInTheDocument();
});

it('opens the Text panel for the shot', () => {
  const onOpenText = vi.fn();
  renderEditor([saved(null)], { onOpenText });
  fireEvent.click(screen.getByRole('button', { name: 'Add text to shot' }));
  expect(onOpenText).toHaveBeenCalledOnce();
});

// #27393: the player area takes the first focus, so Space plays the take instead of pressing the stepper's Jump to start.
it('plays and pauses the previewed take on Space without changing the shot (#27393)', () => {
  const onSelect = vi.fn();
  renderEditor([clip], { scenes: [shot], onSelect });
  const area = screen.getByRole('group', { name: 'Shot preview and takes' });
  expect(area).toHaveFocus();
  const video = loadClip('Motion', 4);
  fireEvent.keyDown(area, { code: 'Space', key: ' ' });
  expect(video.paused).toBe(false);
  fireEvent.keyDown(area, { code: 'Space', key: ' ' });
  expect(video.paused).toBe(true);
  expect(onSelect).not.toHaveBeenCalled();
});

it.each([
  ['a still', [saved(null)], false],
  ['an empty shot', [], false],
  ['two stills in Compare', [saved(null), secondStill], true],
])('claims Space without playing %s (#27494)', (_label, choices, compare) => {
  renderEditor(choices);
  if (compare) openCompare();
  const area = screen.getByRole('group', { name: 'Shot preview and takes' });
  const space = new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true });

  fireEvent(area, space);

  expect(space.defaultPrevented).toBe(true);
  if (compare) expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
});

it('names the take its footer buttons act on while another take is on screen', () => {
  const still = saved(null);
  const chosen = { ...shot, takes: [still, secondStill] };
  renderEditor([still, secondStill], { shot: chosen, scenes: [chosen], dirty: true });
  const footer = () => screen.getByText(/^Unsaved script changes/);
  expect(footer()).toHaveTextContent('Unsaved script changes · Still');
  fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Alternate/ }));
  expect(footer()).toHaveTextContent('Unsaved script changes · Previewing · Alternate');
});

// #27769: a note for the next attempt per saved take, and one confirm to reject the takes nobody uses.
it('saves a take note on leaving the field and rejects only the takes the shot does not use', () => {
  const take = (filename, review = null) => ({ name: filename, filename, src: `/data/images/${filename}`, video: false, review });
  const takes = [take('used.png'), take('kept.png', 'approved'), take('spare.png'), take('no.png', 'rejected')];
  const onNote = vi.fn();
  const onRejectUnused = vi.fn();
  render(<FilmShotEditor shot={{ ...shot, takes }} scenes={[shot]} choices={takes} shortfalls={new Map()} onNote={onNote} onRejectUnused={onRejectUnused}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />);

  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add take note' }));
  const field = screen.getByRole('textbox', { name: 'Take note' });
  fireEvent.change(field, { target: { value: 'Warmer light' } });
  fireEvent.blur(field, { relatedTarget: null });
  expect(onNote).toHaveBeenCalledWith(takes[0], 'Warmer light');

  fireEvent.click(screen.getByRole('button', { name: 'Reject unused (1)' }));
  expect(onRejectUnused).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Reject 1' }));
  expect(onRejectUnused).toHaveBeenCalledWith([takes[2]]);
});

it('edits the take on screen from one button, and opens on the still it was asked to edit', async () => {
  const onRefine = vi.fn();
  const props = { workId: 'w', onRefine, inlineRender: { stable: true, blocked: null, revision: { id: 'd1', contentHash: 'h', finishing: {} }, stillJobs: [], clipJobs: [] } };
  const first = renderEditor([clip, saved(null)], props);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit this clip' }));
  expect(onRefine).toHaveBeenCalledWith(clip);
  expect(screen.queryByRole('button', { name: 'Edit clip' })).toBeNull();
  first.unmount();
  const rejected = renderEditor([saved('rejected')], props);
  expect(screen.queryByRole('button', { name: 'Edit this still' })).toBeNull();
  rejected.unmount();
  const button = renderEditor([saved(null)], props);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit this still' }));
  expect(await screen.findByRole('button', { name: /^Render edited/ })).toBeInTheDocument();
  button.unmount();
  renderEditor([clip, saved(null)], { ...props, editStill: 'door.png' });
  expect(await screen.findByRole('button', { name: /^Render edited/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Edit this still' })).toBeInTheDocument();
});

it('makes the still on screen the start or the end frame, and keeps the baseline button for Compare', async () => {
  const takes = [
    { filename: 'walk.mp4', src: '/data/videos/walk.mp4', name: 'Clip 1', video: true },
    { filename: 'one.png', src: '/data/images/one.png', name: 'Still 1' },
    { filename: 'two.png', src: '/data/images/two.png', name: 'Still 2' },
  ];
  const onStartFrame = vi.fn();
  const onEndFrame = vi.fn();
  const editor = (finishingShots, listed = takes) => (
    <FilmShotEditor shot={{ ...shot, takes }} scenes={[shot]} choices={listed} shortfalls={new Map()} finishingShots={finishingShots}
      repairOwner={{ workId: 'w1', version: 'v1', proposed: {} }} onStartFrame={onStartFrame} onEndFrame={onEndFrame}
      onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />
  );
  const { rerender } = render(editor({}));
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'More actions' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.queryByRole('menuitem', { name: /start frame|end frame/ })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: /Frames · 2/ }));
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.queryByRole('menuitem', { name: 'Use as start frame' })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(within(screen.getByRole('region', { name: 'Unused frames' })).getByRole('button', { name: /Still 2/ }));
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Use as start frame' }));
  expect(onStartFrame).toHaveBeenCalledWith(takes[2]);
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Use as end frame' }));
  expect(onEndFrame).toHaveBeenLastCalledWith('two.png');
  rerender(editor({ [shot.sceneId]: { endFrame: 'two.png' } }));
  expect(within(screen.getByRole('region', { name: 'End frames' })).getByRole('button', { name: /Still 2/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Clear end frame' }));
  expect(onEndFrame).toHaveBeenLastCalledWith(null);
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.queryByRole('menuitem', { name: 'Use as baseline' })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  expect(screen.queryByRole('button', { name: 'Use as baseline' })).toBeNull();
  const leftPane = within(screen.getByRole('region', { name: 'Left take' }));
  const rightPane = within(screen.getByRole('region', { name: 'Right take' }));
  fireEvent.click(leftPane.getByRole('button', { name: 'More actions for left take' }));
  expect(within(screen.getByRole('menu', { name: 'More actions for left take' })).getByRole('menuitem', { name: 'Use as baseline' })).toBeEnabled();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(rightPane.getByRole('button', { name: 'More actions for right take' }));
  expect(within(screen.getByRole('menu', { name: 'More actions for right take' })).getByRole('menuitem', { name: 'Use as baseline' })).toBeEnabled();
  fireEvent.keyDown(document, { key: 'Escape' });
  // A shot's only take has no Compare yet, so the baseline is chosen in its overflow menu.
  cleanup();
  render(editor({}, takes.slice(0, 1)));
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  expect(screen.getByRole('menuitem', { name: 'Use as baseline' })).toBeEnabled();
});

it('keeps the primary take row focused on Approve, Reject and More actions, supports poster selection, and restores focus after canceling Delete', async () => {
  const still = saved(null);
  const onReview = vi.fn();
  const onSetPoster = vi.fn();
  const onDelete = vi.fn();
  const onRemove = vi.fn();
  const onNote = vi.fn();
  const { rerender } = renderEditor([still], {
    workId: 'w1',
    onReview,
    onSetPoster,
    onDelete,
    onRemove,
    onNote,
    onEndFrame: vi.fn(),
  });

  // Primary row shows Approve, Reject, and More actions with port-studio-btn styling; secondary actions stay in the menu.
  const reviewGroup = screen.getByRole('group', { name: 'Review Still' });
  expect(within(reviewGroup).getByRole('button', { name: 'Approve' })).toHaveClass('port-studio-btn');
  expect(within(reviewGroup).getByRole('button', { name: 'Reject' })).toHaveClass('port-studio-btn');
  const trigger = screen.getByRole('button', { name: 'More actions' });
  expect(trigger).toHaveClass('port-studio-btn');
  expect(screen.queryByRole('button', { name: 'Use as poster' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add take note' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove from shot' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.getByLabelText('Upload frames or clips')).toBeInTheDocument();

  // Menu groups secondary and destructive actions into the three labeled sections.
  fireEvent.click(trigger);
  expect(screen.getByRole('group', { name: 'Roles & poster' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Tools' })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Remove & delete' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Use as poster' }));
  expect(onSetPoster).toHaveBeenCalledWith('door.png');

  rerender(<FilmShotEditor shot={shot} scenes={[shot]} choices={[still]} shortfalls={new Map()}
    workId="w1" posterFile="door.png" onSetPoster={onSetPoster} onReview={onReview} onDelete={onDelete} onRemove={onRemove} onNote={onNote}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Clear poster' }));
  expect(onSetPoster).toHaveBeenLastCalledWith('');

  // Triggering Delete opens TakeDeleteConfirm inline and canceling returns focus to the More actions trigger.
  const moreTrigger = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(moreTrigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  const confirm = screen.getByRole('group', { name: 'Delete Still' });
  expect(confirm).toBeInTheDocument();
  fireEvent.click(await within(confirm).findByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('group', { name: 'Delete Still' })).toBeNull();
  expect(moreTrigger).toHaveFocus();
});

it('discards stale note and delete panels when switching between takes reusing the same filename at different spans', () => {
  const onNote = vi.fn();
  const onDelete = vi.fn();
  const take1 = { ...saved(null), name: 'Shared 1', filename: 'shared.png', src: '/data/images/shared.png', start: 1, end: 10 };
  const take2 = { ...saved(null), name: 'Shared 2', filename: 'shared.png', src: '/data/images/shared.png', start: 40, end: 50 };
  const shotA = { ...shot, sceneId: 'shot-a', takes: [take1] };
  const shotB = { ...shot, sceneId: 'shot-b', takes: [take2] };

  const { rerender } = render(
    <FilmShotEditor shot={shotA} scenes={[shotA, shotB]} choices={[take1]} shortfalls={new Map()}
      workId="w1" onNote={onNote} onDelete={onDelete}
      onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />
  );

  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Add take note' }));
  const field = screen.getByRole('textbox', { name: 'Take note' });
  fireEvent.change(field, { target: { value: 'Only shot A' } });

  rerender(
    <FilmShotEditor shot={shotB} scenes={[shotA, shotB]} choices={[take2]} shortfalls={new Map()}
      workId="w1" onNote={onNote} onDelete={onDelete}
      onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />
  );

  expect(screen.queryByRole('textbox', { name: 'Take note' })).toBeNull();
  expect(onNote).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  expect(screen.getByRole('group', { name: 'Delete Shared 2' })).toBeInTheDocument();

  rerender(
    <FilmShotEditor shot={shotA} scenes={[shotA, shotB]} choices={[take1]} shortfalls={new Map()}
      workId="w1" onNote={onNote} onDelete={onDelete}
      onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditScript={vi.fn()} onSave={vi.fn()} />
  );
  expect(screen.queryByRole('group', { name: 'Delete Shared 2' })).toBeNull();
  expect(onDelete).not.toHaveBeenCalled();
});

it('uses tiered FilmTakeActionBar in compare panes with grouped overflow menus, role/export parity, note/delete panels, and pane-switch cleanup', async () => {
  const takes = [
    { filename: 'walk.mp4', src: '/data/videos/walk.mp4', name: 'Clip 1', video: true },
    { filename: 'one.png', src: '/data/images/one.png', name: 'Still 1', video: false, review: 'approved' },
    { filename: 'two.png', src: '/data/images/two.png', name: 'Still 2', video: false },
  ];
  const onReview = vi.fn();
  const onStartFrame = vi.fn();
  const onEndFrame = vi.fn();
  const onSetPoster = vi.fn();
  const onNote = vi.fn();
  const onDelete = vi.fn();
  const onRemove = vi.fn();

  renderEditor(takes, {
    workId: 'w1',
    shot: { ...shot, takes },
    onReview,
    onStartFrame,
    onEndFrame,
    onSetPoster,
    onNote,
    onDelete,
    onRemove,
    repairOwner: { workId: 'w1', version: 'v1', proposed: {} },
  });
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  const left = within(screen.getByRole('region', { name: 'Left take' }));
  const right = within(screen.getByRole('region', { name: 'Right take' }));

  // Primary rows use port-studio-btn and never expose destructive Delete or secondary actions inline.
  expect(left.getByRole('button', { name: 'Approve' })).toHaveClass('port-studio-btn');
  expect(left.getByRole('button', { name: 'Reject' })).toHaveClass('port-studio-btn');
  const leftTrigger = left.getByRole('button', { name: 'More actions for left take' });
  expect(leftTrigger).toHaveClass('port-studio-btn');
  expect(right.getByRole('button', { name: 'Use in cut' })).toHaveClass('port-studio-btn');
  expect(right.getByRole('button', { name: 'Approve' })).toHaveClass('port-studio-btn');
  expect(right.getByRole('button', { name: 'Reject' })).toHaveClass('port-studio-btn');
  const rightTrigger = right.getByRole('button', { name: 'More actions for right take' });
  expect(rightTrigger).toHaveClass('port-studio-btn');
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove from shot' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add take note' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use as poster' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use as end frame' })).toBeNull();

  // Left pane (clip) exposes Export as GIF, Use as baseline, Add take note, Remove from shot, Delete in grouped sections.
  fireEvent.click(leftTrigger);
  const leftMenu = screen.getByRole('menu', { name: 'More actions for left take' });
  expect(within(leftMenu).getByRole('group', { name: 'Tools' })).toBeInTheDocument();
  expect(within(leftMenu).getByRole('group', { name: 'Remove & delete' })).toBeInTheDocument();
  expect(within(leftMenu).getByRole('menuitem', { name: 'Export as GIF' })).toBeEnabled();
  expect(within(leftMenu).getByRole('menuitem', { name: 'Use as baseline' })).toBeEnabled();
  fireEvent.keyDown(document, { key: 'Escape' });

  // Right pane (still) exposes grouped Roles & poster, Tools, Remove & delete and triggers role/poster callbacks.
  fireEvent.change(right.getByRole('combobox'), { target: { value: '2' } });
  fireEvent.click(rightTrigger);
  const rightMenu = screen.getByRole('menu', { name: 'More actions for right take' });
  expect(within(rightMenu).getByRole('group', { name: 'Roles & poster' })).toBeInTheDocument();
  expect(within(rightMenu).getByRole('group', { name: 'Tools' })).toBeInTheDocument();
  expect(within(rightMenu).getByRole('group', { name: 'Remove & delete' })).toBeInTheDocument();
  fireEvent.click(within(rightMenu).getByRole('menuitem', { name: 'Use as start frame' }));
  expect(onStartFrame).toHaveBeenCalledWith(takes[2]);

  fireEvent.click(rightTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for right take' })).getByRole('menuitem', { name: 'Use as end frame' }));
  expect(onEndFrame).toHaveBeenCalledWith('two.png');

  fireEvent.click(rightTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for right take' })).getByRole('menuitem', { name: 'Use as poster' }));
  expect(onSetPoster).toHaveBeenCalledWith('two.png');

  // Note editing works inline in compare mode, and switching takes closes an open note editor without saving.
  fireEvent.click(leftTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for left take' })).getByRole('menuitem', { name: 'Add take note' }));
  const noteField = left.getByRole('textbox', { name: 'Take note' });
  fireEvent.change(noteField, { target: { value: 'Tighten pacing' } });
  fireEvent.blur(noteField, { relatedTarget: null });
  expect(onNote).toHaveBeenCalledWith(takes[0], 'Tighten pacing');

  fireEvent.click(leftTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for left take' })).getByRole('menuitem', { name: 'Add take note' }));
  fireEvent.change(left.getByRole('textbox', { name: 'Take note' }), { target: { value: 'Unsaved draft' } });
  fireEvent.change(left.getByRole('combobox'), { target: { value: '1' } });
  expect(left.queryByRole('textbox', { name: 'Take note' })).toBeNull();
  expect(onNote).toHaveBeenCalledTimes(1);

  // Delete opens TakeDeleteConfirm inline in the pane, restores focus on cancel, and closes on take switch.
  fireEvent.click(rightTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for right take' })).getByRole('menuitem', { name: 'Delete' }));
  const confirm = right.getByRole('group', { name: 'Delete Still 2' });
  fireEvent.click(await within(confirm).findByRole('button', { name: 'Cancel' }));
  expect(right.queryByRole('group', { name: 'Delete Still 2' })).toBeNull();
  expect(rightTrigger).toHaveFocus();

  fireEvent.click(rightTrigger);
  fireEvent.click(within(screen.getByRole('menu', { name: 'More actions for right take' })).getByRole('menuitem', { name: 'Delete' }));
  expect(right.getByRole('group', { name: 'Delete Still 2' })).toBeInTheDocument();
  fireEvent.change(right.getByRole('combobox'), { target: { value: '0' } });
  expect(right.queryByRole('group', { name: 'Delete Still 2' })).toBeNull();
});

it('omits the action bar for a read-only previous version take in compare mode', () => {
  const after = saved(null);
  const before = { name: 'Old still', filename: 'old.png', src: '/data/images/old.png', video: false };
  renderEditor([after], {
    onReview: vi.fn(),
    onRemove: vi.fn(),
    onDelete: vi.fn(),
    versionCompare: { before, after },
  });
  const left = within(screen.getByRole('region', { name: 'Left take' }));
  const right = within(screen.getByRole('region', { name: 'Right take' }));
  expect(left.queryByRole('button', { name: 'Approve' })).toBeNull();
  expect(left.queryByRole('button', { name: /More actions/ })).toBeNull();
  expect(right.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  expect(right.getByRole('button', { name: 'More actions for right take' })).toBeInTheDocument();
});
