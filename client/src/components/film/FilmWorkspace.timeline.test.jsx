import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, within } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

const timeline = vi.hoisted(() => ({ props: null }));
const toastError = vi.hoisted(() => vi.fn());
const toastDismiss = vi.hoisted(() => vi.fn());

const playheadFrameSpy = vi.hoisted(() => vi.fn(() => null));
const previzCatalogSpy = vi.hoisted(() => vi.fn(() => ({})));

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: toastError, success: vi.fn(), dismiss: toastDismiss } }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => (
    <div>
      {panels.find((panel) => panel.id === 'timeline').content}
      {panels.find((panel) => panel.id === 'inspector')?.content}
    </div>
  ),
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./FilmLookStudioPanel.jsx', () => ({ default: () => null }));
vi.mock('./FilmPrevizPanel.jsx', () => ({ default: () => null }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: previzCatalogSpy }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: playheadFrameSpy }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');
const { default: toast } = await import('../ui/Toast');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';
const provisional = 'INT. LAB\n\nHe waits.';

function mount(text, extra = {}) {
  const onReplaceBody = vi.fn();
  const onDockLayoutChange = vi.fn();
  const onView = extra.onView ?? vi.fn();
  const layout = createDockSplit('root', 'row', [
    createDockPane('main', ['timeline']), createDockPane('side', ['inspector', 'cast'], 'cast'),
  ]);
  const makeElement = (nextText, nextExtra = {}) => (
    <FilmWorkspace workId="w1" activeDraftId="d1" title="T" body={nextText} plan={filmScript(nextText)} shotId={null} reading={false}
      onReplaceBody={onReplaceBody} onChange={vi.fn()} onSave={vi.fn()} onView={onView} dockLayout={layout}
      onDockLayoutChange={onDockLayoutChange} soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
      takes={{}} setTakes={vi.fn()} {...extra} {...nextExtra} />
  );
  const view = render(makeElement(text));
  return {
    onReplaceBody,
    onDockLayoutChange,
    onView,
    layout,
    unmount: view.unmount,
    update: (nextText, nextExtra = {}) => view.rerender(makeElement(nextText, nextExtra)),
  };
}

describe('Film timeline editing (#24805)', () => {
  beforeEach(() => { timeline.props = null; toastError.mockClear(); toastDismiss.mockClear(); playheadFrameSpy.mockClear(); previzCatalogSpy.mockClear(); });

  it('edits the cue relative to its shot while the shared timeline shows absolute time', () => {
    const track = { id: 'v', role: 'voiceover', filename: 'v.wav', label: 'One', anchorShotId: 'b', offsetSec: 0.5, gain: 1, muted: false };
    const soundtrack = { available: true, tracks: [track], voices: {}, patch: vi.fn(), remove: vi.fn() };
    mount(body, { soundtrack });
    const [layer] = timeline.props.project.audioLayers;
    expect(layer).toMatchObject({ id: 'v', startSec: 4.5 });
    timeline.props.onEditAudioLayers([{ ...layer, startSec: 5.25, muted: true }]);
    expect(soundtrack.patch).toHaveBeenCalledWith('v', { offsetSec: 1.25, muted: true });
    timeline.props.onEditAudioLayers([]);
    expect(soundtrack.remove).toHaveBeenCalledWith('v');
  });

  it('places the score on its current shot even after an earlier picture changes length', () => {
    const score = { id: 'music', role: 'score', filename: 'song.wav', label: 'Song', anchorShotId: 'b', anchorAtSec: 4, offsetSec: 0, gain: 1 };
    const soundtrack = { available: true, tracks: [score], voices: {}, patch: vi.fn() };
    mount(body.replace('a 4s', 'a 7s'), { soundtrack });
    const [layer] = timeline.props.project.audioLayers;
    expect(layer).toMatchObject({ id: 'music', role: 'score', startSec: 7 });
    expect(timeline.props.cueTracks.find(row => row.label === 'Cues').cues[0]).toMatchObject({ id: 'music', startSec: 7 });
    timeline.props.onEditAudioLayers([{ ...layer, startSec: 7.5 }]);
    expect(soundtrack.patch).toHaveBeenCalledExactlyOnceWith('music', { offsetSec: 0.5 });
  });

  it('rolls a dragged cut into the script as an edit that saves itself', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onMoveCut('a', 'end', 5);
    expect(onReplaceBody).toHaveBeenCalledWith(body.replace('a 4s', 'a 5s').replace('b 6s', 'b 5s'), 'Move cut', { save: true });
  });

  it('splits the shot under the playhead', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onSplitShot('b', 7);
    expect(onReplaceBody.mock.calls[0][0]).toContain('[[SHOT b-2 3s]]');
  });

  it('offers the selected shot\'s merge and remove actions in the toolbar', () => {
    const { onReplaceBody } = mount(body);
    const actions = Object.fromEntries(timeline.props.shotActions.map((action) => [action.label, action]));
    expect(actions['Merge with previous'].disabled).toBe(true);
    // The two merges point opposite ways, so their icons differ (#27408).
    expect(actions['Merge with previous'].icon).not.toBe(actions['Merge with next'].icon);
    expect(actions['Merge with previous'].tone).toBe('danger');
    expect(actions['Merge with next'].tone).toBe('danger');
    expect(actions['Merge with next'].title).toMatch(/^Shot a: Remove the next shot/);
    act(() => actions['Merge with next'].onSelect());
    expect(onReplaceBody).toHaveBeenCalledWith('[[SHOT a 10s]]\nOne.\n\nTwo.', 'Merge with next shot', { save: true, settings: undefined });
    act(() => actions['Remove shot'].onSelect());
    expect(onReplaceBody).toHaveBeenLastCalledWith('[[SHOT b 6s]]\nTwo.', 'Remove shot', { save: true });
  });

  it('carries the picture and the fade onto the second half, and holds the blocking for the saved script', () => {
    const withTake = '[[SHOT a 4s]]\nOne.\n[[TAKE a.mp4 | Wide]]\n\n[[SHOT b 6s]]\nTwo.';
    const changes = { a: { before: { transitionOut: 'fade' }, after: { transitionOut: undefined } } };
    const splitShot = vi.fn(() => changes);
    const commit = vi.fn();
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [] };
    const { onReplaceBody } = mount(withTake, {
      finishing: { available: true, shots: {}, splitShot },
      previz: { previz: { cast: [], shots: { a: shot } }, available: true, busy: false, commit },
    });
    timeline.props.onSplitShot('a', 1);
    expect(filmScript(onReplaceBody.mock.calls[0][0]).scenes[1].takes[0].filename).toBe('a.mp4');
    expect(splitShot).toHaveBeenCalledWith('a', 'a-2', 1, { video: true, lengthSec: 4 });
    expect(onReplaceBody.mock.calls[0].slice(1)).toEqual(['Split shot', {
      save: true, settings: { finishing: changes, soundtrack: {}, blocking: { splits: [{ fromId: 'a', toId: 'a-2', ratio: 0.25 }] } },
    }]);
    expect(commit).not.toHaveBeenCalled();
  });

  it('explains why a provisional shot cannot be moved or split and promotes it in one click', () => {
    const onView = vi.fn();
    const { onReplaceBody } = mount(provisional, { onView });
    timeline.props.onMoveCut('auto-1', 'end', 5);
    timeline.props.onSplitShot('auto-1', 4);
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
    const [renderToast, opts] = toastError.mock.calls[1];
    expect(opts.copyText).toBe('Name shot auto-1 before splitting it.');
    expect(opts.label).toBe(opts.copyText);
    expect(opts.copyText).not.toMatch(/\[\[SHOT|SHOT note|TAKE note/);
    const view = render(renderToast({ id: 'split-toast' }));
    fireEvent.click(within(view.container).getByRole('button', { name: 'Name this shot' }));
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT shot-1 8s]]\nHe waits.', 'Name shot', { save: true });
    expect(onView).toHaveBeenCalledWith('shot-1', false);
    expect(toastDismiss).toHaveBeenCalledWith('split-toast');
  });

  it('reorders explicit shots within a scene as an edit that saves itself and offers plain-language recovery on refused moves', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onReorder(0, 1);
    expect(onReplaceBody).toHaveBeenCalledWith('[[SHOT b 6s]]\nTwo.\n\n[[SHOT a 4s]]\nOne.', 'Reorder shot', { save: true });
    const chapters = '[[CHAPTER one | One]]\n\n[[SHOT a 4s]]\nOne.\n\n[[CHAPTER two | Two]]\n\n[[SHOT b 6s]]\nTwo.';
    const onView = vi.fn();
    const crossing = mount(chapters, { onView });
    timeline.props.onReorder(0, 1);
    expect(crossing.onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    const [renderCross, crossOpts] = toastError.mock.calls[0];
    expect(crossOpts.copyText).toBe('Shot a cannot move into another chapter. Each chapter is exported on its own.');
    expect(crossOpts.copyText).not.toMatch(/\[\[SHOT|SHOT note|TAKE note/);
    const crossToast = render(renderCross({ id: 'cross-toast' }));
    fireEvent.click(within(crossToast.container).getByRole('button', { name: 'Open in Script' }));
    expect(onView).toHaveBeenCalledWith('a', true);

    const provisionalMount = mount(provisional);
    timeline.props.onReorder(0, 1);
    expect(provisionalMount.onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
    const [renderProv, provOpts] = toastError.mock.calls[1];
    expect(provOpts.copyText).toBe('Name shots before reordering them on the timeline.');
    const provToast = render(renderProv({ id: 'prov-toast' }));
    fireEvent.click(within(provToast.container).getByRole('button', { name: 'Name this shot' }));
    expect(provisionalMount.onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT shot-1 8s]]\nHe waits.', 'Name shot', { save: true });
  });

  it('moves a shot into another scene as one script edit that rewrites nothing kept under its name (#28327)', () => {
    const scenes = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.\n\nEXT. YARD\n\n[[SHOT c 2s]]\nThree.\n\n[[SHOT d 3s]]\nFour.';
    const finishing = { available: true, shots: { b: { captions: [{ text: 'Hi' }], glitches: [{ atSec: 1 }] } }, splitShot: vi.fn(), mergeShot: vi.fn(), patchShotWithScript: vi.fn(), rollCut: vi.fn() };
    const follows = { id: 'v', role: 'voiceover', filename: 'v.wav', label: 'One', anchorShotId: 'b', offsetSec: 0.5, gain: 1, muted: false };
    const soundtrack = { available: true, tracks: [follows], voices: {}, patch: vi.fn(), remove: vi.fn(), splitShot: vi.fn() };
    const previz = { previz: { cast: [], shots: { b: { set: { kind: 'builtin', id: 'floor' }, blocking: [] } } }, available: true, busy: false, commit: vi.fn() };
    const { onReplaceBody, update } = mount(scenes, { finishing, soundtrack, previz });
    expect(timeline.props.project.audioLayers[0].startSec).toBe(4.5);
    act(() => timeline.props.onReorder(1, 2));
    const [next, label, ...options] = onReplaceBody.mock.calls[0];
    // One edit with no settings, so one Undo or Redo covers the whole move.
    expect([onReplaceBody.mock.calls.length, label, options]).toEqual([1, 'Reorder shot', [{ save: true }]]);
    expect(filmScript(next).scenes.map((shot) => [shot.sceneId, shot.heading])).toEqual([['a', 'INT. LAB'], ['c', 'EXT. YARD'], ['b', 'INT. LAB'], ['d', 'EXT. YARD']]);
    expect(toast.success).toHaveBeenCalledWith('Shot b moved. Its scene heading was repeated above it.');
    // The sound cue follows its shot to the new time.
    update(next);
    expect(timeline.props.project.audioLayers[0].startSec).toBe(6.5);
    for (const write of [finishing.splitShot, finishing.mergeShot, finishing.patchShotWithScript, finishing.rollCut, soundtrack.patch, soundtrack.remove, soundtrack.splitShot, previz.commit]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('marks the planned camera cuts of A, B, back to A in one Camera row whose markers select their shot (#25113)', () => {
    const three = `${body}\n\n[[SHOT c 5s]]\nThree.`;
    const cameras = {
      setups: [{ id: 'cam-pov', name: 'Low handheld POV', height: 'knee' }, { id: 'cam-observer', name: 'Observer', height: 'eye' }],
      defaultId: 'cam-pov',
    };
    const onView = vi.fn();
    mount(three, { onView, finishing: { available: true, cameras, shots: { b: { camera: { setupId: 'cam-observer', reason: 'show where the rider lands' } } } } });
    const row = timeline.props.cueTracks.find((track) => track.label === 'Camera');
    expect(row.cues.map((cue) => [cue.sceneId, cue.tone, cue.label])).toEqual([
      ['a', 'cut', 'Shot a opens on Low handheld POV'],
      ['b', 'cut', 'Cut to Observer at shot b: show where the rider lands'],
      ['c', 'cut', 'Cut to Low handheld POV at shot c'],
    ]);
    act(() => row.cues[2].onSelect());
    expect(onView).toHaveBeenLastCalledWith('c', false);
    // A draft without setups gets no Camera row and no new prompt text.
    mount(three);
    expect(timeline.props.cueTracks.some((track) => track.label === 'Camera')).toBe(false);
  });

  it('focuses Shot Inspector on the Effects sub-section and withholds editing while disabled', () => {
    const { onDockLayoutChange, layout } = mount(body);
    expect(playheadFrameSpy).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
    expect(previzCatalogSpy).toHaveBeenLastCalledWith('w1', false, 0);
    act(() => { timeline.props.onOpenEffects(); });
    expect(layout.children[1].activeTab).toBe('cast');
    const apply = onDockLayoutChange.mock.calls.at(-1)[0];
    expect(apply(layout).children[1].activeTab).toBe('inspector');
    mount(body, { disabled: true });
    expect(timeline.props.onMoveCut).toBeNull();
    expect(timeline.props.onSplitShot).toBeNull();
    expect(timeline.props.onReorder).toBeNull();
  });

  it('keeps playhead capture and 3D catalog inactive until their Shot Inspector sub-sections are visible', () => {
    const activeLayout = createDockSplit('root', 'row', [
      createDockPane('main', ['timeline']), createDockPane('side', ['inspector', 'cast'], 'inspector'),
    ]);
    const { rerender } = render(
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} dockLayout={activeLayout}
        onDockLayoutChange={vi.fn()} soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
        takes={{}} setTakes={vi.fn()} />,
    );
    expect(playheadFrameSpy).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
    expect(previzCatalogSpy).toHaveBeenLastCalledWith('w1', false, 0);

    rerender(
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} dockLayout={activeLayout}
        inspectorSectionRequest={{ sectionId: 'look', sequence: 1 }}
        onDockLayoutChange={vi.fn()} soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
        takes={{}} setTakes={vi.fn()} />,
    );
    expect(playheadFrameSpy).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, captureWhilePlaying: true }));
    expect(previzCatalogSpy).toHaveBeenLastCalledWith('w1', false, 0);

    rerender(
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} dockLayout={activeLayout}
        inspectorSectionRequest={{ sectionId: 'blocking', sequence: 2 }}
        onDockLayoutChange={vi.fn()} soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
        takes={{}} setTakes={vi.fn()} />,
    );
    expect(playheadFrameSpy).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
    expect(previzCatalogSpy).toHaveBeenLastCalledWith('w1', true, 0);
  });

  it('navigates timeline shots without opening the shot studio drawer or altering dock sidebars', () => {
    const onView = vi.fn();
    const { onDockLayoutChange } = mount(body, { onView });
    onDockLayoutChange.mockClear();
    const secondShot = filmScript(body).scenes[1];
    act(() => timeline.props.onNavigateShot(secondShot));
    expect(onView).toHaveBeenLastCalledWith('b', false);
    expect(onDockLayoutChange).not.toHaveBeenCalled();
  });

  it('refuses stale recovery promotion when the script was edited or reordered before clicking an old toast', () => {
    const original = 'INT. FIRST\n\nFirst.\n\nINT. SECOND\n\nOriginal target.';
    const { onReplaceBody, onView, update } = mount(original);
    expect(filmScript(original).scenes[1]).toMatchObject({ sceneId: 'auto-2', action: 'Original target.' });

    timeline.props.onSplitShot('auto-2', 12);
    expect(toastError).toHaveBeenCalledTimes(1);
    const [renderSplitToast] = toastError.mock.calls[0];

    // Inserting a preceding scene shifts auto-2 onto "First."; clicking the old toast must NOT promote "First." or autosave.
    const withPrecedingScene = `INT. ZERO\n\nZero.\n\n${original}`;
    expect(filmScript(withPrecedingScene).scenes[1]).toMatchObject({ sceneId: 'auto-2', action: 'First.' });
    update(withPrecedingScene);

    const toastView = render(renderSplitToast({ id: 'stale-insert-toast' }));
    fireEvent.click(within(toastView.container).getByRole('button', { name: 'Name this shot' }));
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();
    expect(toastDismiss).toHaveBeenCalledWith('stale-insert-toast');

    // Reordering shots after a toast is raised must also fence out promotion.
    const reorderable = 'INT. FIRST\n\nFirst.\n\nINT. SECOND\n\nSecond.';
    update(reorderable);
    toastError.mockClear();
    timeline.props.onReorder(0, 1);
    const [renderReorderToast] = toastError.mock.calls[0];
    update('INT. SECOND\n\nSecond.\n\nINT. FIRST\n\nFirst.');
    const reorderView = render(renderReorderToast({ id: 'stale-reorder-toast' }));
    fireEvent.click(within(reorderView.container).getByRole('button', { name: 'Name this shot' }));
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();
  });

  it('fences delayed recovery toasts across draft switch, disabled/saving state, and unmount', () => {
    toastError.mockReturnValue('tracked-toast-1');
    const { onReplaceBody, onView, update, unmount } = mount(provisional, { activeDraftId: 'd1' });
    timeline.props.onSplitShot('auto-1', 4);
    const [renderPromoteToast] = toastError.mock.calls[0];

    // Switching drafts dismisses the active recovery toast and blocks stale clicks even if text matches.
    update(provisional, { activeDraftId: 'd2' });
    expect(toastDismiss).toHaveBeenCalledWith('tracked-toast-1');
    const draftToast = render(renderPromoteToast({ id: 'stale-draft-toast' }));
    fireEvent.click(within(draftToast.container).getByRole('button', { name: 'Name this shot' }));
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();

    // Returning to d1 while disabled, saving, or autosaving blocks promotion.
    update(provisional, { activeDraftId: 'd1', disabled: true });
    fireEvent.click(within(draftToast.container).getByRole('button', { name: 'Name this shot' }));
    update(provisional, { activeDraftId: 'd1', disabled: false, saving: true });
    fireEvent.click(within(draftToast.container).getByRole('button', { name: 'Name this shot' }));
    update(provisional, { activeDraftId: 'd1', disabled: false, saving: false, autosaving: true });
    fireEvent.click(within(draftToast.container).getByRole('button', { name: 'Name this shot' }));
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();

    // Cross-chapter Open in Script toast must also ignore clicks after unmount.
    const crossScenes = '[[CHAPTER one | One]]\n\n[[SHOT a 4s]]\nOne.\n\n[[CHAPTER two | Two]]\n\n[[SHOT b 6s]]\nTwo.';
    toastError.mockClear();
    toastError.mockReturnValue('tracked-toast-2');
    update(crossScenes, { activeDraftId: 'd1', disabled: false, saving: false, autosaving: false });
    timeline.props.onReorder(0, 1);
    const [renderOpenToast] = toastError.mock.calls[0];
    unmount();
    expect(toastDismiss).toHaveBeenCalledWith('tracked-toast-2');

    fireEvent.click(within(draftToast.container).getByRole('button', { name: 'Name this shot' }));
    const openToast = render(renderOpenToast({ id: 'stale-unmount-open' }));
    fireEvent.click(within(openToast.container).getByRole('button', { name: 'Open in Script' }));
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();
    toastError.mockReset();
  });

  it('fences Open in Script recovery toasts for shifted positional targets and missing named targets', () => {
    const original = 'INT. FIRST\n\nFirst.\n\nINT. SECOND\n\nOriginal target.';
    const { onView, update } = mount(original, { saving: true });
    expect(filmScript(original).scenes[1]).toMatchObject({ sceneId: 'auto-2', action: 'Original target.' });

    // With saving=true, splitting provisional auto-2 falls back to Open in Script.
    timeline.props.onSplitShot('auto-2', 12);
    expect(toastError).toHaveBeenCalledTimes(1);
    const [renderPositionalOpen] = toastError.mock.calls[0];
    const positionalView = render(renderPositionalOpen({ id: 'positional-open-toast' }));

    // Inserting a preceding scene shifts auto-2 onto "First."; clicking the old toast must NOT navigate to unrelated auto-2.
    const withPrecedingScene = `INT. ZERO\n\nZero.\n\n${original}`;
    expect(filmScript(withPrecedingScene).scenes[1]).toMatchObject({ sceneId: 'auto-2', action: 'First.' });
    update(withPrecedingScene, { saving: true });
    fireEvent.click(within(positionalView.container).getByRole('button', { name: 'Open in Script' }));
    expect(onView).not.toHaveBeenCalled();

    // When the script body still matches the captured snapshot, Open in Script navigates to auto-2.
    update(original, { saving: true });
    fireEvent.click(within(positionalView.container).getByRole('button', { name: 'Open in Script' }));
    expect(onView).toHaveBeenCalledWith('auto-2', true);

    // Named target: safe iff the named shot still exists in the live script.
    const crossScenes = '[[CHAPTER one | One]]\n\n[[SHOT a 4s]]\nOne.\n\n[[CHAPTER two | Two]]\n\n[[SHOT b 6s]]\nTwo.';
    onView.mockClear();
    toastError.mockClear();
    update(crossScenes, { saving: false });
    timeline.props.onReorder(0, 1);
    const [renderNamedOpen] = toastError.mock.calls[0];
    const namedView = render(renderNamedOpen({ id: 'named-open-toast' }));

    // Inserting a preceding scene keeps named shot "a" valid -> navigation succeeds.
    update(`INT. INTRO\n\n[[SHOT intro 3s]]\nZero.\n\n${crossScenes}`, { saving: false });
    fireEvent.click(within(namedView.container).getByRole('button', { name: 'Open in Script' }));
    expect(onView).toHaveBeenCalledWith('a', true);

    // Removing named shot "a" fences out navigation.
    onView.mockClear();
    update('INT. HALL\n\n[[SHOT b 6s]]\nTwo.', { saving: false });
    fireEvent.click(within(namedView.container).getByRole('button', { name: 'Open in Script' }));
    expect(onView).not.toHaveBeenCalled();
  });
});
