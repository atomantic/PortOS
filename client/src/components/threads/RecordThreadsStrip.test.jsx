import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiBrainThreads.js', () => ({ listThreads: vi.fn() }));
vi.mock('./AddToThreadButton.jsx', () => ({
  default: ({ kind, id, disabled }) => <button type="button" disabled={disabled} data-kind={kind} data-id={id}>Add to thread</button>,
}));

const handlers = {};
vi.mock('../../hooks/useSocketEvent', () => ({
  isSocketViewVisible: () => true,
  subscribeSocketEvent: (event, fn) => { handlers[event] = fn; return () => { delete handlers[event]; }; },
  subscribeSocketReconcile: () => () => {},
  useSocketEvent: () => {},
}));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: () => {} }));

import { listThreads } from '../../services/apiBrainThreads.js';
import RecordThreadsStrip from './RecordThreadsStrip.jsx';

const renderStrip = (props) => render(<MemoryRouter><RecordThreadsStrip kind="music-video" label="Example" {...props} /></MemoryRouter>);

describe('RecordThreadsStrip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  it('asks for this record\'s open and waiting threads and renders the next action', async () => {
    listThreads.mockResolvedValue({ threads: [{ id: 't 1', title: 'Cut the intro', status: 'open', nextAction: 'Trim shot 3' }], total: 1 });
    renderStrip({ id: 'mv-1' });
    expect(await screen.findByText('Cut the intro')).toBeTruthy();
    expect(screen.getByText('Trim shot 3')).toBeTruthy();
    expect(screen.getByText('Cut the intro').closest('a')).toHaveAttribute('href', '/brain/threads?thread=t%201');
    expect(listThreads).toHaveBeenCalledWith({ status: 'open,waiting', refKind: 'music-video', refId: 'mv-1' }, { silent: true });
    expect(screen.getByRole('button', { name: 'Add to thread' })).toHaveAttribute('data-id', 'mv-1');
  });

  it('updates when the thread change event fires', async () => {
    listThreads.mockResolvedValueOnce({ threads: [], total: 0 });
    renderStrip({ id: 'mv-1' });
    await waitFor(() => expect(listThreads).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('list')).toBeNull();
    listThreads.mockResolvedValueOnce({ threads: [{ id: 't2', title: 'New loop', status: 'waiting', waitingOn: 'Acme' }], total: 1 });
    await act(async () => { handlers['brain:threads:changed']?.({ id: 't2' }); });
    expect(await screen.findByText('New loop')).toBeTruthy();
    expect(screen.getByText('Waiting on Acme')).toBeTruthy();
  });

  it('shows only the button, and makes no request, while no record is loaded', async () => {
    renderStrip({ id: undefined });
    await act(async () => {});
    expect(listThreads).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Add to thread' })).toBeDisabled();
  });
});
