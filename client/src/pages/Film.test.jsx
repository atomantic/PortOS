import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import Film from './Film.jsx';
import { deleteWritersRoomWork, getWritersRoomWork, listWritersRoomWorks, saveWritersRoomDraft, snapshotWritersRoomDraft, createWritersRoomWork, saveWritersRoomSoundtrack, renderFilmVoiceLines, saveWritersRoomFinishing, saveWritersRoomPreviz, importFilmBundle, createFilmChapterCut, exportFilmOtio, listFilmCuts, updateWritersRoomWork, setWritersRoomActiveDraft, listFilmStills, previewFilmStills, queueFilmStills, cancelQueuedFilmStills, retryFailedFilmStills, listFilmClips, previewFilmClips, queueFilmClips, cancelQueuedFilmClips, retryFailedFilmClips, listWritersRoomAnalyses, getWritersRoomAnalysis } from '../services/apiWritersRoom.js';
import { downloadBlob } from '../lib/downloadBlob.js';
import { uploadMusicLibraryFile } from '../services/apiTracks.js';
import { runMediaJobNext } from '../services/apiMediaJobs.js';
import { listImageStylePresets, uploadGalleryVideo } from '../services/apiImageVideo.js';
import { uploadFilmDevelopmentFile } from '../services/apiFilmDevelopment.js';
import { createDockPane, createDockSplit } from '../lib/dockLayout.js';
import { filmLookPreset } from '../lib/filmLook.js';
import { filmScript, filmVoiceSource } from '../lib/filmScript.js';
import toast from '../components/ui/Toast';
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...(await importOriginal()), listThreads: async () => ({ threads: [] }) }));

// A stand-in for the server's push channel: tests emit the events the real socket would deliver.
const socketListeners = vi.hoisted(() => new Map());
vi.mock('../components/threads/RecordThreadsStrip.jsx', () => ({ default: ({ kind, id }) => <div data-testid="thread-strip" data-kind={kind} data-id={id} /> }));
vi.mock('../services/socket', () => ({
  default: {
    on: (event, handler) => socketListeners.set(event, [...(socketListeners.get(event) || []), handler]),
    off: (event, handler) => socketListeners.set(event, (socketListeners.get(event) || []).filter((item) => item !== handler)),
    emit: vi.fn(), connected: false,
  },
}));
const pushWorkChanged = (payload) => act(() => { (socketListeners.get('writers-room:work-changed') || []).forEach((handler) => handler({ workId: 'example', draftId: null, ...payload })); });

vi.mock('../services/apiWritersRoom.js', () => ({
  getWritersRoomWork: vi.fn(), listWritersRoomWorks: vi.fn(), createWritersRoomWork: vi.fn(), createFilmChapterCut: vi.fn(), exportFilmOtio: vi.fn(), listFilmCuts: vi.fn(async () => []), importFilmBundle: vi.fn(),
  saveWritersRoomDraft: vi.fn(), snapshotWritersRoomDraft: vi.fn(), saveWritersRoomSoundtrack: vi.fn(), renderFilmVoiceLines: vi.fn(),
  saveWritersRoomFinishing: vi.fn(), saveWritersRoomPreviz: vi.fn(), updateWritersRoomWork: vi.fn(), setWritersRoomActiveDraft: vi.fn(), deleteWritersRoomWork: vi.fn(),
  listFilmStills: vi.fn(async () => ({ jobs: [], failed: [] })), previewFilmStills: vi.fn(), queueFilmStills: vi.fn(),
  cancelQueuedFilmStills: vi.fn(), retryFailedFilmStills: vi.fn(),
  listFilmClips: vi.fn(async () => ({ jobs: [], failed: [] })), previewFilmClips: vi.fn(), queueFilmClips: vi.fn(),
  cancelQueuedFilmClips: vi.fn(), retryFailedFilmClips: vi.fn(),
  getWorkCast: vi.fn(async () => ({
    characters: [{ id: 'c-1', type: 'character', name: 'Captain', physicalDescription: 'A long white beard.' }], places: [],
  })),
  listWritersRoomAnalyses: vi.fn(), getWritersRoomAnalysis: vi.fn(),
}));
vi.mock('../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), runMediaJobNext: vi.fn() }));
const pushSocket = (event, payload) => act(() => { (socketListeners.get(event) || []).forEach((handler) => handler(payload)); });

// The 3D viewport needs WebGL; this stand-in reports the frame the Film clock asked it to draw.
vi.mock('../components/musicVideo/PrevizCanvas.jsx', () => ({
  default: ({ frame, orbit }) => (
    <output data-testid="previz-frame" data-orbit={String(Boolean(orbit))}>
      {`${frame.cut.sceneId}: ${frame.actors.filter((actor) => actor.visible).map((actor) => actor.name).join(', ') || 'nobody'} at ${frame.camera.position.map((n) => n.toFixed(2)).join(' ')}`}
    </output>
  ),
}));

// The Development library: an in-memory library per test, updated by the import call.
const devLibrary = vi.hoisted(() => ({ current: null }));
vi.mock('../services/apiFilmDevelopment.js', () => ({
  getFilmDevelopment: vi.fn(async (workId) => devLibrary.current || { workId, devArtifacts: [], updatedAt: null }),
  uploadFilmDevelopmentFile: vi.fn(),
  updateFilmDevelopmentFile: vi.fn(), restoreFilmDevelopmentVersion: vi.fn(), addFilmDevelopmentNote: vi.fn(),
  resolveFilmDevelopmentNote: vi.fn(), reviewFilmDevelopmentFile: vi.fn(), deleteFilmDevelopmentFile: vi.fn(),
  filmDevelopmentFileUrl: (workId, artifactId, version = null) => `/api/writers-room/works/${workId}/development/${artifactId}/file${version ? `?version=${version}` : ''}`,
}));

vi.mock('../services/apiImageVideo.js', async importOriginal => ({
  ...await importOriginal(),
  uploadGalleryVideo: vi.fn(), uploadGalleryImage: vi.fn(),
  // Saved takes look up their delivery shortfall (#24706); none of these fixtures was delivered short.
  getGalleryImages: vi.fn(async () => []), getVideoHistoryByIds: vi.fn(async () => []),
  // The picture-style editor lists the curated presets; none is needed for these fixtures.
  listImageStylePresets: vi.fn(async () => []),
}));

vi.mock('../services/apiSystem.js', () => ({
  getSettings: vi.fn(async () => ({ filmLookPresets: [] })),
  updateSettings: vi.fn(async () => ({})),
}));

// Effect tiles paint with the render's canvas painter, which needs a real 2D canvas.
vi.mock('../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({
  createMusicVideoGlitchPainter: () => () => {},
}));
vi.mock('../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));

vi.mock('../services/apiPipeline.js', async importOriginal => ({
  ...await importOriginal(),
  listPipelineTtsVoices: vi.fn(async () => ({ voices: [
    { id: 'piper:alpha', engine: 'piper', voice: 'alpha', name: 'alpha' },
    { id: 'piper:beta', engine: 'piper', voice: 'beta', name: 'beta' },
  ] })),
  previewPipelineTtsVoice: vi.fn(),
}));

vi.mock('../services/apiTracks.js', () => ({
  uploadMusicLibraryFile: vi.fn(), listMusicLibrary: vi.fn(),
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));

vi.mock('../services/apiCatalog.js', async importOriginal => ({
  ...await importOriginal(),
  listCatalogIngredientsForRef: vi.fn(async () => [{
    role: 'cast', ingredient: { id: 'c-1', type: 'character', name: 'Captain', payload: { physicalDescription: 'A long white beard.' } },
  }]),
}));

const draft = { id: 'example', title: 'A Journey', activeDraftBody: `Title: A Journey

EXT. HARBOUR - DAY

[[SHOT pier 4s | Long lens.]]
[[TAKE pier.png | Frame]]
[[TAKE test.mp4 | Motion]]
A boat drifts.

ME (V.O.)
My return.
[[SOUND A gull.]]

INT. CABIN - DAY

[[SHOT cabin 6s | Close.]]
A door opens.

CAPTAIN
Come in.` };

function Destination() {
  const { state, pathname, search } = useLocation();
  return <p>{pathname}{search} • {state.mediaPrompt}</p>;
}

function open(path) {
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/film" element={<Film />} />
    <Route path="/film/:workId" element={<Film />} />
    <Route path="/film/:workId/script/:shotId?" element={<Film script />} />
    <Route path="/film/:workId/shot/:shotId" element={<Film />} />
    <Route path="/media/:kind" element={<Destination />} />
  </Routes></MemoryRouter>);
}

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
    fireEvent.keyDown(window, { key: 'ArrowRight' });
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
    fireEvent.change(await screen.findByLabelText('Take'), { target: { value: '1' } });
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save script' })).toBeDisabled();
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
      fireEvent.change(screen.getByLabelText('Take'), { target: { value: '1' } });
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
        fireEvent.change(screen.getByLabelText('Take'), { target: { value: '1' } });
        fireEvent.click(screen.getByRole('button', { name: 'Remove from shot' }));
      }
      expect(screen.getByLabelText('Shot pier text')).toBe(field);
      expect(screen.getByLabelText('Take')).not.toHaveTextContent('Motion');
      typeOne(field);
      expect(await savedBody()).toBe(typed(draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]\n', '')));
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
      fireEvent.change(screen.getByLabelText('Take'), { target: { value: '1' } });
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
    expect(screen.getByRole('option', { name: 'later.mp4' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove voice.webm' })).toBeInTheDocument();
    setWritersRoomActiveDraft.mockResolvedValueOnce({ ...work, activeDraftVersionId: 'one' });
    fireEvent.change(screen.getByLabelText('Active version'), { target: { value: 'one' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove voice.webm' })).not.toBeInTheDocument());
    expect(screen.queryByRole('option', { name: 'later.mp4' })).not.toBeInTheDocument();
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
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    const picture = within(screen.getByRole('region', { name: 'Picture style' }));
    fireEvent.change(await picture.findByRole('combobox', { name: 'Preset' }), { target: { value: 'noir' } });
    await waitFor(() => expect(updateWritersRoomWork).toHaveBeenCalledWith('example', { imageStyle: style }, { silent: true }));
  });

  it('deletes an archived film from the Project popover only', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, status: 'drafting', activeDraftVersionId: 'v1', drafts: [{ id: 'v1', label: 'First' }] });
    const { unmount } = render(<MemoryRouter initialEntries={['/film/example/script']}><Routes><Route path="/film/:workId/script" element={<Film script />} /></Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText('Project', { selector: 'summary' }));
    expect(screen.queryByRole('button', { name: 'Delete film' })).toBeNull();
    unmount();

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
    open('/film/example/script');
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
    fireEvent.change(screen.getByLabelText('Take'), { target: { value: '1' } });
    expect(screen.getByLabelText('Motion')).toHaveAttribute('src', '/data/videos/test.mp4');
    fireEvent.click(screen.getByRole('button', { name: 'Cast' }));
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

  it.each([NaN, Infinity])('syncs a take whose duration is %s and keeps narration through an empty pick', async duration => {
    getWritersRoomWork.mockResolvedValue(draft);
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:narration', revokeObjectURL: () => {} }));
    open('/film/example');
    fireEvent.change(await screen.findByLabelText('Take'), { target: { value: '1' } });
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
    fireEvent.change(await screen.findByLabelText('Take'), { target: { value: '1' } });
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

describe('Film soundtrack', () => {
  const track = (role, filename, offsetSec = 0) => ({ role, filename, label: filename, offsetSec, gain: 1, muted: false });
  const audio = role => document.querySelector(`audio[data-soundtrack="${role}"]`);
  const loaded = (element, duration) => {
    Object.defineProperties(element, {
      readyState: { configurable: true, value: 1 },
      duration: { configurable: true, value: duration },
    });
    element.pause = vi.fn();
    fireEvent.loadedMetadata(element);
  };

  it('plays saved tracks on the picture clock, mixes each alone and reports a missing one', async () => {
    const tracks = [track('score', 'score.wav'), track('effects', 'effects.wav', 2), track('dialogue', 'dialogue.wav')];
    getWritersRoomWork.mockResolvedValue({
      ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', soundtrack: { revision: 'r1', tracks } }],
    });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks: next }) => ({ revision: 'r2', tracks: next }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    expect(audio('score')).toHaveAttribute('src', '/data/music/score.wav');
    loaded(audio('score'), 240);
    loaded(audio('effects'), 240);
    loaded(audio('dialogue'), 1);

    const timeline = within(screen.getByRole('region', { name: 'Timeline' }));
    fireEvent.click(timeline.getByRole('button', { name: /Open shot cabin/ }));
    await screen.findByText('Come in.', { selector: 'blockquote' });
    expect(audio('score').currentTime).toBe(4);
    expect(audio('effects').currentTime).toBe(2);
    expect(audio('dialogue').currentTime).toBe(1);
    expect(timeline.getByText('/ 0:10.00')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    fireEvent.click(screen.getByLabelText('Mute Score'));
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledWith('example', 'one', {
      tracks: [{ ...tracks[0], muted: true }, tracks[1], tracks[2]], baseRevision: 'r1',
    }, { silent: true }));
    expect(audio('score').muted).toBe(true);
    expect(audio('effects').muted).toBe(false);

    fireEvent.error(audio('effects'));
    expect(screen.getByRole('alert')).toHaveTextContent('Effects audio is missing');
    expect(screen.queryByText(/Playback failed/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Dialogue level')).toHaveValue('1');
  });

  describe('failed saves', () => {
    const stored = [track('score', 'score.wav')];
    const openSoundtrack = async () => {
      getWritersRoomWork.mockResolvedValue({
        ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', soundtrack: { revision: 'r1', tracks: stored } }],
      });
      open('/film/example');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
      // The Voice lines pickers load the voice catalog when the panel opens.
      await screen.findAllByRole('option', { name: 'alpha' });
    };

    it('keeps the edit visible after a server error and saves it on Retry', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Disk full'), { status: 500 }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r2', tracks }));
      await openSoundtrack();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(screen.getByLabelText('Mute Score'));
      expect(await screen.findByText(/Not saved: Disk full/)).toBeInTheDocument();
      expect(screen.getByLabelText('Mute Score')).toBeChecked();
      expect(getWritersRoomWork.mock.calls).toHaveLength(reads);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(2));
      expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
        tracks: [{ ...stored[0], muted: true }], baseRevision: 'r1',
      }, { silent: true });
      await waitFor(() => expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument());
      expect(screen.getByLabelText('Mute Score')).toBeChecked();
    });

    it('reloads the draft and drops the edit when the save is refused as stale', async () => {
      saveWritersRoomSoundtrack.mockRejectedValueOnce(Object.assign(new Error('Changed elsewhere'), { status: 409 }));
      await openSoundtrack();
      const reads = getWritersRoomWork.mock.calls.length;
      fireEvent.click(screen.getByLabelText('Mute Score'));
      await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(screen.getByLabelText('Mute Score')).not.toBeChecked());
      expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
    });

    it('sends edits made during a save next, in order, with the revision the previous save returned', async () => {
      let release;
      saveWritersRoomSoundtrack.mockImplementationOnce((_id, _draftId, { tracks }) => new Promise((resolve) => { release = () => resolve({ revision: 'r2', tracks }); }));
      saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r3', tracks }));
      await openSoundtrack();
      fireEvent.click(screen.getByLabelText('Mute Score'));
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1));
      const level = screen.getByLabelText('Score level');
      fireEvent.change(level, { target: { value: '0.5' } });
      expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);
      fireEvent.pointerUp(level);
      expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);
      release();
      await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(2));
      expect(saveWritersRoomSoundtrack.mock.calls[1][2]).toEqual({
        tracks: [{ ...stored[0], muted: true, gain: 0.5 }], baseRevision: 'r2',
      });
    });
  });

  it('imports a local file and binds it to the active draft version', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    uploadMusicLibraryFile.mockResolvedValue({ filename: 'music-1.wav' });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks }) => ({ revision: 'r1', tracks }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    const file = new File(['x'], 'theme.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Upload Master audio'), { target: { files: [file] } });
    expect(await screen.findByText('theme.wav')).toBeInTheDocument();
    expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [track('master', 'music-1.wav')].map(item => ({ ...item, label: 'theme.wav' })), baseRevision: null,
    }, { silent: true });
    expect(screen.queryByLabelText('Upload Score audio')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Upload Dialogue audio')).toBeInTheDocument();
  });
});

describe('Film voice lines', () => {
  it('saves a voice per speaker, names a voice that cannot speak and binds the rendered lines as Dialogue', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'c'.repeat(64) }] });
    let revision = 0;
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices }) => ({ revision: `r${++revision}`, tracks, ...(voices ? { voices } : {}) }));
    const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
    renderFilmVoiceLines.mockRejectedValueOnce(Object.assign(new Error('The voice for CAPTAIN is not installed. Install it in Settings → Voice or choose another voice.'), {
      status: 422, code: 'FILM_VOICE_UNAVAILABLE', context: { speakers: ['CAPTAIN'] },
    }));
    renderFilmVoiceLines.mockResolvedValueOnce({
      soundtrack: { revision: 'r3', voices, tracks: [{ role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false }] },
      filename: 'film-dialogue-1.wav', lineCount: 2, overruns: [{ sceneId: 'pier', overSec: 1.4 }],
    });
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    const renderButton = screen.getByRole('button', { name: 'Render voice lines' });
    expect(renderButton).toBeDisabled();
    expect(screen.getByText('Choose a voice for ME, CAPTAIN.')).toBeInTheDocument();

    await screen.findAllByRole('option', { name: 'alpha' });
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices: { ME: 'piper:alpha' }, baseRevision: null,
    }, { silent: true }));
    fireEvent.change(screen.getByLabelText('CAPTAIN'), { target: { value: 'piper:beta' } });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'one', {
      tracks: [], voices, baseRevision: 'r1',
    }, { silent: true }));
    await waitFor(() => expect(renderButton).toBeEnabled());

    fireEvent.click(renderButton);
    const refusal = await screen.findByText(/The voice for CAPTAIN is not installed/);
    expect(refusal).toHaveAttribute('role', 'alert');
    expect(within(refusal).getByRole('link', { name: 'Open Settings → Voice' })).toHaveAttribute('href', '/settings/voice');
    expect(renderFilmVoiceLines).toHaveBeenLastCalledWith('example', 'one', { contentHash: 'c'.repeat(64), baseRevision: 'r2' }, { silent: true });

    fireEvent.click(renderButton);
    expect(await screen.findByText('Bound 2 lines as the Dialogue track.')).toBeInTheDocument();
    expect(screen.getByText('Shot pier: lines run 1.4 s over')).toBeInTheDocument();
    expect(screen.getByText('Voice lines', { selector: 'p' })).toBeInTheDocument();
    expect(document.querySelector('audio[data-soundtrack="dialogue"]')).toHaveAttribute('src', '/data/music/film-dialogue-1.wav');
  });
});

describe('Film Dialogue track follow-ups', () => {
  const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
  const lines = [
    { shotId: 'pier', speaker: 'ME', text: 'My return.', startSec: 0, durationSec: 1.5 },
    { shotId: 'cabin', speaker: 'CAPTAIN', text: 'Come in.', startSec: 4, durationSec: 1 },
  ];
  const dialogue = (extra) => ({ role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: false, ...extra });
  const openWith = async (track) => {
    const source = filmVoiceSource(filmScript(draft.activeDraftBody).scenes, voices);
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{
      id: 'one', contentHash: 'c'.repeat(64), soundtrack: { revision: 'r1', voices, tracks: [track(source)] },
    }] });
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    await screen.findAllByRole('option', { name: 'alpha' });
  };

  it('warns once a spoken line changes, and shows nothing for a track without a signature', async () => {
    await openWith((source) => dialogue({ source, lines }));
    expect(screen.queryByText(/Voice lines are out of date/)).not.toBeInTheDocument();
    cleanup();
    await openWith(() => dialogue({ lines }));
    expect(screen.queryByText(/Voice lines are out of date/)).not.toBeInTheDocument();
    cleanup();
    await openWith((source) => dialogue({ source: `${source.slice(1)}0`, lines }));
    expect(screen.getByText(/Voice lines are out of date/)).toBeInTheDocument();
  });

  it('lengthens an overrunning shot in the unsaved script only', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'c'.repeat(64) }] });
    renderFilmVoiceLines.mockResolvedValueOnce({
      soundtrack: { revision: 'r2', voices, tracks: [dialogue({})] }, filename: 'film-dialogue-1.wav', lineCount: 2,
      overruns: [{ sceneId: 'pier', overSec: 1.2 }],
    });
    saveWritersRoomSoundtrack.mockImplementation(async (_id, _draftId, { tracks, voices: saved }) => ({ revision: 'r1', tracks, voices: saved }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    await screen.findAllByRole('option', { name: 'alpha' });
    fireEvent.change(screen.getByLabelText('ME'), { target: { value: 'piper:alpha' } });
    fireEvent.change(screen.getByLabelText('CAPTAIN'), { target: { value: 'piper:beta' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render voice lines' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Render voice lines' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Lengthen shot by 1.2 s' }));
    expect(screen.queryByRole('button', { name: 'Lengthen shot by 1.2 s' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save script' })).toBeEnabled();
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();
    const lengthened = draft.activeDraftBody.replace('[[SHOT pier 4s | Long lens.]]', '[[SHOT pier 5.2s | Long lens.]]');
    saveWritersRoomDraft.mockResolvedValueOnce({ ...draft, activeDraftBody: lengthened });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', lengthened, expect.anything()));
  });
});

describe('Film shot prompt', () => {
  it('saves an edited prompt on blur, keeps it across a shot change and clears it on Reset to script', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f1', filmLook, shots }));
    open('/film/example/shot/cabin');
    await screen.findByText('Come in.', { selector: 'blockquote' });
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    const input = screen.getByLabelText('Visual prompt for this shot');
    fireEvent.change(input, { target: { value: 'Slow push in.' } });
    fireEvent.blur(input);
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: null, shots: { cabin: { prompt: 'Slow push in.' } }, baseRevision: null,
    }, { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    fireEvent.click(screen.getByText('Prepare a frame or clip'));
    expect(screen.getByLabelText('Visual prompt for this shot').value).toBe('Slow push in.');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to script' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', {
      filmLook: null, shots: {}, baseRevision: 'f1',
    }, { silent: true }));
    expect(screen.getByLabelText('Visual prompt for this shot').value).toBe('INT. CABIN - DAY\nClose.\nA door opens.');
  });
});

describe('Film look and start/mid/end shot effects', () => {
  it('applies a shared Kodak film look to the Stage, supports per-shot overrides, and saves start/mid/end shot effects', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one' }] });
    let rev = 0;
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({
      revision: `f${++rev}`, filmLook, shots,
    }));
    open('/film/example');
    await screen.findByText('A boat drifts.');

    // Open Film Look tab, pick Kodak Vision3 500T from visual preset previews, and verify live Stage filter.
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 500T' }));
    const vision500t = filmLookPreset('kodak-vision3-500t');
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: vision500t, shots: {}, baseRevision: null,
    }, { silent: true }));
    expect(document.querySelector('[data-film-look="exact"]')).not.toBeNull();
    // Stage toggle lets the editor compare clean vs graded.
    const stageToggle = screen.getByRole('button', { name: 'Film look' });
    expect(stageToggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(stageToggle);
    expect(stageToggle).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelector('[data-film-look="exact"]')).toBeNull();
    fireEvent.click(stageToggle);
    expect(document.querySelector('[data-film-look="exact"]')).not.toBeNull();

    // Open Effects tab, add a mid-shot effect at the playhead and configure start/end cut effects.
    fireEvent.click(screen.getByRole('tab', { name: /Effects/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add Camera flash at the playhead' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', {
      filmLook: vision500t,
      shots: { pier: { glitches: [{ atSec: 0, style: 'camera-flash' }] } },
      baseRevision: 'f1',
    }, { silent: true }));
    // In-shot selection opens the shot's full start/mid/end effect controls (transitions, wipes, cut handover).
    expect(screen.getByLabelText('Effect in')).toBeInTheDocument();
    expect(screen.getByLabelText('Effect out')).toBeInTheDocument();
    expect(screen.getByLabelText('Into next shot')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Effect in'), { target: { value: 'push-left' } });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          wipeIn: { style: 'push-left' },
        }),
      }),
    }), { silent: true }));
    fireEvent.change(screen.getByLabelText('Into next shot'), { target: { value: 'fade-black' } });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          cutEffect: expect.objectContaining({ style: 'fade-black', enabled: true }),
        }),
      }),
    }), { silent: true }));
    // Stage renders both the glitch canvas and the cut-fade overlay for the saved shot effects.
    expect(document.querySelector('[data-testid="animatic-glitch"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="film-cut-fade"]')).not.toBeNull();

    // Per-shot film look override lets one shot use a different film stock (e.g. Super 8 Tri-X B&W).
    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Film look' }), { target: { value: 'super8-trix' } });
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({
      filmLook: vision500t,
      shots: expect.objectContaining({
        pier: expect.objectContaining({
          filmLook: filmLookPreset('super8-trix'),
        }),
      }),
    }), { silent: true }));
  });

  it('captures the live playhead video take frame for Film Look previews and preset tiles on video-only shots', async () => {
    const videoOnlyDraft = {
      id: 'video-only',
      title: 'Night Drive',
      activeDraftVersionId: 'one',
      drafts: [{ id: 'one' }],
      activeDraftBody: `Title: Night Drive

EXT. HIGHWAY - NIGHT

[[SHOT road 5s | Tracking shot.]]
[[TAKE highway.mp4 | Driving clip]]
Headlights sweep the asphalt.`,
    };
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,FILMPLAYHEAD');
    try {
      getWritersRoomWork.mockResolvedValue(videoOnlyDraft);
      open('/film/video-only');
      const video = await screen.findByLabelText('Driving clip');
      Object.defineProperties(video, {
        readyState: { value: 4, configurable: true },
        videoWidth: { value: 1920, configurable: true },
        videoHeight: { value: 1080, configurable: true },
      });
      fireEvent.loadedData(video);

      fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
      expect(await screen.findByTestId('film-look-image')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
      expect(screen.getByLabelText('Sample')).toHaveValue('');
      const kodakTile = screen.getByRole('button', { name: 'Kodak Vision3 500T' });
      expect(kodakTile.querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,FILMPLAYHEAD');
    } finally {
      toDataURL.mockRestore();
    }
  });
});

describe('Film 3D blocking', () => {
  const hash = 'a'.repeat(64);
  const work = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: hash }] };
  const saved = () => saveWritersRoomPreviz.mock.calls.at(-1)[2];

  it('builds cuts for every shot, plays them in 3D at the Stage playhead and keys people, a point of view and a camera', async () => {
    getWritersRoomWork.mockResolvedValue(work);
    let rev = 0;
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: `p${++rev}`, ...previz }));
    open('/film/example');
    await screen.findByText('A boat drifts.');

    fireEvent.click(screen.getByRole('tab', { name: /Blocking/ }));
    expect(await screen.findByText('0 of 2 shots blocked')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Build all cuts' }));
    await waitFor(() => expect(saveWritersRoomPreviz).toHaveBeenCalledWith('example', 'one', expect.objectContaining({ baseRevision: null, baseContentHash: hash }), { silent: true }));
    const built = saved().previz;
    expect(built.cast).toEqual([expect.objectContaining({ name: 'Captain', ingredientId: 'c-1' })]);
    expect(Object.keys(built.shots)).toEqual(['pier', 'cabin']);
    expect(await screen.findByText('2 of 2 shots blocked')).toBeInTheDocument();

    // A second instance of the same Catalog character gets its own ID and figure scale.
    fireEvent.change(screen.getByLabelText('Add from Cast'), { target: { value: 'c-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add instance' }));
    await waitFor(() => expect(saved().previz.cast).toHaveLength(2));
    expect(saved().baseRevision).toBe('p1');
    const [first, extra] = saved().previz.cast;
    expect(extra.id).not.toBe(first.id);
    fireEvent.change(screen.getByLabelText('Scale', { selector: `#film-cast-scale-${extra.id}` }), { target: { value: '0.5' } });
    fireEvent.blur(screen.getByLabelText('Scale', { selector: `#film-cast-scale-${extra.id}` }));
    await waitFor(() => expect(saved().previz.cast[1].scale).toBe(0.5));

    // The Stage switches to 3D at the same shot and steps with the shared transport.
    fireEvent.click(screen.getByRole('button', { name: '3D' }));
    expect(await screen.findByTestId('previz-frame')).toHaveTextContent(/^pier: Captain at /);
    fireEvent.click(screen.getByRole('button', { name: 'Bring in Captain 2' }));
    await waitFor(() => expect(saved().previz.shots.pier.blocking.map((track) => track.instanceId)).toEqual([first.id, extra.id]));
    expect(screen.getByTestId('previz-frame')).toHaveTextContent(/^pier: Captain, Captain 2 at /);

    // The first Captain holds the camera: a standing point of view at eye height, its holder hidden.
    fireEvent.change(screen.getByLabelText('Point of view'), { target: { value: first.id } });
    await waitFor(() => expect(saved().previz.shots.pier.holderId).toBe(first.id));
    expect(screen.getByTestId('previz-frame')).toHaveTextContent(/^pier: Captain 2 at /);
    expect(screen.getByText(/POV: Captain \(standing\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Key camera here' })).toBeDisabled();

    // A head-only glance keys at the playhead without turning the body.
    const turn = screen.getByLabelText('Head turn°', { selector: `#film-person-${extra.id}-head-yaw` });
    fireEvent.change(turn, { target: { value: '45' } });
    fireEvent.blur(turn);
    await waitFor(() => expect(saved().previz.shots.pier.blocking[1].keys[0]).toEqual(expect.objectContaining({ at: 0, facingDegrees: 0, head: { yaw: 45, pitch: 0, roll: 0 } })));

    // Leaving the holder out of the shot also ends their point of view, so the camera can be keyed again.
    fireEvent.click(screen.getByRole('button', { name: 'Leave Captain out' }));
    await waitFor(() => expect(saved().previz.shots.pier).toEqual(expect.objectContaining({ holderId: null, blocking: [expect.objectContaining({ instanceId: extra.id })] })));
    expect(screen.getByRole('button', { name: 'Key camera here' })).toBeEnabled();

    // Orbit looks around the set without changing the shot's camera; Take returns to the picture.
    fireEvent.click(screen.getByRole('button', { name: 'Orbit' }));
    expect(screen.getByTestId('previz-frame')).toHaveAttribute('data-orbit', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    await waitFor(() => expect(screen.getByTestId('previz-frame')).toHaveTextContent(/^cabin: /));
    fireEvent.change(screen.getByLabelText('Point of view'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('z', { selector: '#film-camera-pos-z' }), { target: { value: '9' } });
    fireEvent.blur(screen.getByLabelText('z', { selector: '#film-camera-pos-z' }));
    await waitFor(() => expect(saved().previz.shots.cabin.camera).toEqual([expect.objectContaining({ at: 0 })]));
    expect(saved().previz.shots.cabin.camera[0].position[2]).toBe(9);
    expect(screen.getByTestId('previz-frame')).toHaveTextContent(/ 9\.00$/);
    fireEvent.click(screen.getByRole('button', { name: 'Take' }));
    expect(screen.queryByTestId('previz-frame')).not.toBeInTheDocument();
    expect(screen.getByText('A door opens.')).toBeInTheDocument();
  });

  it('does not play provisional blocking and relinks it only to the selected explicit shot', async () => {
    const legacy = { camera: [{ at: 0, position: [10, 2, 9], target: [0, 1, 0], focalLengthMm: 57 }], blocking: [] };
    getWritersRoomWork.mockResolvedValue({ ...work, activeDraftBody: 'EXT. STAIRS\n\nA figure climbs.\n\n' + draft.activeDraftBody.slice(draft.activeDraftBody.indexOf('EXT. HARBOUR')),
      drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast: [], shots: { 'auto-1': legacy } } }] });
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: 'p10', ...previz }));
    const before = saveWritersRoomPreviz.mock.calls.length;
    open('/film/example/shot/auto-1');
    fireEvent.click(await screen.findByRole('tab', { name: /Blocking/ }));
    expect(screen.getByText(/Saved blocking is kept off the Stage/)).toHaveTextContent('auto-1');
    expect(screen.getByText(/Before blocking these shots, add a unique note/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '3D' }));
    expect(screen.queryByTestId('previz-frame')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Block this shot' })).not.toBeInTheDocument();
    expect(saveWritersRoomPreviz.mock.calls).toHaveLength(before);

    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    fireEvent.change(await screen.findByLabelText('Saved blocking'), { target: { value: 'auto-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Relink to this shot' }));
    await waitFor(() => expect(saved()).toEqual({ previz: { cast: [], shots: { pier: legacy } }, baseRevision: 'p9', baseContentHash: hash }));
    expect(await screen.findByTestId('previz-frame')).toHaveTextContent(/^pier: nobody at 10.00 2.00 9.00$/);
  });

  it('discards only the confirmed unassigned entry even when no destination shot exists', async () => {
    const cast = [{ id: 'i-captain', name: 'Captain' }];
    const other = { blocking: [] };
    const shots = { 'auto-1': { holderId: 'i-captain', blocking: [] }, 'auto-2': other };
    getWritersRoomWork.mockResolvedValue({ ...work, activeDraftBody: 'EXT. STAIRS\n\nA figure climbs.',
      drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast, shots } }] });
    saveWritersRoomPreviz.mockImplementation(async (_id, _draftId, { previz }) => ({ revision: 'p10', ...previz }));
    const before = saveWritersRoomPreviz.mock.calls.length;
    open('/film/example/shot/auto-1');
    fireEvent.click(await screen.findByRole('tab', { name: /Blocking/ }));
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
    getWritersRoomWork.mockResolvedValue({ ...work, drafts: [{ id: 'one', contentHash: hash, previz: { revision: 'p9', cast: [], shots: { gone: { blocking: [] } } } }] });
    saveWritersRoomPreviz.mockRejectedValueOnce(Object.assign(new Error('Blocking changed elsewhere'), { status: 409 }));
    open('/film/example');
    await screen.findByText('A boat drifts.');
    fireEvent.click(screen.getByRole('tab', { name: /Blocking/ }));
    expect(await screen.findByText(/Blocking for shots no longer in this draft: gone/)).toBeInTheDocument();
    const reads = getWritersRoomWork.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(saveWritersRoomPreviz).toHaveBeenCalledWith('example', 'one', { previz: { cast: [], shots: {} }, baseRevision: 'p9', baseContentHash: hash }, { silent: true }));
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(reads));
  });
});

describe('Film Development library', () => {
  const file = (id, overrides) => ({
    id, kind: 'map', title: id, version: 1, status: 'pending', mimeType: 'image/png', updatedAt: '2026-01-02T00:00:00Z',
    versions: [{ version: 1, status: 'pending', source: 'upload', createdAt: '2026-01-02T00:00:00Z' }], notes: [],
    links: { draftId: null, shotIds: [] }, ...overrides,
  });

  it('appears in a layout saved before the panel existed', async () => {
    // The Studio layout as saved by an earlier release: no Development tab anywhere.
    const saved = createDockSplit('root', 'row', [
      createDockPane('left-shots', ['shots', 'soundtrack'], 'shots'),
      createDockSplit('center-col', 'col', [
        createDockPane('center-stage', ['stage', 'script'], 'stage'),
        createDockPane('center-timeline', ['timeline'], 'timeline'),
      ], [0.62, 0.38]),
      createDockSplit('right-col', 'col', [
        createDockPane('right-takes', ['takes', 'blocking', 'effects', 'look'], 'takes'),
        createDockPane('right-cast', ['cast', 'guide'], 'cast'),
      ], [0.6, 0.4]),
    ], [0.21, 0.54, 0.25]);
    localStorage.setItem('portos.dock.film-studio.v1', JSON.stringify({ tree: saved, presetId: null }));
    try {
      getWritersRoomWork.mockResolvedValue(draft);
      open('/film/example/shot/pier');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Development/ }));
      expect(await screen.findByText('Maps, plans, references, comparisons and viewers')).toBeInTheDocument();
    } finally {
      localStorage.removeItem('portos.dock.film-studio.v1');
    }
  });

  it('imports a file linked to the shot, filters by shot, flags stale links and warns before a bundle export', async () => {
    devLibrary.current = { workId: 'example', updatedAt: null, devArtifacts: [
      file('Seating', { links: { draftId: null, shotIds: ['pier'] } }),
      file('Continuity', { kind: 'plan', mimeType: 'text/markdown', updatedAt: '2026-01-01T00:00:00Z', links: { draftId: 'wr-draft-gone', shotIds: ['gone'] } }),
    ] };
    uploadFilmDevelopmentFile.mockImplementation(async (_workId, _upload, fields) => {
      const artifact = file(fields.title, { kind: fields.kind, updatedAt: '2026-01-03T00:00:00Z', links: { draftId: null, shotIds: fields.shotIds || [] } });
      devLibrary.current = { ...devLibrary.current, devArtifacts: [artifact, ...devLibrary.current.devArtifacts] };
      return { library: devLibrary.current, artifact };
    });
    try {
      getWritersRoomWork.mockResolvedValue(draft);
      const saves = saveWritersRoomDraft.mock.calls.length;
      open('/film/example/shot/pier');
      await screen.findByText('A boat drifts.');
      fireEvent.click(screen.getByRole('tab', { name: /Development/ }));

      // Links that no longer resolve stay visible as such.
      expect(await screen.findByText('Shot gone · not in script')).toBeInTheDocument();
      expect(screen.getByText('Missing revision')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Shot pier · 1' }));
      expect(screen.getByRole('button', { name: /Open Seating/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Open Continuity/ })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'All · 2' }));
      expect(screen.getByRole('button', { name: /Open Continuity/ })).toBeInTheDocument();

      const wardrobe = new File(['fictional'], 'wardrobe.jpg', { type: 'image/jpeg' });
      fireEvent.change(screen.getByLabelText('Kind of file to import'), { target: { value: 'reference' } });
      fireEvent.change(screen.getByLabelText('Import development file'), { target: { files: [wardrobe] } });
      await waitFor(() => expect(uploadFilmDevelopmentFile).toHaveBeenCalledWith('example', wardrobe, { kind: 'reference', title: 'wardrobe', shotIds: ['pier'] }, { silent: true }));
      expect(await screen.findByRole('button', { name: /Open wardrobe/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Shot pier · 2' })).toBeInTheDocument();
      // The screenplay is not saved or changed by managing files.
      expect(saveWritersRoomDraft.mock.calls).toHaveLength(saves);
      expect(screen.getByText('A boat drifts.')).toBeInTheDocument();

      fireEvent.click(screen.getByText('Export bundle', { selector: 'summary' }));
      expect(screen.getByText(/3 Development files stay on this machine and are not included/)).toBeInTheDocument();
    } finally {
      devLibrary.current = null;
    }
  });
});

describe('Film changes made elsewhere', () => {
  const finishing = (revision) => ({ revision, filmLook: null, shots: {} });
  const base = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'a'.repeat(64), finishing: finishing('f1') }] };
  const edited = draft.activeDraftBody.replace('A boat drifts.', 'A boat sinks.');
  const typeInShot = (text) => {
    fireEvent.click(screen.getByRole('button', { name: 'Edit shot pier' }));
    fireEvent.change(screen.getByLabelText('Shot pier text'), { target: { value: text } });
  };

  it('tells the director why a Film Look edit was refused on a page with unsaved text and saves the next one against the refreshed revision', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    getWritersRoomWork.mockResolvedValue(base);
    saveWritersRoomFinishing.mockRejectedValueOnce(Object.assign(new Error('This film finishing changed elsewhere. Reload the draft to get the latest look and effects.'), { status: 409 }));
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f3', filmLook, shots }));
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sinks.');
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    getWritersRoomWork.mockResolvedValue({ ...base, drafts: [{ ...base.drafts[0], finishing: finishing('f2') }] });

    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 500T' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('This film finishing changed elsewhere'), expect.anything()));
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(1));

    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 250D' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2));
    expect(saveWritersRoomFinishing.mock.calls[1][2].baseRevision).toBe('f2');
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sinks.');
    toastError.mockRestore();
  });

  it('shows a draft saved elsewhere on an idle page without a reload', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example');
    await screen.findByText('A boat drifts.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await screen.findByText('A boat sinks.')).toBeInTheDocument();
    expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument();
  });

  it('ignores another work\'s change', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example');
    await screen.findByText('A boat drifts.');
    const reads = getWritersRoomWork.mock.calls.length;
    pushWorkChanged({ workId: 'other', draftId: 'one', part: 'body' });
    await act(async () => {});
    expect(getWritersRoomWork).toHaveBeenCalledTimes(reads);
  });

  it('keeps unsaved text, offers a choice, and discards it only on request', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await screen.findByText('Saved text changed elsewhere')).toBeInTheDocument();
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing (cannot save until reloaded)' }));
    expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');

    pushWorkChanged({ draftId: 'one', part: 'body' });
    fireEvent.click(await screen.findByRole('button', { name: 'Reload (discard mine)' }));
    await waitFor(() => expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument());
    expect(screen.getByText(/Saved in Writers Room/)).toBeInTheDocument();
    // The reload refetches asynchronously: open the editor only once the new text has rendered.
    await screen.findAllByText('A boat sinks.');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
    await waitFor(() => expect(screen.getByLabelText('Shot pier text').value).toContain('A boat sinks.'));
  });

  it('replays a render filed as a TAKE note onto unsaved text, so the next save carries the new baseline', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    const filed = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE pier-2.png | Render]]');
    const hash = 'c'.repeat(64);
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: filed, drafts: [{ ...base.drafts[0], contentHash: hash }] });
    pushWorkChanged({ draftId: 'one', part: 'body' });
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(1));
    await act(async () => {});
    expect(screen.getByLabelText('Shot pier text').value).toContain('A boat sails.');
    expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument();

    saveWritersRoomDraft.mockClear();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...base, activeDraftBody: filed.replace('A boat drifts.', 'A boat sails.') });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalled());
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('[[TAKE pier-2.png | Render]]');
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('A boat sails.');
    expect(saveWritersRoomDraft.mock.calls[0][2].baseDraft.contentHash).toBe(hash);
  });

  it('raises the banner again when a save is refused after Keep editing', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    pushWorkChanged({ draftId: 'one', part: 'body' });
    await screen.findByText('Saved text changed elsewhere');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing (cannot save until reloaded)' }));
    expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument();
    saveWritersRoomDraft.mockRejectedValueOnce(Object.assign(new Error('This draft changed elsewhere'), { status: 409, code: 'DRAFT_CONFLICT' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(await screen.findByText('Saved text changed elsewhere')).toBeInTheDocument();
  });

  it('merges a soundtrack saved elsewhere while the script has unsaved text', async () => {
    const track = (muted) => ({ role: 'score', filename: 'score.wav', label: 'score.wav', offsetSec: 0, gain: 1, muted });
    const withTrack = (revision, muted) => ({ ...base, drafts: [{ ...base.drafts[0], soundtrack: { revision, tracks: [track(muted)] } }] });
    getWritersRoomWork.mockResolvedValue(withTrack('r1', false));
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    expect(screen.getByLabelText('Mute Score')).not.toBeChecked();
    getWritersRoomWork.mockResolvedValue(withTrack('r2', true));
    pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
    await waitFor(() => expect(screen.getByLabelText('Mute Score')).toBeChecked());
    expect(screen.queryByText('Saved text changed elsewhere')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Shots/ }));
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');
  });

  it('previews a stills batch without queueing, queues it on confirm and shows each shot rendering across a reload', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: saved.id, drafts: [saved] };
    getWritersRoomWork.mockResolvedValue(work);
    // A reload: the queue still holds a still for pier.
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'old-job', shotId: 'pier', draftId: saved.id, status: 'running' }] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('pier')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    pushSocket('image-gen:completed', { generationId: 'old-job' });
    expect(within(row('pier')).queryByLabelText('Rendering a still')).toBeNull();

    const input = { draftVersionId: saved.id, expectedContentHash: saved.contentHash };
    previewFilmStills.mockResolvedValue({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', count: 1, perImageUsd: null, estimateUsd: null, shots: [{
      shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', hasTake: false, composed: true,
      prompt: 'A Journey. Close.\nA door opens.', promptAdditions: [{ id: 'scene-title', label: 'Work title', text: 'A Journey.' }],
      sentPrompt: 'A Journey. Close.\nA door opens.',
      skippedReferences: [{ name: 'Mara', filename: 'mara-sheet.png', reason: 'unsupported' }],
    }] });
    fireEvent.click(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' }));
    const panel = within(await screen.findByRole('region', { name: 'Render stills' }));
    expect(await panel.findByText('Render 1 still on Codex · gpt-image-2. No price estimate for this renderer.')).toBeInTheDocument();
    expect(previewFilmStills).toHaveBeenCalledWith('example', input, { silent: true });
    expect(panel.getByText('Composed from the script')).toBeInTheDocument();
    expect(panel.getByText("Mara's reference sheet is not sent: this renderer takes no more reference images.")).toBeInTheDocument();
    expect(queueFilmStills).not.toHaveBeenCalled();

    queueFilmStills.mockResolvedValueOnce({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', jobs: [{ jobId: 'new-job', shotId: 'cabin' }] });
    fireEvent.click(panel.getByRole('button', { name: 'Render 1 still' }));
    await waitFor(() => expect(queueFilmStills).toHaveBeenCalledWith('example', input, { silent: true }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Render stills' })).toBeNull();
    pushSocket('image-gen:failed', { generationId: 'new-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
  });

  it('leaves a shot whose still is queued out of the without-a-picture count and shows it failed with Retry failed and Cancel queued', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: saved.id, status: 'queued' }], failed: [] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (0)' })).toBeDisabled();
    const strip = within(screen.getByRole('status', { name: 'Stills in the queue' }));
    expect(strip.getByText('1 rendering')).toBeInTheDocument();

    pushSocket('image-gen:failed', { generationId: 'cabin-job', error: 'Provider said no' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    expect(within(row('cabin')).getByText('Still failed')).toHaveAttribute('title', 'Provider said no');
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' })).toBeEnabled();

    retryFailedFilmStills.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-job', shotId: 'cabin', retriedFrom: 'cabin-job' }] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(retryFailedFilmStills).toHaveBeenCalledTimes(1);
    expect(retryFailedFilmStills).toHaveBeenCalledWith('example');
    expect(within(row('cabin')).queryByText('Still failed')).toBeNull();

    cancelQueuedFilmStills.mockResolvedValueOnce({ canceled: 1 });
    fireEvent.click(strip.getByRole('button', { name: 'Cancel queued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    await waitFor(() => expect(cancelQueuedFilmStills).toHaveBeenCalledWith('example'));
    pushSocket('image-gen:canceled', { generationId: 'retry-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    expect(within(row('cabin')).queryByText('Still failed')).toBeNull();
  });

  it.each([
    ['still', listFilmStills],
    ['clip', listFilmClips],
  ])('moves a waiting %s with Run next and follows the queue as it reorders and starts jobs', async (noun, listJobs) => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    const job = (shotId, status) => ({ jobId: `${shotId}-job`, shotId, draftId: saved.id, status });
    const queueReads = (jobs) => listJobs.mockResolvedValueOnce({ jobs, failed: [] });
    queueReads([job('pier', 'queued'), job('cabin', 'queued')]);
    open('/film/example/shot/pier');
    const waitingShots = () => within(screen.getByRole('list', { name: `Waiting ${noun}s`, hidden: true })).getAllByRole('listitem', { hidden: true }).map((row) => row.querySelector('strong').textContent);
    await waitFor(() => expect(waitingShots()).toEqual(['pier', 'cabin']));

    let settle;
    runMediaJobNext.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    const button = screen.getByRole('button', { name: `Run next: ${noun} for shot cabin`, hidden: true });
    fireEvent.click(button);
    expect(runMediaJobNext).toHaveBeenCalledWith('cabin-job', { silent: true });
    expect(button).toBeDisabled();
    queueReads([job('cabin', 'queued'), job('pier', 'queued')]);
    pushSocket('media-jobs:changed', {});
    await waitFor(() => expect(waitingShots()).toEqual(['cabin', 'pier']));
    await act(async () => settle({ moved: true, position: 1 }));
    expect(screen.getByRole('button', { name: `Run next: ${noun} for shot cabin`, hidden: true })).toBeEnabled();

    // A started job can no longer be moved, but its shot is still rendering.
    queueReads([job('cabin', 'running'), job('pier', 'queued')]);
    pushSocket('media-jobs:changed', {});
    await waitFor(() => expect(waitingShots()).toEqual(['pier']));
    expect(within(screen.getByRole('status', { name: `${noun === 'still' ? 'Stills' : 'Clips'} in the queue` })).getByText('2 rendering')).toBeInTheDocument();
  });

  it('names how many failed stills changed since they failed, so the director queues them again from the batch', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockResolvedValueOnce({ jobs: [], failed: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: saved.id, status: 'failed', error: 'Refused' }] });
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => 'toast');
    open('/film/example/shot/pier');
    const strip = within(await screen.findByRole('status', { name: 'Stills in the queue' }));
    retryFailedFilmStills.mockResolvedValueOnce({ retried: 0, skipped: 1, failed: 0, jobs: [], changed: ['cabin'] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(retryFailedFilmStills).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('1 shot changed since they failed. Queue them again from the batch.'));
    toastInfo.mockRestore();
  });

  it('shows a spinner for every still a partly admitted batch queued, with the queue refusal', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    previewFilmStills.mockResolvedValue({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', count: 2, perImageUsd: null, estimateUsd: null, skipped: [], shots: ['pier', 'cabin'].map((shotId) => ({
      shotId, number: 1, heading: 'INT.', direction: '', hasTake: false, composed: true, prompt: 'A Journey.', promptAdditions: [], sentPrompt: 'A Journey.',
    })) });
    fireEvent.click(screen.getByRole('button', { name: 'Selected shots…' }));
    const panel = within(await screen.findByRole('region', { name: 'Render stills' }));
    fireEvent.click(panel.getByRole('checkbox', { name: /pier/ }));
    fireEvent.click(panel.getByRole('checkbox', { name: /cabin/ }));
    await panel.findByRole('button', { name: 'Render 2 stills' });
    queueFilmStills.mockRejectedValueOnce(Object.assign(new Error('Queued 2 of 3 stills: the media queue is full'), {
      context: { jobs: [{ jobId: 'j1', shotId: 'pier' }, { jobId: 'j2', shotId: 'cabin' }] },
    }));
    fireEvent.click(panel.getByRole('button', { name: 'Render 2 stills' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('Queued 2 of 3 stills: the media queue is full');
    expect(within(row('pier')).getByLabelText('Rendering a still')).toBeInTheDocument();
    expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument();
  });

  it('shows a failed read of the stills list as an error instead of nothing rendering', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockRejectedValueOnce(new Error('Queue unavailable'));
    open('/film/example/shot/pier');
    expect(await screen.findByText(/Could not read the stills in the render queue: Queue unavailable/)).toBeInTheDocument();
  });

  it('previews a clips batch with its price, needs a tick when the renderer has no price, and shows each clip rendering once queued', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    const clip = { shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', seconds: 6, clipSec: 6, prompt: 'A door opens.', promptAdditions: [], sentPrompt: 'A door opens.' };
    const priced = { draftId: saved.id, lane: 'fal', model: 'fal-ai/example', count: 1, skipped: [{ shotId: 'pier', reason: 'already has a clip' }], unpriced: 0, estimateUsd: 0.6, shots: [{ ...clip, costUsd: 0.6 }] };
    const unpriced = { ...priced, lane: 'grok', model: null, unpriced: 1, estimateUsd: null, shots: [{ ...clip, costUsd: null }] };
    previewFilmClips.mockImplementation(async (_id, input) => (input.lane === 'grok' ? unpriced : priced));

    fireEvent.click(screen.getByRole('button', { name: /^Clips for shots with a still/ }));
    const panel = within(await screen.findByRole('region', { name: 'Queue clips' }));
    // Nothing is previewed (or preselected) until the director chooses a renderer.
    expect(panel.getByLabelText('Renderer')).toHaveValue('');
    expect(previewFilmClips).not.toHaveBeenCalled();
    fireEvent.change(panel.getByLabelText('Renderer'), { target: { value: 'fal' } });
    fireEvent.change(panel.getByLabelText('Model'), { target: { value: panel.getByLabelText('Model').querySelectorAll('option')[1].value } });
    expect(await panel.findByText(/Queue 1 clip on .*About \$0\.60\./)).toBeInTheDocument();
    expect(panel.getByText('1 shot skipped')).toBeInTheDocument();
    expect(previewFilmClips).toHaveBeenLastCalledWith('example', expect.objectContaining({ draftVersionId: saved.id, lane: 'fal', onlyApproved: true }), { silent: true });
    expect(queueFilmClips).not.toHaveBeenCalled();

    fireEvent.change(panel.getByLabelText('Renderer'), { target: { value: 'grok' } });
    expect(await panel.findByText(/Price unknown for this renderer\./)).toBeInTheDocument();
    const queueButton = panel.getByRole('button', { name: 'Queue 1 clip' });
    expect(queueButton).toBeDisabled();
    fireEvent.click(panel.getByRole('checkbox', { name: /without a price estimate/ }));
    expect(queueButton).toBeEnabled();

    queueFilmClips.mockResolvedValueOnce({ draftId: saved.id, lane: 'grok', model: null, jobs: [{ jobId: 'clip-job', shotId: 'cabin' }] });
    fireEvent.click(queueButton);
    await waitFor(() => expect(queueFilmClips).toHaveBeenCalledWith('example', expect.objectContaining({ lane: 'grok', acceptUnpriced: true }), { silent: true }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    const strip = within(screen.getByRole('status', { name: 'Clips in the queue' }));
    expect(strip.getByText('1 rendering')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Queue clips' })).toBeNull();
    pushSocket('video-gen:completed', { generationId: 'clip-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a clip')).toBeNull();
  });

  it('shows a failed clip with Retry failed and queues it again', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmClips.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-clip', shotId: 'cabin', draftId: saved.id, status: 'running' }], failed: [] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    pushSocket('video-gen:failed', { generationId: 'cabin-clip', error: 'Provider said no' });
    const strip = within(screen.getByRole('status', { name: 'Clips in the queue' }));
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    retryFailedFilmClips.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-clip', shotId: 'cabin', retriedFrom: 'cabin-clip' }] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    expect(retryFailedFilmClips).toHaveBeenCalledWith('example');
    expect(retryFailedFilmStills).not.toHaveBeenCalled();

    cancelQueuedFilmClips.mockResolvedValueOnce({ canceled: 1 });
    fireEvent.click(strip.getByRole('button', { name: 'Cancel queued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    await waitFor(() => expect(cancelQueuedFilmClips).toHaveBeenCalledWith('example'));
    expect(cancelQueuedFilmStills).not.toHaveBeenCalled();
  });

  it('files a storyboard picture the director picks as a "Storyboard" take of the open shot', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listWritersRoomAnalyses.mockResolvedValue([
      { id: 'newer-failed', kind: 'script', status: 'failed' },
      { id: 'latest', kind: 'script', status: 'succeeded' },
    ]);
    getWritersRoomAnalysis.mockResolvedValue({
      id: 'latest', kind: 'script', status: 'succeeded',
      result: { scenes: [{ id: 'sc-1', heading: 'EXT. HARBOUR - DAY' }, { id: 'sc-2', heading: 'INT. CABIN - DAY' }, { id: 'sc-3', heading: 'No picture yet' }] },
      sceneImages: { 'sc-1': { filename: 'harbour.png' }, 'sc-2': { filename: 'cabin-board.png' } },
    });
    const onSave = saveWritersRoomDraft.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/cabin');
    fireEvent.click(await screen.findByRole('tab', { name: /Takes & Prompt/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'From storyboard' }));
    const pictures = within(await screen.findByRole('region', { name: 'Storyboard pictures' }));
    expect(await pictures.findByText('EXT. HARBOUR - DAY')).toBeInTheDocument();
    expect(listWritersRoomAnalyses).toHaveBeenCalledWith('example', { silent: true });
    expect(getWritersRoomAnalysis).toHaveBeenCalledWith('example', 'latest', { silent: true });
    expect(pictures.queryByText('No picture yet')).toBeNull();
    fireEvent.click(pictures.getByRole('button', { name: 'Use INT. CABIN - DAY as a take' }));
    // The pick is an unsaved script edit: the shot's TAKE notes now list it under the label "Storyboard".
    fireEvent.click(await screen.findByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const savedBody = onSave.mock.calls.at(-1)[1];
    expect(savedBody).toMatch(/\[\[SHOT cabin 6s \| Close\.\]\]\s*\n\s*\[\[TAKE cabin-board\.png \| Storyboard\]\]/);
    expect(savedBody).not.toContain('harbour.png');
  });

  it('asks for a saved script before rendering stills', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }] });
    open('/film/example/script/pier');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
    const text = screen.getByLabelText('Shot pier text');
    fireEvent.change(text, { target: { value: text.value.replace('drifts', 'docks') } });
    fireEvent.click(screen.getByRole('tab', { name: /Shots/ }));
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' })).toBeDisabled();
    expect(screen.getByText('Save the script before rendering stills.')).toBeInTheDocument();
    expect(previewFilmStills).not.toHaveBeenCalled();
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
