import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { draft, open } from '../test/filmPageMocks.jsx';
import { deleteWritersRoomWork, getWritersRoomWork, listWritersRoomWorks, saveWritersRoomDraft, snapshotWritersRoomDraft, createWritersRoomWork, importFilmBundle, updateWritersRoomWork, setWritersRoomActiveDraft } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, createFilmChapterCut, exportFilmOtio, listFilmCuts, updateFilmCut, listFilmStills } from '../services/apiFilm.js';
import toast from '../components/ui/Toast';
import { downloadBlob } from '../lib/downloadBlob.js';
import { listImageStylePresets, uploadGalleryVideo } from '../services/apiImageVideo.js';
import { createDockPane, createDockSplit } from '../lib/dockLayout.js';

describe('Film', () => {
  it('previews earlier frames and clips and saves a choice without losing the other attempts or changing other shots', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const body = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', ' [[TAKE old.jpg | Rejected frame]]')
      .replace('A boat drifts.', 'A boat drifts.\n  [[TAKE test.mp4 | Motion]]')
      .replace('A door opens.', '[[TAKE test.mp4 | Other shot]]\nA door opens.').replaceAll('\n', '\r\n');
    const work = { ...draft, activeDraftBody: body, activeDraftVersionId: 'one', drafts: [baseDraft] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/shot/pier');
    fireEvent.click(await screen.findByRole('button', { name: 'Shot editor' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Shot editor' }));
    fireEvent.click(dialog.getByRole('button', { name: /Frames · 2/ }));
    fireEvent.click(dialog.getByRole('button', { name: /Rejected frame/ }));
    expect(dialog.getByRole('img', { name: 'Rejected frame' })).toHaveAttribute('src', '/data/images/old.jpg');
    expect(dialog.getByRole('button', { name: 'Save draft' })).toBeDisabled();
    fireEvent.click(dialog.getByRole('button', { name: /Clips · 1/ }));
    expect(dialog.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(dialog.getByRole('button', { name: 'Use as default' }));
    const changed = body.replace('[[TAKE pier.png | Frame]]', '[[TAKE test.mp4 | Motion]]')
      .replace(' [[TAKE old.jpg | Rejected frame]]', ' [[TAKE pier.png | Frame]]')
      .replace('  [[TAKE test.mp4 | Motion]]', '  [[TAKE old.jpg | Rejected frame]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: changed });
    fireEvent.click(dialog.getByRole('button', { name: 'Save draft' }));
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', changed, { silent: true, baseDraft });
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Save draft' })).toBeDisabled());
    fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Review takes for shot 2' }));
    expect(await screen.findByText('Shot editor · cabin')).toBeVisible();
    expect(within(screen.getByRole('dialog')).getByLabelText('Other shot')).toBeInTheDocument();
  });

  it('lets the rehearsal rail and shot editor step shots with the arrows', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: draft.activeDraftBody + '\n[[SHOT end 4s]]\nFade out.' });
    open('/film/example/shot/pier');
    await screen.findByRole('button', { name: 'Review takes for shot 2' });
    // The rows render before the passive effect that listens for arrows. Press until one is claimed
    // (preventDefault); an unheard press does nothing, so the shot still steps exactly once.
    await waitFor(() => expect(fireEvent.keyDown(window, { key: 'ArrowRight' })).toBe(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Shot editor' }));
    expect(await screen.findByText('Shot editor · cabin')).toBeVisible();
    fireEvent.keyDown(within(screen.getByRole('dialog', { name: 'Shot editor' })).getByRole('button', { name: 'Close' }), { key: 'ArrowLeft' });
    expect(await screen.findByText('Shot editor · pier')).toBeVisible();
    fireEvent.keyDown(within(screen.getByRole('dialog', { name: 'Shot editor' })).getByRole('button', { name: 'Close' }), { key: 'ArrowRight' });
    expect(await screen.findByText('Shot editor · cabin')).toBeVisible();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Shot editor' })).getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.click(screen.getByRole('button', { name: 'Shot editor' }));
    expect(await screen.findByText('Shot editor · end')).toBeVisible();
  });

  it('rejects a saved take from the shot editor through the same script edit as the Takes panel', async () => {
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'a'.repeat(64) }] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/shot/pier');
    fireEvent.click(await screen.findByRole('button', { name: 'Shot editor' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Shot editor' }));
    fireEvent.click(dialog.getByRole('button', { name: /Motion/ }));
    fireEvent.click(dialog.getByRole('button', { name: 'Reject' }));
    expect(dialog.getByRole('button', { name: 'Reject' })).toHaveAttribute('aria-pressed', 'true');
    expect(dialog.getByRole('button', { name: /Motion/ })).toHaveTextContent('Rejected');
    expect(dialog.getByRole('button', { name: 'Save draft' })).toBeEnabled();
    const changed = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion | rejected]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: changed });
    fireEvent.click(dialog.getByRole('button', { name: 'Save draft' }));
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', changed, expect.anything());
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Save draft' })).toBeDisabled());
  });

  it('returns "All drafts" to the library view the film was opened from', async () => {
    const row = { ...draft, kind: 'screenplay', status: 'revision', draftCount: 1, wordCount: 20 };
    listWritersRoomWorks.mockResolvedValue({ items: [row], nextCursor: null, total: 1 });
    getWritersRoomWork.mockResolvedValue(row);
    open('/film?status=archived&sort=title');
    fireEvent.click(await screen.findByRole('link', { name: 'Open editor for A Journey' }));
    expect(await screen.findByRole('link', { name: /All drafts/ })).toHaveAttribute('href', '/film?status=archived&sort=title');
  });

  it('keeps a previewed take only when it is made the default and saved, and says what the cut uses until then', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [baseDraft] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/shot/pier');
    const hint = "The cut uses each shot's default take.";
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    fireEvent.click(within(await screen.findByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save script' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use as default' }));
    expect(screen.queryByRole('button', { name: 'Use as default' })).not.toBeInTheDocument();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    const changed = work.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE pier.png | Frame]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: changed });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', changed, { silent: true, baseDraft });
    await screen.findByText('Saved in Writers Room');
  });

  describe('a take change with the shot script editor open', () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const reordered = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]\n[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE pier.png | Frame]]');
    const typed = (body) => body.replace('My return.', 'My return!');

    // Script beside the stage and the takes, so each stays visible while the shot editor is open.
    beforeEach(() => {
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:local', revokeObjectURL: () => {} }));
      saveWritersRoomDraft.mockClear();
      const tree = createDockSplit('root', 'row', [
        createDockPane('split-script', ['script'], 'script'),
        createDockSplit('split-side', 'col', [
          createDockPane('split-stage', ['stage'], 'stage'),
          createDockPane('split-takes', ['takes'], 'takes'),
        ], [0.5, 0.5]),
      ], [0.5, 0.5]);
      localStorage.setItem('portos.dock.film-studio.v1', JSON.stringify({ tree, presetId: null }));
    });
    afterEach(() => {
      localStorage.removeItem('portos.dock.film-studio.v1');
      vi.unstubAllGlobals();
    });

    async function openShotEditor() {
      getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [baseDraft] });
      open('/film/example/shot/pier');
      fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
      return screen.getByLabelText('Shot pier text');
    }
    const typeOne = (field) => fireEvent.change(field, { target: { value: field.value.replace('My return.', 'My return!') } });
    async function savedBody() {
      saveWritersRoomDraft.mockResolvedValueOnce({ ...draft });
      fireEvent.click(screen.getByRole('button', { name: 'Done editing' }));
      await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalled());
      return saveWritersRoomDraft.mock.calls.at(-1)[1];
    }

    it('keeps "Use as default" when the next keystroke lands in the open editor', async () => {
      const field = await openShotEditor();
      fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Use as default' }));
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      typeOne(field);
      expect(await savedBody()).toBe(typed(reordered));
    });

    it.each(['panel', 'dialog'])('removes a take from the %s and keeps the open script editor intact', async source => {
      const field = await openShotEditor();
      if (source === 'dialog') {
        fireEvent.click(screen.getByRole('button', { name: 'Shot editor' }));
        const dialog = within(screen.getByRole('dialog', { name: 'Shot editor' }));
        fireEvent.click(dialog.getByRole('button', { name: 'Compare' }));
        fireEvent.click(within(dialog.getByRole('region', { name: 'Right take' })).getByRole('button', { name: 'Remove from shot' }));
        expect(dialog.getByRole('button', { name: 'Compare' })).toBeDisabled();
        expect(dialog.queryByRole('region', { name: 'Right take' })).not.toBeInTheDocument();
        fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
      } else {
        fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Remove from shot' }));
      }
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      expect(screen.getByRole('region', { name: 'Shot takes' })).not.toHaveTextContent('Motion');
      typeOne(field);
      expect(await savedBody()).toBe(typed(draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]\n', '')));
    });

    it('undoes a take removal with the shortcut outside a text field, and leaves typing to the field', async () => {
      await openShotEditor();
      fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove from shot' }));
      expect(screen.getByRole('region', { name: 'Shot takes' })).not.toHaveTextContent('Motion');
      const undoKey = (target) => fireEvent.keyDown(target, { key: 'z', metaKey: true });
      undoKey(screen.getByLabelText('Shot pier text'));
      expect(screen.getByLabelText('Shot pier text').value).not.toContain('test.mp4');
      undoKey(document.body);
      await waitFor(() => expect(screen.getByRole('region', { name: 'Shot takes' })).toHaveTextContent('Motion'));
      expect(screen.queryByRole('button', { name: 'Save script' })).not.toBeInTheDocument();
    });

    it('keeps "Keep this take" when the next keystroke lands in the open editor', async () => {
      const field = await openShotEditor();
      const clip = new File(['x'], 'rehearsal.mp4', { type: 'video/mp4' });
      fireEvent.change(screen.getByLabelText('Try frames or clips'), { target: { files: [clip] } });
      uploadGalleryVideo.mockResolvedValueOnce({ id: 'upload-1234ab56', filename: 'upload-1234ab56.mp4' });
      fireEvent.click(screen.getByRole('button', { name: 'Keep this take' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep this take' })).not.toBeInTheDocument());
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      typeOne(field);
      const kept = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE upload-1234ab56.mp4 | rehearsal.mp4]]');
      expect(await savedBody()).toBe(typed(kept));
    });

    it('keeps "Use as default" (dialog) from the takes dialog when the next keystroke lands in the open editor', async () => {
      const field = await openShotEditor();
      fireEvent.click(screen.getByRole('button', { name: 'Shot editor' }));
      const dialog = within(screen.getByRole('dialog', { name: 'Shot editor' }));
      fireEvent.click(dialog.getByRole('button', { name: /Clips · 1/ }));
      fireEvent.click(dialog.getByRole('button', { name: 'Use as default' }));
      fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      typeOne(field);
      expect(await savedBody()).toBe(typed(reordered));
    });

    it('keeps text typed before the take change and never remounts the editor for typing alone', async () => {
      const field = await openShotEditor();
      typeOne(field);
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Use as default' }));
      expect(screen.getByLabelText('Shot pier text')).toHaveValue(field.value);
      expect(field.value).toContain('My return!');
      expect(await savedBody()).toBe(typed(reordered));
    });
  });

  describe('renders in flight when the version changes (#24684)', () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const drafts = [baseDraft, { id: 'two', label: 'Unrelated' }, { id: 'three', label: 'Made from one', createdFromVersionId: 'one' }];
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
      const select = await screen.findByLabelText('Active version');
      await waitFor(() => expect(listFilmStills).toHaveBeenCalled());
      await act(async () => {});
      fireEvent.change(select, { target: { value: 'two' } });
      const confirm = await screen.findByRole('alertdialog', { name: 'Switch version with renders in flight' });
      expect(confirm).toHaveTextContent('2 renders in flight');
      fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Active version')).toHaveValue('one');
      expect(setWritersRoomActiveDraft).not.toHaveBeenCalled();
    });

    it('switches without asking to a version made from the one the renders were requested on', async () => {
      open('/film/example');
      const select = await screen.findByLabelText('Active version');
      await act(async () => {});
      setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'three' });
      fireEvent.change(select, { target: { value: 'three' } });
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await waitFor(() => expect(setWritersRoomActiveDraft).toHaveBeenCalledWith('example', 'three', { silent: true }));
    });
  });

  it('keeps a local audition in the gallery as a TAKE note and carries auditions and narration through New version but not a version switch', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, status: 'drafting', activeDraftVersionId: 'one', drafts: [baseDraft, { id: 'two', label: 'Second' }] };
    getWritersRoomWork.mockResolvedValue(work);
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:local', revokeObjectURL: () => {} }));
    open('/film/example/shot/pier');
    const clip = new File(['x'], 'rehearsal.mp4', { type: 'video/mp4' });
    fireEvent.change(await screen.findByLabelText('Try frames or clips'), { target: { files: [clip] } });
    fireEvent.change(screen.getByLabelText('Try narration'), { target: { files: [new File(['a'], 'voice.webm', { type: 'audio/webm' })] } });
    uploadGalleryVideo.mockResolvedValueOnce({ id: 'upload-1234ab56', filename: 'upload-1234ab56.mp4' });
    fireEvent.click(screen.getByRole('button', { name: 'Keep this take' }));
    expect(uploadGalleryVideo).toHaveBeenCalledWith(clip, 'rehearsal.mp4', { silent: true });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep this take' })).not.toBeInTheDocument());
    const kept = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE upload-1234ab56.mp4 | rehearsal.mp4]]');
    expect(screen.getByLabelText('rehearsal.mp4')).toHaveAttribute('src', '/data/videos/upload-1234ab56.mp4');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: kept });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', kept, { silent: true, baseDraft });
    await screen.findByText('Saved in Writers Room');
    fireEvent.change(await screen.findByLabelText('Try frames or clips'), { target: { files: [new File(['y'], 'later.mp4', { type: 'video/mp4' })] } });
    snapshotWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'three', drafts: [baseDraft, { id: 'three', label: 'Draft 3' }] });
    fireEvent.click(screen.getByRole('button', { name: 'New version' }));
    await waitFor(() => expect(screen.getByLabelText('Active version')).toHaveValue('three'));
    expect(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /later\.mp4/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove voice.webm' })).toBeInTheDocument();
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'one' });
    fireEvent.change(screen.getByLabelText('Active version'), { target: { value: 'one' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove voice.webm' })).not.toBeInTheDocument());
    expect(within(screen.getByRole('region', { name: 'Shot takes' })).queryByRole('button', { name: /later\.mp4/ })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('features one screenplay and searches the paged library', async () => {
    const row = { ...draft, kind: 'screenplay', status: 'revision', draftCount: 1, wordCount: 20 };
    listWritersRoomWorks.mockResolvedValue({ items: [row], nextCursor: null, total: 1 });
    getWritersRoomWork.mockResolvedValue(row);
    open('/film');
    expect(await screen.findByText('1 shot with picture · 0 stills approved · 0 clips approved')).toBeInTheDocument();
    expect(listWritersRoomWorks).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'screenplay', sort: 'recent' }), expect.anything());
    fireEvent.change(screen.getByLabelText('Project type'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Sort projects'), { target: { value: 'title' } });
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], total: 0, nextCursor: null });
    fireEvent.change(screen.getByLabelText('Search projects'), { target: { value: 'Dawn' } });
    await screen.findByText('No matching projects');
    expect(listWritersRoomWorks).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Dawn', sort: 'title' }), expect.anything());
  });

  it('retimes a shot without rewriting take notes, line endings or neighbouring shots', async () => {
    const original = draft.activeDraftBody.replaceAll('\n', '\r\n');
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: original });
    open('/film/example/script/pier');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
    fireEvent.change(screen.getByLabelText('Duration in seconds'), { target: { value: '8.5' } });
    fireEvent.change(screen.getByLabelText('Camera direction'), { target: { value: 'Handheld' } });
    const text = screen.getByLabelText('Shot pier text');
    fireEvent.change(text, { target: { value: text.value.replace('drifts', 'docks') } });
    fireEvent.click(screen.getByText('Edit full text'));
    expect(screen.getByLabelText('Full screenplay').value).toBe(original.replace('4s | Long lens.', '8.5s | Handheld').replace('drifts', 'docks'));
  });

  it('turns a provisional shot into a uniquely named stable shot when retiming it from the rail', async () => {
    const original = 'EXT. SEA\nA boat drifts.\n\nINT. CABIN\n[[SHOT shot-1 5s]]\nA door opens.';
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: original });
    open('/film/example/shot/auto-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot', exact: true }));
    fireEvent.change(await screen.findByLabelText('Duration in seconds'), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Done editing' })).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('Duration in seconds'), { target: { value: '5.125' } });
    fireEvent.change(screen.getByLabelText('Camera direction'), { target: { value: 'Pan left' } });
    expect(screen.getByLabelText('Shot shot-1-2 text')).toHaveValue('A boat drifts.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit full text' }));
    expect(screen.getByLabelText('Full screenplay')).toHaveValue(original.replace('A boat', '[[SHOT shot-1-2 5.125s | Pan left]]\nA boat'));
    fireEvent.click(screen.getByRole('button', { name: 'Rehearse', exact: true }));
    const list = screen.getByRole('list', { name: 'Shot list' });
    expect(within(list).getByRole('button', { name: /shot-1-2/ })).toHaveAttribute('aria-current', 'true');
  });

  it('filters takes and resumes the last reviewed shot from a saved version', async () => {
    const work = { ...draft, kind: 'screenplay', activeDraftVersionId: 'resume-v1', drafts: [{ id: 'resume-v1', label: 'First' }] };
    listWritersRoomWorks.mockResolvedValueOnce({ items: [work], nextCursor: null, total: 1 });
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/shot/cabin');
    fireEvent.change(await screen.findByLabelText('Filter shots'), { target: { value: 'none' } });
    expect(within(screen.getByRole('list', { name: 'Shot list' })).getByRole('button', { name: /cabin/ })).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Shot list' })).queryByRole('button', { name: /pier/ })).toBeNull();
    fireEvent.click(screen.getByText('All drafts'));
    expect(await screen.findByRole('link', { name: 'Resume shot cabin' })).toHaveAttribute('href', '/film/example/shot/cabin');
  });

  it('approves a saved take in the script, shows per-shot status and keeps filter counts equal to chips', async () => {
    const work = { ...draft, kind: 'screenplay', activeDraftVersionId: 'review-v1', drafts: [{ id: 'review-v1', label: 'First' }] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const filter = screen.getByLabelText('Filter shots');
    expect(within(list).getByRole('button', { name: /pier.*Clip/ })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /cabin.*No picture/ })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip (1)' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip approved (0)' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(within(filter).getByRole('option', { name: 'Still approved (1)' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Clip (0)' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /pier.*Still approved/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(filter, { target: { value: 'still-approved' } });
    expect(within(list).getAllByRole('button', { name: /Still approved/ })).toHaveLength(1);
    expect(within(list).queryByRole('button', { name: /cabin/ })).not.toBeInTheDocument();
    await act(async () => {});
  });

  it('changes project metadata without losing the screenplay and switches to another saved version', async () => {
    const work = { ...draft, status: 'drafting', activeDraftVersionId: 'v2', drafts: [{ id: 'v1', label: 'First' }, { id: 'v2', label: 'Second' }] };
    getWritersRoomWork.mockResolvedValue(work);
    updateWritersRoomWork.mockResolvedValueOnce({ id: work.id, title: 'New title' }).mockResolvedValueOnce({ id: work.id, status: 'revision' });
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, title: 'New title', status: 'revision', activeDraftVersionId: 'v1', activeDraftBody: 'EXT. SEA\nThe first draft.' });
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Project', { selector: 'summary' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename A Journey' }));
    fireEvent.change(screen.getByLabelText('Film title'), { target: { value: 'New title' } });
    fireEvent.click(screen.getByText('Rename'));
    await screen.findByRole('button', { name: 'Rename New title' });
    fireEvent.change(screen.getByLabelText('Project status'), { target: { value: 'revision' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenLastCalledWith('example', { status: 'revision' }, { silent: true }));
    expect(within(screen.getByRole('region', { name: 'Screenplay' })).getByText('A boat drifts.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Active version'), { target: { value: 'v1' } });
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Screenplay' })).getByText('The first draft.')).toBeInTheDocument());
    expect(screen.getByLabelText('Active version')).toHaveValue('v1');
  });

  it('saves the picture style from Film Look apart from the grade', async () => {
    const style = { presetId: 'noir', prompt: 'high contrast noir', negativePrompt: '' };
    getWritersRoomWork.mockResolvedValue({ ...draft, status: 'drafting', activeDraftVersionId: 'v1', drafts: [{ id: 'v1', label: 'First' }] });
    listImageStylePresets.mockResolvedValue([{ id: 'noir', label: 'Noir', category: 'Mood', ...style }]);
    updateWritersRoomWork.mockResolvedValueOnce({ id: 'example', imageStyle: style, updatedAt: '2026-12-02T00:00:00.000Z' });
    open('/film/example/script');
    const screenplay = await screen.findByRole('region', { name: 'Screenplay' });
    expect(within(screenplay).getByText('A boat drifts.')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    const picture = within(screen.getByRole('region', { name: 'Picture style' }));
    fireEvent.change(await picture.findByRole('combobox', { name: 'Preset' }), { target: { value: 'noir' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('example', { imageStyle: style }, { silent: true }));
  });

  it('deletes an archived film from the Project popover only', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, status: 'drafting', activeDraftVersionId: 'v1', drafts: [{ id: 'v1', label: 'First' }] });
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Project', { selector: 'summary' }));
    expect(screen.queryByRole('button', { name: 'Delete film' })).toBeNull();
    cleanup();

    getWritersRoomWork.mockResolvedValue({ ...draft, status: 'archived', activeDraftVersionId: 'v1', drafts: [{ id: 'v1', label: 'First' }] });
    deleteWritersRoomWork.mockResolvedValueOnce({ ok: true });
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Project', { selector: 'summary' }));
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
    fireEvent.change(screen.getByLabelText('Import Film bundle'), { target: { files: [file] } });
    await screen.findByText('A boat drifts.');
    expect(importFilmBundle).toHaveBeenCalledWith(file, { silent: true });
    expect(screen.getByText(/reference media is retained/i)).toBeInTheDocument();
    expect(screen.getByText(/voice bindings have not been verified/i)).toBeInTheDocument();
    expect(screen.getByText(/Fictional captain: kokoro:af_heart/)).toHaveTextContent('Voice models and recordings are not included');
    expect(screen.getByText(/Collection videos have new local playback entries/)).toBeInTheDocument();
    expect(screen.getByText(/voice assets are not included/i)).not.toBeVisible();
    fireEvent.click(screen.getByText('Export bundle', { selector: 'summary' }));
    expect(screen.getByRole('link', { name: 'Download bundle (preview)' })).toHaveAttribute('href', '/api/writers-room/works/example/film-bundle-stream');
  });

  it('adds a chapter at a scene boundary and only prepares a cut from a saved revision', async () => {
    const active = {
      ...draft, activeDraftVersionId: 'wr-draft-1',
      drafts: [{ id: 'wr-draft-1', contentHash: 'hash-before' }],
    };
    getWritersRoomWork.mockResolvedValueOnce(active);
    saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => ({
      ...active, activeDraftBody: body, drafts: [{ id: 'wr-draft-1', contentHash: 'hash-after' }],
    }));
    createFilmChapterCut.mockResolvedValueOnce({
      id: 'timeline-1', name: 'Journey · Inside', createdAt: '2026-01-02T00:00:00.000Z',
      source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-after', chapterId: 'inside' },
    });
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Inside' } });
    fireEvent.change(screen.getByLabelText('Position'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add chapter' }));
    expect(screen.getByRole('button', { name: 'Prepare full-film cut' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare full-film cut' })).toBeEnabled());
    expect(saveWritersRoomDraft.mock.calls.at(-1)[1]).toContain('[[CHAPTER inside | Inside]]\n\nINT. CABIN');
    const inside = screen.getByText('Inside', { selector: 'p' }).closest('li');
    fireEvent.click(within(inside).getByRole('button', { name: 'Prepare cut' }));
    expect(await screen.findByRole('link', { name: 'Open Journey · Inside' })).toHaveAttribute('href', '/media/timeline/timeline-1');
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
    expect(createFilmChapterCut).toHaveBeenCalledWith('example', {
      target: 'chapter', chapterId: 'inside', draftId: 'wr-draft-1', contentHash: 'hash-after', soundtrackRevision: null, finishingRevision: null,
    }, { silent: true });
  });

  it('sends the soundtrack and finishing revisions with a cut and flags cuts that predate a soundtrack or finishing change', async () => {
    const active = {
      ...draft, activeDraftVersionId: 'wr-draft-1',
      drafts: [{ id: 'wr-draft-1', contentHash: 'hash-now', soundtrack: { revision: 's1', tracks: [] }, finishing: { revision: 'f1' } }],
    };
    getWritersRoomWork.mockResolvedValue(active);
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
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    expect(await screen.findByRole('link', { name: 'Open Fresh cut' })).toBeInTheDocument();
    const stale = screen.getAllByText('Stale').map(badge => badge.closest('li'));
    expect(stale.map(row => row.textContent)).toEqual([expect.stringMatching(/Soundtrack cut/), expect.stringMatching(/Finishing cut/)]);
    expect(within(stale[0]).getByText('Stale')).toHaveAttribute('title', 'The script, soundtrack, or finishing changed since this cut was prepared.');
    fireEvent.click(screen.getByRole('button', { name: 'Prepare full-film cut' }));
    await waitFor(() => expect(createFilmChapterCut).toHaveBeenCalledWith('example', {
      target: 'film', draftId: 'wr-draft-1', contentHash: 'hash-now', soundtrackRevision: 's1', finishingRevision: 'f1',
    }, { silent: true }));
    expect(await screen.findByRole('link', { name: 'Open Journey · Full film' })).toBeInTheDocument();
    expect(screen.getAllByText('Stale')).toHaveLength(2);
  });

  it('offers to hold the last frame on the shots a cut names, then prepares the cut again from the saved finishing', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', contentHash: 'hash-1', finishing: { revision: 'f1' } }] });
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { shots }) => ({ revision: 'f2', shots }));
    const refusal = Object.assign(new Error("Shot a's clip is 2 s short (starts at 0 s, take is 4 s, shot is 6 s). Tick Hold last frame, move Start clip at earlier, shorten the shot or choose a longer take. 1 more shot has the same problem."),
      { context: { shortShotIds: ['a', 'b'] } });
    createFilmChapterCut.mockRejectedValueOnce(refusal).mockResolvedValueOnce({
      id: 'timeline-3', name: 'Journey · Full film', createdAt: '2026-01-03T00:00:00.000Z',
      source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-1', chapterId: null, finishingRevision: 'f2' },
    });
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare full-film cut' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Shot a's clip is 2 s short");
    fireEvent.click(screen.getByRole('button', { name: 'Hold the last frame on these 2 shots' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'wr-draft-1',
      expect.objectContaining({ shots: { a: { holdLastFrame: true }, b: { holdLastFrame: true } }, baseRevision: 'f1' }), { silent: true }));
    // The retry carries the finishing revision the hold produced, so the cut is not refused as stale.
    await waitFor(() => expect(createFilmChapterCut).toHaveBeenLastCalledWith('example', expect.objectContaining({ target: 'film', finishingRevision: 'f2' }), { silent: true }));
    expect(await screen.findByRole('link', { name: 'Open Journey · Full film' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hold the last frame/ })).not.toBeInTheDocument();
  });

  it('updates a stale cut in place with its list timestamp, clears the chip and warns about overlays past the end', async () => {
    getWritersRoomWork.mockResolvedValue({
      ...draft, activeDraftVersionId: 'wr-draft-1',
      drafts: [{ id: 'wr-draft-1', contentHash: 'hash-now', soundtrack: { revision: 's1', tracks: [] }, finishing: { revision: 'f1' } }],
    });
    const row = { projectId: 'old', name: 'Old cut', chapterId: null, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
      draftId: 'wr-draft-1', contentHash: 'hash-before', soundtrackRevision: 's1', finishingRevision: 'f1' };
    listFilmCuts.mockResolvedValueOnce([row, { ...row, projectId: 'fresh', name: 'Fresh cut', contentHash: 'hash-now' }]);
    updateFilmCut.mockResolvedValueOnce({
      overlaysPastEnd: [{ assetFile: 'logo.png' }, { assetFile: 'title.png' }],
      project: { id: 'old', name: 'Old cut', createdAt: row.createdAt, updatedAt: '2026-01-04T00:00:00.000Z',
        source: { kind: 'film', workId: 'example', draftId: 'wr-draft-1', contentHash: 'hash-now', chapterId: null, soundtrackRevision: 's1', finishingRevision: 'f1' } },
    });
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => 'toast');
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    expect(await screen.findByRole('link', { name: 'Open Fresh cut' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update Fresh cut' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update Old cut' }));
    await waitFor(() => expect(updateFilmCut).toHaveBeenCalledWith('example', 'old', {
      draftId: 'wr-draft-1', contentHash: 'hash-now', soundtrackRevision: 's1', finishingRevision: 'f1', expectedUpdatedAt: row.updatedAt,
    }, { silent: true }));
    await waitFor(() => expect(screen.queryByText('Stale')).not.toBeInTheDocument());
    expect(toastInfo).toHaveBeenCalledWith('2 overlays now run past the end');
    expect(screen.getAllByRole('link', { name: /^Open (Old|Fresh) cut$/ })).toHaveLength(2);
    toastInfo.mockRestore();
  });

  it('disables Prepare cut and Export timeline while a finishing save is in flight', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'hash-1' }] });
    saveWritersRoomFinishing.mockReturnValue(new Promise(() => {}));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 500T' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Chapters', { selector: 'summary' }));
    expect(screen.getByRole('button', { name: 'Prepare full-film cut' })).toBeDisabled();
    for (const button of screen.getAllByRole('button', { name: 'Export timeline (.otio)' })) expect(button).toBeDisabled();
  });

  it('exports the timeline for a chapter and the full film from a saved revision, disabled like Prepare cut', async () => {
    const active = { ...draft, activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', contentHash: 'hash-1' }] };
    getWritersRoomWork.mockResolvedValueOnce(active);
    const zip = new Blob(['zip']);
    exportFilmOtio.mockResolvedValue(zip);
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Inside' } });
    fireEvent.change(screen.getByLabelText('Position'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add chapter' }));
    // Unsaved script edits disable the export exactly as they disable Prepare cut.
    expect(screen.getAllByRole('button', { name: 'Export timeline (.otio)' })[0]).toBeDisabled();
    saveWritersRoomDraft.mockImplementationOnce(async (_id, body) => ({ ...active, activeDraftBody: body, drafts: [{ id: 'wr-draft-1', contentHash: 'hash-2' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Export timeline (.otio)' })[0]).toBeEnabled());
    expect(screen.getByText(/looks, fades and effects are not included/i)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Export timeline (.otio)' })[0]);
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(zip, expect.stringMatching(/Full film timeline\.zip$/), 'application/zip'));
    expect(exportFilmOtio).toHaveBeenCalledWith('example', expect.objectContaining({ target: 'film', draftId: 'wr-draft-1' }), { silent: true });
    exportFilmOtio.mockRejectedValueOnce(new Error('Shot a has no saved take.'));
    const inside = screen.getByText('Inside', { selector: 'p' }).closest('li');
    fireEvent.click(within(inside).getByRole('button', { name: 'Export timeline (.otio)' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Shot a has no saved take.');
    expect(exportFilmOtio).toHaveBeenLastCalledWith('example', expect.objectContaining({ target: 'chapter', chapterId: 'inside' }), { silent: true });
  });

  it('renames and removes chapter markers, including an empty chapter, without touching shots', async () => {
    // The chapter summary mounts before the draft's other resources resolve.
    await act(async () => { open('/film/example/script'); });
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    for (const [name, position] of [['Inside', '2'], ['Placeholder', '']]) {
      fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: name } });
      fireEvent.change(screen.getByLabelText('Position'), { target: { value: position } });
      fireEvent.click(screen.getByRole('button', { name: 'Add chapter' }));
    }
    const row = (title) => screen.getByText(title, { selector: 'p' }).closest('li');
    expect(within(row('Placeholder')).getByText('No shots yet')).toBeInTheDocument();
    fireEvent.click(within(row('Placeholder')).getByRole('button', { name: 'Rename Placeholder' }));
    const input = screen.getByLabelText('New title for Placeholder');
    fireEvent.change(input, { target: { value: 'bad [title]' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Epilogue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(within(row('Epilogue')).getByRole('button', { name: 'Remove Epilogue' })).toBeInTheDocument();
    fireEvent.click(within(row('Inside')).getByRole('button', { name: 'Remove Inside' }));
    expect(screen.getByText('Only the chapter marker is removed. Its scenes and shots are kept.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('Inside', { selector: 'p' })).not.toBeInTheDocument();
    expect(screen.getByText('Epilogue', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save script' })).toBeEnabled();
  });

  it('lists the cuts already prepared from the film after a reload and flags one the script has moved past', async () => {
    getWritersRoomWork.mockResolvedValueOnce({
      ...draft, activeDraftVersionId: 'wr-draft-2', drafts: [{ id: 'wr-draft-2', contentHash: 'hash-now' }],
    });
    const base = { chapterId: null, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };
    listFilmCuts.mockResolvedValueOnce([
      { ...base, projectId: 'fresh', name: 'Fresh cut', draftId: 'wr-draft-2', contentHash: 'hash-now', lastRender: { historyId: 'h1', at: '2026-01-03T00:00:00.000Z' } },
      { ...base, projectId: 'old', name: 'Old cut', draftId: 'wr-draft-1', contentHash: 'hash-before' },
    ]);
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Chapters', { selector: 'summary' }));
    expect(await screen.findByRole('link', { name: 'Open Fresh cut' })).toHaveAttribute('href', '/media/timeline/fresh');
    expect(screen.getByRole('link', { name: 'Open render of Fresh cut' })).toHaveAttribute('href', '/media/history?preview=video%3Ah1');
    expect(screen.queryByRole('link', { name: 'Open render of Old cut' })).not.toBeInTheDocument();
    const stale = screen.getAllByText('Stale');
    expect(stale).toHaveLength(1);
    expect(within(stale[0].closest('li')).getByText(/Old cut/)).toBeInTheDocument();
  });

  it('opens a paged Writers Room draft, follows shots on the shared timeline and hands only the edited visual prompt to Video Gen', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'example', title: 'A Journey', kind: 'screenplay' }], nextCursor: null, total: 1 });
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', label: 'Draft 1' }] });
    open('/film');
    fireEvent.click(await screen.findByRole('link', { name: /^A Journey/ }));
    expect(await screen.findByText('A boat drifts.')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Frame' })).toHaveAttribute('src', '/data/images/pier.png');
    fireEvent.click(within(screen.getByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Film workspace layout' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Cast' }));
    expect(await screen.findByText('A long white beard.')).toBeInTheDocument();
    const timeline = within(screen.getByRole('region', { name: 'Timeline' }));
    for (const lane of ['Scenes', 'Narration', 'Dialogue', 'Sound']) expect(timeline.getByText(lane)).toBeInTheDocument();
    expect(timeline.getByText('/ 0:10.00')).toBeInTheDocument();
    fireEvent.click(timeline.getByRole('button', { name: /Open shot cabin/ }));
    expect(await screen.findByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Motion')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    const input = screen.getByLabelText('Visual prompt for this shot');
    expect(input.value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open Video Gen' }));
    // The shot has no still, so Video Gen gets only the shot to file the clip under.
    expect(await screen.findByText(/^\/media\/video\?width=1920&height=1080&shotSec=[\d.]+&film=example&filmDraft=one&filmShot=cabin • A Journey\. Slow push in\.$/)).toBeInTheDocument();
  });

  it('opens a bookmarked shot and steps back to a frame prompt without narration', async () => {
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film/example/shot/cabin');
    expect(await screen.findByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    fireEvent.click(screen.getByRole('button', { name: 'Open Image Gen' }));
    // A work with no saved version has nothing to file a take under.
    expect(await screen.findByText('/media/image?width=1920&height=1080 • A Journey. EXT. HARBOUR - DAY Long lens. A boat drifts.')).toBeInTheDocument();
  });

  it.each([
    ['Open Image Gen', '/media/image?width=1920&height=1080&film=example&filmDraft=one&filmShot=pier'],
    ['Open Video Gen', '/media/video?width=1920&height=1080&shotSec=N&film=example&filmDraft=one&filmShot=pier&sourceImageFile=pier.png'],
  ])('%s hands over the shot to file the render under, and Video Gen starts from its still', async (button, path) => {
    const body = draft.activeDraftBody.replace('[[TAKE pier.png | Frame]]', '[[TAKE gone.png | Old | rejected]]\n[[TAKE pier.png | Frame]]');
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: body, activeDraftVersionId: 'one', drafts: [{ id: 'one', label: 'Draft 1' }] });
    open('/film/example/shot/pier');
    fireEvent.click(await screen.findByText('Prepare a frame or clip'));
    fireEvent.click(screen.getByRole('button', { name: button }));
    const landed = await screen.findByText(/^\/media\/.* • A Journey\. EXT\. HARBOUR - DAY Long lens\. A boat drifts\.$/);
    expect(landed.textContent.replace(/\s+/g, ' ').replace(/shotSec=[\d.]+/, 'shotSec=N')).toBe(`${path} • A Journey. EXT. HARBOUR - DAY Long lens. A boat drifts.`);
  });

  it.each([['Open Image Gen', true], ['Open Video Gen', false]])('shows the film negative prompt and hands it only to Image Gen (%s)', async (button, image) => {
    const negativePrompt = 'No neon reflections';
    getWritersRoomWork.mockResolvedValue({ ...draft, imageStyle: { prompt: 'Grainy film', negativePrompt } });
    open('/film/example/shot/pier');
    fireEvent.click(await screen.findByText('Prepare a frame or clip'));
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
    getWritersRoomWork.mockResolvedValue(draft);
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:narration', revokeObjectURL: () => {} }));
    open('/film/example');
    fireEvent.click(within(await screen.findByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
    const video = screen.getByLabelText('Motion');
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
    expect(screen.getByRole('button', { name: 'Remove voice.webm' })).toBeInTheDocument();
    // The playhead hook captures a frame on a settle timer and animation frame after the media events above;
    // let them land inside act so their state updates are not reported as out-of-act on a slow host.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    vi.unstubAllGlobals();
  });

  it('offers the start on a stale link and does not show another shot as the selection', async () => {
    getWritersRoomWork.mockResolvedValue(draft);
    open('/film/example/shot/removed');
    expect(await screen.findByText('Open from the start')).toHaveAttribute('href', '/film/example');
    expect(screen.queryByText('A boat drifts.')).not.toBeInTheDocument();
  });

  it('edits the selected passage, rehearses the unsaved draft and keeps its take, notes and adjacent scene through a failed save', async () => {
    const baseDraft = { id: 'one', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: 'one', drafts: [baseDraft] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example');
    const button = name => screen.getByRole('button', { name });
    fireEvent.click(within(await screen.findByRole('region', { name: 'Shot takes' })).getByRole('button', { name: /Motion/ }));
    fireEvent.click(button('Read & edit script'));
    fireEvent.click(button('Edit shot pier'));
    const text = screen.getByLabelText('Shot pier text');
    expect(text.value).toBe('A boat drifts.\n\nME (V.O.)\nMy return.\n[[SOUND A gull.]]');
    fireEvent.change(text, { target: { value: text.value.replace('My return.', 'We came back.') } });
    const body = draft.activeDraftBody.replace('My return.', 'We came back.');
    saveWritersRoomDraft.mockRejectedValueOnce(new Error('Draft changed'));
    fireEvent.click(button('Done editing'));
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', body, { silent: true, baseDraft });
    await waitFor(() => expect(button('Done editing')).toBeEnabled());
    expect(screen.getByLabelText('Shot pier text').value).toContain('We came back.');
    fireEvent.click(button('Rehearse'));
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    expect(screen.getByText('We came back.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(screen.getByText('Prepare a frame or clip')).toBeInTheDocument();
    expect(button('New version')).toBeDisabled();
    fireEvent.click(screen.getByText('All drafts'));
    fireEvent.click(button('Keep editing'));
    saveWritersRoomDraft.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('Save script'));
    await waitFor(() => expect(button('Save script')).toBeEnabled());
    const next = { ...baseDraft, contentHash: 'b'.repeat(64) };
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, drafts: [next], activeDraftBody: body });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith('example', body, { silent: true, baseDraft });
    await screen.findByText('Saved in Writers Room');
    expect(screen.getByText('Prepare a frame or clip')).toBeInTheDocument();
    snapshotWritersRoomDraft.mockResolvedValueOnce({ ...draft, activeDraftVersionId: 'two', drafts: [{ id: 'two', label: 'Draft 2' }] });
    fireEvent.click(button('New version'));
    await waitFor(() => expect(screen.getByLabelText('Active version')).toHaveValue('two'));
    expect(snapshotWritersRoomDraft).toHaveBeenCalledWith('example', undefined, { silent: true, baseDraft: next });
    expect(screen.getByText('We came back.', { selector: 'blockquote' })).toBeInTheDocument();
  });

  it('saves corrected full text on Done editing before showing the formatted screenplay', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [], nextCursor: null, total: 0 });
    createWritersRoomWork.mockResolvedValueOnce({ id: draft.id });
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: '' });
    open('/film');
    fireEvent.change(screen.getByLabelText('New screenplay in Writers Room'), { target: { value: 'A Journey' } });
    fireEvent.click(screen.getByText('Write screenplay'));
    const input = await screen.findByLabelText('Full screenplay');
    fireEvent.change(input, { target: { value: draft.activeDraftBody.replace('4s', '0s') } });
    expect(screen.getByText(/needs a duration/)).toBeInTheDocument();
    expect(screen.getByText('Rehearse')).toBeDisabled();
    expect(screen.getByText('Done editing')).toBeDisabled();
    const body = draft.activeDraftBody.replace('4s', '9s');
    fireEvent.change(input, { target: { value: body } });
    const save = Promise.withResolvers();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    fireEvent.click(screen.getByText('Done editing'));
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', body, { silent: true });
    expect(screen.getByLabelText('Full screenplay')).toHaveValue(body);
    expect(screen.getByText('Done editing')).toBeDisabled();
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    save.resolve({ ...draft, activeDraftBody: body });
    await screen.findByText('Saved in Writers Room');
    fireEvent.click(screen.getByText('Edit full text'));
    fireEvent.click(screen.getByText('Done editing'));
    expect(saveWritersRoomDraft).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Rehearse shot cabin' }));
    expect(screen.getByText('/ 0:15.00')).toBeInTheDocument();
    expect(screen.getByText('Come in.', { selector: 'blockquote' })).toBeInTheDocument();
  });

  it('keeps typing during a save in the editor and saves the latest text against the updated revision', async () => {
    const first = { id: 'one', contentHash: 'a'.repeat(64) };
    const next = { ...first, contentHash: 'b'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: first.id, drafts: [first] };
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example/script');
    fireEvent.click(await screen.findByText('Edit full text'));
    const input = screen.getByLabelText('Full screenplay');
    const body = draft.activeDraftBody.replace('My return.', 'I came back.');
    const revised = body.replace('I came back.', 'I came back alone.');
    const save = Promise.withResolvers();
    saveWritersRoomDraft.mockReturnValueOnce(save.promise);
    fireEvent.change(input, { target: { value: body } });
    fireEvent.click(screen.getByText('Done editing'));
    expect(saveWritersRoomDraft).toHaveBeenCalledWith(work.id, body, { silent: true, baseDraft: first });
    fireEvent.change(input, { target: { value: revised } });
    save.resolve({ ...work, activeDraftBody: body, drafts: [next] });
    await waitFor(() => expect(screen.getByText('Done editing')).toBeEnabled());
    expect(screen.getByLabelText('Full screenplay')).toHaveValue(revised);
    expect(screen.getByText('Save script')).toBeEnabled();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...work, activeDraftBody: revised, drafts: [next] });
    fireEvent.click(screen.getByText('Done editing'));
    expect(saveWritersRoomDraft).toHaveBeenLastCalledWith(work.id, revised, { silent: true, baseDraft: next });
    expect(await screen.findByText('I came back alone.', { selector: 'blockquote' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Full screenplay')).not.toBeInTheDocument();
  });

  it('loads a local file for review and ignores a late import once the writer starts typing', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody: '' });
    open('/film/example/script');
    const text = await screen.findByLabelText('Full screenplay');
    const picker = screen.getByLabelText('Import .fountain');
    const choose = read => fireEvent.change(picker, { target: { files: [{ text: read, size: 40 }] } });
    choose(async () => '');
    await screen.findByText(/readable, nonempty/);
    choose(async () => 'EXT. BAY\nA boat.');
    await waitFor(() => expect(text.value).toBe('EXT. BAY\nA boat.'));
    expect(screen.queryByLabelText('Import .fountain')).not.toBeInTheDocument();
    fireEvent.change(text, { target: { value: '' } });
    let finish;
    fireEvent.change(screen.getByLabelText('Import .fountain'), { target: { files: [{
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
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'a'.repeat(64) }] });
    open('/film/example');
    const strip = await screen.findByTestId('thread-strip');
    expect(strip.dataset.kind).toBe('work');
    expect(strip.dataset.id).toBe('example');
  });
});

// The review drawer reads providers and reviews of its own; this stand-in keeps the real portaled Drawer.
vi.mock('../components/projectReview/ProjectReviewDrawer.jsx', async () => {
  const { default: Drawer } = await import('../components/Drawer.jsx');
  return {
    default: ({ open, onClose }) => (
      <Drawer open={open} onClose={onClose} title="Request review" closeLabel="Close review"><p>Review form</p></Drawer>
    ),
  };
});

describe('Film header (#25818)', () => {
  const saved = { id: 'one', contentHash: 'a'.repeat(64) };
  const work = { ...draft, activeDraftVersionId: 'one', drafts: [saved] };

  it('keeps the secondary actions in Project and returns focus there on Escape', async () => {
    getWritersRoomWork.mockResolvedValue(work);
    open('/film/example');
    const summary = await screen.findByText('Project', { selector: 'summary' });
    fireEvent.click(summary);
    const menu = summary.closest('details');
    const group = (name) => within(within(menu).getByRole('region', { name }));
    expect(group('Version').getByRole('button', { name: 'New version' })).toBeEnabled();
    expect(group('Version').getByText('Chapters', { selector: 'summary' })).toBeInTheDocument();
    expect(group('Share').getByRole('button', { name: 'Export .fountain' })).toBeInTheDocument();
    expect(group('Share').getByText('Export bundle', { selector: 'summary' })).toBeInTheDocument();
    expect(group('Open').getByRole('link', { name: 'Open in Writers Room' })).toHaveAttribute('href', '/writers-room/works/example');
    // A drawer opened from the menu outlives the menu closing behind it.
    fireEvent.click(group('Share').getByRole('button', { name: 'Request review' }));
    const drawer = await screen.findByRole('dialog', { name: 'Request review' });
    menu.open = false;
    expect(drawer).toBeInTheDocument();
    menu.open = true;
    // Escape in the portaled drawer closes that layer only, not the menu under it.
    fireEvent.keyDown(within(drawer).getByRole('button', { name: 'Close review' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Request review' })).not.toBeInTheDocument());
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
    expect(screen.getByText('Project', { selector: 'summary' })).toHaveFocus();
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
});
