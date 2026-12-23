import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiTribe.js', () => ({
  getTribeTouchpoints: vi.fn(),
  createTribeTouchpoint: vi.fn(),
  updateTribeTouchpoint: vi.fn(),
  deleteTribeTouchpoint: vi.fn(),
}));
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
import TouchpointsPanel from './TouchpointsPanel';

const person = { id: 'p1', lastContact: '2026-01-01' };
// 23:00 on the browser's own clock, whatever its timezone.
const late = new Date(2026, 0, 2, 23, 0).toISOString();
const row = (n, extra = {}) => ({ id: `t${n}`, happenedAt: late, source: 'user', summary: `Note ${n}`, ...extra });

afterEach(() => vi.clearAllMocks());

describe('TouchpointsPanel', () => {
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

  it('keeps "Load more" after deleting a row from a full page', async () => {
    let rows = Array.from({ length: 12 }, (_, i) => row(i + 1));
    getTribeTouchpoints.mockImplementation((_id, limit) => Promise.resolve({ touchpoints: rows.slice(0, limit) }));
    deleteTribeTouchpoint.mockImplementation(async (_person, id) => {
      rows = rows.filter((item) => item.id !== id);
      return { success: true, person };
    });
    render(<TouchpointsPanel personId="p1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^Delete touchpoint/ }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('Note 1')).toBeNull());
    // The re-read after the row collapses restores the look-ahead row.
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeTruthy();
    expect(screen.getByText('Note 9')).toBeTruthy();
  });

  it('loads more than the first page', async () => {
    getTribeTouchpoints.mockImplementation((_id, limit) => Promise.resolve({
      touchpoints: Array.from({ length: Math.min(limit, 12) }, (_, i) => row(i + 1)),
    }));
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('Note 8')).toBeTruthy();
    expect(screen.queryByText('Note 9')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Note 12')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
