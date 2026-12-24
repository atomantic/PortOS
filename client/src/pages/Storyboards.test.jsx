import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiStoryboards.js', () => ({
  listStoryboards: vi.fn(),
  createStoryboard: vi.fn(),
  deleteStoryboard: vi.fn(),
}));

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    emit: (event, payload) => { for (const handler of handlers.get(event) || []) handler(payload); },
    on: vi.fn((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => handlers.get(event)?.delete(handler)),
  };
});
vi.mock('../services/socket', () => ({ default: socket }));

import Storyboards from './Storyboards';
import { listStoryboards } from '../services/apiStoryboards.js';

const renderPage = () => render(<MemoryRouter><Storyboards /></MemoryRouter>);

afterEach(cleanup);

describe('Storyboards create actions', () => {
  it('shows the empty-state button as the only create control for an empty list', async () => {
    listStoryboards.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('No storyboards yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New storyboard' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^New$/ })).toBeNull();
  });

  it('keeps the header New action while loading, after a failed read, and with boards', async () => {
    listStoryboards.mockRejectedValueOnce(new Error('503'));
    const failed = renderPage();
    expect(screen.getByRole('button', { name: /^New$/ })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^New$/ })).toBeInTheDocument();
    failed.unmount();

    listStoryboards.mockResolvedValue([{ id: 'sb-1', name: 'Example Board', panelCount: 0 }]);
    renderPage();
    expect(await screen.findByText('Example Board')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Example Board' })).toHaveAttribute('href', '/storyboards/sb-1');
    expect(screen.getByRole('button', { name: /^New$/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New storyboard' })).toBeNull();
  });
});

describe('Storyboards sort', () => {
  it('keeps the server order by default and sorts by name from the toolbar', async () => {
    listStoryboards.mockResolvedValue([{ id: 'sb-z', name: 'Zebra' }, { id: 'sb-a', name: 'amber' }]);
    renderPage();
    const titles = () => screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
    await screen.findByRole('link', { name: 'Zebra' });
    expect(titles()).toEqual(['Zebra', 'amber']);
    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'name' } });
    expect(titles()).toEqual(['amber', 'Zebra']);
  });
});

describe('Storyboards realtime', () => {
  it('re-reads the list on storyboard:changed and storyboard:make without a loading flash', async () => {
    listStoryboards.mockReset();
    listStoryboards.mockResolvedValueOnce([{ id: 'sb-1', name: 'Example Board' }]);
    renderPage();
    expect(await screen.findByText('Example Board')).toBeInTheDocument();

    listStoryboards.mockResolvedValueOnce([{ id: 'sb-1', name: 'Example Board' }, { id: 'sb-2', name: 'Made Elsewhere' }]);
    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-2' }); });
    expect(await screen.findByText('Made Elsewhere')).toBeInTheDocument();

    listStoryboards.mockResolvedValueOnce([{ id: 'sb-2', name: 'Made Elsewhere' }]);
    await act(async () => { socket.emit('storyboard:make', { storyboardId: 'sb-1' }); });
    await vi.waitFor(() => expect(screen.queryByText('Example Board')).toBeNull());
    expect(screen.getByText('Made Elsewhere')).toBeInTheDocument();
  });

  it('keeps the shown list when a background re-read fails', async () => {
    listStoryboards.mockReset();
    listStoryboards.mockResolvedValueOnce([{ id: 'sb-1', name: 'Example Board' }]);
    renderPage();
    expect(await screen.findByText('Example Board')).toBeInTheDocument();
    listStoryboards.mockRejectedValueOnce(new Error('503'));
    await act(async () => { socket.emit('storyboard:changed', { id: 'sb-1' }); });
    expect(screen.getByText('Example Board')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
