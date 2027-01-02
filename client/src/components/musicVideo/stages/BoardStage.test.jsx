// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../../lib/router/index.js';
import BoardStage from './BoardStage.jsx';
import { blenderFilmState } from '../../../test/blenderFilmFixture.js';
import { warmSceneCard } from '../../../test/sceneCardTestWarmup.jsx';
import { locator } from '../../../test/locator.js';
import { clipPromptField, closeShotButton, modalDialog, nextShotButton, searchReadout, storyboardThumbnails } from '../../../test/musicVideoControls.js';

const needsAttention1Button = locator('Role', 'button', { name: 'Needs attention (1)' });
const openShot1Part1Button = locator('Role', 'button', { name: 'Open Shot 1 · Part 1' });
const openShot2Part2Button = locator('Role', 'button', { name: 'Open Shot 2 · Part 2' });
const shot1Part1Text = locator('Text', 'Shot 1 · Part 1');
const shot2Part2Text = locator('Text', 'Shot 2 · Part 2');
const shot2Text = locator('Text', /Shot 2/);
const undoMergeWithNextButton = locator('Role', 'button', { name: 'Undo merge with next' });
beforeAll(warmSceneCard, 30000);

vi.mock('../../../services/apiStoryboards.js', async (load) => ({ ...await load(), getStoryboard: vi.fn() }));
vi.mock('../../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../hooks/useVideoFileSrc.js', () => ({ useVideoFileSrc: () => ({}) }));
vi.mock('../shot/BeatTimeline.jsx', () => ({ default: () => null }));
vi.mock('../ContactSheetButton.jsx', () => ({ default: () => null }));
vi.mock('../../media/HouseRulesLine.jsx', () => ({ default: () => null }));
vi.mock('../TreatmentPanel.jsx', () => ({ default: () => null, treatmentSummary: () => '' }));
vi.mock('../ProjectActionGroups.jsx', () => ({ PlanActions: () => null }));
vi.mock('../../../services/apiMusicVideo.js', async (load) => ({ ...await load(),
  getMusicVideoCastAndSets: vi.fn(),
  repairMusicVideoShotReference: vi.fn(),
  getMusicVideoOutroStats: vi.fn(async () => ({ stats: { stills: { made: 30, kept: 12 }, clips: { made: 9, kept: 4 }, rejected: 5, shots: 3, transitions: 0, imageEffects: 0, cameraMoves: 0, lipSyncs: 0, floorImages: [] } })),
  getMusicVideoCreditsPrefill: vi.fn(async () => ({ credits: { enabled: true, durationSec: 10, title: 'Example Song', artist: 'Example Artist', lines: [{ role: 'Directed by', name: 'Example Artist' }], footer: '' } })) }));

const scene = (n, extra = {}) => ({ sceneId: `s${n}`, order: n - 1, label: `Part ${n}`, referenceImageId: 'f.png', videoHistoryId: 'v', startSec: (n - 1) * 3, endSec: n * 3, takes: [], ...extra });
const board = (scenes, over = {}) => ({
  project: { id: 'p', scenes, composition: { mode: 'concat' } }, locked: false, busy: {},
  sceneMedia: { genScenes: {}, genVideoScenes: {}, failedScenes: { frame: {}, video: {} } },
  videoSettings: { settings: { backend: 'local' } }, takes: {}, treatment: {}, activeSceneId: null, onToggleSceneExpand: vi.fn(), ...over,
});
const Search = () => <output data-testid="search">{useLocation().search}</output>;
const renderBoard = (b, url = '/') => render(<MemoryRouter initialEntries={[url]}><BoardStage board={b} /><Search /></MemoryRouter>);

it('fixes a shot reference from the board and refreshes the check-in', async () => {
  const { getMusicVideoCastAndSets, repairMusicVideoShotReference } = await import('../../../services/apiMusicVideo.js');
  const shots = [scene(1)];
  const checkin = { items: [], problems: [], shotReferenceProblems: [] };
  getMusicVideoCastAndSets.mockResolvedValueOnce({ catalogCheckin: { ...checkin, shotReferenceProblems: [
    { id: 'problem-1', sceneId: 's1', shot: 1, message: 'Shot 1 needs an Ada reference.', fix: 'Add Ada' },
  ] } }).mockResolvedValue({ catalogCheckin: checkin });
  const saved = { sceneId: 's1', patch: { frameReferenceIds: ['ada'] }, updatedAt: '2026-01-01T00:00:00Z' };
  repairMusicVideoShotReference.mockResolvedValueOnce(saved);
  const b = board(shots, { applyCatalogCheckin: vi.fn(), applyShotReferenceRepair: vi.fn() });
  b.project.castAndSets = { source: 'catalog' };
  renderBoard(b);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Ada' }));
  await waitFor(() => expect(b.applyShotReferenceRepair).toHaveBeenCalledWith(saved));
  expect(repairMusicVideoShotReference).toHaveBeenCalledWith('p', 'problem-1', { silent: true });
  await waitFor(() => expect(b.applyCatalogCheckin).toHaveBeenLastCalledWith(checkin));
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Shot references' })).toBeNull());
  expect(getMusicVideoCastAndSets).toHaveBeenCalledTimes(2);
});

describe('BoardStage scene filter', () => {
  const scenes = [scene(1), scene(2, { videoHistoryId: null }), scene(3)];

  it('lists opening spans in play order and continues numbering into the song without changing stored labels', () => {
    const first = scene(1, { label: 'Shot 1' });
    const cold = scene(2, { preMusic: { durationSec: 8 }, startSec: null, endSec: null });
    renderBoard(board([first, cold]));
    const grid = screen.getByLabelText('Storyboard thumbnails');
    const [a, b] = within(grid).getAllByRole('button');
    expect(a).toHaveAccessibleName('Open Cold open 1 · Part 2');
    expect(a).toHaveTextContent('8.00s · 0:00.00–0:08.00');
    expect(b).toHaveAccessibleName('Open Shot 2');
    expect(b).toHaveTextContent('3.00s · 0:08.00–0:11.00');
    expect(first.label).toBe('Shot 1');
  });

  it('filters the board to frames that are out of date', () => {
    const stale = scene(1, { takes: [{ kind: 'image', assetId: 'f.png', dependencyState: { status: 'stale', reasons: ['Location changed'] } }] });
    renderBoard(board([stale, scene(2), scene(3)]), '/?scenes=stale-frame');
    expect(screen.getByRole('button', { name: 'Frame out of date (1)' }).getAttribute('aria-pressed')).toBe('true');
    expect(needsAttention1Button.get()).toBeTruthy();
    expect(shot1Part1Text.getAll().length).toBeGreaterThan(0);
    expect(shot2Part2Text.query()).toBeNull();
    expect(screen.getAllByText('Frame out of date').length).toBeGreaterThan(0);
  });

  // Uniquely catches the board missing the server's older-character-reference code (#16473) in its count,
  // its filter or its chip, including on a selected clip.
  it('counts and filters shots rendered from an older character reference, by the server code', () => {
    const warning = { code: 'character-reference-changed', reasons: ['Character reference changed after this render: Ada'], characters: [{ subjectId: 'a', name: 'Ada' }], revision: 'r1' };
    const olderFrame = scene(1, { takes: [{ kind: 'image', assetId: 'f.png', characterReferenceState: warning }] });
    const olderClip = scene(3, { takes: [{ kind: 'video', assetId: 'v', characterReferenceState: { ...warning, inherited: true } }] });
    // An unselected take with the warning does not flag its shot.
    const unselected = scene(2, { takes: [{ kind: 'image', assetId: 'other.png', characterReferenceState: warning }] });
    renderBoard(board([olderFrame, unselected, olderClip]), '/?scenes=older-character');
    expect(screen.getByRole('button', { name: 'Older character reference (2)' }).getAttribute('aria-pressed')).toBe('true');
    expect(shot1Part1Text.getAll().length).toBeGreaterThan(0);
    expect(screen.getAllByText('Shot 3 · Part 3').length).toBeGreaterThan(0);
    expect(shot2Part2Text.query()).toBeNull();
    expect(screen.getAllByText('Older character reference').length).toBeGreaterThan(0);
    // Advice, not a stale frame: the frame filter does not count it.
    expect(screen.getByRole('button', { name: 'Frame out of date (0)' })).toBeTruthy();
  });

  it('shows chips and counts, and lists only affected scenes from ?scenes=missing', () => {
    renderBoard(board(scenes), '/?scenes=missing');
    expect(needsAttention1Button.get()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Missing footage (1)' }).getAttribute('aria-pressed')).toBe('true');
    expect(shot2Part2Text.getAll().length).toBeGreaterThan(0);
    expect(shot1Part1Text.query()).toBeNull();
    expect(openShot2Part2Button.get()).toHaveAccessibleDescription(/3\.00s · 0:03\.00–0:06\.00 No clip/);
  });

  it('writes the filter to the URL and removes it for All', () => {
    renderBoard(board(scenes));
    expect(shot1Part1Text.get()).toBeTruthy();
    // Each card reads its run time beside where it sits in the song.
    expect(screen.getAllByText('3.00s ·')[0].parentElement.textContent).toBe('3.00s · 0:00.00–0:03.00');
    needsAttention1Button.click();
    expect(searchReadout.get().textContent).toBe('?scenes=attention');
    expect(shot1Part1Text.query()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All (3)' }));
    expect(searchReadout.get().textContent).toBe('');
  });

  it('j and k step through the listed scenes', async () => {
    const b = board(scenes);
    renderBoard(b);
    fireEvent.keyDown(window, { key: 'j' });
    expect(b.onToggleSceneExpand).toHaveBeenLastCalledWith('s1', true);
    const second = board(scenes, { activeSceneId: 's2' });
    renderBoard(second);
    fireEvent.keyDown(window, { key: 'k' });
    expect(second.onToggleSceneExpand).toHaveBeenLastCalledWith('s1', true);
    // The open shot drawer mounts the lazy shot card; settle it so its resolution lands inside act.
    await act(async () => {});
  });

  it('ignores j and k when single-character shortcuts are disabled', () => {
    window.localStorage.setItem('portos:singleCharShortcuts', '0');
    try {
      const b = board(scenes);
      renderBoard(b);
      fireEvent.keyDown(window, { key: 'j' });
      fireEvent.keyDown(window, { key: 'k' });
      expect(b.onToggleSceneExpand).not.toHaveBeenCalled();
    } finally {
      window.localStorage.removeItem('portos:singleCharShortcuts');
    }
  });

  it('the open card steps to the neighboring shots in song order, past the filter', async () => {
    // Listed out of song order, and shot 2 has its clip so ?scenes=missing hides it.
    const shuffled = [scene(3), scene(1), scene(2)];
    const b = board(shuffled, { activeSceneId: 's1', seekToScene: vi.fn() });
    renderBoard(b, '/?scenes=missing');
    expect((await screen.findByRole('button', { name: 'Previous shot' })).disabled).toBe(true);
    nextShotButton.click();
    expect(b.seekToScene).toHaveBeenLastCalledWith(expect.objectContaining({ sceneId: 's2' }));
    expect(b.onToggleSceneExpand).toHaveBeenLastCalledWith('s2', true);
  });

  it('the shot header carries the only close button, and stepping and closing work while locked', async () => {
    const b = board([scene(1), scene(2)], { activeSceneId: 's1', seekToScene: vi.fn(), locked: true });
    renderBoard(b);
    const dialog = modalDialog.get();
    expect(await closeShotButton.findAll(within(dialog))).toHaveLength(1);
    expect(within(dialog).getByRole('heading', { name: 'Shot 1 · Part 1' })).toBeTruthy();
    nextShotButton.click(within(dialog));
    expect(b.onToggleSceneExpand).toHaveBeenLastCalledWith('s2', true);
    closeShotButton.click(within(dialog));
    expect(b.onToggleSceneExpand).toHaveBeenLastCalledWith('s1', false);
    expect(dialog.querySelector('fieldset').disabled).toBe(true);
  });
});

describe('BoardStage thumbnail media badges', () => {
  it('describes storyboard changes and deleted panels after the linked board loads', async () => {
    const { getStoryboard } = await import('../../../services/apiStoryboards.js');
    getStoryboard.mockResolvedValueOnce({ beats: [{ panels: [{ id: 'updated' }] }] });
    const scenes = [scene(1, { panelId: 'updated', panelRev: 'old' }), scene(2, { panelId: 'deleted' })];
    const b = board(scenes);
    b.project.storyboardId = 'board-1';
    renderBoard(b);
    await waitFor(() => expect(openShot1Part1Button.get()).toHaveAccessibleDescription(/Storyboard changed/));
    expect(openShot2Part2Button.get()).toHaveAccessibleDescription(/Storyboard panel deleted/);
  });

  it('marks each thumbnail with what its selected media is, plus an end frame', () => {
    const scenes = [
      scene(1),
      scene(2, { videoHistoryId: null, endImageId: 'end.png' }),
      scene(3, { visualLayer: 'code', referenceImageId: null, videoHistoryId: null }),
    ];
    renderBoard(board(scenes, { project: { id: 'p', scenes, composition: { mode: 'composed' } } }));
    expect(openShot1Part1Button.get()).toHaveAccessibleDescription(/Clip$/);
    expect(openShot2Part2Button.get()).toHaveAccessibleDescription(/Image End frame$/);
    expect(screen.getByRole('button', { name: 'Open Shot 3 · Part 3' })).toHaveAccessibleDescription(/Code$/);
  });
});

// Uniquely catches a thumbnail judging a saved failure by the wrong frame slot's render (#24704).
describe('BoardStage saved failure', () => {
  const failedShot = (slot) => scene(1, { lastFailure: { lane: 'image', ...(slot ? { slot } : {}), error: 'boom', at: '2026-10-05T00:00:00.000Z' } });
  const flags = (genScenes, genEndFrameScenes, shot) => {
    const b = board([shot], { sceneMedia: { genScenes, genEndFrameScenes, genVideoScenes: {}, failedScenes: { frame: {}, video: {} } } });
    renderBoard(b);
    const stands = screen.queryAllByText('Last render failed').length > 0;
    cleanup();
    return stands;
  };
  it('keeps an end-frame failure while the start frame renders, and the reverse', () => {
    expect(flags({ s1: true }, {}, failedShot('end'))).toBe(true);
    expect(flags({}, { s1: true }, failedShot('end'))).toBe(false);
    expect(flags({ s1: true }, {}, failedShot())).toBe(false);
    expect(flags({}, { s1: true }, failedShot())).toBe(true);
  });
});

describe('BoardStage effects', () => {
  // Uniquely catches a badge in the wrong slot, a count that misses a slot, or the effect filter not narrowing the board.
  it('badges each shot\'s start, mid-shot and end effects, counts every option, and shows only the shots using one', () => {
    const scenes = [
      scene(1, { transitionIn: 'vhs-glitch', glitches: [{ atSec: 1, style: 'film-burn' }, { atSec: 2, style: 'vhs-glitch' }], cutEffect: { style: 'dissolve' } }),
      scene(2, { transitionOut: 'vhs-glitch' }),
      scene(3),
    ];
    renderBoard(board(scenes));
    expect(openShot1Part1Button.get().getAttribute('aria-describedby')).toContain('scene-effects-s1');
    expect(document.getElementById('scene-effects-s1').textContent).toBe('VHS glitchStart: VHS glitch.Film burn+1Mid-shot: Film burn, VHS glitch.DissolveEnd: Dissolve.');
    expect(document.getElementById('scene-effects-s3')).toBeNull();
    const row = (name) => [...screen.getByRole('button', { name }).closest('tr').querySelectorAll('td')].map((td) => td.textContent);
    expect(row('Show shots with VHS glitch')).toEqual(['1', '1', '1', '2']);
    expect(row('Show shots with Dissolve')).toEqual(['—', '—', '1', '1']);
    expect(screen.getByRole('button', { name: 'Shutter: not used' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Show shots with Film burn' }));
    expect(searchReadout.get().textContent).toBe('?effect=film-burn');
    expect(shot2Part2Text.query()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop showing only shots with Film burn' }));
    expect(shot2Part2Text.get()).toBeTruthy();
  });
});

describe('BoardStage thumbnail marks', () => {
  it('shows media marks and no lock marks', () => {
    const scenes = [scene(1), scene(2), scene(3), scene(4)];
    render(<MemoryRouter><BoardStage board={board(scenes)} /></MemoryRouter>);
    const described = (name) => screen.getByRole('button', { name }).getAttribute('aria-describedby').split(' ')
      .map(id => document.getElementById(id).textContent);
    expect(described('Open Shot 1 · Part 1')).toEqual(['3.00s · 0:00.00–0:03.00', 'Clip']);
    expect(described('Open Shot 2 · Part 2')).toEqual(['3.00s · 0:03.00–0:06.00', 'Clip']);
    expect(described('Open Shot 3 · Part 3')).toEqual(['3.00s · 0:06.00–0:09.00', 'Clip']);
    expect(document.getElementById('scene-lock-s4')).toBeNull();
  });
});

describe('BoardStage scene cards', () => {
  it('numbers shots in song order, keeps candidate review visible, and marks a code-rendered clip', () => {
    const pending = { takes: [{ takeId: 't1', kind: 'video', assetId: 'v', status: 'selected' }, { takeId: 't2', kind: 'video', assetId: 'v2', status: 'candidate' }] };
    const scenes = [scene(1, { startSec: 3, endSec: 6, label: 'Verse · 1/2', sectionLabel: 'Verse', ...pending }), scene(2, { startSec: 0, endSec: 3, label: null, sectionLabel: 'Intro' }),
      scene(3, { startSec: 6, endSec: 9, label: 'Code', referenceImageId: null, videoHistoryId: 'upload-1', codeClip: true })];
    render(<MemoryRouter><BoardStage board={board(scenes, { project: { id: 'p', scenes, composition: { mode: 'composed' } } })} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Open Shot 1 · Intro' })).toBeTruthy();
    const verse = screen.getByRole('button', { name: 'Open Shot 2 · Verse · 1/2' });
    expect(verse).toHaveAccessibleDescription(/Takes to review/);
    const code = screen.getByRole('button', { name: 'Open Shot 3 · Code' });
    expect(document.getElementById('scene-media-s3').textContent).toBe('Code');
    expect(code.querySelector('img').getAttribute('src')).toBe('/data/video-poster-thumbnails/upload-1.webp');
    expect(code.textContent).not.toContain('No frame');
  });
});

describe('BoardStage ending', () => {
  // Uniquely catches the ending after the song being unreachable from the board, where the shots are managed.
  it('lists the ending after the last shot and opens its preview and settings there', async () => {
    const scenes = [scene(1), scene(2)];
    const saveProjectFields = vi.fn(async () => {});
    const b = board(scenes, { editProjectLocal: vi.fn(), saveProjectFields });
    // happy-dom paints no canvas; the scene's drawing is covered by StatsOutro.test.jsx.
    const canvas = vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    renderBoard(b, '/?scenes=all');
    const thumbs = storyboardThumbnails.get().querySelectorAll(':scope > button');
    const ending = thumbs[thumbs.length - 2];
    expect(ending.getAttribute('aria-label')).toBe('Open the ending: cutting room floor');
    expect(ending).toHaveAccessibleDescription('Off');
    fireEvent.click(ending);
    expect(searchReadout.get().textContent).toContain('ending=1');
    const card = screen.getByRole('region', { name: 'Ending: cutting room floor' });
    await waitFor(() => expect(card.textContent).toContain('Left on the floor'));
    expect(card.textContent).toContain('Renders reviewed39');
    expect(screen.getByRole('button', { name: /Play 8s/ })).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Off/));
    expect(saveProjectFields).toHaveBeenCalledWith({ statsOutro: { enabled: true, durationSec: 8, title: 'Human Directed', subtitle: 'Human Imagined', hidden: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Close the ending' }));
    expect(searchReadout.get().textContent).not.toContain('ending');
    expect(screen.queryByRole('region', { name: 'Ending: cutting room floor' })).toBeNull();
    canvas.mockRestore();
  });

  it('lists the credits last and fills them from the song and artist when turned on', async () => {
    const saveProjectFields = vi.fn(async () => {});
    const b = board([scene(1)], { editProjectLocal: vi.fn(), saveProjectFields });
    const canvas = vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    renderBoard(b, '/?scenes=all');
    const thumbs = storyboardThumbnails.get().querySelectorAll(':scope > button');
    const credits = thumbs[thumbs.length - 1];
    expect(credits).toHaveAccessibleName('Open the ending: credits');
    expect(credits).toHaveAccessibleDescription('Off');
    fireEvent.click(credits);
    expect(searchReadout.get().textContent).toContain('ending=credits');
    const card = screen.getByRole('region', { name: 'Ending: credits' });
    fireEvent.click(within(card).getByLabelText(/Off/));
    await waitFor(() => expect(saveProjectFields).toHaveBeenCalledWith({ creditsOutro: {
      enabled: true, durationSec: 10, layout: 'roll', title: 'Example Song', artist: 'Example Artist', lines: [{ role: 'Directed by', name: 'Example Artist' }], footer: '',
    } }));
    fireEvent.click(screen.getByRole('button', { name: 'Close the credits' }));
    expect(searchReadout.get().textContent).not.toContain('ending');
    // Refill locks the editor until its lines land, so a newer edit can't be overwritten.
    const { getMusicVideoCreditsPrefill } = await import('../../../services/apiMusicVideo.js');
    let land;
    getMusicVideoCreditsPrefill.mockImplementationOnce(() => new Promise((resolve) => { land = resolve; }));
    const on = board([scene(1)], { editProjectLocal: vi.fn(), saveProjectFields });
    on.project = { ...on.project, creditsOutro: { enabled: true, title: 'Old Title' } };
    cleanup();
    renderBoard(on, '/?scenes=all&ending=credits');
    fireEvent.click(screen.getByRole('button', { name: /Refill from song/ }));
    expect(screen.getByLabelText('Open the ending: credits')).toHaveAccessibleDescription('10.00s · after the song');
    const editor = () => screen.getByLabelText('Song title').closest('fieldset');
    expect(editor().disabled).toBe(true);
    await act(async () => { land({ credits: { enabled: true, title: 'Example Song' } }); });
    await waitFor(() => expect(editor().disabled).toBe(false));
    // A refill left behind by closing the card is dropped, so the reopened editor's edits stand.
    getMusicVideoCreditsPrefill.mockImplementationOnce(() => new Promise((resolve) => { land = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: /Refill from song/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Close the credits' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open the ending: credits' }));
    expect(editor().disabled).toBe(false);
    saveProjectFields.mockClear();
    await act(async () => { land({ credits: { enabled: true, title: 'Stale Refill' } }); });
    expect(saveProjectFields).not.toHaveBeenCalled();
    canvas.mockRestore();
  });
});

describe('Board pacing beat review', () => {
  it('flags copied prompts on the board and lets the director mark the beat ready beside its prompt', () => {
    const scenes = [scene(1, { beatNeedsReview: true, prompt: 'Walk into the room' })];
    const editSceneLocal = vi.fn();
    const saveScene = vi.fn();
    const b = board(scenes, { editSceneLocal, saveScene });
    const { rerender } = renderBoard(b);
    expect(needsAttention1Button.get()).toBeTruthy();
    rerender(<MemoryRouter><BoardStage board={{ ...b, activeSceneId: 's1' }} /></MemoryRouter>);
    expect(screen.getByText('Needs its own beat — this prompt was copied from the longer shot.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark beat ready' }));
    expect(editSceneLocal).toHaveBeenCalledWith('s1', { beatNeedsReview: false });
    expect(saveScene).toHaveBeenCalledWith('s1', { beatNeedsReview: false });
  });

  // Catches the board ignoring a stretch tapped on the shot sheet's map, or no way to clear it from the board.
  it('narrows to the stretch selected on the shot sheet map and clears from a chip', () => {
    const scenes = [
      { sceneId: 'a', label: 'Shot 1', startSec: 0, endSec: 2, shotSheet: { location: 'Mall' } },
      { sceneId: 'b', label: 'Shot 2', startSec: 2, endSec: 4, shotSheet: { location: 'Street' } },
    ];
    render(<MemoryRouter initialEntries={['/?mapBar=location&mapValue=Mall']}><BoardStage board={board(scenes)} /></MemoryRouter>);
    expect(screen.getByText(/Shot 1/)).toBeInTheDocument();
    expect(shot2Text.query()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear the map filter' }));
    expect(shot2Text.get()).toBeInTheDocument();
  });
});

// Regression: mirrored code shots have no generated image/video IDs; their renders live in Blender state.
it('shows Blender film thumbnails using the scene map and updates after a render', () => {
  const scenes = [1, 2, 3].map(n => scene(n, { referenceImageId: null, videoHistoryId: null, visualLayer: 'code' }));
  const state = blenderFilmState();
  const b = board(scenes, { project: { id: 'p', scenes, composition: { mode: 'blender' }, blender: { sceneMap: { s010: 's2', s020: 's1', s030: 's3' } } }, blender: { state } });
  const view = renderBoard(b);
  const thumb = n => screen.getByRole('button', { name: `Open Shot ${n} · Part ${n}` });
  expect(thumb(1).querySelector('img')).toHaveAttribute('src', '/api/music-video/p/blender/media?path=s020%2Fpreview%2Fposter.jpg');
  expect(thumb(2).querySelector('img')).toHaveAttribute('src', '/api/music-video/p/blender/media?path=s010%2Fpreview%2Fposter.jpg');
  expect(thumb(3).querySelector('img')).toBeNull();
  const updated = { ...state, renders: { ...state.renders, s030: { final: { poster: 's030/final/poster.jpg' } } } };
  view.rerender(<MemoryRouter><BoardStage board={{ ...b, blender: { state: updated } }} /></MemoryRouter>);
  expect(thumb(3).querySelector('img')).toHaveAttribute('src', '/api/music-video/p/blender/media?path=s030%2Ffinal%2Fposter.jpg');
  fireEvent.error(thumb(3).querySelector('img'));
  expect(thumb(3).querySelector('img')).toBeNull();
});

// Done has both a visual treatment and text; selection and warnings remain independent.
it('marks completed scene cards without hiding attention or the selected shot', () => {
  const done = scene(1, { shotSheet: { checked: true }, videoHistoryId: null });
  const { rerender } = renderBoard(board([done, scene(2)], { activeSceneId: 's1' }));
  const card = screen.getByLabelText('Open Shot 1 · Part 1');
  expect(card).toHaveClass('border-port-success', 'bg-port-success/10', 'ring-port-accent');
  expect(card).toHaveAccessibleDescription(expect.stringContaining('Done'));
  expect(within(card).getByText('No clip')).toBeTruthy();
  expect(screen.getByLabelText('Open Shot 2 · Part 2')).not.toHaveClass('border-port-success');
  rerender(<MemoryRouter><BoardStage board={board([{ ...done, shotSheet: { checked: false } }, scene(2)])} /></MemoryRouter>);
  expect(openShot1Part1Button.get()).not.toHaveClass('border-port-success');
});

describe('BoardStage board panels', () => {
  it('keeps one one-take panel and distinct sibling panel keys when the board re-renders', () => {
    const duplicateKeys = vi.spyOn(console, 'error').mockImplementation(() => {});
    const b = board([scene(1), scene(2)], { approveFinal: vi.fn() });
    const { rerender } = renderBoard(b);
    for (let pass = 0; pass < 3; pass += 1) rerender(<MemoryRouter><BoardStage board={{ ...b }} /><Search /></MemoryRouter>);
    expect(screen.getAllByTestId('sequence-take-panel')).toHaveLength(1);
    expect(duplicateKeys.mock.calls.filter(([message]) => String(message).includes('same key'))).toHaveLength(0);
    duplicateKeys.mockRestore();
  });
});

describe('BoardStage undo controls', () => {
  it('offers Undo in the board header, open shot drawer header, and on Cmd/Ctrl+Z outside inputs', () => {
    const onUndoBoardEdit = vi.fn();
    const scenes = [scene(1), scene(2)];
    const withUndo = board(scenes, {
      boardUndo: { count: 2, label: 'merge with next' },
      onUndoBoardEdit,
    });
    withUndo.project = { ...withUndo.project, boardUndo: { count: 2, label: 'merge with next' } };
    const { rerender } = renderBoard(withUndo);

    const boardUndo = undoMergeWithNextButton.get();
    expect(boardUndo).toHaveTextContent('Undo (2)');
    expect(boardUndo).toHaveAttribute('title', 'Undo merge with next (Ctrl+Z)');
    fireEvent.click(boardUndo);
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(1);

    rerender(<MemoryRouter><BoardStage board={{ ...withUndo, activeSceneId: 's1' }} /></MemoryRouter>);
    const dialog = modalDialog.get();
    const drawerUndo = undoMergeWithNextButton.get(within(dialog));
    expect(drawerUndo).toHaveAttribute('title', 'Undo merge with next (Ctrl+Z)');
    expect(undoMergeWithNextButton.getAll()).toEqual([drawerUndo]);
    fireEvent.click(drawerUndo);
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(2);

    // Cmd+Z triggers undo when focus is not in a text input.
    fireEvent.keyDown(window, { key: 'z', metaKey: true });
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(3);

    // Cmd+Z inside an input/textarea keeps native text undo instead of triggering board undo.
    const input = clipPromptField.get(within(dialog));
    input.focus();
    fireEvent.keyDown(input, { key: 'z', metaKey: true });
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(3);

    // A choice in a list or checkbox is no board edit, so Cmd+Z there must not undo an older one. This board has no Redo.
    const choices = [within(dialog).getAllByRole('combobox')[0], within(dialog).getAllByRole('checkbox')[0]];
    for (const choice of choices) fireEvent.keyDown(choice, { key: 'z', metaKey: true });
    expect(onUndoBoardEdit).toHaveBeenCalledTimes(3);
  });

  it('hides Undo when there are no recorded board edits', () => {
    renderBoard(board([scene(1)], { onUndoBoardEdit: vi.fn() }));
    expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull();
  });

  it('formats Undo tooltips with ⌘+Z on Mac platforms', async () => {
    vi.resetModules();
    vi.doMock('../../../lib/platform.js', () => ({ isMac: true, modKey: '⌘' }));
    try {
      const { MemoryRouter: FreshMemoryRouter } = await import('../../../lib/router/index.js');
      const { default: MacBoardStage } = await import('./BoardStage.jsx');
      const { default: MacSceneHeaderControls } = await import('../scene/SceneHeaderControls.jsx');
      const scenes = [scene(1), scene(2)];
      const withUndo = board(scenes, {
        boardUndo: { count: 1, label: 'merge with next' },
        onUndoBoardEdit: vi.fn(),
      });
      render(<FreshMemoryRouter><MacBoardStage board={withUndo} /></FreshMemoryRouter>);
      expect(undoMergeWithNextButton.get()).toHaveAttribute('title', 'Undo merge with next (⌘+Z)');
      cleanup();

      render(
        <MacSceneHeaderControls
          scene={scenes[0]}
          project={{ id: 'p', scenes, boardUndo: { count: 1, label: 'merge with next' } }}
          posterSrc={null}
          shotName="Shot 1"
          fieldId={(k) => k}
          frameReadiness={{ text: '', reasons: [] }}
          clipPlayback={{ clipId: null, clipSec: null }}
          attention={[]}
          locked={false}
          doneSaving={false}
          onUndoBoardEdit={vi.fn()}
          upscaleJobs={[]}
        />
      );
      expect(undoMergeWithNextButton.get()).toHaveAttribute('title', 'Undo merge with next (⌘+Z)');
    } finally {
      cleanup();
      vi.doUnmock('../../../lib/platform.js');
      vi.resetModules();
    }
  });
});
