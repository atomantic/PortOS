import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from '../lib/router/index.js';

vi.mock('../components/threads/AddToThreadButton.jsx', () => ({ default: ({ kind, id }) => <button type="button" data-testid="thread-add" data-kind={kind} data-id={id}>Add to thread</button> }));
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...(await importOriginal()), listThreads: vi.fn(async () => ({ threads: [] })) }));
vi.mock('../services/apiUniverseBuilder.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listUniverseNames: vi.fn(async () => [{ id: 'u1', name: 'Alpha' }]),
}));
vi.mock('../services/apiWritersRoom', async (importOriginal) => ({
  ...await importOriginal(),
  listWritersRoomFolders: vi.fn(async () => []),
  listWritersRoomWorks: vi.fn(async () => ({ items: [], total: 0, nextCursor: null })),
  getWritersRoomWork: vi.fn(),
  createWritersRoomWork: vi.fn(async () => ({ id: 'work-new' })),
}));
// The editor and its cast panel have their own suites and fetch on mount; this
// file is about which work the page opens.
vi.mock('../components/writers-room/WorkEditor', () => ({ default: ({ work }) => <h2>{`Editing ${work.title}`}</h2> }));
vi.mock('../components/CatalogCastPanel', () => ({ default: () => null }));

import WritersRoom from './WritersRoom';
import { listWritersRoomFolders, listWritersRoomWorks, getWritersRoomWork, createWritersRoomWork } from '../services/apiWritersRoom';
import { listThreads } from '../services/apiBrainThreads.js';
import { getRecordTitles } from '../lib/recordTitles.js';

describe('WritersRoom empty state', () => {
  it('shows a retriable error when the folder list fails to load', async () => {
    listWritersRoomFolders.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    render(<MemoryRouter><WritersRoom /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load folders');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('opens the existing New work form from the unselected work pane', async () => {
    render(
      <MemoryRouter initialEntries={['/writers-room']}>
        <Routes>
          <Route path="/writers-room" element={<WritersRoom />} />
          <Route path="/writers-room/works/:workId" element={<div>New work opened</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const main = screen.getByRole('region', { name: 'Work editor' });
    expect(await within(main).findByText('Create a work or pick one from the library to start writing.')).toBeInTheDocument();
    expect(within(main).queryByText(/Write for 10/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
    expect(screen.getByRole('textbox', { name: 'Folder name' })).toBeInTheDocument();
    fireEvent.click(within(main).getByRole('button', { name: 'New work' }));

    expect(await screen.findByRole('textbox', { name: 'Work title' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Work title' })).toHaveFocus();
    expect(screen.queryByRole('textbox', { name: 'Folder name' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Work kind' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Work title' }), { target: { value: 'A new draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('New work opened')).toBeInTheDocument();
  });
});


it('loads 50 works, appends on demand, and restarts an expired snapshot', async () => {
  listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'a', title: 'First work' }], total: 2, nextCursor: 'page-two' })
    .mockResolvedValueOnce({ items: [{ id: 'b', title: 'Second work' }], total: 3, nextCursor: 'page-three' })
    .mockRejectedValueOnce(Object.assign(new Error('Library page expired. Restart the library to continue.'), { code: 'CURSOR_EXPIRED' }))
    .mockResolvedValueOnce({ items: [{ id: 'c', title: 'Fresh work' }], total: 1, nextCursor: null });
  render(<MemoryRouter><WritersRoom /></MemoryRouter>);
  expect(await screen.findByText('First work')).toBeInTheDocument();
  expect(screen.queryByText('Second work')).toBeNull();
  expect(listWritersRoomWorks).toHaveBeenLastCalledWith({ limit: 50, cursor: null }, expect.objectContaining({ silent: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Load more works' }));
  expect(await screen.findByText('Second work')).toBeInTheDocument();
  expect(screen.getByText('First work')).toBeInTheDocument();
  expect(listWritersRoomWorks).toHaveBeenLastCalledWith({ limit: 50, cursor: 'page-two' }, expect.anything());
  fireEvent.click(screen.getByRole('button', { name: 'Load more works' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry loading' }));
  expect(await screen.findByText('Fresh work')).toBeInTheDocument();
  expect(screen.queryByText('First work')).toBeNull();
  expect(listWritersRoomWorks).toHaveBeenLastCalledWith({ limit: 50, cursor: null }, expect.anything());
});

describe('WritersRoom open work failures', () => {
  const renderAt = (path) => render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/writers-room" element={<WritersRoom />} />
        <Route path="/writers-room/works/:workId" element={<WritersRoom />} />
      </Routes>
    </MemoryRouter>,
  );

  it('shows a not-found panel for a missing work and returns to the library', async () => {
    getWritersRoomWork.mockRejectedValueOnce(Object.assign(new Error('Invalid work id'), { status: 400 }));
    renderAt('/writers-room/works/gone');
    expect(await screen.findByText('This work no longer exists')).toBeInTheDocument();
    expect(screen.queryByText('No work selected')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to library' }));
    expect(await screen.findByText('No work selected')).toBeInTheDocument();
  });

  it('returns to the library when Back interrupts a work that is still loading', async () => {
    getWritersRoomWork.mockReturnValueOnce(new Promise(() => {}));
    render(
      <MemoryRouter initialEntries={['/writers-room/works/slow']}>
        <Link to="/writers-room">leave</Link>
        <Routes>
          <Route path="/writers-room" element={<WritersRoom />} />
          <Route path="/writers-room/works/:workId" element={<WritersRoom />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Loading work…')).toBeInTheDocument();
    fireEvent.click(screen.getByText('leave'));
    expect(await screen.findByText('No work selected')).toBeInTheDocument();
    expect(screen.queryByText('Loading work…')).toBeNull();
  });

  it('puts the open work title in Recent', async () => {
    localStorage.clear();
    getWritersRoomWork.mockResolvedValueOnce({ id: 'w9', title: 'Harbor draft', drafts: [], activeDraftVersionId: null });
    renderAt('/writers-room/works/w9');
    expect(await screen.findByRole('heading', { name: 'Editing Harbor draft' })).toBeInTheDocument();
    await waitFor(() => expect(getRecordTitles()['/writers-room/works/w9']).toBe('Harbor draft'));
  });

  it('offers Retry after a failed read and opens the work once it recovers', async () => {
    getWritersRoomWork
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 503 }))
      .mockResolvedValueOnce({ id: 'w1', title: 'Recovered', drafts: [], activeDraftVersionId: null });
    renderAt('/writers-room/works/w1');
    expect(await screen.findByText("Couldn't open this work")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Editing Recovered' })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't open this work")).toBeNull();
    expect(getWritersRoomWork).toHaveBeenCalledTimes(2);
  });

  it('offers Add to thread for the open work under the work kind', async () => {
    getWritersRoomWork.mockResolvedValueOnce({ id: 'w9', title: 'Harbor draft', drafts: [], activeDraftVersionId: null });
    renderAt('/writers-room/works/w9');
    const button = await screen.findByTestId('thread-add');
    expect(button.dataset.kind).toBe('work');
    expect(button.dataset.id).toBe('w9');
  });

  it('links the conversation the open work came from', async () => {
    listThreads.mockResolvedValueOnce({ threads: [{ id: 't', status: 'open', refs: [
      { kind: 'brain.memory', id: 'mem-1', label: 'Harbor conversation' }, { kind: 'work', id: 'w9', label: 'Harbor draft' },
    ] }] });
    getWritersRoomWork.mockResolvedValueOnce({ id: 'w9', title: 'Harbor draft', drafts: [], activeDraftVersionId: null });
    renderAt('/writers-room/works/w9');
    expect(await screen.findByRole('link', { name: 'Harbor conversation' })).toHaveAttribute('href', '/brain/memory/memories/mem-1');
  });
});

describe('WritersRoom library opening', () => {
  function BackButton() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>Go back</button>;
  }
  const renderAt = (entries) => render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <BackButton />
      <Routes>
        <Route path="/elsewhere" element={<div>Elsewhere page</div>} />
        <Route path="/writers-room" element={<WritersRoom />} />
        <Route path="/writers-room/works/:workId" element={<WritersRoom />} />
      </Routes>
    </MemoryRouter>,
  );

  it('opens the most recently edited work when the URL names none', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'new', title: 'Newest' }, { id: 'old', title: 'Older' }], total: 2, nextCursor: null });
    getWritersRoomWork.mockResolvedValueOnce({ id: 'new', title: 'Newest' });
    renderAt(['/writers-room']);
    expect(await screen.findByText('Editing Newest')).toBeInTheDocument();
    expect(getWritersRoomWork).toHaveBeenCalledWith('new', expect.anything());
    expect(screen.queryByText('No work selected')).toBeNull();
  });

  it('keeps a work named in the URL over the most recently edited one', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'new', title: 'Newest' }], total: 1, nextCursor: null });
    getWritersRoomWork.mockResolvedValueOnce({ id: 'old', title: 'Older' });
    renderAt(['/writers-room/works/old']);
    expect(await screen.findByText('Editing Older')).toBeInTheDocument();
    expect(getWritersRoomWork).not.toHaveBeenCalledWith('new', expect.anything());
  });

  it('replaces the bare library URL so Back leaves the page instead of looping', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'new', title: 'Newest' }], total: 1, nextCursor: null });
    getWritersRoomWork.mockResolvedValueOnce({ id: 'new', title: 'Newest' });
    renderAt(['/elsewhere', '/writers-room']);
    expect(await screen.findByText('Editing Newest')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(await screen.findByText('Elsewhere page')).toBeInTheDocument();
  });

  it('does not treat a failed library load as having no works', async () => {
    listWritersRoomWorks.mockRejectedValueOnce(new Error('offline'));
    renderAt(['/writers-room']);
    expect(await screen.findByText("Couldn't load your works")).toBeInTheDocument();
    expect(screen.queryByText('No work selected')).toBeNull();
    expect(getWritersRoomWork).not.toHaveBeenCalled();
  });

  it('keeps ?universeId= on the library, opens the new work form attached to that universe, and forwards universeId on create', async () => {
    listWritersRoomWorks.mockResolvedValueOnce({ items: [{ id: 'existing', title: 'Existing' }], total: 1, nextCursor: null });
    createWritersRoomWork.mockResolvedValueOnce({ id: 'work-u1', title: 'Alpha Story', universeId: 'u1' });
    getWritersRoomWork.mockResolvedValueOnce({ id: 'work-u1', title: 'Alpha Story', universeId: 'u1', drafts: [], activeDraftVersionId: null });
    renderAt(['/writers-room?universeId=u1']);
    expect(await screen.findByRole('textbox', { name: 'Work title' })).toBeInTheDocument();
    expect(await screen.findByText(/New draft in Alpha/)).toBeInTheDocument();
    expect(getWritersRoomWork).not.toHaveBeenCalledWith('existing', expect.anything());
    fireEvent.change(screen.getByRole('textbox', { name: 'Work title' }), { target: { value: 'Alpha Story' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createWritersRoomWork).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Alpha Story',
      universeId: 'u1',
    }), expect.objectContaining({ silent: true })));
    const universeLink = await screen.findByRole('link', { name: /Alpha/ });
    expect(universeLink).toHaveAttribute('href', '/universes/u1');
  });
});
