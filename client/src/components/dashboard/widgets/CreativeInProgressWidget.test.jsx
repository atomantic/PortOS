import { MemoryRouter } from '../../../lib/router/index.js';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, socket } = vi.hoisted(() => {
  const handlers = new Map();
  return {
    api: {
      listMusicVideoProjectSummaries: vi.fn(), listWritersRoomWorks: vi.fn(), listCreativeDirectorProjects: vi.fn(),
      listRecentPipelineIssues: vi.fn(), listCodeAnimationProjects: vi.fn(), listStorySessionsPage: vi.fn(), listStoryboards: vi.fn(),
      listMoodBoards: vi.fn(), listDawSessions: vi.fn(), listThreads: vi.fn(), listSketches: vi.fn(),
    },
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
vi.mock('../../../services/apiPipelineSeries.js', () => ({ listRecentPipelineIssues: api.listRecentPipelineIssues }));
vi.mock('../../../services/apiCodeAnimation.js', () => ({ listCodeAnimationProjects: api.listCodeAnimationProjects }));
vi.mock('../../../services/apiStoryBuilder.js', () => ({ listStorySessionsPage: api.listStorySessionsPage }));
vi.mock('../../../services/apiStoryboards.js', () => ({ listStoryboards: api.listStoryboards }));
vi.mock('../../../services/apiMoodBoard.js', () => ({ listMoodBoards: api.listMoodBoards }));
vi.mock('../../../services/apiDaw.js', () => ({ listDawSessions: api.listDawSessions }));
vi.mock('../../../services/apiCreativeSketches.js', () => ({ listSketches: api.listSketches }));
vi.mock('../../../services/apiBrainThreads.js', () => ({ listThreads: api.listThreads }));

import CreativeInProgressWidget from './CreativeInProgressWidget.jsx';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const HOUR = 3_600_000;
const ago = (hours) => new Date(NOW - hours * HOUR).toISOString();
const page = (items) => ({ items, total: items.length });

const song = { id: 'mv-song', name: 'Night Drive', stage: 'board', poster: '/data/video-thumbnails/a.jpg', updatedAt: ago(3) };
const waiting = { id: 'mv-wait', name: 'Glass Sea', stage: 'cast-sets', runAwaiting: true, poster: null, updatedAt: ago(48) };
const film = { id: 'w-1', title: 'The Long Road', kind: 'screenplay', status: 'drafting', activeDraftVersionId: 'd-1', updatedAt: ago(1) };
const reel = { id: 'cd-run', name: 'Harbor Reel', status: 'rendering', updatedAt: ago(5), renderPreview: { kind: 'video', jobId: 'job-1' } };

const renderWidget = () => render(<MemoryRouter><CreativeInProgressWidget /></MemoryRouter>);
const hero = async () => (await screen.findByRole('link', { name: /^Continue / })).closest('section');
const tiles = () => within(screen.getByRole('list', { name: 'More projects' })).getAllByRole('listitem');
const tile = (name) => tiles().find((item) => item.textContent.includes(name));
// A picture waiting for its file carries an "Asset pending" title of its own.
const names = () => tiles().map((item) => within(item).getByTitle(/^(?!Asset pending)/).textContent);
const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const visited = (...paths) => localStorage.setItem('portos-nav-recent', JSON.stringify(paths));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  localStorage.clear();
  vi.clearAllMocks();
  for (const read of Object.values(api)) read.mockResolvedValue(page([]));
  api.listMusicVideoProjectSummaries.mockResolvedValue(page([song, waiting]));
  api.listWritersRoomWorks.mockResolvedValue(page([film]));
  api.listCreativeDirectorProjects.mockResolvedValue([reel]);
  api.listThreads.mockResolvedValue({ threads: [] });
  api.listSketches.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('CreativeInProgressWidget', () => {
  it('continues the project opened last at the page it was left on, and lists the rest newest first', async () => {
    visited('/brain/inbox', '/music-video/mv-song/produce', '/film/w-1');
    renderWidget();
    const continued = await hero();
    expect(within(continued).getByRole('heading', { name: 'Night Drive' })).toBeInTheDocument();
    expect(within(continued).getByRole('link')).toHaveAttribute('href', '/music-video/mv-song/produce');
    expect(within(continued).getByText('Storyboard · edited 3h ago')).toBeInTheDocument();
    expect(names()).toEqual(['The Long Road', 'Harbor Reel', 'Glass Sea']);
    expect(within(tile('The Long Road')).getByText('Film · 1h ago')).toBeInTheDocument();
  });

  it('marks a waiting project without moving it, and gives each tile one link and no other control', async () => {
    renderWidget();
    await hero();
    expect(names()).toEqual(['Night Drive', 'Harbor Reel', 'Glass Sea']);
    expect(within(tile('Glass Sea')).getByText('Waiting on you')).toBeInTheDocument();
    expect(within(tile('Glass Sea')).getByRole('link', { name: 'Glass Sea, Music Video · 2d ago, Waiting on you' })).toBeInTheDocument();
    expect(within(tile('Harbor Reel')).queryByText('Waiting on you')).toBeNull();
    for (const item of tiles()) {
      expect(within(item).getAllByRole('link')).toHaveLength(1);
      expect(within(item).queryByRole('button')).toBeNull();
    }
  });

  it('continues the newest project when none was opened in this browser, with a pinned thread leading the tiles', async () => {
    api.listThreads.mockResolvedValue({ threads: [
      { id: 't-1', title: 'Reel', status: 'open', pinned: true, nextAction: 'Cut the second verse', refs: [{ kind: 'creative-director', id: 'cd-run' }] },
    ] });
    renderWidget();
    expect(within(await hero()).getByRole('heading', { name: 'The Long Road' })).toBeInTheDocument();
    expect(names()).toEqual(['Harbor Reel', 'Night Drive', 'Glass Sea']);
    expect(within(tile('Harbor Reel')).getByRole('link', { name: 'Harbor Reel, Next: Cut the second verse, Pinned' })).toBeInTheDocument();
  });

  it('shows a mood board and a DAW project the moment they are saved', async () => {
    vi.useFakeTimers({ now: NOW });
    renderWidget();
    await pass(0);
    api.listMoodBoards.mockResolvedValue(page([{ id: 'mb-1', name: 'Coastal Fog', previewItems: [{ mediaKey: 'image:fog.png' }], updatedAt: ago(0) }]));
    api.listDawSessions.mockResolvedValue([{ id: 'daw-1', title: 'Bass Sketch', updatedAt: ago(0.01) }]);
    socket.receive('mood-board:changed', { id: 'mb-1' });
    socket.receive('daw:changed', { id: 'daw-1' });
    await pass(2000);
    expect(screen.getByRole('link', { name: 'Continue Coastal Fog' })).toHaveAttribute('href', '/mood-boards/mb-1');
    expect(within(tile('Bass Sketch')).getByRole('link')).toHaveAttribute('href', '/music/daw/daw-1');
  });

  it('joins the code-animation room, which is the only way to hear about its films', async () => {
    renderWidget();
    await hero();
    expect(socket.emit).toHaveBeenCalledWith('code-animation:subscribe');
  });

  it('keeps the other projects when a source and the threads fail, and retries only those', async () => {
    api.listWritersRoomWorks.mockRejectedValue(new Error('down'));
    api.listThreads.mockRejectedValue(new Error('down'));
    renderWidget();
    await hero();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load Film projects, next steps.');
    expect(names()).toEqual(['Harbor Reel', 'Glass Sea']);

    api.listWritersRoomWorks.mockResolvedValue(page([film]));
    api.listThreads.mockResolvedValue({ threads: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Continue The Long Road' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.listMusicVideoProjectSummaries).toHaveBeenCalledTimes(1);
  });

  it('waits for every source before the first paint, but not for one that is stuck', async () => {
    vi.useFakeTimers({ now: NOW });
    api.listStoryboards.mockReturnValue(new Promise(() => {}));
    renderWidget();
    await pass(0);
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(screen.queryByRole('link')).toBeNull();
    await pass(2500);
    expect(screen.getByRole('link', { name: 'Continue The Long Road' })).toBeInTheDocument();
  });

  it('holds one kind to three tiles while others have projects, and lists everything by time on request', async () => {
    const sketches = (count) => Array.from({ length: count }, (_, i) => ({ id: `daw-${i}`, title: `Sketch ${i}`, updatedAt: ago(0.1 + i / 100) }));
    api.listDawSessions.mockResolvedValue(sketches(9));
    api.listMoodBoards.mockResolvedValue(page([{ id: 'mb-1', name: 'Coastal Fog', previewItems: [], updatedAt: ago(30) }]));
    renderWidget();
    expect(within(await hero()).getByRole('heading', { name: 'Sketch 0' })).toBeInTheDocument();
    expect(names()).toEqual(['Sketch 1', 'Sketch 2', 'Sketch 3', 'The Long Road', 'Night Drive', 'Harbor Reel', 'Coastal Fog', 'Glass Sea']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(names()).toEqual([...sketches(9).slice(1).map(({ title }) => title), 'The Long Road', 'Night Drive', 'Harbor Reel', 'Coastal Fog', 'Glass Sea']);
  });

  it('fills the tiles with one kind when there is nothing else', async () => {
    for (const read of Object.values(api)) read.mockResolvedValue(page([]));
    api.listDawSessions.mockResolvedValue(Array.from({ length: 12 }, (_, i) => ({ id: `daw-${i}`, title: `Sketch ${i}`, updatedAt: ago(i) })));
    renderWidget();
    await hero();
    expect(names()).toEqual(Array.from({ length: 8 }, (_, i) => `Sketch ${i + 1}`));
  });

  it('reads the full list for "Show all", and at once when the board opened last is not among the newest', async () => {
    const boards = Array.from({ length: 30 }, (_, i) => ({ id: `mb-${i}`, name: `Board ${i}`, previewItems: [], updatedAt: ago(100 + i) }));
    api.listMoodBoards.mockImplementation(async ({ limit }) => page(boards.slice(0, limit)));
    renderWidget();
    await hero();
    expect(api.listMoodBoards).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    await waitFor(() => expect(tile('Board 29')).toBeTruthy());
    expect(api.listMusicVideoProjectSummaries).toHaveBeenCalledTimes(1);
    cleanup();

    visited('/mood-boards/mb-25');
    renderWidget();
    expect(within(await hero()).getByRole('heading', { name: 'Board 25' })).toBeInTheDocument();
  });

  it('shows the name in place of a picture that is absent or cannot load, and the picture once it does', async () => {
    renderWidget();
    await hero();
    const art = (name) => within(tile(name)).getByRole('link').dataset.picture;
    expect(art('Glass Sea')).toBe('missing');
    const picture = tile('Night Drive').querySelector('img');
    fireEvent.load(picture);
    expect(art('Night Drive')).toBe('ready');
    // The small preview fails, then its original.
    for (let img = tile('Harbor Reel').querySelector('img'); img; img = tile('Harbor Reel').querySelector('img')) fireEvent.error(img);
    expect(art('Harbor Reel')).toBe('missing');
    expect(names()).toContain('Harbor Reel');
  });

  it('takes an imported draft\'s frame from the server, then from the video itself', async () => {
    const src = '/api/music-video/mv-song/dev-artifacts/art-1/file?version=2';
    api.listMusicVideoProjectSummaries.mockResolvedValue(page([{ ...song, poster: null, preview: { kind: 'video', source: 'animatic', src, poster: null } }]));
    vi.stubGlobal('IntersectionObserver', class { constructor(seen) { this.seen = seen; } observe() { this.seen([{ isIntersecting: true }]); } disconnect() {} });
    renderWidget();
    await hero();
    const picture = tile('Night Drive').querySelector('img');
    expect(picture).toHaveAttribute('src', `${src}&size=thumb`);
    fireEvent.error(picture);
    expect(tile('Night Drive').querySelector('video')).toHaveAttribute('src', `${src}#t=0.1`);
    vi.unstubAllGlobals();
  });

  it('says where to start when nothing is in progress', async () => {
    for (const read of Object.values(api)) read.mockResolvedValue(page([]));
    renderWidget();
    expect(await screen.findByText(/Nothing in progress/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Film' })).toHaveAttribute('href', '/film');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows up to four ideas nobody has judged, pictures first, and no strip without one', async () => {
    renderWidget();
    await hero();
    expect(screen.queryByRole('link', { name: 'New ideas' })).toBeNull();

    const idea = (id, title, mediaKey = null) => ({ id, title, media_key: mediaKey });
    api.listSketches.mockResolvedValue([idea('x', 'A text'), idea('t', 'A tune', 'track:t'), idea('a', 'Boat', 'image:a.png'), idea('b', 'Ferry', 'video:b'), idea('c', 'Kiln', 'image:c.png')]);
    await act(async () => { socket.receive('creative-sketch:changed', { ids: ['a'] }); await vi.advanceTimersByTimeAsync(0); });
    const strip = (await screen.findByRole('link', { name: 'New ideas' }, { timeout: 4000 })).closest('section');
    expect(within(strip).getAllByRole('listitem').map((item) => within(item).getByRole('link').getAttribute('aria-label'))).toEqual(['Boat', 'Ferry', 'Kiln', 'A text']);
    expect(within(strip).getByRole('link', { name: 'Boat' })).toHaveAttribute('href', '/creative-commission?sketch=a');
    expect(api.listSketches).toHaveBeenCalledWith({ unrated: true, limit: 12 }, { silent: true });
  });

  it('fetches Creative Director summaries bounded by limit, statusFilter=in-progress, and sort=updated, expanding on Show all or missed visit', async () => {
    const reels = Array.from({ length: 20 }, (_, i) => ({
      id: `cd-${i}`, name: `Reel ${i}`, status: 'rendering', updatedAt: ago(100 + i),
      renderPreview: { kind: 'video', jobId: `job-${i}` },
    }));
    api.listCreativeDirectorProjects.mockImplementation(async ({ limit }) => page(reels.slice(0, limit)));
    renderWidget();
    await hero();
    expect(api.listCreativeDirectorProjects).toHaveBeenCalledWith({ limit: 10, statusFilter: 'in-progress', sort: 'updated', silent: true });
    expect(api.listCreativeDirectorProjects).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    await waitFor(() => expect(tile('Reel 19')).toBeTruthy());
    expect(api.listCreativeDirectorProjects).toHaveBeenLastCalledWith({ limit: 100, statusFilter: 'in-progress', sort: 'updated', silent: true });
    cleanup();

    visited('/creative-director/cd-15/overview');
    renderWidget();
    expect(within(await hero()).getByRole('heading', { name: 'Reel 15' })).toBeInTheDocument();
    expect(api.listCreativeDirectorProjects).toHaveBeenLastCalledWith({ limit: 100, statusFilter: 'in-progress', sort: 'updated', silent: true });
  });

  it('retains an older rendering Creative Director project when 10 newer completed projects exist and there is no recent history', async () => {
    for (const read of Object.values(api)) read.mockResolvedValue(page([]));
    api.listThreads.mockResolvedValue({ threads: [] });
    api.listSketches.mockResolvedValue([]);
    const completed = Array.from({ length: 10 }, (_, i) => ({
      id: `cd-done-${i}`, name: `Completed ${i}`, status: 'complete', updatedAt: ago(1 + i),
    }));
    const active = { id: 'cd-older-active', name: 'Older Rendering Reel', status: 'rendering', updatedAt: ago(48) };
    const stored = [...completed, active];
    api.listCreativeDirectorProjects.mockImplementation(async ({ limit, statusFilter }) => {
      const eligible = statusFilter === 'in-progress'
        ? stored.filter((p) => p.status !== 'complete' && p.status !== 'archived')
        : stored;
      return page(eligible.slice(0, limit));
    });

    renderWidget();
    expect(within(await hero()).getByRole('heading', { name: 'Older Rendering Reel' })).toBeInTheDocument();
    expect(api.listCreativeDirectorProjects).toHaveBeenCalledWith({ limit: 10, statusFilter: 'in-progress', sort: 'updated', silent: true });
    expect(api.listCreativeDirectorProjects).toHaveBeenCalledTimes(1);
  });
});
