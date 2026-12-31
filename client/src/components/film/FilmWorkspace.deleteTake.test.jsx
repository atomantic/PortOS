import { useRef, useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const api = vi.hoisted(() => ({ deleteImage: vi.fn(), deleteVideoHistoryItem: vi.fn(), lookup: vi.fn() }));
vi.mock('../../services/apiImageVideo.js', async (original) => ({ ...await original(), deleteImage: api.deleteImage, deleteVideoHistoryItem: api.deleteVideoHistoryItem }));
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
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');
const { default: useFilmBodyEdits } = await import('./undo/useFilmBodyEdits.js');

const script = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE old.mp4 | Old]]\n[[TAKE good.mp4 | Good]]\n\n[[SHOT b 6s]]\nTwo.\n[[TAKE old.mp4]]';
const without = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE good.mp4 | Good]]\n\n[[SHOT b 6s]]\nTwo.\n';
const ownUse = { source: 'film', id: 'w1', label: 'Film', title: 'T', role: 'Shot a take', href: '/film/w1/shot/a' };
const otherUse = { source: 'mood-board', id: 'mb', label: 'Mood board', title: 'Moods', role: null, href: '/mood-boards/mb' };

function mount({ dirty = false } = {}) {
  const page = { body: script, onSave: vi.fn() };
  function Page() {
    const [body, setBody] = useState(script);
    page.body = body;
    const bodyRef = useRef(body);
    bodyRef.current = body;
    const savedBody = dirty ? '' : script;
    const savedBodyRef = useRef(savedBody);
    const [saveQuietly] = useState(() => () => page.onSave(page.body));
    const { editBody, dropDeletedTake, lastEdit } = useFilmBodyEdits({
      draft: { body, savedBody, setBody, bodyRef, savedBodyRef, saveQuietly }, activeDraftVersionId: 'v1', setScriptEditReset: vi.fn(),
    });
    page.lastEdit = lastEdit;
    return <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId="a" reading={false} dirty={body !== savedBody}
      onReplaceBody={vi.fn()} onChange={editBody} onDropDeleted={dropDeletedTake} onSave={vi.fn()} onView={vi.fn()}
      dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
      soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />;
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

// Uniquely catches a delete saving the director's other unsaved edits for them.
it('leaves a script with unsaved edits unsaved', async () => {
  const page = mount({ dirty: true });
  fireEvent.click((await ask()).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(page.body).toBe(without));
  expect(page.onSave).not.toHaveBeenCalled();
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
