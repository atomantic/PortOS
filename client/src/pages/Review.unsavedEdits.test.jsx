// Unsaved commitment edits in the Actions drawer, against the real router (the guard is a router blocker).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';

vi.mock('../services/apiReview.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getReviewQueue: vi.fn(),
  updateReviewItem: vi.fn(),
  resolveReviewQueueItem: vi.fn(() => Promise.resolve({})),
  triageReviewQueueItem: vi.fn(() => Promise.resolve({})),
  promoteAskReviewQueueItem: vi.fn(() => Promise.resolve({})),
}));

vi.mock('../components/ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

vi.mock('../services/socket', () => ({
  onSocketReconnect: () => vi.fn(),
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }
}));

import Review from './Review';
import { getReviewQueue, updateReviewItem, resolveReviewQueueItem } from '../services/apiReview.js';
import { __resetActionQueue } from '../hooks/useActionQueue';
import { ACTION_QUEUE_CHANGED } from '../constants/events';
import toast from '../components/ui/Toast';

const item = {
  id: 'todo:example', source: 'todo', sourceRef: 'example', title: 'Example commitment', drillTo: '/brain/todos',
  operations: [{ id: 'complete', label: 'Complete', available: true }],
  promoteTargets: undefined,
  triageOperations: [{ id: 'snooze', label: 'Snooze', available: true }, { id: 'dismiss', label: 'Dismiss', available: true }],
};
const queue = (...items) => ({ items, sources: {}, partial: false });
const QUESTION = 'Discard unsaved commitment edits?';

beforeEach(() => {
  __resetActionQueue();
  vi.clearAllMocks();
  getReviewQueue.mockResolvedValue(queue(item));
});

async function openDrawer(action = item) {
  const router = createMemoryRouter([
    { path: '/review', element: <Review /> },
    { path: '/review/:actionId', element: <Review /> },
    { path: '/brain/todos', element: <h1>Todos</h1> },
  ], { initialEntries: ['/review?view=today', `/review/${encodeURIComponent(action.id)}?view=today`], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  const dialog = await screen.findByRole('dialog', { name: action.title });
  const drawer = within(dialog);
  return { router, drawer, backdrop: dialog.previousElementSibling, notes: drawer.getByLabelText('Notes') };
}

const type = (notes) => fireEvent.change(notes, { target: { value: 'Unsaved draft' } });
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};
const gatedControls = (drawer) => [
  drawer.getByRole('button', { name: 'Complete' }),
  drawer.getByRole('combobox', { name: `Snooze ${item.title}` }),
  drawer.getByRole('button', { name: `Dismiss ${item.title}` }),
];

describe('unsaved commitment edits in the Actions drawer', () => {
  it('blocks the footer actions with a reason until the edits are discarded', async () => {
    const { drawer, notes } = await openDrawer();
    type(notes);

    for (const control of gatedControls(drawer)) expect(control).toBeDisabled();
    expect(drawer.getByText('Save or discard your edits first.')).toBeInTheDocument();
    fireEvent.click(drawer.getByRole('button', { name: 'Complete' }));
    expect(resolveReviewQueueItem).not.toHaveBeenCalled();

    fireEvent.click(drawer.getByRole('button', { name: 'Discard edits' }));
    expect(notes).toHaveValue('');
    for (const control of gatedControls(drawer)) expect(control).toBeEnabled();
    expect(drawer.queryByText('Save or discard your edits first.')).not.toBeInTheDocument();
    expect(unload()).toBe(false);
  });

  it('blocks the promote buttons too', async () => {
    const ask = { ...item, promoteTargets: ['brain'] };
    getReviewQueue.mockResolvedValue(queue(ask));
    const { drawer, notes } = await openDrawer(ask);
    type(notes);

    expect(drawer.getByRole('button', { name: `Brain: ${ask.title}` })).toBeDisabled();
  });

  it('frees the actions after Save, and does not ask when the saved row leaves the view', async () => {
    const write = Promise.withResolvers();
    updateReviewItem.mockReturnValueOnce(write.promise);
    const { router, drawer, notes } = await openDrawer();
    type(notes);
    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    for (const control of gatedControls(drawer)) expect(control).toBeDisabled();

    getReviewQueue.mockResolvedValue(queue());
    await act(async () => write.resolve({ title: item.title, description: 'Unsaved draft' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    expect(unload()).toBe(false);
    await act(() => router.navigate('/brain/todos'));
    expect(router.state.location.pathname).toBe('/brain/todos');
  });

  it('enables the footer actions after a Save that keeps the row', async () => {
    updateReviewItem.mockResolvedValueOnce({ title: item.title, description: 'Unsaved draft' });
    const { drawer, notes } = await openDrawer();
    type(notes);
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    for (const control of gatedControls(drawer)) expect(control).toBeEnabled();
  });

  it.each([
    ['Back', -1, '/review'],
    ['a sidebar link or command palette jump', '/brain/todos', '/brain/todos'],
    ['another action', '/review/todo%3Aother?view=today', '/review/todo%3Aother'],
    ['another view', '/review/todo%3Aexample?view=all', '/review/todo%3Aexample'],
  ])('asks before %s drops the edits', async (_exit, to, pathname) => {
    const { router, drawer, notes } = await openDrawer();
    const start = router.state.location;
    type(notes);

    await act(() => router.navigate(to));
    expect(router.state.location).toBe(start);
    fireEvent.click(drawer.getByRole('button', { name: 'Keep editing' }));
    expect(notes).toHaveValue('Unsaved draft');
    expect(router.state.location).toBe(start);

    await act(() => router.navigate(to));
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Discard' })));
    await waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('arms the browser question for a reload', async () => {
    const { notes } = await openDrawer();
    expect(unload()).toBe(false);
    type(notes);
    expect(unload()).toBe(true);
  });

  it.each([
    ['Close action', '/review'],
    ['Open source', '/brain/todos'],
  ])('asks once for %s', async (button, pathname) => {
    const { router, drawer, notes } = await openDrawer();
    type(notes);

    await act(async () => fireEvent.click(drawer.getByRole('button', { name: button })));
    expect(drawer.getAllByText(QUESTION)).toHaveLength(1);
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Discard' })));

    await waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it('keeps the drawer and the edits when an external source opens in a new tab', async () => {
    const external = { ...item, drillTo: 'https://example.com/source' };
    getReviewQueue.mockResolvedValue(queue(external));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { drawer, notes } = await openDrawer(external);
    type(notes);

    fireEvent.click(drawer.getByRole('button', { name: 'Open source' }));
    expect(open).toHaveBeenCalledWith(external.drillTo, '_blank', 'noopener,noreferrer');
    expect(notes).toHaveValue('Unsaved draft');
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    open.mockRestore();
  });

  it('ignores the backdrop, Close and navigation while a save is in flight', async () => {
    const write = Promise.withResolvers();
    updateReviewItem.mockReturnValueOnce(write.promise);
    const { router, drawer, notes, backdrop } = await openDrawer();
    const start = router.state.location;
    type(notes);

    fireEvent.click(backdrop);
    expect(notes).toHaveValue('Unsaved draft');

    fireEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    fireEvent.click(backdrop);
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Close action' })));
    expect(router.state.location).toBe(start);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    await act(async () => write.resolve({ title: item.title, description: 'Unsaved draft' }));
    expect(router.state.location).toBe(start);
  });

  // Another tab, agent or peer moves the row, and this page reads the queue again.
  const refreshWith = async (...items) => {
    getReviewQueue.mockResolvedValue(queue(...items));
    await act(async () => { window.dispatchEvent(new Event(ACTION_QUEUE_CHANGED)); });
  };
  const NOTICE = 'This commitment is no longer in this view. Save or discard your edits.';
  const WARNING = 'Action unavailable in this view';

  it('keeps the drawer and the draft when a refresh removes the row, until it returns', async () => {
    const { drawer, notes } = await openDrawer();
    type(notes);
    await refreshWith();

    expect(screen.getByRole('dialog', { name: item.title })).toContainElement(notes);
    expect(notes).toHaveValue('Unsaved draft');
    expect(drawer.getByText(NOTICE)).toBeInTheDocument();
    for (const control of gatedControls(drawer)) expect(control).toBeDisabled();
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();

    await refreshWith(item);
    expect(notes).toHaveValue('Unsaved draft');
    expect(drawer.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it.each([
    ['Save', 'Save changes', 'Unsaved draft'],
    ['a whitespace-only Save', 'Save changes', '   '],
    ['Discard', 'Discard edits', 'Unsaved draft'],
  ])('returns to the list after %s on a removed row', async (_case, button, text) => {
    if (text.trim() && button === 'Save changes') updateReviewItem.mockResolvedValueOnce({ title: item.title, description: text });
    const { router, drawer, notes } = await openDrawer();
    fireEvent.change(notes, { target: { value: text } });
    await refreshWith();
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: button })));

    await waitFor(() => expect(router.state.location.pathname).toBe('/review'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it.each([
    ['a sidebar link', '/brain/todos', '/brain/todos'],
    ['another action', '/review/todo%3Aother?view=today', '/review/todo%3Aother'],
  ])('keeps the destination of %s when the removed row\'s edits are discarded', async (_exit, to, pathname) => {
    const { router, drawer, notes } = await openDrawer();
    type(notes);
    await refreshWith();

    await act(() => router.navigate(to));
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Discard' })));

    await waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not show the kept item under another action while the save is still settling', async () => {
    updateReviewItem.mockResolvedValueOnce({ title: item.title, description: 'Unsaved draft' });
    const { router, drawer, notes } = await openDrawer();
    type(notes);
    await refreshWith();
    const read = Promise.withResolvers();
    getReviewQueue.mockReturnValueOnce(read.promise);
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    await act(() => router.navigate('/review/todo%3Aother?view=today'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await act(async () => read.resolve(queue()));
    expect(router.state.location.pathname).toBe('/review/todo%3Aother');
  });

  it('does not bring a left draft or its row back for a later visit', async () => {
    const { router, drawer, notes } = await openDrawer();
    type(notes);
    await refreshWith();
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Close action' })));
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Discard' })));
    await waitFor(() => expect(router.state.location.pathname).toBe('/review'));

    await act(() => router.navigate(`/review/${encodeURIComponent(item.id)}?view=today`));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(WARNING)).toBeInTheDocument();
  });

  it('closes a clean drawer with the stale-link warning when its row leaves', async () => {
    await openDrawer();
    await refreshWith();

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(WARNING)).toBeInTheDocument();
  });

  it('keeps the text on screen when the save of a removed row fails', async () => {
    updateReviewItem.mockRejectedValueOnce(new Error('Commitment not found'));
    const { drawer, notes } = await openDrawer();
    type(notes);
    await refreshWith();
    await act(async () => fireEvent.click(drawer.getByRole('button', { name: 'Save changes' })));

    expect(toast.error).toHaveBeenCalledWith('Commitment not found');
    expect(notes).toHaveValue('Unsaved draft');
    expect(drawer.getByText(NOTICE)).toBeInTheDocument();
  });

  it('locks the fields while a footer action is running', async () => {
    const action = Promise.withResolvers();
    resolveReviewQueueItem.mockReturnValueOnce(action.promise);
    const { drawer, notes } = await openDrawer();

    fireEvent.click(drawer.getByRole('button', { name: 'Complete' }));
    expect(notes).toBeDisabled();
    expect(drawer.getByLabelText('Title')).toBeDisabled();
    await act(async () => action.resolve({}));
  });
});
