import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import Brain from '../../../pages/Brain';

vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));
vi.mock('../../../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});
vi.mock('../../../services/apiBrain.js', () => ({
  getBrainSummary: vi.fn().mockResolvedValue({ counts: {}, needsReview: 0 }),
  getBrainSettings: vi.fn().mockResolvedValue({}),
}));

// ThreadSourceClosedAction imports apiBrainThreads.js directly, not the barrel (#16813),
// so both mocks share one updateThread fn.
const threadApi = vi.hoisted(() => ({ updateThread: vi.fn() }));
vi.mock('../../../services/apiBrainThreads.js', () => ({ updateThread: threadApi.updateThread , listThreads: vi.fn(), getThread: vi.fn(), createThread: vi.fn(), deleteThread: vi.fn(), addThreadRef: vi.fn(), removeThreadRef: vi.fn() }));
vi.mock('../../ui/Toast');

import { listThreads, getThread, updateThread, createThread, addThreadRef, deleteThread } from '../../../services/apiBrainThreads.js';
import ThreadsTab from './ThreadsTab';
import socket from '../../../services/socket';

const FAR_FUTURE = '2999-01-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';

const ROWS = [
  { id: 'pin', title: 'Pinned loop', status: 'open', pinned: true, refs: [], tags: [] },
  { id: 'late', title: 'Overdue loop', status: 'open', dueAt: PAST, refs: [{ kind: 'url', id: 'https://example.com' }], tags: ['ops'] },
  { id: 'op', title: 'Plain loop', status: 'open', nextAction: 'Call back', dueAt: FAR_FUTURE, refs: [], tags: [] },
  { id: 'wait', title: 'Waiting loop', status: 'waiting', waitingOn: 'Acme Corp', refs: [], tags: [] },
];
const DONE_ROW = { id: 'done', title: 'Finished loop', status: 'done', refs: [], tags: [] };

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const RESOLVED = [{ kind: 'url', id: 'https://example.com', label: 'example', url: 'https://example.com', resolved: true }];

function Location() {
  return <output data-testid="location">{useLocation().search}</output>;
}

const renderTab = (entry = '/brain/threads') =>
  render(<MemoryRouter initialEntries={[entry]}><ThreadsTab /><Location /></MemoryRouter>);

describe('ThreadsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listThreads.mockResolvedValue({ threads: ROWS, total: ROWS.length });
    getThread.mockImplementation(async (id) => ({ ...ROWS.find((r) => r.id === id), notes: 'body', resolvedRefs: RESOLVED }));
  });

  afterEach(() => vi.restoreAllMocks());

  it('refreshes the list and clean drawer on events, preserving a draft typed during a pending refresh', async () => {
    renderTab('/brain/threads?thread=op');
    const title = await screen.findByLabelText('Title');
    const updated = { ...ROWS[2], title: 'External edit', notes: 'body', resolvedRefs: RESOLVED };
    listThreads.mockResolvedValue({ threads: [updated], total: 1 });
    getThread.mockResolvedValue(updated);
    await act(async () => socket.emit('brain:threads:changed', { id: 'op' }));
    expect(title).toHaveValue('External edit');
    expect(within(document.getElementById('brain-threads-all')).getByText('External edit')).toBeTruthy();

    const pending = deferred();
    getThread.mockReturnValueOnce(pending.promise);
    await act(async () => socket.emit('brain:threads:changed', { id: 'op' }));
    fireEvent.change(title, { target: { value: 'Local draft' } });
    await act(async () => pending.resolve({ ...updated, title: 'Later external edit' }));
    expect(title).toHaveValue('Local draft');
    const reads = getThread.mock.calls.length;
    await act(async () => socket.emit('brain:threads:changed', { id: 'op' }));
    expect(getThread).toHaveBeenCalledTimes(reads);
    expect(title).toHaveValue('Local draft');
  });

  it('reconciles list and selected record on reconnect and keeps previous rows on failure', async () => {
    renderTab('/brain/threads?thread=op');
    await screen.findByLabelText('Title');
    const updated = { ...ROWS[2], title: 'Reconnected loop', notes: 'body', resolvedRefs: [] };
    listThreads.mockResolvedValueOnce({ threads: [updated], total: 1 });
    getThread.mockResolvedValueOnce(updated);
    await act(async () => socket.emit('connect'));
    expect(screen.getByLabelText('Title')).toHaveValue('Reconnected loop');
    expect(within(document.getElementById('brain-threads-all')).getByText('Reconnected loop')).toBeTruthy();
    listThreads.mockRejectedValueOnce(new Error('offline'));
    await act(async () => socket.emit('brain:threads:changed', { id: 'other' }));
    expect(screen.getByText('Threads are unavailable')).toBeTruthy();
    expect(within(document.getElementById('brain-threads-all')).getByText('Reconnected loop')).toBeTruthy();
    expect(getThread).toHaveBeenCalledTimes(2);

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    const visible = { ...updated, title: 'Visible loop' };
    listThreads.mockResolvedValueOnce({ threads: [visible], total: 1 });
    getThread.mockResolvedValueOnce(visible);
    visibility.mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByLabelText('Title')).toHaveValue('Visible loop');
    expect(within(document.getElementById('brain-threads-all')).getByText('Visible loop')).toBeTruthy();
  });

  it('asks the server for the working set and groups it pinned / overdue / open / waiting', async () => {
    renderTab();
    await screen.findByText('Pinned loop');
    const groupTitles = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent.trim());
    expect(groupTitles).toEqual(['Pinned 1', 'Overdue 1', 'Open 1', 'Waiting 1']);
    expect(screen.getByText('Waiting on Acme Corp')).toBeTruthy();
    // One request for exactly the non-terminal statuses — never the archive filtered here.
    expect(listThreads).toHaveBeenCalledWith({ q: '', tag: '', status: 'open,waiting,someday' }, { silent: true });
  });

  it('reads the status, tag and search filters from the URL and sends them to the server', async () => {
    listThreads.mockResolvedValue({ threads: [DONE_ROW], total: 1 });
    renderTab('/brain/threads?status=done&tag=ops&q=fin');
    await screen.findByText('Finished loop');
    expect(listThreads).toHaveBeenCalledWith({ q: 'fin', tag: 'ops', status: 'done' }, { silent: true });
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent.trim())).toEqual(['Done 1']);
  });

  it('opens the drawer for the thread named in the URL on load', async () => {
    renderTab('/brain/threads?thread=late&threadTab=links');
    await screen.findByRole('dialog');
    expect(getThread).toHaveBeenCalledWith('late', { silent: true });
    // The Links tab renders the hydrated ref with its click-through.
    const chip = await screen.findByText('example');
    expect(chip.closest('a')).toHaveAttribute('href', 'https://example.com');
  });

  it('puts the selected thread in the URL when a row is clicked, not in local state', async () => {
    renderTab();
    fireEvent.click(await screen.findByText('Plain loop'));
    expect(screen.getByTestId('location').textContent).toBe('?thread=op');
    await screen.findByRole('dialog');
    // The drawer shell mounts before its asynchronous record hydration.
    expect(await screen.findByDisplayValue('Call back')).toBeTruthy();
  });

  it('checks a thread off in place without refetching the list', async () => {
    updateThread.mockResolvedValue({ ...ROWS[2], status: 'done', closedAt: FAR_FUTURE });
    renderTab();
    await screen.findByText('Plain loop');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark "Plain loop" done' })); });
    expect(updateThread).toHaveBeenCalledWith('op', { status: 'done' }, { silent: true });
    await waitFor(() => expect(screen.queryByText('Plain loop')).toBeNull());
    expect(listThreads).toHaveBeenCalledTimes(1);
  });

  it('completes a source-closed thread explicitly from its drawer and preserves hydrated links', async () => {
    const thread = { ...ROWS[2], externalState: 'closed', notes: 'body', resolvedRefs: RESOLVED };
    getThread.mockResolvedValue(thread);
    let finish;
    updateThread.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderTab('/brain/threads?thread=op');
    const dialog = within(await screen.findByRole('dialog'));
    const complete = await dialog.findByRole('button', { name: 'Mark "Plain loop" done' });
    expect(updateThread).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: 'My title' } });
    expect(complete).toBeDisabled();
    fireEvent.change(dialog.getByLabelText('Title'), { target: { value: thread.title } });
    fireEvent.click(complete);
    expect(complete).toBeDisabled();
    expect(dialog.getByLabelText('Title')).toBeDisabled();
    expect(updateThread).toHaveBeenCalledWith('op', { status: 'done' }, { silent: true });
    await act(async () => { finish({ ...ROWS[2], notes: 'body', externalState: 'closed', status: 'done' }); });
    expect(dialog.getByLabelText('Status')).toHaveValue('done');
    expect(dialog.queryByText('Source closed — mark done?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark "Plain loop" done' })).toBeNull();
    fireEvent.click(dialog.getByRole('tab', { name: 'Links' }));
    expect(await dialog.findByText('example')).toBeTruthy();
    expect(listThreads).toHaveBeenCalledTimes(1);
  });

  it('does not replace a different drawer when completion finishes after navigation', async () => {
    getThread.mockImplementation(async (id) => ({ ...ROWS.find((r) => r.id === id), externalState: 'closed', notes: 'body', resolvedRefs: RESOLVED }));
    let finish;
    updateThread.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    renderTab('/brain/threads?thread=op');
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(await dialog.findByRole('button', { name: 'Mark "Plain loop" done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close thread' }));
    fireEvent.click(screen.getByText('Waiting loop'));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Waiting loop'));
    await act(async () => { finish({ ...ROWS[2], status: 'done' }); });
    expect(screen.getByLabelText('Title')).toHaveValue('Waiting loop');
    expect(screen.getByLabelText('Status')).toHaveValue('waiting');
  });

  it('creates a thread from the capture box and opens it', async () => {
    createThread.mockResolvedValue({ id: 'new', title: 'Chase invoice', status: 'open', refs: [], tags: [] });
    renderTab();
    await screen.findByText('Pinned loop');
    fireEvent.change(screen.getByLabelText('New thread'), { target: { value: 'Chase invoice' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
    expect(createThread).toHaveBeenCalledWith({ title: 'Chase invoice' }, { silent: true });
    expect(screen.getByTestId('location').textContent).toBe('?thread=new');
  });

  it('debounces the search box into the URL instead of fetching per keystroke', async () => {
    vi.useFakeTimers();
    try {
      renderTab();
      await act(async () => { await Promise.resolve(); });
      fireEvent.change(screen.getByLabelText('Search threads'), { target: { value: 'r' } });
      fireEvent.change(screen.getByLabelText('Search threads'), { target: { value: 're' } });
      expect(listThreads).toHaveBeenCalledTimes(1);
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(screen.getByTestId('location').textContent).toBe('?q=re');
      expect(listThreads).toHaveBeenCalledTimes(2);
      expect(listThreads).toHaveBeenLastCalledWith({ q: 're', tag: '', status: 'open,waiting,someday' }, { silent: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes an unavailable list from a successful empty list and retries the failed read', async () => {
    listThreads.mockRejectedValueOnce(new Error('temporary outage'));
    renderTab();

    expect(await screen.findByText('Threads are unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Nothing tracked yet — add the first open loop above.')).toBeNull();

    listThreads.mockResolvedValueOnce({ threads: ROWS, total: ROWS.length });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });

    expect(await screen.findByText('Pinned loop')).toBeInTheDocument();
    expect(screen.queryByText('Threads are unavailable')).toBeNull();
  });

  it('does not render the previous filter when the next filter fails', async () => {
    renderTab();
    await screen.findByText('Plain loop');

    listThreads.mockRejectedValueOnce(new Error('temporary outage'));
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Done' })); });

    expect(await screen.findByText('Threads are unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Plain loop')).toBeNull();
  });

  it('ignores a retry that resolves after a newer filter request', async () => {
    renderTab();
    await screen.findByText('Plain loop');

    listThreads.mockRejectedValueOnce(new Error('temporary outage'));
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Done' })); });
    expect(await screen.findByText('Threads are unavailable')).toBeInTheDocument();

    const retry = deferred();
    listThreads.mockReturnValueOnce(retry.promise).mockResolvedValueOnce({ threads: [DONE_ROW], total: 1 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Archived' })); });
    expect(await screen.findByText('Finished loop')).toBeInTheDocument();

    await act(async () => { retry.resolve({ threads: ROWS, total: ROWS.length }); });
    expect(screen.getByText('Finished loop')).toBeInTheDocument();
    expect(screen.queryByText('Plain loop')).toBeNull();
  });

  it('keeps a selected thread deep link open when the record read fails and retries it in place', async () => {
    getThread.mockRejectedValueOnce(new Error('temporary outage'));
    renderTab('/brain/threads?thread=op');

    expect(await screen.findByText('Thread unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close thread' })).toBeInTheDocument();

    getThread.mockResolvedValueOnce({ ...ROWS[2], notes: 'body', resolvedRefs: RESOLVED });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });

    expect(await screen.findByLabelText('Title')).toHaveValue('Plain loop');
  });

  it('swaps the hydrated record a ref write returns into the drawer without a second read', async () => {
    addThreadRef.mockResolvedValue({ ...ROWS[2], notes: 'body', refs: [{ kind: 'url', id: 'https://example.com/x' }], resolvedRefs: [{ kind: 'url', id: 'https://example.com/x', label: 'added', url: 'https://example.com/x', resolved: true }] });
    renderTab('/brain/threads?thread=op&threadTab=links');
    await screen.findByRole('dialog');
    await screen.findByText('example');
    fireEvent.change(screen.getByLabelText('Id or URL'), { target: { value: 'https://example.com/x' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add link' })); });
    expect(addThreadRef).toHaveBeenCalledWith('op', { kind: 'url', id: 'https://example.com/x' }, { silent: true });
    expect(await screen.findByText('added')).toBeTruthy();
    expect(getThread).toHaveBeenCalledTimes(1);
  });

  it('shows a scheduled step with copyable text and keeps its due time when another field is saved', async () => {
    const DUE = '2026-10-07T16:30:00.000Z';
    const step = {
      id: 'act', title: 'Post the clip', status: 'open', tags: ['human-action', 'plan:promo-example'], refs: [], dueAt: DUE,
      notes: 'Part of **Promote "Example Song"**.\n\n1. Open X.\n2. Attach the clip.\n\n## Ready to paste\n\n**X post**\n````text\nNot a person. ```\n````',
    };
    getThread.mockResolvedValue({ ...step, resolvedRefs: [] });
    updateThread.mockImplementation(async (_id, patch) => ({ ...step, ...patch, resolvedRefs: [] }));
    renderTab('/brain/threads?thread=act');
    const card = await screen.findByRole('region', { name: 'Ready to paste' });
    expect(within(card).getByText('Attach the clip.')).toBeTruthy();
    expect(within(card).getByText('X post')).toBeTruthy();
    expect(within(card).getByText('Not a person. ```')).toBeTruthy();
    expect(within(card).getByRole('button', { name: /Copy/ })).toBeTruthy();

    fireEvent.change(screen.getByDisplayValue('Post the clip'), { target: { value: 'Post the opening clip' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateThread).toHaveBeenCalledWith('act', { title: 'Post the opening clip' }, { silent: true });
  });

  it('saves only what was changed here, over a thread that changed elsewhere, and keeps what is typed meanwhile', async () => {
    const elsewhere = { ...ROWS[2], notes: 'written on the other machine', resolvedRefs: RESOLVED };
    const pending = deferred();
    updateThread.mockReturnValue(pending.promise);
    renderTab('/brain/threads?thread=op');
    const title = await screen.findByLabelText('Title');

    fireEvent.change(title, { target: { value: 'Renamed' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateThread).toHaveBeenCalledWith('op', { title: 'Renamed' }, { silent: true });
    fireEvent.change(title, { target: { value: 'Renamed again' } });
    await act(async () => pending.resolve({ ...elsewhere, title: 'Renamed' }));
    expect(title).toHaveValue('Renamed again');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateThread).toHaveBeenLastCalledWith('op', { title: 'Renamed again' }, { silent: true });
  });

  it('does not save old text back after a link was added to a thread that changed elsewhere', async () => {
    const elsewhere = { ...ROWS[2], notes: 'written on the other machine', resolvedRefs: RESOLVED };
    addThreadRef.mockResolvedValue(elsewhere);
    updateThread.mockImplementation(async (_id, patch) => ({ ...elsewhere, ...patch }));
    renderTab('/brain/threads?thread=op');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Links' }));
    fireEvent.change(screen.getByLabelText('Id or URL'), { target: { value: 'https://example.com/x' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add link' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateThread).toHaveBeenCalledWith('op', { title: 'Renamed' }, { silent: true });
  });

  it('renders the threads view when Brain opens /brain/threads', async () => {
    render(
      <MemoryRouter initialEntries={['/brain/threads']}>
        <Routes>
          <Route path="/brain/:tab" element={<Brain />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Pinned loop')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Threads', current: 'page' })).toBeInTheDocument();
  });
});

describe('ThreadsTab unsaved draft guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listThreads.mockResolvedValue({ threads: ROWS, total: ROWS.length });
    getThread.mockImplementation(async (id) => ({ ...ROWS.find((r) => r.id === id), notes: 'body', resolvedRefs: RESOLVED }));
  });

  const renderGuarded = async () => {
    render(
      <MemoryRouter initialEntries={['/brain/threads?thread=op']}>
        <Routes>
          <Route path="/brain/threads" element={<><ThreadsTab /><Location /></>} />
          <Route path="/brain/notes" element={<p>Notes page</p>} />
        </Routes>
        <Link to="/brain/notes">Other tab</Link>
      </MemoryRouter>,
    );
    return screen.findByLabelText('Title');
  };

  it('closes a clean drawer without asking', async () => {
    await renderGuarded();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close thread' })); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('');
  });

  it('asks before the x button discards an edited draft, and keeps editing on cancel', async () => {
    const title = await renderGuarded();
    fireEvent.change(title, { target: { value: 'Edited loop' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close thread' })); });

    const confirm = screen.getByRole('group', { name: 'Discard unsaved changes to Plain loop' });
    expect(confirm).toBeInTheDocument();
    expect(screen.getByTestId('location').textContent).toBe('?thread=op');
    expect(screen.getByLabelText('Title')).toHaveValue('Edited loop');

    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('group', { name: /Discard unsaved/ })).toBeNull();
    expect(screen.getByLabelText('Title')).toHaveValue('Edited loop');
    expect(updateThread).not.toHaveBeenCalled();
  });

  it('closes the drawer once the discard is confirmed', async () => {
    const title = await renderGuarded();
    fireEvent.change(title, { target: { value: 'Edited loop' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close thread' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('');
  });

  it('parks navigation to another Brain tab until the draft is discarded', async () => {
    const title = await renderGuarded();
    fireEvent.change(title, { target: { value: 'Edited loop' } });
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Other tab', hidden: true })); });

    expect(screen.queryByText('Notes page')).toBeNull();
    expect(screen.getByRole('group', { name: 'Discard unsaved changes to Plain loop' })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(await screen.findByText('Notes page')).toBeInTheDocument();
  });

  it('arms beforeunload only while the draft is unsaved and releases it after a save', async () => {
    updateThread.mockImplementation(async (_id, patch) => ({ ...ROWS[2], ...patch }));
    const title = await renderGuarded();
    const unloadEvent = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unloadEvent()).toBe(false);

    fireEvent.change(title, { target: { value: 'Edited loop' } });
    expect(unloadEvent()).toBe(true);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateThread).toHaveBeenCalled();
    await waitFor(() => expect(unloadEvent()).toBe(false));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close thread' })); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not park its own close when an edited thread is deleted', async () => {
    deleteThread.mockResolvedValue({});
    const title = await renderGuarded();
    fireEvent.change(title, { target: { value: 'Edited loop' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete thread' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });

    expect(deleteThread).toHaveBeenCalledWith('op', { silent: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('group', { name: /Discard unsaved/ })).toBeNull();
  });
});
