import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from '../../lib/router/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Mirrors GET /calendar/review/:date: one bounded page plus full-day metadata.
const reviewPage = (events, { total = events.length, offset = 0, nextOffset = null, unreviewed = total } = {}) => ({
  events, total, offset, nextOffset, hasMore: nextOffset !== null,
  confirmations: {},
  progressEntries: [],
  summary: { totalEvents: total, confirmed: 0, skipped: 0, unreviewed },
});
const dayEvents = (from, to) => Array.from({ length: to - from }, (_, i) => ({
  id: `event-${from + i}`, title: `Event ${from + i}`, startTime: '2026-01-01T09:00:00',
}));

vi.mock('../../services/apiCalendar.js', () => ({
  getDailyReview: vi.fn(() => Promise.resolve(reviewPage([]))),
  confirmDailyReviewEvent: vi.fn(),
}));

import { confirmDailyReviewEvent, getDailyReview } from '../../services/apiCalendar.js';
import ReviewTab from './ReviewTab';

describe('ReviewTab', () => {
  // Restore the ambient zone rather than pinning UTC: vitest reuses a worker
  // across files, so clobbering TZ here would follow the next suite in.
  const ambientTZ = process.env.TZ;
  afterEach(() => {
    vi.useRealTimers();
    if (ambientTZ === undefined) delete process.env.TZ;
    else process.env.TZ = ambientTZ;
  });

  it('defaults to the local calendar date', async () => {
    vi.setSystemTime(new Date(2026, 0, 1, 20));

    render(<MemoryRouter><ReviewTab /></MemoryRouter>);

    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-01', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));
    expect(screen.getByLabelText('Review date').value).toBe('2026-01-01');
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull();
  });

  it('navigates by local calendar day in positive UTC offsets', async () => {
    process.env.TZ = 'Pacific/Kiritimati';
    vi.setSystemTime(new Date(2026, 0, 1, 20));

    render(<MemoryRouter><ReviewTab /></MemoryRouter>);
    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-01', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-02', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));
    expect(screen.getByLabelText('Review date').value).toBe('2026-01-02');
  });

  it('persists selected date in URL params, restores on Back/refresh, and falls back to today when cleared or invalid', async () => {
    vi.setSystemTime(new Date(2026, 0, 10, 12));
    getDailyReview.mockClear();

    function LocationHarness() {
      const location = useLocation();
      const navigate = useNavigate();
      return (
        <>
          <div data-testid="location-search">{location.search}</div>
          <button type="button" onClick={() => navigate(-1)}>Back</button>
          <ReviewTab />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={['/calendar/review?reviewDate=2026-01-05']}>
        <LocationHarness />
      </MemoryRouter>
    );

    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-05', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));
    expect(screen.getByLabelText('Review date').value).toBe('2026-01-05');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-06', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));
    expect(screen.getByTestId('location-search').textContent).toBe('?reviewDate=2026-01-06');

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByLabelText('Review date').value).toBe('2026-01-05'));
    expect(screen.getByTestId('location-search').textContent).toBe('?reviewDate=2026-01-05');

    // A typed date replaces the one in the address when it is complete, so Back skips the days on the way to it.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const field = screen.getByLabelText('Review date');
    fireEvent.change(field, { target: { value: '0002-11-20' } });
    expect(field.value).toBe('0002-11-20');
    expect(screen.getByTestId('location-search').textContent).toBe('?reviewDate=2026-01-06');
    fireEvent.change(field, { target: { value: '2025-11-20' } });
    await waitFor(() => expect(screen.getByTestId('location-search').textContent).toBe('?reviewDate=2025-11-20'));
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(field.value).toBe('2026-01-05'));

    // Clearing the native date input falls back to today without requesting /calendar/review/ or breaking Previous/Next.
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    await waitFor(() => expect(screen.getByLabelText('Review date').value).toBe('2026-01-10'));
    expect(screen.getByTestId('location-search').textContent).toBe('');
    expect(getDailyReview).not.toHaveBeenCalledWith('', expect.anything(), expect.anything());

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await waitFor(() => expect(screen.getByLabelText('Review date').value).toBe('2026-01-09'));
    expect(screen.getByTestId('location-search').textContent).toBe('?reviewDate=2026-01-09');
  });

  it('falls back to today when the URL reviewDate query param is invalid', async () => {
    vi.setSystemTime(new Date(2026, 0, 10, 12));
    getDailyReview.mockClear();

    render(
      <MemoryRouter initialEntries={['/calendar/review?reviewDate=not-a-date']}>
        <ReviewTab />
      </MemoryRouter>
    );

    await waitFor(() => expect(getDailyReview).toHaveBeenCalledWith('2026-01-10', expect.objectContaining({ limit: 200, offset: 0 }), expect.anything()));
    expect(screen.getByLabelText('Review date').value).toBe('2026-01-10');
    expect(getDailyReview).not.toHaveBeenCalledWith('not-a-date', expect.anything(), expect.anything());
  });

  it('shows a connect-calendar empty state with 0 accounts instead of a generic no-events message', async () => {
    vi.setSystemTime(new Date(2026, 0, 1, 20));

    render(<MemoryRouter><ReviewTab accounts={[]} /></MemoryRouter>);
    await waitFor(() => expect(getDailyReview).toHaveBeenCalled());

    expect(screen.getByText('No calendar connected')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Add a calendar account' });
    expect(link.getAttribute('href')).toBe('/calendar/config');
    expect(screen.queryByText('No events for this date')).toBeNull();
  });

  it('shows the plain no-events message when accounts exist but nothing happened that day', async () => {
    vi.setSystemTime(new Date(2026, 0, 1, 20));

    render(<MemoryRouter><ReviewTab accounts={[{ id: 'acct-1', name: 'Personal' }]} /></MemoryRouter>);
    await waitFor(() => expect(getDailyReview).toHaveBeenCalled());

    expect(screen.getByText('No events for this date')).toBeTruthy();
    expect(screen.queryByText('No calendar connected')).toBeNull();
    expect(screen.queryByText('Sync your calendar to see events here')).toBeNull();
  });

  it('logs only the part of an overnight event that falls on the reviewed day, and keeps the form when saving fails', async () => {
    const overnight = {
      id: 'overnight', title: 'Night shift', startTime: '2026-01-01T22:00:00', endTime: '2026-01-02T01:00:00',
      matchingGoals: [{ goalId: 'goal-a', goalTitle: 'Goal A' }],
    };
    getDailyReview.mockResolvedValue(reviewPage([overnight]));
    confirmDailyReviewEvent.mockRejectedValueOnce(new Error('offline'));
    const minutesOn = async (date) => {
      const view = render(<MemoryRouter initialEntries={[`/calendar/review?reviewDate=${date}`]}><ReviewTab /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: /^Confirm .* happened$/ }));
      return [view, screen.getByLabelText('Duration in minutes').value];
    };
    const [firstDay, before] = await minutesOn('2026-01-01');
    firstDay.unmount();
    const [, after] = await minutesOn('2026-01-02');
    expect([before, after]).toEqual(['120', '60']);

    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Typed note' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm', exact: true })); });
    expect(screen.getByLabelText('Note').value).toBe('Typed note');
    confirmDailyReviewEvent.mockReset();
    getDailyReview.mockReset().mockImplementation(() => Promise.resolve(reviewPage([])));
  });

  it('keeps goal progress attached to the selected event and review date', async () => {
    const [first, second, unlinked] = dayEvents(0, 3);
    first.matchingGoals = [{ goalId: 'goal-a', goalTitle: 'Goal A' }];
    second.matchingGoals = [{ goalId: 'goal-b', goalTitle: 'Goal B' }];
    const firstDay = reviewPage([first, second, unlinked]);
    const afterConfirm = {
      ...firstDay,
      confirmations: { [unlinked.id]: { happened: true } },
    };
    getDailyReview
      .mockResolvedValueOnce(firstDay)
      .mockResolvedValueOnce(afterConfirm)
      .mockResolvedValueOnce({
        ...afterConfirm,
        confirmations: { ...afterConfirm.confirmations, [second.id]: { happened: true } },
      })
      .mockResolvedValueOnce(reviewPage([first]));
    confirmDailyReviewEvent
      .mockResolvedValueOnce({ confirmation: { happened: true } })
      .mockResolvedValueOnce({ progressEntry: { goalId: 'goal-b' } });

    render(
      <MemoryRouter initialEntries={['/calendar/review?reviewDate=2026-01-01']}>
        <ReviewTab />
      </MemoryRouter>
    );

    const confirmButtons = await screen.findAllByRole('button', { name: /^Confirm .* happened$/ });
    fireEvent.click(confirmButtons[0]);
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'First draft' } });
    await act(async () => { fireEvent.click(confirmButtons[1]); });

    expect(confirmDailyReviewEvent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Goal').value).toBe('goal-b');
    expect(screen.getByLabelText('Note').value).toBe(second.title);
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Second draft' } });
    fireEvent.change(screen.getByLabelText('Duration in minutes'), { target: { value: '35' } });
    fireEvent.click(confirmButtons[2]);

    expect(confirmDailyReviewEvent).toHaveBeenNthCalledWith(1, '2026-01-01', {
      eventId: unlinked.id, happened: true,
    });
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Confirm .* happened$/ })).toHaveLength(1));
    expect(screen.getByLabelText('Note').value).toBe('Second draft');
    expect(screen.getByLabelText('Duration in minutes').value).toBe('35');

    fireEvent.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
    expect(confirmDailyReviewEvent).toHaveBeenNthCalledWith(2, '2026-01-01', {
      eventId: second.id, happened: true, goalId: 'goal-b', durationMinutes: 35, note: 'Second draft',
    });
    await waitFor(() => expect(screen.queryByLabelText('Note')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /^Confirm .* happened$/ }));
    expect(screen.getByLabelText('Note').value).toBe(first.title);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText(first.title)).toBeTruthy();
    expect(screen.queryByLabelText('Note')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Confirm .* happened$/ }));
    expect(screen.getByLabelText('Goal').value).toBe('goal-a');
    expect(confirmDailyReviewEvent).toHaveBeenCalledTimes(2);
  });

  it('moves the keyboard to the next event without an answer, then to the finished day', async () => {
    const page = reviewPage(dayEvents(0, 2));
    const answered = (...ids) => ({ ...page, confirmations: Object.fromEntries(ids.map(id => [id, { happened: true }])), summary: { ...page.summary, unreviewed: 2 - ids.length } });
    getDailyReview.mockResolvedValueOnce(page).mockResolvedValueOnce(answered('event-0')).mockResolvedValueOnce(answered('event-0', 'event-1'));
    confirmDailyReviewEvent.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/calendar/review?reviewDate=2026-01-01']}><ReviewTab /></MemoryRouter>);

    (await screen.findByRole('button', { name: 'Confirm Event 0 happened' })).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Event 1 happened' })).toHaveFocus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('group', { name: 'Events of the day' })).toHaveFocus());
    expect(screen.getAllByText('Happened')).toHaveLength(2);
  });

  describe('changing an answer', () => {
    const run = { id: 'run', title: 'Morning run', startTime: '2026-01-01T09:00:00', endTime: '2026-01-01T10:00:00',
      matchingGoals: [{ goalId: 'goal-b', goalTitle: 'Run 10k' }, { goalId: 'goal-a', goalTitle: 'Run 5k' }] };
    const plain = { id: 'plain', title: 'Dentist', startTime: '2026-01-01T12:00:00', endTime: '2026-01-01T13:00:00' };
    const dayWith = (confirmations) => {
      const answers = Object.values(confirmations);
      const count = (happened) => answers.filter(answer => answer.happened === happened).length;
      return { ...reviewPage([run, plain]), confirmations, summary: { totalEvents: 2, confirmed: count(true), skipped: count(false), unreviewed: 2 - answers.length } };
    };
    const open = async (user, before, after) => {
      confirmDailyReviewEvent.mockReset().mockResolvedValue({ confirmation: {} });
      getDailyReview.mockResolvedValueOnce(dayWith(before)).mockResolvedValueOnce(dayWith(after));
      render(<MemoryRouter initialEntries={['/calendar/review?reviewDate=2026-01-01']}><ReviewTab /></MemoryRouter>);
      (await screen.findByRole('button', { name: /^Change the answer for/ })).focus();
      await user.keyboard('{Enter}');
    };

    it('opens the saved goal, minutes and note, and turns Happened into Skipped', async () => {
      const user = userEvent.setup();
      await open(user, { run: { happened: true, goalId: 'goal-a', durationMinutes: 25, note: 'Easy pace' } }, { run: { happened: false } });
      expect(screen.getByLabelText('Goal')).toHaveValue('goal-a');
      expect(screen.getByLabelText('Duration in minutes')).toHaveValue(25);
      expect(screen.getByLabelText('Note')).toHaveValue('Easy pace');
      await user.click(screen.getByRole('button', { name: 'Skip' }));
      expect(confirmDailyReviewEvent).toHaveBeenCalledExactlyOnceWith('2026-01-01', { eventId: 'run', happened: false });
      expect(await screen.findByText('Skipped')).toBeInTheDocument();
      expect(screen.getByText('1 skipped')).toBeInTheDocument();
      expect(screen.queryByText(/confirmed/)).toBeNull();
    });

    it('moves the entry to another goal, and the keyboard returns to Change', async () => {
      const user = userEvent.setup();
      const saved = { happened: true, goalId: 'goal-a', durationMinutes: 25, note: 'Easy pace' };
      await open(user, { run: saved }, { run: { ...saved, goalId: 'goal-b' } });
      await user.selectOptions(screen.getByLabelText('Goal'), 'goal-b');
      screen.getByRole('button', { name: 'Confirm', exact: true }).focus();
      await user.keyboard('{Enter}');
      expect(confirmDailyReviewEvent).toHaveBeenCalledExactlyOnceWith('2026-01-01', { eventId: 'run', happened: true, goalId: 'goal-b', durationMinutes: 25, note: 'Easy pace' });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Change the answer for Morning run' })).toHaveFocus());
    });

    it('fills a skipped event as if it was not answered, and offers no goal fields to an event without a goal', async () => {
      const user = userEvent.setup();
      await open(user, { run: { happened: false } }, { plain: { happened: false } });
      expect(screen.getByLabelText('Goal')).toHaveValue('goal-b');
      expect(screen.getByLabelText('Duration in minutes')).toHaveValue(60);
      expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
      await user.click(await screen.findByRole('button', { name: 'Change the answer for Dentist' }));
      expect(screen.queryByLabelText('Note')).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Confirm', exact: true }));
      expect(confirmDailyReviewEvent).toHaveBeenLastCalledWith('2026-01-01', { eventId: 'plain', happened: true });
    });
  });

  describe('paged days', () => {
    it('loads the 201st event, keeping the full-day counts visible', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 20));
      getDailyReview
        .mockResolvedValueOnce(reviewPage(dayEvents(0, 200), { total: 201, nextOffset: 200 }))
        .mockResolvedValueOnce(reviewPage(dayEvents(200, 201), { total: 201, offset: 200 }));

      render(<MemoryRouter><ReviewTab accounts={[{ id: 'acct-1' }]} /></MemoryRouter>);

      expect(await screen.findByText('Event 200')).toBeTruthy();
      expect(getDailyReview).toHaveBeenLastCalledWith('2026-01-01', { limit: 200, offset: 200 }, expect.anything());
      expect(screen.getByText('201 events')).toBeTruthy();
      expect(screen.getByText('201 to review')).toBeTruthy();
      expect(screen.getAllByLabelText(/^Confirm .* happened$/)).toHaveLength(201);
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps loaded rows when a later page fails and resumes from the same cursor on Retry', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 20));
      getDailyReview
        .mockResolvedValueOnce(reviewPage(dayEvents(0, 200), { total: 201, nextOffset: 200 }))
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce(reviewPage(dayEvents(200, 201), { total: 201, offset: 200 }));

      render(<MemoryRouter><ReviewTab accounts={[{ id: 'acct-1' }]} /></MemoryRouter>);

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Showing 200 of 201 events');
      expect(screen.getAllByLabelText(/^Confirm .* happened$/)).toHaveLength(200);
      expect(screen.getByText('201 to review')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByText('Event 200')).toBeTruthy();
      expect(getDailyReview).toHaveBeenLastCalledWith('2026-01-01', { limit: 200, offset: 200 }, expect.anything());
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('never shows an obsolete day when its response resolves after a date change', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 20));
      let resolveFirst;
      getDailyReview
        .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
        .mockResolvedValueOnce(reviewPage([{ id: 'new-day', title: 'New day event', startTime: '2026-01-02T09:00:00' }]));

      render(<MemoryRouter><ReviewTab accounts={[{ id: 'acct-1' }]} /></MemoryRouter>);
      await waitFor(() => expect(getDailyReview).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      expect(await screen.findByText('New day event')).toBeTruthy();

      resolveFirst(reviewPage([{ id: 'old-day', title: 'Old day event', startTime: '2026-01-01T09:00:00' }]));
      await Promise.resolve();
      await Promise.resolve();

      expect(screen.queryByText('Old day event')).toBeNull();
      expect(screen.getByText('New day event')).toBeTruthy();
    });
  });

  describe('narrow-viewport layout', () => {
    it('wraps date header, summary bar, event metadata, and goal edit row without squashing duration', async () => {
      vi.setSystemTime(new Date(2026, 0, 2, 12));
      getDailyReview.mockResolvedValueOnce({
        ...reviewPage([{
          id: 'goal-evt',
          title: 'Deep Focus Session',
          startTime: '2026-01-02T09:00:00',
          endTime: '2026-01-02T10:00:00',
          subcalendarName: 'Personal Calendar With Long Name',
          matchingGoals: [{ goalId: 'g1', goalTitle: 'Ship Reliability Improvements' }],
        }]),
        lastSyncAt: null,
      });

      render(<MemoryRouter><ReviewTab accounts={[{ id: 'acct-1' }]} /></MemoryRouter>);
      await screen.findByText('Deep Focus Session');

      const dateInput = screen.getByLabelText('Review date');
      expect(dateInput.parentElement.className).toContain('flex-wrap');
      expect(dateInput.parentElement.parentElement.className).toContain('flex-wrap');

      const summaryCount = screen.getByText('1 events');
      expect(summaryCount.parentElement.className).toContain('flex-wrap');

      const subcalMeta = screen.getByText(/Personal Calendar With Long Name/);
      expect(subcalMeta.parentElement.className).toContain('flex-wrap');

      fireEvent.click(screen.getByRole('button', { name: /^Confirm .* happened$/ }));
      const goalSelect = screen.getByLabelText('Goal');
      expect(goalSelect.className).toContain('min-w-0');
      expect(goalSelect.parentElement.className).toContain('flex-wrap');
      const durationInput = screen.getByLabelText('Duration in minutes');
      expect(durationInput.parentElement.className).toContain('shrink-0');
    });
  });
});
