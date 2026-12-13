import { describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

vi.mock('../../services/apiTribe.js', () => ({
  getTribeTouchpoints: vi.fn(),
  getTribeOutreach: vi.fn(),
  generateTribeOutreachDraft: vi.fn(),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import { getTribeTouchpoints, getTribeOutreach } from '../../services/apiTribe.js';
import socket from '../../services/socket';
import TouchpointsPanel from './TouchpointsPanel';
import OutreachQueue from './OutreachQueue';
import { MemoryRouter } from '../../lib/router/index.js';

const fire = (payload, name = 'tribe:changed') => {
  const handlers = socket.on.mock.calls.filter(([event]) => event === name).map(([, handler]) => handler);
  act(() => { handlers.forEach((handler) => handler(payload)); });
};

describe('Tribe panels follow tribe:changed', () => {
  it('re-reads touchpoints for the selected person and ignores another person', async () => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [] });
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('No touchpoints logged yet.')).toBeTruthy();
    expect(getTribeTouchpoints).toHaveBeenCalledTimes(1);

    fire({ personId: 'p2' });
    await act(async () => {});
    expect(getTribeTouchpoints).toHaveBeenCalledTimes(1);

    getTribeTouchpoints.mockResolvedValue({ touchpoints: [{ id: 't1', happenedAt: '2026-01-02T00:00:00.000Z', source: 'message', summary: 'Synced chat' }] });
    fire({ personId: 'p1' });
    expect(await screen.findByText('Synced chat')).toBeTruthy();
    expect(getTribeTouchpoints).toHaveBeenCalledTimes(2);

    // A background sync carries no personId and may touch anyone.
    fire({});
    await act(async () => {});
    expect(getTribeTouchpoints).toHaveBeenCalledTimes(3);
    expect(screen.getByText('Synced chat')).toBeTruthy();
  });

  it('re-reads the outreach queue and keeps threads visible while reloading', async () => {
    getTribeOutreach.mockResolvedValue({ threads: [] });
    render(<MemoryRouter><OutreachQueue /></MemoryRouter>);
    await act(async () => {});
    expect(screen.queryByText('Waiting on a reply')).toBeNull();

    getTribeOutreach.mockResolvedValue({ threads: [{ conversationKey: 'k1', personId: 'p1', personName: 'Example Person', source: 'imessage', daysAgo: 1, snippet: 'ping' }] });
    fire({});
    expect(await screen.findByText('Example Person')).toBeTruthy();
    expect(getTribeOutreach).toHaveBeenCalledTimes(2);
  });

  it('names a skipped source even when no thread is waiting', async () => {
    getTribeOutreach.mockResolvedValue({ threads: [], skippedScopes: [{ source: 'imessage', reason: 'more than 10000 messages in the last 14 days' }] });
    render(<MemoryRouter><OutreachQueue /></MemoryRouter>);
    expect(await screen.findByText(/iMessage was skipped: more than 10000 messages/)).toBeTruthy();
  });

  it('badges bridge touchpoint sources instead of calling them Manual', async () => {
    getTribeTouchpoints.mockResolvedValue({ touchpoints: [{ id: 't1', happenedAt: '2026-01-02T00:00:00.000Z', source: 'signal', summary: 'Hi' }] });
    render(<TouchpointsPanel personId="p1" />);
    expect(await screen.findByText('Signal')).toBeTruthy();
    expect(screen.queryByText('Manual')).toBeNull();
  });

  it('re-reads the outreach queue when a reply lands as timeline activity', async () => {
    getTribeOutreach.mockResolvedValue({ threads: [] });
    render(<MemoryRouter><OutreachQueue /></MemoryRouter>);
    await act(async () => {});
    const before = getTribeOutreach.mock.calls.length;
    fire({}, 'timeline:changed');
    await act(async () => {});
    expect(getTribeOutreach.mock.calls.length).toBe(before + 1);
  });
});
