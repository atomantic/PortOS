import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import FilmSpend from './FilmSpend.jsx';

const socketListeners = vi.hoisted(() => new Map());
vi.mock('../../../services/socket', () => ({
  default: {
    on: (event, handler) => socketListeners.set(event, [...(socketListeners.get(event) || []), handler]),
    off: (event, handler) => socketListeners.set(event, (socketListeners.get(event) || []).filter((item) => item !== handler)),
    emit: vi.fn(), connected: false,
  },
}));
const getFilmSpend = vi.hoisted(() => vi.fn());
vi.mock('../../../services/apiFilm', () => ({ getFilmSpend }));

const summary = (usd, unpriced = 0) => ({
  lanes: [{ lane: 'fal', usd, count: 2, unpriced, adjustmentUsd: 0, failedCount: 0, failedUsd: 0 }],
  failedBilled: { count: 0, usd: 0, unpriced: 0 }, bySource: { manual: usd, autoReview: 0 }, byRun: {}, legacy: { manual: 0, autoReview: 0 },
  adjustments: [], unpriced, since: '2026-12-01T00:00:00.000Z',
});
const push = (payload) => act(() => { (socketListeners.get('writers-room:work-changed') || []).forEach((handler) => handler(payload)); });

afterEach(() => { socketListeners.clear(); getFilmSpend.mockReset(); });

describe('FilmSpend', () => {
  it('names the film\'s Runway credits in the total and re-reads when its takes change', async () => {
    const credits = (used) => ({ ...summary(0.5), runwayCredits: { used, count: 2, unquoted: 0, refunded: 0, unconfirmed: 0 } });
    getFilmSpend.mockResolvedValueOnce(credits(65)).mockResolvedValueOnce(credits(105)).mockResolvedValueOnce(credits(65)).mockResolvedValueOnce(credits(40));
    render(<FilmSpend workId="wr-a" />);
    expect(await screen.findByText('Spent $0.50 · 65 Runway credits')).toBeTruthy();
    push({ workId: 'wr-a', draftId: 'd1', part: 'body' });
    await waitFor(() => expect(screen.getByText('Spent $0.50 · 105 Runway credits')).toBeTruthy());
    push({ workId: 'wr-a', draftId: 'd1', part: 'soundtrack' });
    await waitFor(() => expect(screen.getByText('Spent $0.50 · 65 Runway credits')).toBeTruthy());
    push({ workId: 'wr-a', draftId: 'd1', part: 'all' });
    await waitFor(() => expect(screen.getByText('Spent $0.50 · 40 Runway credits')).toBeTruthy());
  });

  it('shows the film total with its unpriced count and re-reads when a render is recorded', async () => {
    getFilmSpend.mockResolvedValueOnce(summary(0.5, 1)).mockResolvedValueOnce(summary(1.25, 1));
    render(<FilmSpend workId="wr-a" />);
    expect(await screen.findByText('Spent $0.50 (1 unpriced)')).toBeTruthy();
    expect(screen.getByText(/Counted since/)).toBeTruthy();
    expect(screen.queryByText('Save')).toBeNull();

    push({ workId: 'wr-other', draftId: null, part: 'spend' });
    push({ workId: 'wr-a', draftId: null, part: 'finishing' });
    expect(getFilmSpend).toHaveBeenCalledTimes(1);
    push({ workId: 'wr-a', draftId: 'd1', part: 'spend' });
    await waitFor(() => expect(screen.getByText('Spent $1.25 (1 unpriced)')).toBeTruthy());
  });
});
