import { MemoryRouter } from '../../../lib/router/index.js';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, socket } = vi.hoisted(() => {
  const handlers = new Map();
  return {
    api: { listMusicVideoProjectSummaries: vi.fn(), listWritersRoomWorks: vi.fn(), listCreativeDirectorProjects: vi.fn() },
    socket: {
      on: (event, fn) => { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(fn); },
      off: (event, fn) => handlers.get(event)?.delete(fn),
      emit: vi.fn(),
      receive: (event, data = {}) => { for (const fn of handlers.get(event) || []) fn(data); },
    },
  };
});

vi.mock('../../../services/socket', () => ({ default: socket }));
vi.mock('../../../services/apiMusicVideoProjects.js', () => ({ listMusicVideoProjectSummaries: api.listMusicVideoProjectSummaries }));
vi.mock('../../../services/apiWritersRoom.js', () => ({ listWritersRoomWorks: api.listWritersRoomWorks }));
vi.mock('../../../services/apiCreativeDirector.js', () => ({ listCreativeDirectorProjects: api.listCreativeDirectorProjects }));

import CreativeInProgressWidget from './CreativeInProgressWidget.jsx';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const HOUR = 3_600_000;

const mvItems = [
  { id: 'mv-song', name: 'Night Drive', stage: 'board', runAwaiting: false, poster: '/data/video-thumbnails/a.jpg', updatedAt: iso(-3 * HOUR) },
  { id: 'mv-wait', name: 'Glass Sea', stage: 'cast-sets', runAwaiting: true, poster: null, updatedAt: iso(-48 * HOUR) },
];
const works = [
  { id: 'w-draft', title: 'The Long Road', kind: 'screenplay', status: 'drafting', updatedAt: iso(-1 * HOUR) },
  { id: 'w-done', title: 'Finished Short', kind: 'screenplay', status: 'complete', updatedAt: iso(-1 * HOUR) },
  { id: 'w-arch', title: 'Shelved Pilot', kind: 'screenplay', status: 'archived', updatedAt: iso(-1 * HOUR) },
];
const cdProjects = [
  { id: 'cd-run', name: 'Harbor Reel', status: 'rendering', updatedAt: iso(-5 * HOUR), renderPreview: { kind: 'video', jobId: 'job-1' } },
  { id: 'cd-stuck', name: 'Paused Promo', status: 'paused', updatedAt: iso(-72 * HOUR), renderPreview: null },
];

const renderWidget = () => render(<MemoryRouter><CreativeInProgressWidget /></MemoryRouter>);
const rowNames = () => screen.getAllByRole('link').map((a) => a.textContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  localStorage.clear();
  vi.clearAllMocks();
  api.listMusicVideoProjectSummaries.mockResolvedValue({ items: mvItems });
  api.listWritersRoomWorks.mockResolvedValue({ items: works });
  api.listCreativeDirectorProjects.mockResolvedValue(cdProjects);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('CreativeInProgressWidget', () => {
  it('lists active work from all three suites, waiting-on-you first, each linking to its project', async () => {
    renderWidget();
    await screen.findByText('Glass Sea');

    const links = screen.getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/music-video/mv-wait/cast-sets',
      '/creative-director/cd-stuck/overview',
      '/film/w-draft',
      '/music-video/mv-song/board',
      '/creative-director/cd-run/overview',
    ]);
    expect(within(links[0]).getByText('Waiting on you')).toBeTruthy();
    expect(within(links[0]).getByText(/Look/)).toBeTruthy();
    expect(within(links[1]).getByText('Waiting on you')).toBeTruthy();
    expect(within(links[1]).getByText('· Paused')).toBeTruthy();
    expect(within(links[2]).getByText(/Drafting/)).toBeTruthy();
    expect(within(links[2]).queryByText('Waiting on you')).toBeNull();
    expect(api.listMusicVideoProjectSummaries).toHaveBeenCalledWith({ limit: 8, statusFilter: 'in-progress' }, { silent: true });
  });

  it('omits complete and archived work', async () => {
    renderWidget();
    await screen.findByText('The Long Road');
    expect(screen.queryByText('Finished Short')).toBeNull();
    expect(screen.queryByText('Shelved Pilot')).toBeNull();
  });

  it('shows an error row for a failed source while the other two still render', async () => {
    api.listWritersRoomWorks.mockRejectedValue(new Error('down'));
    renderWidget();
    await screen.findByText('Night Drive');
    expect(screen.getByRole('alert').textContent).toMatch(/Could not load Film projects/);
    expect(screen.getByText('Harbor Reel')).toBeTruthy();
    expect(rowNames().some((t) => t.includes('The Long Road'))).toBe(false);

    api.listWritersRoomWorks.mockResolvedValue({ items: works });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByText('The Long Road')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('dots rows changed since the last-seen marker and clears them on Mark seen', async () => {
    localStorage.setItem('portos.creativeInProgress.lastSeen', iso(-4 * HOUR));
    renderWidget();
    await screen.findByText('Night Drive');

    // Updated within the last 4h: Night Drive (3h), The Long Road (1h). Not Harbor Reel (5h).
    expect(screen.getAllByRole('img', { name: /Changed since/ })).toHaveLength(2);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Mark seen/ })); });
    expect(screen.queryAllByRole('img', { name: /Changed since/ })).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /Mark seen/ })).toBeNull();
    expect(Date.parse(localStorage.getItem('portos.creativeInProgress.lastSeen'))).toBe(NOW);
  });

  it('refreshes the changed suite on its realtime event with no timer', async () => {
    renderWidget();
    await screen.findByText('Night Drive');
    api.listCreativeDirectorProjects.mockResolvedValue([{ id: 'cd-new', name: 'Fresh Cut', status: 'planning', updatedAt: iso(0) }]);
    await act(async () => { socket.receive('creative-director:project:changed', { id: 'cd-new' }); });
    expect(await screen.findByText('Fresh Cut')).toBeTruthy();
    expect(screen.queryByText('Harbor Reel')).toBeNull();
  });
});
