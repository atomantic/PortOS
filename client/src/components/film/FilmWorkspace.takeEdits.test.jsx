import { useRef, useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { fieldChanges, restoreChanges } from './undo/settingChanges.js';

const api = vi.hoisted(() => ({ deleteImage: vi.fn(), deleteVideoHistoryItem: vi.fn(), trimVideo: vi.fn(), uploadVideo: vi.fn(), lookup: vi.fn() }));
vi.mock('../../services/apiImageVideo.js', async (original) => ({ ...await original(), deleteImage: api.deleteImage,
  deleteVideoHistoryItem: api.deleteVideoHistoryItem, trimVideo: api.trimVideo, uploadGalleryVideo: api.uploadVideo,getVideoGenModelContext: async () => ({ usableBackends: [], models: [] }) }));
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: async () => ({ pins: {} }) }) }));
vi.mock('../../services/apiMedia.js', async (original) => ({ ...await original(), lookupMediaUsages: api.lookup }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {} }) }));
vi.mock('../ui/Toast');
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels, layout }) => <div>{panels.find((panel) => panel.id === layout.activeTab).content}</div>,
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0], position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');
const { default: useFilmBodyEdits } = await import('./undo/useFilmBodyEdits.js');
const { hasUnsavedDefaultTake, shotChoices } = await import('./filmTakes.js');

const script = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE old.mp4 | Old]]\n[[TAKE good.mp4 | Good]]\n\n[[SHOT b 6s]]\nTwo.\n[[TAKE old.mp4]]';
const without = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE good.mp4 | Good]]\n\n[[SHOT b 6s]]\nTwo.\n';
const ownUse = { source: 'film', id: 'w1', label: 'Film', title: 'T', role: 'Shot a take', href: '/film/w1/shot/a' };
const otherUse = { source: 'mood-board', id: 'mb', label: 'Mood board', title: 'Moods', role: null, href: '/mood-boards/mb' };

const typed = script.replace('One.', 'One more.');

function mount() {
  const page = { body: script, onSave: vi.fn() };
  function Page() {
    const [body, setBody] = useState(script);
    page.body = body;
    const bodyRef = useRef(body);
    bodyRef.current = body;
    const [savedBody, setSavedBody] = useState(script);
    const savedBodyRef = useRef(savedBody);
    savedBodyRef.current = savedBody;
    const selfSave = useRef(null);
    const sentBodyRef = useRef(null);
    const [saveQuietly] = useState(() => () => {
      const { text } = selfSave.current;
      selfSave.current = { text, sent: true };
      sentBodyRef.current = text;
      page.onSave(text);
      setSavedBody(text);
    });
    const [settings, setSettings] = useState({});
    const [takes, setTakes] = useState({});
    page.takes = takes;
    const finishing = {
      available: true, shots: { a: settings },
      patchShot: (_, patch) => setSettings(prev => ({ ...prev, ...patch })),
      patchShotWithScript: (_, patch) => { setSettings(prev => ({ ...prev, ...patch })); return fieldChanges({ a: settings }, { a: { ...settings, ...patch } }); },
      restoreFields: (changes, direction) => setSettings(prev => restoreChanges({ a: prev }, changes, direction).a),
    };
    Object.assign(page, { settings, finishing });
    const { editBody, dropDeletedTake, autosaving, lastEdit, nextEdit } = useFilmBodyEdits({
      finishing,
      draft: { body, savedBody, setBody, bodyRef, savedBodyRef, selfSave, sentBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(),
    });
    page.lastEdit = lastEdit;
    page.type = editBody;
    return <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId="a" reading={false} dirty={body !== savedBody} autosaving={autosaving}
      finishing={finishing} lastEdit={lastEdit} nextEdit={nextEdit}
      onReplaceBody={vi.fn()} onChange={editBody} onDropDeleted={dropDeletedTake} onSave={vi.fn()} onView={vi.fn()}
      dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
      soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={takes} setTakes={setTakes} />;
  }
  render(<MemoryRouter><Page /></MemoryRouter>);
  return page;
}
const ask = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  const question = within(screen.getByRole('group', { name: 'Delete Old' }));
  await waitFor(() => expect(question.queryByText('Checking where it is used…')).toBeNull());
  return question;
};

beforeEach(() => {
  vi.clearAllMocks();
  api.lookup.mockResolvedValue({ items: { 'video:old': [ownUse] } });
  api.deleteVideoHistoryItem.mockResolvedValue({ ok: true, status: 'deleted' });
});

it('trims the dragged window of an alternate, then undoes and redoes the take and its in-point together', async () => {
  const page = mount();
  const pending = Promise.withResolvers();
  api.trimVideo.mockReturnValueOnce(pending.promise);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Shot editor' })); });
  const editor = within(screen.getByRole('dialog', { name: 'Shot editor' }));
  fireEvent.click(editor.getByRole('button', { name: /Good/ }));
  const video = editor.getByLabelText('Good');
  Object.defineProperties(video, { duration: { value: 8 }, readyState: { value: 4 } });
  fireEvent.loadedMetadata(video);
  const handle = editor.getByTestId('clip-window-handle');
  editor.getByTestId('clip-window-scrubber').getBoundingClientRect = () => ({ left: 0, width: 800 });
  for (const [event, clientX] of [['pointerdown', 100], ['pointermove', 175], ['pointerup', 175]]) {
    fireEvent(handle, new MouseEvent(event, { bubbles: true, clientX }));
  }
  expect(page.settings.clipStartSec).toBe(0.75);
  video.currentTime = 2;
  fireEvent.timeUpdate(video);
  fireEvent.click(editor.getByRole('button', { name: 'Trim to new take' }));
  expect(api.trimVideo).toHaveBeenCalledExactlyOnceWith('good', { startSec: 0.75, endSec: 4.75 }, { silent: true });
  expect(editor.getByRole('button', { name: 'Trimming…' })).toBeDisabled();
  await act(async () => { pending.resolve({ video: { filename: 'short.mp4' } }); });
  const trimmed = page.body;
  expect(filmScript(trimmed).scenes[0].takes.map(t => t.filename)).toEqual(['short.mp4', 'old.mp4', 'good.mp4']);
  expect(editor.getByLabelText('Trimmed')).toHaveAttribute('src', '/data/videos/short.mp4');
  expect(page.settings.clipStartSec).toBe(0);
  fireEvent.click(editor.getByRole('button', { name: 'Undo' }));
  expect(page.body).toBe(script);
  expect(page.settings.clipStartSec).toBe(0.75);
  fireEvent.click(editor.getByRole('button', { name: 'Redo' }));
  expect(page.body).toBe(trimmed);
  expect(page.settings.clipStartSec).toBe(0);
  // A start set by hand on the trimmed clip stays.
  act(() => { page.finishing.patchShot('a', { clipStartSec: 0.25 }); });
  fireEvent.click(editor.getByRole('button', { name: 'Undo' }));
  expect(page.body).toBe(script);
  expect(page.settings.clipStartSec).toBe(0.25);
});

// Uniquely catches a kept take staying ahead of its trimmed copy on the Stage, which disables Render MP4.
it('shows the trimmed clip on the Stage after keeping a take and trimming it, so the cut can render', async () => {
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:tried', revokeObjectURL: () => {} }));
  api.uploadVideo.mockResolvedValue({ filename: 'kept.mp4' });
  api.trimVideo.mockResolvedValue({ video: { filename: 'short.mp4' } });
  const page = mount();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Shot editor' })); });
  const dialog = screen.getByRole('dialog', { name: 'Shot editor' });
  const editor = within(dialog);
  fireEvent.change(dialog.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'mine.mp4', { type: 'video/mp4' })] } });
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Keep this take' })); });
  expect(shotChoices(filmScript(page.body).scenes[0], page.takes)[0].src).toBe('/data/videos/kept.mp4');
  const video = editor.getByLabelText('mine.mp4');
  Object.defineProperties(video, { duration: { value: 8 }, readyState: { value: 4 } });
  fireEvent.loadedMetadata(video);
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Trim to new take' })); });
  const { scenes } = filmScript(page.body);
  expect(shotChoices(scenes[0], page.takes)[0].filename).toBe('short.mp4');
  expect(hasUnsavedDefaultTake(scenes, page.takes)).toBe(false);
  vi.unstubAllGlobals();
});

// Uniquely catches a trim that is refused, or waits for Save script, after typing (#28720).
it('saves the trimmed clip with what was typed before it', async () => {
  const page = mount();
  api.trimVideo.mockResolvedValue({ video: { filename: 'short.mp4' } });
  act(() => page.type(typed));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Shot editor' })); });
  const editor = within(screen.getByRole('dialog', { name: 'Shot editor' }));
  const video = editor.getByLabelText('Old');
  Object.defineProperties(video, { duration: { value: 8 }, readyState: { value: 4 } });
  fireEvent.loadedMetadata(video);
  await act(async () => { fireEvent.click(editor.getByRole('button', { name: 'Trim to new take' })); });
  const trimmed = typed.replace('One more.', 'One more.\n[[TAKE short.mp4 | Trimmed]]');
  expect(page.onSave.mock.calls).toEqual([[trimmed]]);
  act(() => page.lastEdit.undo());
  expect(page.lastEdit.label).toBe('Script typing');
  act(() => page.lastEdit.undo());
  expect(page.onSave.mock.calls).toEqual([[trimmed], [typed], [script]]);
});

// Uniquely catches a deleted clip staying listed in the saved script, or the shot's own listing blocking its delete.
it('asks first, deletes the file, and saves the script without it, with nothing left to undo that names it', async () => {
  const page = mount();
  fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
  expect(page.lastEdit.label).toBe('Reject take');
  act(() => page.lastEdit.undo());
  page.onSave.mockClear();
  const question = await ask();
  expect(question.getByText('is in use on this shot now.')).toBeVisible();
  expect(api.deleteVideoHistoryItem).not.toHaveBeenCalled();
  fireEvent.click(question.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(page.body).toBe(without));
  expect(api.deleteVideoHistoryItem).toHaveBeenCalledWith('old', expect.objectContaining({ force: true }));
  await waitFor(() => expect(page.onSave.mock.calls).toEqual([[without]]));
  expect(page.lastEdit).toBeNull();
});

// Uniquely catches a delete that saves typed text with no way back, or a way back that lists the deleted file (#28720).
it('saves the script without the deleted file together with what was typed, which Undo takes back alone', async () => {
  const page = mount();
  act(() => page.type(typed));
  fireEvent.click((await ask()).getByRole('button', { name: 'Delete' }));
  const typedWithout = without.replace('One.', 'One more.');
  await waitFor(() => expect(page.onSave.mock.calls).toEqual([[typedWithout]]));
  expect(page.lastEdit.label).toBe('Script typing');
  act(() => page.lastEdit.undo());
  expect(page.onSave.mock.calls).toEqual([[typedWithout], [without]]);
  expect(page.lastEdit).toBeNull();
});

// Uniquely catches the take leaving the script while its file still exists, and other uses going unmentioned.
it('names other places that use the file, and keeps the take when the delete is refused, pending or cancelled', async () => {
  api.lookup.mockResolvedValue({ items: { 'video:old': [ownUse, otherUse] } });
  const page = mount();
  let question = await ask();
  expect(question.getByRole('link', { name: 'Mood board · Moods' })).toBeVisible();
  expect(question.queryByText(/Shot a take/)).toBeNull();
  fireEvent.click(question.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('group', { name: 'Delete Old' })).toBeNull();
  for (const answer of [() => Promise.reject(new Error('Disk is read-only')), async () => ({ status: 'pending', peerName: 'Example Peer' })]) {
    api.deleteVideoHistoryItem.mockImplementationOnce(answer);
    question = await ask();
    await act(async () => { fireEvent.click(question.getByRole('button', { name: 'Delete anyway' })); });
  }
  expect(api.deleteVideoHistoryItem).toHaveBeenCalledTimes(2);
  expect(page.body).toBe(script);
});

// Uniquely catches a failed check reading as "used nowhere".
it('says when it could not check where the file is used', async () => {
  api.lookup.mockRejectedValue(new Error('offline'));
  mount();
  expect((await ask()).getByRole('button', { name: 'Delete anyway' })).toBeVisible();
});
