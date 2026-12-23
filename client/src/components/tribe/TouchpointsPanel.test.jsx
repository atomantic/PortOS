import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiTribe.js', () => ({
  getTribeTouchpoints: vi.fn(),
  createTribeTouchpoint: vi.fn(),
  updateTribeTouchpoint: vi.fn(),
  deleteTribeTouchpoint: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn() } }));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import {
  createTribeTouchpoint,
  deleteTribeTouchpoint,
  getTribeTouchpoints,
  updateTribeTouchpoint,
} from '../../services/apiTribe.js';
import { localDateKey } from '../../lib/formatters.js';
import socket from '../../services/socket';
import toast from '../ui/Toast';
import TouchpointsPanel from './TouchpointsPanel';

const person = { id: 'p1', lastContact: '2026-01-01' };
// 23:00 on the browser's own clock, whatever its timezone.
const late = new Date(2026, 0, 2, 23, 0).toISOString();
const row = (n, extra = {}) => ({ id: `t${n}`, happenedAt: late, source: 'user', summary: `Note ${n}`, ...extra });

afterEach(() => vi.clearAllMocks());

// Serve a newest-first history the way the route does: one page and a cursor when more remain.
const serve = (list) => getTribeTouchpoints.mockImplementation((_id, options) => {
  const limit = typeof options === 'number' ? options : options.limit;
  const start = options.before ? list.findIndex((item) => item.id === options.before) + 1 : 0;
  const page = list.slice(start, start + limit);
  return Promise.resolve({ touchpoints: page, nextCursor: start + limit < list.length ? page.at(-1).id : null });
});
// Row n is n days old, so the history reads Note 1, Note 2, ... from newest.
const history = (count) => Array.from({ length: count }, (_, i) => row(i + 1, {
  happenedAt: new Date(2026, 0, 31 - i, 12).toISOString(),
}));
const fireChanged = () => {
  const handlers = socket.on.mock.calls.filter(([event]) => event === 'tribe:changed').map(([, handler]) => handler);
  act(() => { handlers.forEach((handler) => handler({ personId: 'p1' })); });
};

describe('TouchpointsPanel', () => {
  it('keeps an open edit and its typed note when a newer touchpoint arrives', async () => {
    const list = history(9).slice(1);
    serve(list);
    render(<TouchpointsPanel personId="p1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^Edit touchpoint/ }))[7]);
    fireEvent.change(screen.getAllByLabelText('Note (optional)')[1], { target: { value: 'Half typed' } });

    serve(history(9));
    fireChanged();
    expect(await screen.findByText('Note 1')).toBeTruthy();
    expect(screen.getAllByLabelText('Note (optional)')[1].value).toBe('Half typed');
  });

  it('shows the stored contact day, not the day in this browser', async () => {
    serve([row(1, { metadata: { contactDay: '2026-01-01' } })]);
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('2026-01-01')).toBeTruthy();
  });

  it('shows the local day, not the UTC one', async () => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [row(1)] });
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('2026-01-02')).toBeTruthy();
  });

  it('logs a backdated note and applies the returned person', async () => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [] });
    createTribeTouchpoint.mockResolvedValue({ ...row(9, { summary: 'Example walk' }), person });
    const onPersonChanged = vi.fn();
    render(<TouchpointsPanel personId="p1" onPersonChanged={onPersonChanged} />);

    fireEvent.change(await screen.findByLabelText('Note (optional)'), { target: { value: 'Example walk' } });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2025-12-30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Log touchpoint' }));

    await waitFor(() => expect(onPersonChanged).toHaveBeenCalledWith(person));
    const [, data] = createTribeTouchpoint.mock.calls[0];
    expect(data).toMatchObject({ summary: 'Example walk', localDate: '2025-12-30' });
    expect(localDateKey(new Date(data.happenedAt))).toBe('2025-12-30');
  });

  it('edits a note without moving its time, and deletes after confirmation', async () => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [row(1)] });
    updateTribeTouchpoint.mockResolvedValue({ touchpoint: row(1, { summary: 'Fixed note' }), person });
    deleteTribeTouchpoint.mockResolvedValue({ success: true, person });
    render(<TouchpointsPanel personId="p1" />);

    fireEvent.click(await screen.findByRole('button', { name: 'Edit touchpoint from 2026-01-02' }));
    const note = screen.getAllByLabelText('Note (optional)')[1];
    fireEvent.change(note, { target: { value: 'Fixed note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Fixed note')).toBeTruthy();
    expect(updateTribeTouchpoint).toHaveBeenCalledWith('p1', 't1', { summary: 'Fixed note' }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Delete touchpoint from 2026-01-02' }));
    expect(deleteTribeTouchpoint).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Fixed note')).toBeNull());
    expect(deleteTribeTouchpoint).toHaveBeenCalledWith('p1', 't1', { silent: true });
  });

  it('lets a deleted row finish collapsing when the change event beats the response', async () => {
    serve(history(2));
    let answer;
    deleteTribeTouchpoint.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<TouchpointsPanel personId="p1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^Delete touchpoint/ }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    // The server announces the delete before it answers it.
    serve(history(2).slice(1));
    fireChanged();
    await act(async () => {});
    expect(screen.getByText('Note 1')).toBeTruthy();
    await act(async () => { answer({ success: true, person }); });
    fireChanged();
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(screen.getByText('Note 1').closest('[inert]')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Note 1')).toBeNull());
    expect(screen.getByText('Note 2')).toBeTruthy();
  });

  it('keeps "Load more" after deleting a row from a full page', async () => {
    const rows = history(12);
    serve(rows);
    deleteTribeTouchpoint.mockImplementation(async (_person, id) => {
      serve(rows.filter((item) => item.id !== id));
      return { success: true, person };
    });
    render(<TouchpointsPanel personId="p1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^Delete touchpoint/ }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('Note 1')).toBeNull());
    // The re-read after the row collapses fills the page again.
    expect(await screen.findByText('Note 9')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
  });

  it('loads more than the first page', async () => {
    serve(history(12));
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('Note 8')).toBeTruthy();
    expect(screen.queryByText('Note 9')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Note 12')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('shows a failed "Load more" and retries the same page', async () => {
    serve(history(12));
    render(<TouchpointsPanel personId="p1" />);
    await screen.findByText('Note 8');

    getTribeTouchpoints.mockRejectedValueOnce(new Error('Example outage'));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Example outage');
    expect(screen.getByText('Note 8')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    expect(await screen.findByText('Note 12')).toBeTruthy();
    expect(getTribeTouchpoints.mock.calls.at(-1)[1]).toMatchObject({ before: 't8' });
  });

  it('ignores a read that a saved edit superseded', async () => {
    serve([row(1)]);
    updateTribeTouchpoint.mockResolvedValue({ touchpoint: row(1, { summary: 'Fixed note' }), person });
    render(<TouchpointsPanel personId="p1" />);
    await screen.findByText('Note 1');

    // A re-read is in flight, holding the old note, while the edit saves.
    let answerStale;
    serve([row(1, { summary: 'Fixed note' })]);
    getTribeTouchpoints.mockImplementationOnce(() => new Promise((resolve) => { answerStale = resolve; }));
    fireChanged();
    fireEvent.click(screen.getByRole('button', { name: /^Edit touchpoint/ }));
    fireEvent.change(screen.getAllByLabelText('Note (optional)')[1], { target: { value: 'Fixed note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Fixed note');

    await act(async () => { answerStale({ touchpoints: [row(1)], nextCursor: null }); });
    expect(screen.getByText('Fixed note')).toBeTruthy();
  });

  it('keeps the typed note and says why when a save fails', async () => {
    serve([row(1)]);
    updateTribeTouchpoint.mockRejectedValue(new Error('Example outage'));
    render(<TouchpointsPanel personId="p1" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Edit touchpoint/ }));
    fireEvent.change(screen.getAllByLabelText('Note (optional)')[1], { target: { value: 'Half typed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Example outage'));
    expect(screen.getAllByLabelText('Note (optional)')[1].value).toBe('Half typed');
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(false);
  });
});
