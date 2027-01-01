import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import userEvent from '@testing-library/user-event';

const api = vi.hoisted(() => ({
  ledgerRequest: vi.fn(),
  getHistory: vi.fn(),
  getHistoryStats: vi.fn(),
  getHistoryActions: vi.fn(),
  clearHistory: vi.fn(),
  deleteHistoryEntry: vi.fn(),
}));

vi.mock('../services/apiCore.js', async (importOriginal) => ({
  ...await importOriginal(),
  request: api.ledgerRequest,
}));

vi.mock('../services/apiRuns.js', async (importOriginal) => ({
  ...await importOriginal(),
  getHistory: api.getHistory,
  getHistoryStats: api.getHistoryStats,
  getHistoryActions: api.getHistoryActions,
  clearHistory: api.clearHistory,
  deleteHistoryEntry: api.deleteHistoryEntry,
}));

import { HistoryPage } from './HistoryPage';

function LocationDisplay() {
  const { pathname, search } = useLocation();
  return (
    <>
      <output aria-label="Location path">{pathname}</output>
      <output aria-label="Location search">{search}</output>
    </>
  );
}

function renderHistory(suffix = '') {
  return render(
    <MemoryRouter initialEntries={[`/devtools/history${suffix}`]}>
      <Routes>
        <Route path="/devtools/history" element={<HistoryPage />} />
        <Route path="/devtools/history/:tab" element={<HistoryPage />} />
      </Routes>
      <LocationDisplay />
    </MemoryRouter>,
  );
}

describe('HistoryPage list resources (#12171)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getHistory.mockResolvedValue({ entries: [], total: 0 });
    api.getHistoryStats.mockResolvedValue({ total: 0, successRate: 100, last24h: 0, byAction: {} });
  });

  it('shows error row with Retry when history actions fail to load, and recovers on retry', async () => {
    api.getHistoryActions.mockRejectedValueOnce(new Error('actions backend offline'));

    renderHistory();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load history actions — actions backend offline');

    api.getHistoryActions.mockResolvedValueOnce(['start', 'stop', 'restart']);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    const select = screen.getByLabelText('Filter by action type');
    expect(within(select).getByRole('option', { name: 'start' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: 'stop' })).toBeInTheDocument();
  });

  it('gives row disclosure and deletion independent keyboard controls', async () => {
    api.getHistoryActions.mockResolvedValue(['command']);
    api.getHistory.mockResolvedValue({
      total: 1,
      entries: [{
        id: 'example-1', action: 'command', targetName: 'Example target',
        success: true, timestamp: '2026-08-20T00:00:00Z', details: { output: 'Example output' },
      }],
    });
    api.deleteHistoryEntry.mockResolvedValueOnce(null);
    const user = userEvent.setup();
    renderHistory();

    const disclosure = await screen.findByRole('button', { name: /^Expand command details for Example target at / });
    const remove = screen.getByRole('button', { name: /^Delete command entry/ });
    for (const action of [disclosure, remove]) {
      expect(action.parentElement.closest('button, [role="button"], [role="link"]')).toBeNull();
    }
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    disclosure.focus();
    await user.keyboard('{Enter}');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Example output')).toBeInTheDocument();

    remove.focus();
    await user.keyboard('{Enter}');
    expect(api.deleteHistoryEntry).toHaveBeenCalledExactlyOnceWith('example-1');
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');

    disclosure.focus();
    await user.keyboard('[Space]');
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Example output')).not.toBeInTheDocument();
  });

  it('pages process history 100 at a time with a count and Load more', async () => {
    const entry = (i) => ({ id: `entry-${i}`, action: 'start', targetName: `Target ${i}`, success: true, timestamp: '2026-08-20T00:00:00Z' });
    const all = Array.from({ length: 150 }, (_, i) => entry(i + 1));
    api.getHistory.mockImplementation(async ({ offset = 0, limit }) => ({
      total: 150, entries: all.slice(offset, offset + limit),
    }));
    const user = userEvent.setup();
    renderHistory();

    expect(await screen.findByText('Showing 100 of 150')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Expand start details/ })).toHaveLength(100);
    expect(screen.getByRole('button', { name: /^Expand start details for Target 2 at / })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Delete start entry for Target 2 at / })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Showing 150 of 150')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Expand start details/ })).toHaveLength(150);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(api.getHistory).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100, offset: 100 }));
  });

  it('does not skip an entry on Load more after deleting a loaded row', async () => {
    const entry = (i) => ({ id: `entry-${i}`, action: 'start', targetName: `Target ${i}`, success: true, timestamp: '2026-08-20T00:00:00Z' });
    let all = Array.from({ length: 150 }, (_, i) => entry(i + 1));
    api.getHistory.mockImplementation(async ({ offset = 0, limit }) => ({
      total: all.length, entries: all.slice(offset, offset + limit),
    }));
    api.deleteHistoryEntry.mockImplementation(async (id) => {
      all = all.filter(item => item.id !== id);
      return { success: true };
    });
    const user = userEvent.setup();
    renderHistory();

    expect(await screen.findByText('Showing 100 of 150')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /^Delete start entry/ })[0]);
    expect(await screen.findByText('Showing 99 of 149')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Showing 149 of 149')).toBeInTheDocument();
    expect(api.getHistory).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100, offset: 99 }));
    expect(screen.getByRole('button', { name: /^Expand start details for Target 101 at / })).toBeInTheDocument();
  });

  it('restarts at the first page when a filter changes', async () => {
    api.getHistoryActions.mockResolvedValue(['start']);
    api.getHistory.mockResolvedValue({ total: 150, entries: Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, action: 'start', success: true, timestamp: '2026-08-20T00:00:00Z' })) });
    const user = userEvent.setup();
    renderHistory();
    await screen.findByText('Showing 100 of 150');
    await user.selectOptions(screen.getByLabelText('Filter by result status'), 'false');
    await waitFor(() => expect(api.getHistory).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0, success: false })));
  });

  it('keeps the first page when a later page fails and retries it', async () => {
    const page = (ids) => ids.map(id => ({ id, action: 'start', success: true, timestamp: '2026-08-20T00:00:00Z' }));
    api.getHistory
      .mockResolvedValueOnce({ total: 150, entries: page(Array.from({ length: 100 }, (_, i) => `a-${i}`)) })
      .mockRejectedValueOnce(new Error('Example network failure'))
      .mockResolvedValueOnce({ total: 150, entries: page(Array.from({ length: 50 }, (_, i) => `b-${i}`)) });
    const user = userEvent.setup();
    renderHistory();
    await screen.findByText('Showing 100 of 150');
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load more history entries');
    expect(screen.getAllByRole('button', { name: /^Expand start details/ })).toHaveLength(100);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Showing 150 of 150')).toBeInTheDocument();
  });

  it('shows empty option when history actions list is empty', async () => {
    api.getHistoryActions.mockResolvedValue([]);

    renderHistory();

    const select = await screen.findByLabelText('Filter by action type');
    expect(within(select).getByRole('option', { name: 'No actions available' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Action History' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('No history entries')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('refreshes stats after a delete and ignores a second click while that delete is in flight', async () => {
    api.getHistory.mockResolvedValue({
      total: 1,
      entries: [{ id: 'example-1', action: 'start', success: true, timestamp: '2026-08-20T00:00:00Z' }],
    });
    api.getHistoryStats
      .mockResolvedValueOnce({ total: 1, successRate: 100, last24h: 1, byAction: { start: 1 } })
      .mockResolvedValueOnce({ total: 0, successRate: 100, last24h: 0, byAction: {} });
    let resolveDelete;
    api.deleteHistoryEntry.mockImplementation(() => new Promise((resolve) => { resolveDelete = resolve; }));
    renderHistory();

    const total = (await screen.findByText('Total Actions')).parentElement;
    expect(within(total).getByText('1')).toBeInTheDocument();
    const remove = screen.getByRole('button', { name: /^Delete start entry/ });
    fireEvent.click(remove);
    fireEvent.click(remove);
    expect(api.deleteHistoryEntry).toHaveBeenCalledExactlyOnceWith('example-1');
    expect(remove).toBeDisabled();

    resolveDelete({ success: true });
    await waitFor(() => expect(api.getHistoryStats).toHaveBeenCalledTimes(2));
    expect(within(total).getByText('0')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Delete start entry/ })).not.toBeInTheDocument();
  });

  it('does not refresh stats when a delete fails', async () => {
    api.getHistory.mockResolvedValue({
      total: 1,
      entries: [{ id: 'example-1', action: 'start', success: true, timestamp: '2026-08-20T00:00:00Z' }],
    });
    api.deleteHistoryEntry.mockRejectedValueOnce(new Error('nope'));
    renderHistory();

    const remove = await screen.findByRole('button', { name: /^Delete start entry/ });
    await waitFor(() => expect(api.getHistoryStats).toHaveBeenCalledTimes(1));
    fireEvent.click(remove);
    await waitFor(() => expect(remove).toBeEnabled());
    expect(api.deleteHistoryEntry).toHaveBeenCalledOnce();
    expect(api.getHistoryStats).toHaveBeenCalledTimes(1);
    expect(remove).toBeInTheDocument();
  });

  it('offers clear filters only when a filter hides every history entry', async () => {
    api.getHistoryActions.mockResolvedValue(['start']);
    api.getHistory.mockResolvedValue({ entries: [], total: 0 });
    const user = userEvent.setup();
    renderHistory();

    expect(await screen.findByRole('option', { name: 'start' })).toBeInTheDocument();
    expect(screen.getByText('No history entries')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Filter by action type'), 'start');
    expect(await screen.findByText('No history entries match these filters.')).toBeInTheDocument();
    expect(screen.queryByText('No history entries')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('No history entries')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Filter by action type')).toHaveValue('');
  });
});

describe('HistoryPage operator ledger', () => {
  const ledgerPath = '/operator-ledger';
  const filterOptions = { types: ['cos.task.create', 'settings.update'], actors: ['user', 'schedule'] };
  const action = {
    id: 'event-1', happenedAt: '2026-08-20T00:00:00Z', type: 'cos.task.create', actor: 'user',
    target: 'example-task', targetName: 'Example task', success: false, summary: 'Task creation failed',
    payload: { error: 'Example failure', redactedKeys: ['token'] },
  };
  const ledgerQuery = (call = 0) => {
    const [path, options] = api.ledgerRequest.mock.calls[call];
    expect(options).toEqual({ signal: expect.any(AbortSignal), silent: true });
    const url = new URL(path, 'https://example.com');
    expect(url.pathname).toBe('/user-actions');
    return Object.fromEntries(url.searchParams);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    api.ledgerRequest.mockReset().mockResolvedValue({ events: [], filterOptions });
    api.getHistory.mockResolvedValue({ entries: [], total: 0 });
    api.getHistoryActions.mockResolvedValue([]);
    api.getHistoryStats.mockResolvedValue(null);
  });

  it('uses URL-param routes for tabs while preserving unrelated query params', async () => {
    const user = userEvent.setup();
    renderHistory('?example=1');
    expect(await screen.findByText('No history entries')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Process History', selected: true })).toBeInTheDocument();
    expect(screen.getByLabelText('Location path')).toHaveTextContent('/devtools/history');
    expect(api.ledgerRequest).not.toHaveBeenCalled();

    await user.click(screen.getByRole('tab', { name: 'Operator Ledger' }));
    expect(await screen.findByRole('tabpanel', { name: 'Operator Ledger' })).toBeInTheDocument();
    expect(await screen.findByText('No operator actions recorded yet')).toBeInTheDocument();
    expect(screen.getByLabelText('Location path')).toHaveTextContent('/devtools/history/operator-ledger');
    expect(screen.getByLabelText('Location search')).toHaveTextContent('?example=1');
    expect(screen.queryByRole('button', { name: 'Clear History' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Process History' }));
    expect(await screen.findByRole('button', { name: 'Clear History' })).toBeInTheDocument();
    expect(screen.getByLabelText('Location path')).toHaveTextContent('/devtools/history/process-history');
    expect(screen.getByLabelText('Location search')).toHaveTextContent('?example=1');
  });

  it('redirects legacy ?tab=operator-ledger links onto /devtools/history/operator-ledger', async () => {
    renderHistory('?example=1&tab=operator-ledger');
    expect(await screen.findByRole('tabpanel', { name: 'Operator Ledger' })).toBeInTheDocument();
    expect(screen.getByLabelText('Location path')).toHaveTextContent('/devtools/history/operator-ledger');
    expect(screen.getByLabelText('Location search')).toHaveTextContent('?example=1');
    expect(api.getHistory).not.toHaveBeenCalled();
  });

  it('forwards selected filters and keeps a stable time window when loading more', async () => {
    const dateWindow = { from: '2026-08-19T00:00:00Z', to: '2026-08-26T00:00:00Z' };
    const firstPage = Array.from({ length: 50 }, (_, i) => ({
      ...action, id: `event-${i + 1}`, targetName: `Example task ${i + 1}`,
    }));
    api.ledgerRequest
      .mockResolvedValueOnce({ events: [], filterOptions })
      .mockResolvedValueOnce({ events: firstPage, filterOptions, dateWindow })
      .mockRejectedValueOnce(new Error('Example network failure'))
      .mockResolvedValueOnce({ events: [{ ...action, id: 'event-51', targetName: 'Example task 51' }], filterOptions })
      .mockResolvedValueOnce({ events: [], filterOptions });
    const user = userEvent.setup();
    renderHistory(ledgerPath);
    expect(await screen.findByRole('option', { name: 'cos.task.create' })).toBeInTheDocument();
    expect(api.getHistory).not.toHaveBeenCalled();
    expect(ledgerQuery()).toEqual({ limit: '50', offset: '0', range: 'all' });

    await user.selectOptions(screen.getByLabelText('Action type'), 'cos.task.create');
    await user.selectOptions(screen.getByLabelText('Actor'), 'user');
    await user.selectOptions(screen.getByLabelText('Outcome'), 'false');
    await user.type(screen.getByLabelText('Target ID'), ' task & one ');
    await user.selectOptions(screen.getByLabelText('Date range'), '7d');
    expect(api.ledgerRequest).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Apply filters' }));

    const next = await screen.findByRole('button', { name: 'Load more' });
    const filters = {
      type: 'cos.task.create', actor: 'user', success: 'false', target: 'task & one',
      limit: '50',
    };
    expect(ledgerQuery(1)).toEqual({ ...filters, range: '7d', offset: '0' });

    await user.click(next);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load more operator actions');
    expect(screen.getAllByRole('listitem')).toHaveLength(50);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example task 51')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(51);
    expect(ledgerQuery(2)).toEqual({ ...filters, ...dateWindow, offset: '50' });
    expect(ledgerQuery(3)).toEqual({ ...filters, ...dateWindow, offset: '50' });
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Outcome'), 'true');
    await user.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect(await screen.findByText('No operator actions match these filters.')).toBeInTheDocument();
    expect(ledgerQuery(4)).toMatchObject({ success: 'true', offset: '0' });
    expect(screen.queryByText('Example task 51')).not.toBeInTheDocument();
  });

  it('reveals the recorded payload through a dedicated keyboard-accessible control', async () => {
    api.ledgerRequest.mockResolvedValueOnce({ events: [action], filterOptions });
    const user = userEvent.setup();
    renderHistory(ledgerPath);
    const details = await screen.findByRole('button', { name: /^Details for cos.task.create on Example task/ });
    expect(details.parentElement.closest('button, [role="button"], a')).toBeNull();
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Failed', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText(/Example failure/)).not.toBeInTheDocument();
    details.focus();
    await user.keyboard('{Enter}');
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(details).toHaveTextContent('Hide details');
    expect(details).toHaveAttribute('aria-label', expect.stringMatching(/^Details for cos\.task\.create on Example task/));
    expect(screen.getByText(/Example failure/)).toHaveTextContent('redactedKeys');
    expect(screen.getByText('example-task')).toBeInTheDocument();
    await user.keyboard('[Space]');
    expect(details).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Example failure/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete|clear history/i })).not.toBeInTheDocument();
  });

  it('distinguishes failure and malformed responses from a successfully empty ledger', async () => {
    api.ledgerRequest
      .mockRejectedValueOnce(new Error('Example network failure'))
      .mockResolvedValueOnce({ filterOptions });
    const user = userEvent.setup();
    renderHistory(ledgerPath);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load operator actions.');
    expect(screen.queryByText('No operator actions recorded yet')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load operator actions.');
    expect(screen.queryByText('No operator actions recorded yet')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No operator actions recorded yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
