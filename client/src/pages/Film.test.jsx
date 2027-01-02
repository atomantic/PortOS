import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  activeVersion, addChapter, allDraftsLink, boatLine, cabinLine, chapterRow, closeButton, closeShotEditor, cutLink, defaultButton, doneButton,
  draft, durationField, editButton, editFullText, editShot, errorAlert, expectShotEditor, exportButtons, finishEditing, fullCutButton,
  fullScreenplay, importPicker, keepTakeButton, kodakTile, motionClip, motionTake, newVersionButton, open, openChapters, openFilm, openPanel,
  openProjectMenu, openPromptTools, openShotEditor, pickMotionTake, promptTools, rehearseButton, removeFromShot, removeNarrationButton,
  approve, editorSaveButton, savedStatus, savedWork, saveScript, saveScriptButton, screenplay, shotEditor, shotList, shotTakes, shotTakesRegion, shotText,
  staleBadges, stepShot, switchVersion, timeline, tryClip, visualPrompt, compareSide,
  projectSummary, workspaceLayoutButton, exportBundleSummary, REQUEST_REVIEW, requestReviewButton, settleFilm, pushSocket,
} from '../test/filmPageMocks.jsx';
import { deleteWritersRoomWork, getWritersRoomWork, listWritersRoomWorks, saveWritersRoomDraft, snapshotWritersRoomDraft, createWritersRoomWork, importFilmBundle, updateWritersRoomWork, setWritersRoomActiveDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, renderFilm, createFilmChapterCut, exportFilmOtio, listFilmCuts, updateFilmCut, listFilmStills } from '../services/apiFilm.js';
import { developIdea } from '../services/apiBrainThreads.js';
import { getSettings } from '../services/apiSystem.js';
import { getIdeaSuggestions } from '../services/apiBrainIdeas.js';
import toast from '../components/ui/Toast';
import { downloadBlob } from '../lib/downloadBlob.js';
import { listImageStylePresets, renderTimelineProject, uploadGalleryVideo } from '../services/apiImageVideo.js';
import { MockEventSource, lastEventSource } from '../test/mockEventSource.js';
import { createDockPane, createDockSplit } from '../lib/dockLayout.js';

describe('Film', () => {
  const shotEntry = (id) => shotList().queryByRole('button', { name: new RegExp(id) });

  it('stays on the script when Space follows a Film header click (#27493)', async () => {
    const user = userEvent.setup();
    await openFilm(draft, '/film/example/shot/pier');

    await user.click(screen.getByRole('button', { name: 'Read & edit script' }));
    expect(rehearseButton()).toBeInTheDocument();
    await user.keyboard(' ');
    expect(boatLine(screenplay())).toBeInTheDocument();
    expect(rehearseButton()).toBeInTheDocument();
  });

  it('plays when Space follows a Rehearse click in the Film header (#27493)', async () => {
    const user = userEvent.setup();
    await openFilm(draft, '/film/example/script/pier');
    const transport = () => within(screen.getByRole('group', { name: 'Stage transport' }));

    await user.click(rehearseButton());
    expect(transport().getByRole('button', { name: 'Play' })).toBeInTheDocument();
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Read & edit script' })).toBeInTheDocument();
    expect(transport().getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  it.each([' ', '{Enter}'])('activates both Film header view buttons with %j after Tab (#27493)', async (key) => {
    const user = userEvent.setup();
    await openFilm(draft, '/film/example/shot/pier');
    const editScript = () => screen.getByRole('button', { name: 'Read & edit script' });

    allDraftsLink().focus();
    await user.tab();
    expect(editScript()).toHaveFocus();
    await user.keyboard(key);
    expect(rehearseButton()).toHaveFocus();
    await user.keyboard(key);
    expect(editScript()).toHaveFocus();
  });

  it('previews earlier frames and clips and saves a choice without losing the other attempts or changing other shots', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const body = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', ' [[TAKE old.jpg | Rejected frame]]')
      .replace('A boat drifts.', 'A boat drifts.\n  [[TAKE test.mp4 | Motion]]')
      .replace('A door opens.', '[[TAKE test.mp4 | Other shot]]\nA door opens.').replaceAll('\n', '\r\n');
    const work = { ...draft, activeDraftBody: body, activeDraftVersionId: 'one', drafts: [baseDraft] };
    open('/film/example/shot/pier', work);
    const dialog = await waitFor(openShotEditor);
    fireEvent.click(dialog.getByRole('button', { name: /Frames · 2/ }));
    fireEvent.click(dialog.getByRole('button', { name: /Rejected frame/ }));
    expect(dialog.getByRole('img', { name: 'Rejected frame' })).toHaveAttribute('src', '/data/images/old.jpg');
    fireEvent.click(dialog.getByRole('button', { name: /Clips · 1/ }));
    expect(motionClip(dialog)).toHaveAttribute('src', '/data/videos/test.mp4');
    const changed = body.replace('[[TAKE pier.png | Frame]]', '[[TAKE test.mp4 | Motion | approved]]')
      .replace(' [[TAKE old.jpg | Rejected frame]]', ' [[TAKE pier.png | Frame]]')
      .replace('  [[TAKE test.mp4 | Motion]]', '  [[TAKE old.jpg | Rejected frame]]');
    saveWritersRoomDraft.mockClear();
    approve(dialog);
    await waitFor(() => expect(saveWritersRoomDraft.mock.calls).toEqual([['example', changed, { silent: true, baseDraft }]]));
    expect(editorSaveButton()).not.toBeInTheDocument();
    // Undo works after the save, and is saved too.
    fireEvent.click(await dialog.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', body, { silent: true, baseDraft }));
    await waitFor(() => expect(dialog.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument());
    approve(dialog);
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', changed, { silent: true, baseDraft }));
    closeShotEditor();
    expect(motionClip()).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Review takes for shot 2' }));
    await expectShotEditor('cabin');
    expect(shotEditor().getByLabelText('Other shot')).toBeInTheDocument();
  });

  it('lets the rehearsal rail and shot editor step shots with the arrows', async () => {
    open('/film/example/shot/pier', { ...draft, activeDraftBody: draft.activeDraftBody + '\n[[SHOT end 4s]]\nFade out.' });
    await screen.findByRole('button', { name: 'Review takes for shot 2' });
    // The rows render before the passive effect that listens for arrows. Press until one is claimed
    // (preventDefault); an unheard press does nothing, so the shot still steps exactly once.
    await waitFor(() => expect(fireEvent.keyDown(window, { key: 'ArrowRight' })).toBe(false));
    await waitFor(openShotEditor);
    await expectShotEditor('cabin');
    fireEvent.keyDown(closeButton(), { key: 'ArrowLeft' });
    await expectShotEditor('pier');
    fireEvent.keyDown(closeButton(), { key: 'ArrowRight' });
    await expectShotEditor('cabin');
    closeShotEditor();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    openShotEditor();
    await expectShotEditor('end');
  });

  it('rejects a saved take from the shot editor through the same script edit as the Takes panel', async () => {
    const work = savedWork({ contentHash: 'a'.repeat(64) });
    open('/film/example/shot/pier', work);
    const dialog = await waitFor(openShotEditor);
    fireEvent.click(motionTake(dialog));
    saveWritersRoomDraft.mockClear();
    saveWritersRoomDraft.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(dialog.getByRole('button', { name: 'Reject' }));
    expect(dialog.getByRole('button', { name: 'Reject' })).toHaveAttribute('aria-pressed', 'true');
    expect(motionTake(dialog)).toHaveTextContent('Rejected');
    const changed = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion | rejected]]');
    // A save that failed leaves the choice on screen with the button to save it.
    const save = await dialog.findByRole('button', { name: 'Save script' });
    expect(saveWritersRoomDraft).toHaveBeenCalledExactlyOnceWith('example', changed, expect.anything());
    fireEvent.click(save);
    await waitFor(() => expect(editorSaveButton()).not.toBeInTheDocument());
    expect(saveWritersRoomDraft).toHaveBeenCalledTimes(2);
  });

  it('returns "All drafts" to the library view the film was opened from', async () => {
    const row = { ...draft, kind: 'screenplay', status: 'revision', draftCount: 1, wordCount: 20 };
    listWritersRoomWorks.mockResolvedValue({ items: [row], nextCursor: null, total: 1 });
    open('/film?status=archived&sort=title', row);
    fireEvent.click(await screen.findByRole('link', { name: 'A Journey' }));
    expect(await waitFor(allDraftsLink)).toHaveAttribute('href', '/film?status=archived&sort=title');
  });

  it('puts a previewed take in the cut only when it is approved, and says what the cut uses until then', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [baseDraft] };
    open('/film/example/shot/pier', work);
    const hint = 'The cut uses the take marked In cut on each shot, not the one you are trying.';
    await openChapters();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    await waitFor(pickMotionTake);
    expect(motionClip()).toHaveAttribute('src', '/data/videos/test.mp4');
    expect(screen.getByText(hint)).toBeInTheDocument();
    approve();
    expect(defaultButton()).not.toBeInTheDocument();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    const changed = work.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion | approved]]\n[[TAKE pier.png | Frame]]');
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', changed, { silent: true, baseDraft }));
    await waitFor(savedStatus);
  });

  describe('a take change with the shot script editor open', () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const reordered = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion | approved]]\n[[TAKE pier.png | Frame]]');
    const typed = (body) => body.replace('My return.', 'My return!');

    // Script beside the stage and the takes, so each stays visible while the shot editor is open.
    beforeEach(() => {
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:local', revokeObjectURL: () => {} }));
      saveWritersRoomDraft.mockClear();
      const tree = createDockSplit('root', 'row', [
        createDockPane('split-script', ['script'], 'script'),
        createDockSplit('split-side', 'col', [
          createDockPane('split-stage', ['stage'], 'stage'),
          createDockPane('split-takes', ['inspector'], 'inspector'),
        ], [0.5, 0.5]),
      ], [0.5, 0.5]);
      localStorage.setItem('portos.dock.film-studio.v2', JSON.stringify({ tree, presetId: null }));
    });
    afterEach(() => {
      localStorage.removeItem('portos.dock.film-studio.v2');
      vi.unstubAllGlobals();
    });

    async function editPierShot() {
      open('/film/example/shot/pier', savedWork(baseDraft));
      await waitFor(editButton);
      return editShot();
    }
    const typeOne = (field) => fireEvent.change(field, { target: { value: field.value.replace('My return.', 'My return!') } });
    async function savedBody() {
      // A take change saving itself lands first; typing never does.
      await act(async () => {});
      expect(saveWritersRoomDraft.mock.calls.filter(([, body]) => body.includes('My return!'))).toEqual([]);
      finishEditing();
      await waitFor(() => expect(saveWritersRoomDraft.mock.calls.at(-1)?.[1]).toContain('My return!'));
      return saveWritersRoomDraft.mock.calls.at(-1)[1];
    }

    it('keeps an approval when the next keystroke lands in the open editor', async () => {
      const field = await editPierShot();
      pickMotionTake();
      approve();
      expect(shotText()).toBe(field);
      typeOne(field);
      expect(await savedBody()).toBe(typed(reordered));
    });

    it.each(['panel', 'dialog'])('removes a take from the %s and keeps the open script editor intact', async source => {
      const field = await editPierShot();
      if (source === 'dialog') {
        const dialog = openShotEditor();
        fireEvent.click(dialog.getByRole('button', { name: 'Compare' }));
        removeFromShot(compareSide(dialog, 'Right'));
        expect(dialog.getByRole('button', { name: 'Compare' })).toBeDisabled();
        expect(dialog.queryByRole('region', { name: /^Right/ })).not.toBeInTheDocument();
        closeShotEditor();
      } else {
        pickMotionTake();
        removeFromShot();
      }
      expect(shotText()).toBe(field);
      expect(shotTakesRegion()).not.toHaveTextContent('Motion');
      typeOne(field);
      expect(await savedBody()).toBe(typed(draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]\n', '')));
    });

    it('undoes a take removal with the shortcut outside a text field, and leaves typing to the field', async () => {
      await editPierShot();
      pickMotionTake();
      removeFromShot();
      expect(shotTakesRegion()).not.toHaveTextContent('Motion');
      const undoKey = (target) => fireEvent.keyDown(target, { key: 'z', metaKey: true });
      undoKey(shotText());
      expect(shotText().value).not.toContain('test.mp4');
      undoKey(document.body);
      await waitFor(() => expect(shotTakesRegion()).toHaveTextContent('Motion'));
      expect(saveScriptButton()).not.toBeInTheDocument();
    });

    it('undoes nothing once the script was typed on after an approval', async () => {
      const field = await editPierShot();
      pickMotionTake();
      approve();
      await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalled());
      typeOne(field);
      fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
      expect(await savedBody()).toBe(typed(reordered));
    });

    it('puts a double-clicked take in the cut as an approval, and shows the earlier take again after Undo', async () => {
      await editPierShot();
      fireEvent.click(motionTake());
      fireEvent.doubleClick(motionTake());
      await waitFor(() => expect(saveWritersRoomDraft.mock.calls.at(-1)?.[1]).toBe(reordered));
      expect(motionClip()).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: 'z', metaKey: true });
      await waitFor(() => expect(saveWritersRoomDraft.mock.calls.at(-1)[1]).toBe(draft.activeDraftBody));
      expect(motionClip()).not.toBeInTheDocument();
    });

    it('keeps "Keep this take" when the next keystroke lands in the open editor', async () => {
      const field = await editPierShot();
      tryClip(new File(['x'], 'rehearsal.mp4', { type: 'video/mp4' }));
      uploadGalleryVideo.mockResolvedValueOnce({ id: 'upload-1234ab56', filename: 'upload-1234ab56.mp4' });
      fireEvent.click(keepTakeButton());
      // The button hides while the upload runs; the kept take shows its gallery file once the script lists it.
      await waitFor(() => expect(screen.getByLabelText('rehearsal.mp4')).toHaveAttribute('src', '/data/videos/upload-1234ab56.mp4'));
      expect(shotText()).toBe(field);
      typeOne(field);
      const kept = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE upload-1234ab56.mp4 | rehearsal.mp4]]');
      expect(await savedBody()).toBe(typed(kept));
    });

    it('keeps an approval from the shot editor when the next keystroke lands in the open editor', async () => {
      const field = await editPierShot();
      const dialog = openShotEditor();
      fireEvent.click(dialog.getByRole('button', { name: /Clips · 1/ }));
      expect(dialog.getByRole('button', { name: 'Back to cut take' })).toBeEnabled();
      approve(dialog);
      closeShotEditor();
      expect(shotText()).toBe(field);
      typeOne(field);
      expect(await savedBody()).toBe(typed(reordered));
    });

    it('saves text typed before the take change with it, and typing alone not, in the same open editor', async () => {
      const field = await editPierShot();
      typeOne(field);
      await settleFilm();
      expect(shotText()).toBe(field);
      expect(saveWritersRoomDraft).not.toHaveBeenCalled();
      expect(saveScriptButton()).toBeEnabled();
      pickMotionTake();
      approve();
      await waitFor(() => expect(saveWritersRoomDraft.mock.calls.map(([, body]) => body)).toEqual([typed(reordered)]));
      await settleFilm();
      expect(shotText()).toBe(field);
      expect(field.value).toContain('My return!');
      expect(saveScriptButton()).not.toBeInTheDocument();
    });
  });

  describe('renders in flight when the version changes (#24684)', () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const drafts = [{ ...baseDraft, label: 'Original' }, { id: 'two', label: 'Unrelated' }, { id: 'three', label: 'Made from one', createdFromVersionId: 'one' }];
    const work = { ...draft, activeDraftVersionId: 'one', drafts };

    beforeEach(() => {
      getWritersRoomWork.mockResolvedValue(work);
      listFilmStills.mockResolvedValueOnce({ jobs: [
        { jobId: 'a', shotId: 'pier', draftId: 'one', status: 'running' },
        { jobId: 'b', shotId: 'cabin', draftId: 'one', status: 'queued' },
      ] });
    });

    it('asks before switching to a version the renders cannot reach, and cancelling keeps the version', async () => {
      open('/film/example');
      await waitFor(activeVersion);
      await waitFor(() => expect(listFilmStills).toHaveBeenCalled());
      await act(async () => {});
      switchVersion('Unrelated');
      const confirm = await screen.findByRole('alertdialog', { name: 'Switch version with renders in flight' });
      expect(confirm).toHaveTextContent('2 renders in flight');
      fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(activeVersion()).toHaveTextContent('Original');
      expect(setWritersRoomActiveDraft).not.toHaveBeenCalled();
    });

    it('switches without asking to a version made from the one the renders were requested on', async () => {
      open('/film/example');
      await waitFor(activeVersion);
      await act(async () => {});
      setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'three' });
      switchVersion('Made from one');
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(setWritersRoomActiveDraft).toHaveBeenCalledWith('example', 'three', { silent: true, slotsFor: 'three' }));
    });
  });

  it('keeps a local audition in the gallery as a TAKE note and carries auditions and narration through New version but not a version switch', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, status: 'drafting', activeDraftVersionId: 'one', drafts: [{ ...baseDraft, label: 'First' }, { id: 'two', label: 'Second' }] };
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:local', revokeObjectURL: () => {} }));
    open('/film/example/shot/pier', work);
    const clip = new File(['x'], 'rehearsal.mp4', { type: 'video/mp4' });
    await waitFor(() => tryClip(clip));
    fireEvent.change(screen.getByLabelText('Try narration'), { target: { files: [new File(['a'], 'voice.webm', { type: 'audio/webm' })] } });
    uploadGalleryVideo.mockResolvedValueOnce({ id: 'upload-1234ab56', filename: 'upload-1234ab56.mp4' });
    fireEvent.click(keepTakeButton());
    expect(uploadGalleryVideo).toHaveBeenCalledWith(clip, 'rehearsal.mp4', { silent: true });
    await waitFor(() => expect(screen.getByLabelText('rehearsal.mp4')).toHaveAttribute('src', '/data/videos/upload-1234ab56.mp4'));
    expect(keepTakeButton()).not.toBeInTheDocument();
    const kept = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE upload-1234ab56.mp4 | rehearsal.mp4]]');
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', kept, { silent: true, baseDraft }));
    await waitFor(savedStatus);
    await waitFor(() => tryClip(new File(['y'], 'later.mp4', { type: 'video/mp4' })));
    snapshotWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'three', drafts: [{ ...baseDraft, label: 'First' }, { id: 'three', label: 'Draft 3' }] });
    fireEvent.click(newVersionButton());
    await waitFor(() => expect(activeVersion()).toHaveTextContent('Draft 3'));
    expect(shotTakes().getByRole('button', { name: /later\.mp4/ })).toBeInTheDocument();
    expect(removeNarrationButton()).toBeInTheDocument();
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'one' });
    switchVersion('First');
    await waitFor(() => expect(removeNarrationButton()).not.toBeInTheDocument());
    expect(shotTakes().queryByRole('button', { name: /later\.mp4/ })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('features one screenplay and searches the paged library', async () => {
    const row = { ...draft, kind: 'screenplay', status: 'revision', draftCount: 1, wordCount: 20 };
    listWritersRoomWorks.mockResolvedValue({ items: [row], nextCursor: null, total: 1 });
    open('/film', row);
    expect(await screen.findByText('1 shot with picture · 0 stills approved · 0 clips approved')).toBeInTheDocument();
    expect(listWritersRoomWorks).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'screenplay', sort: 'recent' }), expect.anything());
    fireEvent.change(screen.getByLabelText('Project type'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'title' } });
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], total: 0, nextCursor: null });
    fireEvent.change(screen.getByLabelText('Search projects'), { target: { value: 'Dawn' } });
    await screen.findByText('No matching projects');
    expect(listWritersRoomWorks).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Dawn', sort: 'title' }), expect.anything());
  });

  it('retimes a shot without rewriting take notes, line endings or neighbouring shots', async () => {
    const original = draft.activeDraftBody.replaceAll('\n', '\r\n');
    open('/film/example/script/pier', { ...draft, activeDraftBody: original });
    await settleFilm();
    await waitFor(editButton);
    editShot();
    fireEvent.change(durationField(), { target: { value: '8.5' } });
    fireEvent.change(screen.getByLabelText('Camera direction'), { target: { value: 'Handheld' } });
    const text = shotText();
    fireEvent.change(text, { target: { value: text.value.replace('drifts', 'docks') } });
    editFullText();
    expect(fullScreenplay().value).toBe(original.replace('4s | Long lens.', '8.5s | Handheld').replace('drifts', 'docks'));
  });

  it('opens the shot editor for a click made the moment the page shows', async () => {
    const observer = new MutationObserver(() => {
      const button = screen.queryByRole('button', { name: 'Edit shot', exact: true });
      if (!button) return;
      observer.disconnect();
      button.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    open('/film/example/shot/pier', savedWork());
    expect(await waitFor(durationField)).toBeInTheDocument();
  });

  it('turns a provisional shot into a uniquely named stable shot when retiming it from the rail', async () => {
    const original = 'EXT. SEA\nA boat drifts.\n\nINT. CABIN\n[[SHOT shot-1 5s]]\nA door opens.';
    open('/film/example/shot/auto-1', { ...draft, activeDraftBody: original });
    await settleFilm();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot', exact: true }));
    fireEvent.change(await waitFor(durationField), { target: { value: '0' } });
    expect(doneButton()).not.toBeDisabled();
    fireEvent.change(durationField(), { target: { value: '5.125' } });
    fireEvent.change(screen.getByLabelText('Camera direction'), { target: { value: 'Pan left' } });
    expect(shotText('shot-1-2')).toHaveValue('A boat drifts.');
    editFullText();
    expect(fullScreenplay()).toHaveValue(original.replace('A boat', '[[SHOT shot-1-2 5.125s | Pan left]]\nA boat'));
    fireEvent.click(rehearseButton());
    expect(shotList().getByRole('button', { name: /shot-1-2/ })).toHaveAttribute('aria-current', 'true');
  });

  it('filters takes and resumes the last reviewed shot from a saved version', async () => {
    const work = { ...draft, kind: 'screenplay', activeDraftVersionId: 'resume-v1', drafts: [{ id: 'resume-v1', label: 'First' }] };
    listWritersRoomWorks.mockResolvedValueOnce({ items: [work], nextCursor: null, total: 1 });
    open('/film/example/shot/cabin', work);
    fireEvent.change(await screen.findByLabelText('Filter shots'), { target: { value: 'none' } });
    expect(shotEntry('cabin')).toBeInTheDocument();
    expect(shotEntry('pier')).toBeNull();
    fireEvent.click(allDraftsLink());
    expect(await screen.findByRole('link', { name: 'Resume shot cabin' })).toHaveAttribute('href', '/film/example/shot/cabin');
  });

  it('approves a saved take in the script, shows per-shot status and keeps filter counts equal to chips', async () => {
    const work = { ...draft, kind: 'screenplay', activeDraftVersionId: 'review-v1', drafts: [{ id: 'review-v1', label: 'First' }] };
    open('/film/example/shot/pier', work);
    const list = await waitFor(shotList);
    const filter = screen.getByLabelText('Filter shots');
    expect(list.getByRole('button', { name: /pier.*Clip/ })).toBeInTheDocument();
    expect(list.getByRole('button', { name: /cabin.*No picture/ })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip (1)' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip approved (0)' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(within(filter).getByRole('option', { name: 'Still approved (1)' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip (0)' })).toBeInTheDocument();
    expect(list.getByRole('button', { name: /pier.*Still approved/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(filter, { target: { value: 'still-approved' } });
    expect(list.getAllByRole('button', { name: /Still approved/ })).toHaveLength(1);
    expect(shotEntry('cabin')).not.toBeInTheDocument();
    await act(async () => {});
  });

  it('changes project metadata without losing the screenplay and switches to another saved version', async () => {
    const work = { ...draft, status: 'drafting', activeDraftVersionId: 'v2', drafts: [{ id: 'v1', label: 'First' }, { id: 'v2', label: 'Second' }] };
    updateWritersRoomWork.mockResolvedValueOnce({ id: work.id, title: 'New title' }).mockResolvedValueOnce({ id: work.id, status: 'revision' });
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, title: 'New title', status: 'revision', activeDraftVersionId: 'v1', activeDraftBody: 'EXT. SEA\nThe first draft.' });
    open('/film/example/script', work);
    await openProjectMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Rename A Journey' }));
    fireEvent.change(screen.getByLabelText('Film title'), { target: { value: 'New title' } });
    fireEvent.click(screen.getByText('Rename'));
    await screen.findByRole('button', { name: 'Rename New title' });
    fireEvent.change(screen.getByLabelText('Project status'), { target: { value: 'revision' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenLastCalledWith('example', { status: 'revision' }, { silent: true }));
    expect(boatLine(screenplay())).toBeInTheDocument();
    switchVersion('First');
    await waitFor(() => expect(screenplay().getByText('The first draft.')).toBeInTheDocument());
    expect(activeVersion()).toHaveTextContent('First');
  });

  it('closes the Project menu with Close, a press outside and a version change, but not over a dialog or a typed name', async () => {
    const work = { ...draft, activeDraftVersionId: 'v2', drafts: [{ id: 'v1', label: 'First' }, { id: 'v2', label: 'Second' }] };
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'v1' });
    open('/film/example/script', work);
    await openProjectMenu();
    const menu = projectSummary().parentElement;
    // The page hears of an opened <details> from its toggle event, which comes a task later.
    const reopen = async () => {
      if (!menu.open) await openProjectMenu();
      await act(() => new Promise((resolve) => { setTimeout(resolve); }));
    };
    const pressOutside = () => fireEvent.pointerDown(document.body);

    await reopen();
    fireEvent.click(screen.getByRole('button', { name: 'Close Project menu' }));
    expect(menu.open).toBe(false);
    expect(projectSummary()).toHaveFocus();

    await reopen();
    fireEvent.pointerDown(screen.getByLabelText('Project status'));
    expect(menu.open).toBe(true);
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('aria-modal', 'true');
    pressOutside();
    expect(menu.open).toBe(true);
    dialog.remove();
    pressOutside();
    expect(menu.open).toBe(false);

    await reopen();
    fireEvent.click(screen.getByRole('button', { name: 'Rename A Journey' }));
    fireEvent.change(screen.getByLabelText('Film title'), { target: { value: 'Half typed' } });
    pressOutside();
    expect(menu.open).toBe(true);
    // Escape still closes it, and the name is there when it opens again.
    fireEvent.keyDown(screen.getByLabelText('Film title'), { key: 'Escape' });
    expect(menu.open).toBe(false);
    await reopen();
    expect(screen.getByLabelText('Film title')).toHaveValue('Half typed');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    switchVersion('First');
    expect(menu.open).toBe(false);
    await waitFor(() => expect(activeVersion()).toHaveTextContent('First'));
  });

  it('takes back a Timeline edit from the Timeline toolbar and marks the page as one with a picture to judge', async () => {
    await openFilm(draft, '/film/example/shot/pier');
    expect(document.querySelector('[data-port-media-review]')).toContainElement(screen.getByRole('region', { name: 'Timeline' }));
    const undo = () => timeline().getByRole('button', { name: /^Undo/ });
    const redo = () => timeline().getByRole('button', { name: /^Redo/ });
    expect(undo()).toBeDisabled();
    expect(redo()).toBeDisabled();
    fireEvent.click(timeline().getByRole('button', { name: 'Move later' }));
    await waitFor(() => expect(undo()).toBeEnabled());
    fireEvent.click(undo());
    await waitFor(() => expect(redo()).toBeEnabled());
    expect(undo()).toBeDisabled();
  });

  it('saves the picture style from Film Look apart from the grade', async () => {
    const style = { presetId: 'noir', prompt: 'high contrast noir', negativePrompt: '' };
    listImageStylePresets.mockResolvedValue([{ id: 'noir', label: 'Noir', category: 'Mood', ...style }]);
    updateWritersRoomWork.mockResolvedValueOnce({ id: 'example', imageStyle: style, updatedAt: '2026-12-02T00:00:00.000Z' });
    open('/film/example/script', savedWork({ id: 'v1' }, { status: 'drafting' }));
    expect(boatLine(await waitFor(screenplay))).toBeVisible();
    openPanel('look');
    const picture = within(screen.getByRole('region', { name: 'Picture style' }));
    // The options load after the select shows; a value with no option is ignored.
    await picture.findByRole('option', { name: 'Noir' });
    fireEvent.change(picture.getByRole('combobox', { name: 'Preset' }), { target: { value: 'noir' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('example', { imageStyle: style }, { silent: true }));
  });

  it('deletes an archived film from the Project popover only', async () => {
    open('/film/example/script', savedWork({ id: 'v1' }, { status: 'drafting' }));
    await openProjectMenu();
    expect(screen.queryByRole('button', { name: 'Delete film' })).toBeNull();
    cleanup();

    deleteWritersRoomWork.mockResolvedValueOnce({ ok: true });
    open('/film/example/script', savedWork({ id: 'v1' }, { status: 'archived' }));
    await openProjectMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Delete film' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete film A Journey' }));
    await waitFor(() => expect(deleteWritersRoomWork).toHaveBeenCalledWith('example', { silent: true }));
  });

  it('imports a Film bundle and offers an export with a reference mismatch notice', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], nextCursor: null, total: 0 });
    importFilmBundle.mockResolvedValueOnce({ work: { id: 'example' } });
    getWritersRoomWork.mockResolvedValueOnce({ ...draft, filmBundle: { catalogReport: [{ referenceMismatch: true }],
      voiceBindings: [{ characterId: 'character-1', voiceId: 'kokoro:af_heart' }], sourceBibles: { characters: [{ id: 'character-1', name: 'Fictional captain' }] }, sourceVideoHistory: [{ id: 'fictional-video' }] } });
    open('/film');
    const file = new File(['fictional'], 'film.zip', { type: 'application/zip' });
    fireEvent.click(screen.getByRole('button', { name: 'More Film actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import Film bundle' }));
    fireEvent.change(screen.getByLabelText('Choose bundle file'), { target: { files: [file] } });
    await waitFor(() => expect(boatLine()).toBeInTheDocument());
    await settleFilm();
    expect(importFilmBundle).toHaveBeenCalledWith(file, { silent: true });
    expect(screen.getByText(/reference media is retained/i)).toBeInTheDocument();
    expect(screen.getByText(/voice bindings have not been verified/i)).toBeInTheDocument();
    expect(screen.getByText(/Fictional captain: kokoro:af_heart/)).toHaveTextContent('Voice models and recordings are not included');
    expect(screen.getByText(/Collection videos have new local playback entries/)).toBeInTheDocument();
    expect(screen.getByText(/voice assets are not included/i)).not.toBeVisible();
    fireEvent.click(exportBundleSummary());
    expect(screen.getByRole('link', { name: 'Download bundle (preview)' })).toHaveAttribute('href', '/api/writers-room/works/example/film-bundle-stream');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Leave out filming locations' }));
    expect(screen.getByRole('link', { name: 'Download bundle (preview)' })).toHaveAttribute('href', '/api/writers-room/works/example/film-bundle-stream?locations=omit');
  });

  it('shares work cuts between Chapters and the Shots checklist across socket refreshes and draft switches', async () => {
    listFilmCuts.mockClear();
    const revision = { id: 'one', label: 'First', contentHash: 'current' };
    const second = { ...revision, id: 'two', label: 'Second' };
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [revision, second] };
    const cut = { projectId: 'harbor', name: 'Harbor', draftId: 'one', contentHash: 'old', createdAt: '2026-01-02T00:00:00.000Z' };
    listFilmCuts.mockResolvedValueOnce([cut]);
    await openChapters(work);
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
    expect(cutLink('Harbor')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /to do$/ }));
    const checklist = screen.getByRole('region', { name: 'Before a full cut' });
    expect(within(checklist).getByText(/The saved cut is older/)).toBeInTheDocument();
    expect(listFilmCuts).toHaveBeenCalledTimes(1);

    await pushSocket('writers-room:film-cuts', { workId: 'other' });
    expect(listFilmCuts).toHaveBeenCalledTimes(1);
    listFilmCuts.mockResolvedValueOnce([{ ...cut, name: 'Updated harbor', contentHash: 'current', lastRender: { historyId: 'mp4', filename: 'harbor.mp4', at: cut.createdAt } }]);
    await pushSocket('writers-room:film-cuts', { workId: work.id });
    await screen.findByRole('link', { name: 'Open separate timeline for Updated harbor' });
    const cutItem = within(checklist).getByText('The finished MP4 is current').closest('li');
    expect(within(cutItem).getByLabelText('done')).toBeInTheDocument();
    expect(listFilmCuts).toHaveBeenCalledTimes(2);

    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: second.id });
    switchVersion('Second');
    await waitFor(() => expect(activeVersion()).toHaveTextContent('Second'));
    fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
    expect(cutLink('Updated harbor')).toBeInTheDocument();
    expect(listFilmCuts).toHaveBeenCalledTimes(2);
  });

  it('shows current render, kept master and earlier cut dates in the configured timezone', async () => {
    getSettings.mockResolvedValue({ filmLookPresets: [], timezone: 'America/Los_Angeles' });
    const source = { draftId: 'one', contentHash: 'current' };
    listFilmCuts.mockResolvedValueOnce([
      { ...source, projectId: 'current', name: 'Harbor', lastRender: { historyId: 'current', filename: 'current.mp4', at: '2026-07-01T06:30:00Z' },
        keptMasters: [{ id: 'kept', at: '2026-01-01T07:30:00Z' }] },
      { ...source, contentHash: 'earlier', projectId: 'earlier', name: 'Earlier', lastRender: { historyId: 'earlier', at: '2026-03-08T10:00:00Z' } },
    ]);
    const utc = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
    const local = value => utc.format(new Date(value));
    try {
      await openFilm(savedWork({ contentHash: 'current' }));
      fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
      const panel = screen.getByRole('region', { name: 'Render & export' });
      expect(await within(panel).findByText(`Current cut · ${local('2026-06-30T23:30:00Z')}`)).toBeVisible();
      expect(within(panel).getByRole('link', { name: `Harbor · ${local('2025-12-31T23:30:00Z')}` })).not.toBeVisible();
      fireEvent.click(within(panel).getByText('Advanced · Existing kept renders (1)', { selector: 'summary' }));
      expect(within(panel).getByRole('link', { name: `Harbor · ${local('2025-12-31T23:30:00Z')}` })).toBeVisible();
      fireEvent.click(within(panel).getByRole('button', { name: 'Other cuts (1)' }));
      expect(within(panel).getByText(local('2026-03-08T03:00:00Z'))).toBeVisible();
    } finally {
      getSettings.mockResolvedValue({ filmLookPresets: [] });
    }
  });

  it('opens the cut controls from the header and starts the first MP4 render without creating another timeline', async () => {
    listFilmCuts.mockResolvedValueOnce([{
      projectId: 'harbor', name: 'Harbor', draftId: 'one', contentHash: 'current', createdAt: '2026-01-02T00:00:00.000Z',
    }]);
    renderTimelineProject.mockRejectedValueOnce(new Error('No video source'));
    open('/film/example/script', savedWork({ contentHash: 'current' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Render & export' }));
    const panel = screen.getByRole('region', { name: 'Render & export' });
    expect(projectSummary().parentElement.open).toBe(false);
    expect(screen.getByText('Chapters', { selector: 'summary' }).parentElement.open).toBe(false);
    await waitFor(() => expect(panel).toHaveFocus());
    expect(screen.queryByRole('link', { name: /Download MP4/ })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Render Harbor' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No video source');
    expect(renderTimelineProject).toHaveBeenCalledWith('harbor', {}, { silent: true });
    expect(createFilmChapterCut).not.toHaveBeenCalled();
  });

  it('waits for the cut list and retries failed reads before offering to render', async () => {
    const pending = Promise.withResolvers();
    listFilmCuts.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([]);
    await openFilm(savedWork({ contentHash: 'current' }));
    fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
    expect(screen.getByText('Checking saved cuts…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Render MP4' })).toBeNull();
    await act(async () => pending.reject(new Error('Offline')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check saved cuts');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Render MP4' })).toBeEnabled();
    expect(createFilmChapterCut).not.toHaveBeenCalled();
  });

  it('renders the saved film in one step when only previous cuts and a matching chapter exist', async () => {
    const source = { draftId: 'one', contentHash: 'current', soundtrackRevision: 's1', finishingRevision: 'f1' };
    const createdAt = '2026-01-02T00:00:00.000Z';
    listFilmCuts.mockResolvedValueOnce([
      { ...source, projectId: 'part', chapterId: 'intro', name: 'Introduction', createdAt },
      { ...source, projectId: 'old', contentHash: 'before', finishingRevision: 'f0', name: 'Original', createdAt },
    ]);
    renderFilm.mockRejectedValueOnce(new Error('No encoder'));
    await openFilm(savedWork({ id: 'one', contentHash: 'current', soundtrack: { revision: 's1', tracks: [] }, finishing: { revision: 'f1' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
    expect(await screen.findByText(/Changes since the last full cut/)).toHaveTextContent('script or take list, finishing settings');
    expect(createFilmChapterCut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Render MP4' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No encoder');
    expect(renderFilm).toHaveBeenCalledWith('example', { target: 'film', ...source }, { silent: true });
    expect(renderTimelineProject).not.toHaveBeenCalled();
    expect(createFilmChapterCut).not.toHaveBeenCalled();
    expect(updateFilmCut).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Render MP4' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Other cuts (2)' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('watches an export inside Film and removes the player when the menu closes', async () => {
    MockEventSource.reset();
    vi.stubGlobal('EventSource', MockEventSource);
    const source = { managed: true, draftId: 'one', contentHash: 'current', soundtrackRevision: null, finishingRevision: null };
    const project = { id: 'managed', name: 'Example film', source };
    renderFilm.mockResolvedValueOnce({ project, jobId: 'movie' });
    try {
      await openFilm(savedWork({ contentHash: 'current' }));
      fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Render MP4' }));
      expect(await screen.findByRole('button', { name: 'Cancel render' })).toBeEnabled();
      expect(lastEventSource().url).toBe('/api/video-timeline/movie/events');
      act(() => lastEventSource().emit({ type: 'progress', progress: 0.4 }));
      expect(screen.getByRole('progressbar', { name: 'Rendering MP4' })).toHaveValue(0.4);
      const lastRender = { historyId: 'movie', filename: 'example.mp4' };
      listFilmCuts.mockResolvedValueOnce([{ ...source, projectId: project.id, name: project.name, lastRender }]);
      act(() => lastEventSource().emit({ type: 'complete', result: { id: 'movie', filename: lastRender.filename } }));
      expect(await screen.findByLabelText('Watch MP4')).toHaveAttribute('src', '/data/videos/example.mp4');
      expect(screen.getByRole('button', { name: 'Check or rebuild MP4' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
      expect(screen.queryByLabelText('Watch MP4')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('adds a chapter at a scene boundary and only prepares a cut from a saved revision', async () => {
    const active = savedWork({ id: 'wr-draft-1', contentHash: 'hash-before' });
    saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => ({
      ...active, activeDraftBody: body, drafts: [{ id: 'wr-draft-1', contentHash: 'hash-after' }],
    }));
    createFilmChapterCut.mockResolvedValueOnce({
      id: 'timeline-1', name: 'Journey · Inside', createdAt: '2026-01-02T00:00:00.000Z',
      source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-after', chapterId: 'inside' },
    });
    await openChapters(active);
    addChapter('Inside', '2');
    expect(fullCutButton()).toBeDisabled();
    saveScript();
    await waitFor(() => expect(fullCutButton()).toBeEnabled());
    expect(saveWritersRoomDraft.mock.calls.at(-1)[1]).toContain('[[CHAPTER inside | Inside]]\n\nINT. CABIN');
    const inside = chapterRow('Inside');
    fireEvent.click(within(inside).getByRole('button', { name: 'Prepare cut' }));
    expect(await screen.findByRole('link', { name: 'Open separate timeline for Journey · Inside' })).toHaveAttribute('href', '/media/timeline/timeline-1');
    expect(staleBadges()).toHaveLength(0);
    expect(createFilmChapterCut).toHaveBeenCalledWith('example', {
      target: 'chapter', chapterId: 'inside', draftId: 'wr-draft-1', contentHash: 'hash-after', soundtrackRevision: null, finishingRevision: null,
    }, { silent: true });
  });

  it('sends the soundtrack and finishing revisions with a cut and flags cuts that predate a soundtrack or finishing change', async () => {
    const base = { chapterId: null, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', draftId: 'wr-draft-1', contentHash: 'hash-now' };
    listFilmCuts.mockResolvedValueOnce([
      { ...base, projectId: 'fresh', name: 'Fresh cut', soundtrackRevision: 's1', finishingRevision: 'f1' },
      { ...base, projectId: 'soundtrack', name: 'Soundtrack cut', soundtrackRevision: 's0', finishingRevision: 'f1' },
      { ...base, projectId: 'finishing', name: 'Finishing cut', soundtrackRevision: 's1', finishingRevision: 'f0' },
      { ...base, projectId: 'legacy', name: 'Legacy cut' },
    ]);
    createFilmChapterCut.mockResolvedValueOnce({
      id: 'timeline-2', name: 'Journey · Full film', createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z',
      source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-now', chapterId: null, soundtrackRevision: 's1', finishingRevision: 'f1' },
    });
    await openChapters(savedWork({ id: 'wr-draft-1', contentHash: 'hash-now', soundtrack: { revision: 's1', tracks: [] }, finishing: { revision: 'f1' } }));
    expect(await waitFor(() => cutLink('Fresh cut'))).toBeInTheDocument();
    expect(staleBadges()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (3)' }));
    const stale = staleBadges().map(badge => badge.closest('li'));
    expect(stale.map(row => row.textContent)).toEqual([expect.stringMatching(/Soundtrack cut/), expect.stringMatching(/Finishing cut/)]);
    expect(stale[0]).toHaveTextContent('Earlier edit · soundtrack');
    expect(stale[1]).toHaveTextContent('Earlier edit · finishing settings');
    fireEvent.click(fullCutButton());
    await waitFor(() => expect(createFilmChapterCut).toHaveBeenCalledWith('example', {
      target: 'film', draftId: 'wr-draft-1', contentHash: 'hash-now', soundtrackRevision: 's1', finishingRevision: 'f1',
    }, { silent: true }));
    expect(await screen.findByRole('link', { name: 'Open separate timeline for Journey · Full film' })).toBeInTheDocument();
    // The new cut takes the main slot and the existing timelines remain accessible.
    expect(cutLink('Fresh cut')).toBeInTheDocument();
    expect(staleBadges()).toHaveLength(2);
  });

  it('offers to hold the last frame on the shots a cut names, then prepares the cut again from the saved finishing', async () => {
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { shots }) => ({ revision: 'f2', shots }));
    const refusal = Object.assign(new Error("Shot a's clip is 2 s short (starts at 0 s, take is 4 s, shot is 6 s). Tick Hold last frame, move Start clip at earlier, shorten the shot or choose a longer take. 1 more shot has the same problem."),
      { context: { shortShotIds: ['a', 'b'] } });
    createFilmChapterCut.mockRejectedValueOnce(refusal).mockResolvedValueOnce({
      id: 'timeline-3', name: 'Journey · Full film', createdAt: '2026-01-03T00:00:00.000Z',
      source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-1', chapterId: null, finishingRevision: 'f2' },
    });
    await openChapters(savedWork({ id: 'wr-draft-1', contentHash: 'hash-1', finishing: { revision: 'f1' } }));
    fireEvent.click(fullCutButton());
    await waitFor(() => expect(errorAlert()).toHaveTextContent("Shot a's clip is 2 s short"));
    fireEvent.click(screen.getByRole('button', { name: 'Hold the last frame on these 2 shots' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'wr-draft-1',
      expect.objectContaining({ shots: { a: { holdLastFrame: true }, b: { holdLastFrame: true } }, baseRevision: 'f1' }), { silent: true }));
    // The retry carries the finishing revision the hold produced, so the cut is not refused as stale.
    await waitFor(() => expect(createFilmChapterCut).toHaveBeenLastCalledWith('example', expect.objectContaining({ target: 'film', finishingRevision: 'f2' }), { silent: true }));
    expect(await screen.findByRole('link', { name: 'Open separate timeline for Journey · Full film' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hold the last frame/ })).not.toBeInTheDocument();
  });

  it('names a take whose file is missing in the Shots list, the checklist, on the Stage and in the render error, and is clean once the file is back (#28729)', async () => {
    const body = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n', '');
    const work = { ...savedWork({ contentHash: 'hash-1' }), activeDraftBody: body, missingFiles: [{ kind: 'video', filename: 'test.mp4' }] };
    await openFilm(work, '/film/example/shot/pier');
    expect(shotEntry('pier')).toHaveTextContent('Missing');
    expect(shotEntry('pier')).not.toHaveTextContent('Clip');
    fireEvent.click(screen.getByRole('button', { name: /to do$/ }));
    const files = within(screen.getByRole('region', { name: 'Before a full cut' })).getByText('Every file is here').closest('li');
    expect(files).toHaveTextContent('Shot 1The clip "Motion" is missing');

    // Nothing is said on the Stage until the picture fails to open.
    expect(screen.queryByText(/The file of take/)).not.toBeInTheDocument();
    fireEvent.error(screen.getByLabelText('Motion', { selector: 'video' }));
    expect(errorAlert()).toHaveTextContent('The file of take "Motion" is missing.');
    openPanel('look');
    fireEvent.click(within(errorAlert()).getByRole('button', { name: 'Choose another take' }));
    expect(screen.getByRole('tab', { name: /Takes & Prompt/ })).toHaveAttribute('aria-selected', 'true');

    renderFilm.mockRejectedValueOnce(Object.assign(new Error('Shot 1 (pier): the clip "Motion" is missing. Choose another take or bring the file back.'),
      { context: { missingShotIds: ['pier', 'left-the-script'] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
    fireEvent.click(screen.getByRole('button', { name: 'Render MP4' }));
    const named = await screen.findByRole('group', { name: 'Shots with a missing file' });
    expect(screen.getByText(/^Shot 1 \(pier\): the clip "Motion" is missing/)).toBeInTheDocument();
    expect(within(named).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(named).getByRole('button', { name: 'Go to shot 1' }));
    expect(screen.queryByRole('region', { name: 'Render & export' })).not.toBeInTheDocument();
    expect(shotEntry('pier')).toHaveAttribute('aria-current', 'true');

    cleanup();
    await openFilm({ ...work, missingFiles: [] }, '/film/example/shot/pier');
    expect(shotEntry('pier')).toHaveTextContent('Clip');
    fireEvent.click(screen.getByRole('button', { name: /to do$/ }));
    expect(within(screen.getByText('Every file is here').closest('li')).getByLabelText('done')).toBeInTheDocument();
  });

  it('updates a stale cut in place with its list timestamp, clears the chip and warns about overlays past the end', async () => {
    const row = { projectId: 'old', name: 'Old cut', chapterId: null, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
      draftId: 'wr-draft-1', contentHash: 'hash-before', soundtrackRevision: 's1', finishingRevision: 'f1', lastRender: { historyId: 'h1', at: '2026-01-03T00:00:00.000Z' } };
    listFilmCuts.mockResolvedValueOnce([row, { ...row, projectId: 'fresh', name: 'Fresh cut', contentHash: 'hash-now' }]);
    updateFilmCut.mockResolvedValueOnce({
      overlaysPastEnd: [{ assetFile: 'logo.png' }, { assetFile: 'title.png' }],
      detached: [{ lane: 'overlay', assetFile: 'title.png', reason: 'picture-gone' }, { lane: 'audio', assetFile: 'door.wav', label: 'Door', reason: 'removed' }],
      project: { id: 'old', name: 'Old cut', createdAt: row.createdAt, updatedAt: '2026-01-04T00:00:00.000Z',
        source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-now', chapterId: null, soundtrackRevision: 's1', finishingRevision: 'f1' } },
    });
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => 'toast');
    await openChapters(savedWork({ id: 'wr-draft-1', contentHash: 'hash-now', soundtrack: { revision: 's1', tracks: [] }, finishing: { revision: 'f1' } }));
    expect(await waitFor(() => cutLink('Fresh cut'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update Fresh cut' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update Old cut' }));
    await waitFor(() => expect(updateFilmCut).toHaveBeenCalledWith('example', 'old', {
      draftId: 'wr-draft-1', contentHash: 'hash-now', soundtrackRevision: 's1', finishingRevision: 'f1', expectedUpdatedAt: row.updatedAt,
    }, { silent: true }));
    await waitFor(() => expect(staleBadges()).toHaveLength(0));
    expect(toastInfo).toHaveBeenCalledWith("2 overlays now run past the end. No longer attached to a shot, now pinned to program time: title.png. Attached, but no longer in the film's sound: Door", { duration: 15_000 });
    // The updated cut's render is from before the update; the other cut's render is not marked.
    expect(screen.getByRole('link', { name: 'Open older render of Old cut' })).toHaveTextContent('Open older render');
    expect(screen.getByRole('link', { name: 'Open render of Fresh cut' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Render Fresh cut' })).not.toBeInTheDocument();
    renderTimelineProject.mockRejectedValueOnce(new Error('ffmpeg is missing'));
    fireEvent.click(screen.getByRole('button', { name: 'Render Old cut' }));
    await waitFor(() => expect(errorAlert()).toHaveTextContent('ffmpeg is missing'));
    expect(renderTimelineProject).toHaveBeenCalledWith('old', {}, { silent: true });
    expect(screen.getAllByRole('link', { name: /^Open separate timeline for (Old|Fresh) cut$/ })).toHaveLength(2);
    toastInfo.mockRestore();
  });

  it('disables Prepare cut and Export timeline while a finishing save is in flight', async () => {
    saveWritersRoomFinishing.mockReturnValue(new Promise(() => {}));
    await openFilm(savedWork({ contentHash: 'hash-1' }));
    openPanel('look');
    fireEvent.click(kodakTile());
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalled());
    await openChapters();
    expect(fullCutButton()).toBeDisabled();
    for (const button of exportButtons()) expect(button).toBeDisabled();
  });

  it('exports the timeline for a chapter and the full film from a saved revision, disabled like Prepare cut', async () => {
    const active = savedWork({ id: 'wr-draft-1', contentHash: 'hash-1' });
    const zip = new Blob(['zip']);
    exportFilmOtio.mockResolvedValue(zip);
    await openChapters(active);
    addChapter('Inside', '2');
    // Unsaved script edits disable the export exactly as they disable Prepare cut.
    expect(exportButtons()[0]).toBeDisabled();
    saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => ({ ...active, activeDraftBody: body, drafts: [{ id: 'wr-draft-1', contentHash: 'hash-2' }] }));
    saveScript();
    await waitFor(() => expect(exportButtons()[0]).toBeEnabled());
    expect(screen.getByText(/looks, fades and effects are not included/i)).toBeInTheDocument();
    fireEvent.click(exportButtons()[0]);
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(zip, expect.stringMatching(/Full film timeline\.zip$/), 'application/zip'));
    expect(exportFilmOtio).toHaveBeenCalledWith('example', expect.objectContaining({ target: 'film', draftId: 'wr-draft-1' }), { silent: true });
    exportFilmOtio.mockRejectedValueOnce(new Error('Shot a has no saved take.'));
    const insideExport = within(chapterRow('Inside')).getByRole('button', { name: 'Export timeline (.otio)' });
    // The first export holds every export button until its busy state has rendered off.
    await waitFor(() => expect(insideExport).toBeEnabled());
    fireEvent.click(insideExport);
    await waitFor(() => expect(errorAlert()).toHaveTextContent('Shot a has no saved take.'));
    expect(exportFilmOtio).toHaveBeenLastCalledWith('example', expect.objectContaining({ target: 'chapter', chapterId: 'inside' }), { silent: true });
  });

  it('renames and removes chapter markers, including an empty chapter, without touching shots', async () => {
    // The chapter summary mounts before the draft's other resources resolve.
    await act(async () => { open('/film/example/script'); });
    await openChapters();
    for (const [name, position] of [['Inside', '2'], ['Placeholder', '']]) {
      addChapter(name, position);
    }
    expect(within(chapterRow('Placeholder')).getByText('No shots yet')).toBeInTheDocument();
    fireEvent.click(within(chapterRow('Placeholder')).getByRole('button', { name: 'Rename Placeholder' }));
    const input = screen.getByLabelText('New title for Placeholder');
    fireEvent.change(input, { target: { value: 'bad [title]' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Epilogue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(within(chapterRow('Epilogue')).getByRole('button', { name: 'Remove Epilogue' })).toBeInTheDocument();
    fireEvent.click(within(chapterRow('Inside')).getByRole('button', { name: 'Remove Inside' }));
    expect(screen.getByText('Only the chapter marker is removed. Its scenes and shots are kept.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('Inside', { selector: 'p' })).not.toBeInTheDocument();
    expect(screen.getByText('Epilogue', { selector: 'p' })).toBeInTheDocument();
    expect(saveScriptButton()).toBeEnabled();
  });

  it('downloads the actual stored MP4, labels old files and shares only the current render', async () => {
    const base = { draftId: 'one', contentHash: 'current', createdAt: '2026-01-02T00:00:00.000Z' };
    listFilmCuts.mockResolvedValueOnce([
      { ...base, name: 'Harbor', projectId: 'a', lastRender: { historyId: 'h1', filename: 'timeline-harbor 2.mp4' } },
      { ...base, name: 'River', projectId: 'b', lastRender: { historyId: 'h2', filename: 'timeline-river.mp4', olderCut: true } },
      { ...base, name: 'Lake', projectId: 'c', contentHash: 'old', lastRender: { historyId: 'h3', filename: 'timeline-lake.mp4' } },
    ]);
    vi.stubGlobal('navigator', { ...navigator, share: vi.fn(), canShare: () => true });
    try {
      await openChapters(savedWork({ contentHash: 'current' }));
      const link = await screen.findByRole('link', { name: 'Download MP4 of Harbor' });
      expect(link).toHaveAttribute('href', '/data/videos/timeline-harbor%202.mp4?download=1');
      expect(link).toHaveAttribute('download', 'Harbor.mp4');
      expect(screen.getByRole('link', { name: 'Share MP4 of Harbor' })).toHaveAttribute('data-share-file');
      expect(screen.getAllByRole('link', { name: /Share MP4/ })).toHaveLength(1);
      expect(screen.getByRole('link', { name: 'Publish renders' })).toHaveAttribute('href', '/media/publish');
      expect(screen.getByRole('link', { name: 'Publish Harbor' })).toHaveAttribute('href', '/media/publish/mp-h1');
      fireEvent.click(screen.getByRole('button', { name: 'Other cuts (2)' }));
      expect(screen.queryByRole('link', { name: /Publish (River|Lake)/ })).not.toBeInTheDocument();
      expect(screen.getAllByRole('link', { name: /Download older MP4/ })).toHaveLength(2);
      expect(navigator.share).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lists the cuts already prepared from the film after a reload and flags one the script has moved past', async () => {
    const base = { chapterId: null, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };
    listFilmCuts.mockResolvedValueOnce([
      { ...base, projectId: 'fresh', name: 'Fresh cut', draftId: 'wr-draft-2', contentHash: 'hash-now', lastRender: { historyId: 'h1', at: '2026-01-03T00:00:00.000Z' } },
      { ...base, projectId: 'old', name: 'Old cut', draftId: 'wr-draft-1', contentHash: 'hash-before' },
    ]);
    await openChapters(savedWork({ id: 'wr-draft-2', contentHash: 'hash-now' }));
    expect(await waitFor(() => cutLink('Fresh cut'))).toHaveAttribute('href', '/media/timeline/fresh');
    expect(screen.getByRole('link', { name: 'Open render of Fresh cut' })).toHaveAttribute('href', '/media/history?preview=video%3Ah1');
    expect(screen.queryByRole('link', { name: /Download MP4/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
    expect(screen.queryByRole('link', { name: 'Open render of Old cut' })).not.toBeInTheDocument();
    const stale = staleBadges();
    expect(stale).toHaveLength(1);
    expect(within(stale[0].closest('li')).getByText(/Old cut/)).toBeInTheDocument();
  });

  it('opens a paged Writers Room draft, follows shots on the shared timeline and hands only the edited visual prompt to Video Gen', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'example', title: 'A Journey', kind: 'screenplay' }], nextCursor: null, total: 1 });
    open('/film', { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', label: 'Draft 1' }] });
    fireEvent.click(await screen.findByRole('link', { name: /^A Journey/ }));
    await waitFor(() => expect(boatLine()).toBeInTheDocument());
    expect(screen.getByRole('img', { name: 'Frame' })).toHaveAttribute('src', '/data/images/pier.png');
    pickMotionTake();
    expect(motionClip()).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(workspaceLayoutButton());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cast' }));
    expect(await screen.findByText('A long white beard.')).toBeInTheDocument();
    const lanes = timeline();
    for (const lane of ['Scenes', 'Narration', 'Dialogue', 'Sound']) expect(lanes.getByText(lane)).toBeInTheDocument();
    expect(lanes.getByText('/ 0:10.00')).toBeInTheDocument();
    fireEvent.click(lanes.getByRole('button', { name: /Open shot cabin/ }));
    await waitFor(cabinLine);
    expect(motionClip()).not.toBeInTheDocument();
    openPromptTools();
    const input = visualPrompt();
    expect(input.value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open Video Gen' }));
    // The shot has no still, so Video Gen gets only the shot to file the clip under.
    expect(await screen.findByText(/^\/media\/video\?width=1920&height=1080&shotSec=[\d.]+&film=example&filmDraft=one&filmShot=cabin • A Journey\. Featuring — Captain: A long white beard\. Slow push in\.$/)).toBeInTheDocument();
  });

  it('opens a bookmarked shot and steps back to a frame prompt without narration', async () => {
    open('/film/example/shot/cabin', draft);
    await waitFor(cabinLine);
    stepShot('previous');
    openPromptTools();
    fireEvent.click(screen.getByRole('button', { name: 'Open Image Gen' }));
    // A work with no saved version has nothing to file a take under.
    expect(await screen.findByText('/media/image?width=1920&height=1080 • A Journey. EXT. HARBOUR - DAY Long lens. A boat drifts.')).toBeInTheDocument();
  });

  it.each([
    ['Open Image Gen', '/media/image?width=1920&height=1080&film=example&filmDraft=one&filmShot=pier'],
    ['Open Video Gen', '/media/video?width=1920&height=1080&shotSec=N&film=example&filmDraft=one&filmShot=pier&sourceImageFile=pier.png'],
  ])('%s hands over the shot to file the render under, and Video Gen starts from its still', async (button, path) => {
    const body = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]', '[[TAKE gone.png | Old | rejected]]\n[[TAKE pier.png | Frame]]');
    open('/film/example/shot/pier', { ...draft, activeDraftBody: body, activeDraftVersionId: 'one', drafts: [{ id: 'one', label: 'Draft 1' }] });
    await waitFor(openPromptTools);
    fireEvent.click(screen.getByRole('button', { name: button }));
    const landed = await screen.findByText(/^\/media\/.* • A Journey\. EXT\. HARBOUR - DAY Long lens\. A boat drifts\.$/);
    expect(landed.textContent.replace(/\s+/g, ' ').replace(/shotSec=[\d.]+/, 'shotSec=N')).toBe(`${path} • A Journey. EXT. HARBOUR - DAY Long lens. A boat drifts.`);
  });

  it.each([['Open Image Gen', true], ['Open Video Gen', false]])('shows the film negative prompt and hands it only to Image Gen (%s)', async (button, image) => {
    const negativePrompt = 'No neon reflections';
    open('/film/example/shot/pier', { ...draft, imageStyle: { prompt: 'Grainy film', negativePrompt } });
    await waitFor(openPromptTools);
    expect(screen.getByText(`Negative: ${negativePrompt}`)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: button }));
    await screen.findByText(/^\/media\//);
    if (image) {
      expect(JSON.parse(screen.getByTestId('image-style-handoff').textContent)).toEqual({ prompt: '', negativePrompt, additionLabel: 'Film style' });
    } else {
      expect(screen.queryByTestId('image-style-handoff')).not.toBeInTheDocument();
    }
  });

  it.each([NaN, Infinity])('syncs a take whose duration is %s and keeps narration through an empty pick', async duration => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:narration', revokeObjectURL: () => {} }));
    await openFilm(draft);
    pickMotionTake();
    const video = motionClip();
    const seek = vi.fn(value => { if (!Number.isFinite(value)) throw new TypeError('The provided double value is non-finite'); });
    Object.defineProperties(video, {
      readyState: { value: 1 }, duration: { value: duration }, pause: { value: vi.fn() },
      currentTime: { get: () => 3, set: seek },
    });
    fireEvent.loadedMetadata(video);
    expect(seek).toHaveBeenLastCalledWith(0);
    const narration = screen.getByLabelText('Try narration');
    fireEvent.change(narration, { target: { files: [new File(['a'], 'voice.webm', { type: 'audio/webm' })] } });
    fireEvent.change(narration, { target: { files: [] } });
    expect(removeNarrationButton()).toBeInTheDocument();
    // The playhead hook captures a frame on a settle timer and animation frame after the media events above;
    // let them land inside act so their state updates are not reported as out-of-act on a slow host.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    vi.unstubAllGlobals();
  });

  it('offers the start on a stale link and does not show another shot as the selection', async () => {
    open('/film/example/shot/removed', draft);
    expect(await screen.findByText('Open from the start')).toHaveAttribute('href', '/film/example');
    expect(boatLine()).not.toBeInTheDocument();
  });

  it('edits the selected passage, rehearses the unsaved draft and keeps its take, notes and adjacent scene through a failed save', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [baseDraft] };
    await openFilm(work);
    pickMotionTake();
    fireEvent.click(screen.getByRole('button', { name: 'Read & edit script' }));
    const text = editShot();
    expect(text.value).toBe('A boat drifts.\n\nME (V.O.)\nMy return.\n[[SOUND A gull.]]');
    fireEvent.change(text, { target: { value: text.value.replace('My return.', 'We came back.') } });
    const body = draft.activeDraftBody.replace('My return.', 'We came back.');
    saveWritersRoomDraft.mockRejectedValueOnce(new Error('Draft changed'));
    finishEditing();
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', body, { silent: true, baseDraft });
    await waitFor(() => expect(doneButton()).toBeEnabled());
    expect(shotText().value).toContain('We came back.');
    fireEvent.click(rehearseButton());
    expect(motionClip()).toHaveAttribute('src', '/data/videos/test.mp4');
    expect(screen.getByText('We came back.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(promptTools()).toBeInTheDocument();
    expect(newVersionButton()).toBeDisabled();
    fireEvent.click(allDraftsLink());
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    saveWritersRoomDraft.mockRejectedValueOnce(new Error('offline'));
    saveScript();
    await waitFor(() => expect(saveScriptButton()).toBeEnabled());
    const next = { ...baseDraft, contentHash: 'b'.repeat(64) };
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, drafts: [next], activeDraftBody: body });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', body, { silent: true, baseDraft });
    await waitFor(savedStatus);
    expect(promptTools()).toBeInTheDocument();
    snapshotWritersRoomDraft.mockResolvedValueOnce({ ...draft, activeDraftVersionId: 'two', drafts: [{ id: 'two', label: 'Draft 2' }] });
    fireEvent.click(newVersionButton());
    await waitFor(() => expect(activeVersion()).toHaveTextContent('Draft 2'));
    expect(snapshotWritersRoomDraft).toHaveBeenCalledWith('example', undefined, { silent: true, baseDraft: next });
    expect(screen.getByText('We came back.', { selector: 'blockquote' })).toBeInTheDocument();
  });

  it('starts a screenplay from an idea in one click', async () => {
    getIdeaSuggestions.mockResolvedValueOnce({ ideas: [{ source: { kind: 'catalog.ingredient', id: 'idea-1' }, title: 'Moon garden', text: 'Night plants.', excerpt: 'Night plants.', createdAt: '2026-01-01T00:00:00.000Z' }] });
    developIdea.mockResolvedValueOnce({ target: { openPath: `/film/${draft.id}` } });
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], nextCursor: null, total: 0 });
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film');
    expect(screen.getByRole('link', { name: 'Publish renders' })).toHaveAttribute('href', '/media/publish');
    fireEvent.click(screen.getByRole('button', { name: 'New screenplay' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start from an idea' }));
    fireEvent.click(screen.getByRole('button', { name: /Moon garden/ }));
    await waitFor(() => expect(getWritersRoomWork).toHaveBeenCalledWith(draft.id, expect.anything()));
    expect(developIdea).toHaveBeenCalledWith({ kind: 'catalog.ingredient', id: 'idea-1' }, 'screenplay', { silent: true });
  });

  it('saves corrected full text on Done editing before showing the formatted screenplay', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], nextCursor: null, total: 0 });
    createWritersRoomWork.mockResolvedValueOnce({ id: draft.id });
    open('/film', { ...draft, activeDraftBody: '' });
    fireEvent.click(screen.getByRole('button', { name: 'New screenplay' }));
    fireEvent.change(screen.getByLabelText('New screenplay in Writers Room'), { target: { value: 'A Journey' } });
    fireEvent.click(screen.getByText('Write screenplay'));
    const input = await waitFor(fullScreenplay);
    fireEvent.change(input, { target: { value: draft.activeDraftBody.replace('4s', '0s') } });
    expect(screen.getByText(/needs a duration/)).toBeInTheDocument();
    expect(rehearseButton()).toBeDisabled();
    expect(doneButton()).toBeDisabled();
    const body = draft.activeDraftBody.replace('4s', '9s');
    fireEvent.change(input, { target: { value: body } });
    const save = Promise.withResolvers();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    finishEditing();
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', body, { silent: true });
    expect(fullScreenplay()).toHaveValue(body);
    expect(doneButton()).toBeDisabled();
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    save.resolve({ ...draft, activeDraftBody: body });
    await waitFor(savedStatus);
    editFullText();
    finishEditing();
    expect(saveWritersRoomDraft).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Rehearse shot cabin' }));
    expect(screen.getByText('/ 0:15.00')).toBeInTheDocument();
    expect(cabinLine()).toBeInTheDocument();
  });

  it('keeps typing during a save in the editor and saves the latest text against the updated revision', async () => {
    const first = { id: 'one', contentHash: 'a'.repeat(64) };
    const next = { ...first, contentHash: 'b'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: first.id, drafts: [first] };
    open('/film/example/script', work);
    await settleFilm();
    await waitFor(editFullText);
    const input = fullScreenplay();
    const body = draft.activeDraftBody.replace('My return.', 'I came back.');
    const revised = body.replace('I came back.', 'I came back alone.');
    const save = Promise.withResolvers();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    fireEvent.change(input, { target: { value: body } });
    finishEditing();
    expect(saveWritersRoomDraft).toHaveBeenCalledWith(work.id, body, { silent: true, baseDraft: first });
    fireEvent.change(input, { target: { value: revised } });
    save.resolve({ ...work, activeDraftBody: body, drafts: [next] });
    await waitFor(() => expect(doneButton()).toBeEnabled());
    expect(fullScreenplay()).toHaveValue(revised);
    expect(saveScriptButton()).toBeEnabled();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: revised, drafts: [next] });
    finishEditing();
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith(work.id, revised, { silent: true, baseDraft: next });
    expect(await screen.findByText('I came back alone.', { selector: 'blockquote' })).toBeInTheDocument();
    await waitFor(() => expect(screenplay().queryByLabelText('Full screenplay')).not.toBeInTheDocument());
  });

  it('loads a local file for review and ignores a late import once the writer starts typing', async () => {
    open('/film/example/script', { ...draft, activeDraftBody: '' });
    const text = await waitFor(fullScreenplay);
    const picker = importPicker();
    const choose = read => fireEvent.change(picker, { target: { files: [{ text: read, size: 40 }] } });
    choose(async () => '');
    await screen.findByText(/readable, nonempty/);
    choose(async () => 'EXT. BAY\nA boat.');
    await waitFor(() => expect(text.value).toBe('EXT. BAY\nA boat.'));
    expect(importPicker()).not.toBeInTheDocument();
    fireEvent.change(text, { target: { value: '' } });
    let finish;
    fireEvent.change(importPicker(), { target: { files: [{
      size: 40, text: () => new Promise(resolve => { finish = resolve; }),
    }] } });
    fireEvent.change(text, { target: { value: 'My rewrite.' } });
    finish('Late import.');
    await Promise.resolve();
    expect(text.value).toBe('My rewrite.');
  });
});


describe('Film threads', () => {
  it('shows the Writers Room work threads in the project drawer', async () => {
    open('/film/example', savedWork({ contentHash: 'a'.repeat(64) }));
    await settleFilm();
    const strip = screen.getByTestId('thread-strip');
    expect(strip.dataset.kind).toBe('work');
    expect(strip.dataset.id).toBe('example');
  });
});

// The review drawer reads providers and reviews of its own; this stand-in keeps the real portaled Drawer.
vi.mock('../components/projectReview/ProjectReviewDrawer.jsx', async () => {
  const { default: Drawer } = await import('../components/Drawer.jsx');
  return {
    default: ({ open, onClose }) => (
      <Drawer open={open} onClose={onClose} title={REQUEST_REVIEW} closeLabel="Close review"><p>Review form</p></Drawer>
    ),
  };
});

describe('Film header (#25818)', () => {
  const saved = { id: 'one', contentHash: 'a'.repeat(64) };
  const work = { ...draft, activeDraftVersionId: 'one', drafts: [saved] };

  it('keeps the secondary actions in Project and returns focus there on Escape', async () => {
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example');
    await settleFilm();
    const summary = projectSummary();
    fireEvent.click(summary);
    const menu = summary.closest('details');
    const group = (name) => within(within(menu).getByRole('region', { name }));
    expect(group('Version').getByRole('button', { name: 'New version' })).toBeEnabled();
    expect(group('Version').getByRole('button', { name: 'Chapters' })).toBeInTheDocument();
    expect(group('Share').getByRole('button', { name: 'Export .fountain' })).toBeInTheDocument();
    expect(exportBundleSummary(group('Share'))).toBeInTheDocument();
    expect(group('Open').getByRole('link', { name: 'Open in Writers Room' })).toHaveAttribute('href', '/writers-room/works/example');
    // A drawer opened from the menu outlives the menu closing behind it.
    fireEvent.click(requestReviewButton(group('Share')));
    const drawer = await screen.findByRole('dialog', { name: REQUEST_REVIEW });
    menu.open = false;
    expect(drawer).toBeInTheDocument();
    menu.open = true;
    // The drawer takes focus in the same pass that starts listening for Escape.
    await waitFor(() => expect(drawer).toContainElement(document.activeElement));
    // Escape in the portaled drawer closes that layer only, not the menu under it.
    fireEvent.keyDown(within(drawer).getByRole('button', { name: 'Close review' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: REQUEST_REVIEW })).not.toBeInTheDocument());
    expect(menu).toHaveAttribute('open');
    fireEvent.keyDown(group('Version').getByRole('button', { name: 'New version' }), { key: 'Escape' });
    expect(menu).not.toHaveAttribute('open');
    expect(summary).toHaveFocus();
  });

  it('shows Save only while there are unsaved changes and keeps focus in the header after saving', async () => {
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Edit full text'));
    expect(screen.queryByRole('button', { name: 'Save script' })).not.toBeInTheDocument();
    const body = draft.activeDraftBody.replace('My return.', 'I came back.');
    fireEvent.change(screen.getByLabelText('Full screenplay'), { target: { value: body } });
    const save = Promise.withResolvers();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    const button = screen.getByRole('button', { name: 'Save script' });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole('button', { name: 'Saving…' })).toHaveFocus();
    await act(async () => { save.resolve({ ...work, activeDraftBody: body }); });
    await waitFor(() => expect(screen.queryByRole('button', { name: /Save script|Saving/ })).not.toBeInTheDocument());
    expect(projectSummary()).toHaveFocus();
  });

  it.each([
    ['/film/example', /Stage/],
    ['/film/example/shot/cabin', /Stage/],
    ['/film/example/script', /Script/],
    ['/film/example/shot/pier?panel=development', /Development/],
  ])('on a phone opens %s on the %s panel', async (path, name) => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    try {
      getWritersRoomWork.mockResolvedValue(work);
      open(path);
      await waitFor(() => expect(screen.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true'));
      if (path === '/film/example') {
        // Asking for the script moves the phone to it, and Rehearse moves back to the picture.
        fireEvent.click(screen.getByRole('button', { name: 'Read & edit script' }));
        await waitFor(() => expect(screen.getByRole('tab', { name: /Script/ })).toHaveAttribute('aria-selected', 'true'));
        fireEvent.click(screen.getByRole('button', { name: 'Rehearse' }));
        await waitFor(() => expect(screen.getByRole('tab', { name: /Stage/ })).toHaveAttribute('aria-selected', 'true'));
      }
    } finally {
      width.mockRestore();
    }
  });

  it('routes DockLayoutMenu shot-direction shortcuts to Shot Inspector with distinct Camera and Plan coverage icons', async () => {
    await openFilm(savedWork());
    fireEvent.click(workspaceLayoutButton());
    const cameraItem = screen.getByRole('menuitem', { name: 'Camera' });
    const coverageItem = screen.getByRole('menuitem', { name: 'Plan coverage' });
    expect(cameraItem.querySelector('svg')?.innerHTML).not.toBe(coverageItem.querySelector('svg')?.innerHTML);
    fireEvent.click(coverageItem);
    expect(screen.getByRole('tab', { name: /Shot Inspector/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /Plan coverage/ })).toHaveAttribute('aria-selected', 'true');
  });
});
