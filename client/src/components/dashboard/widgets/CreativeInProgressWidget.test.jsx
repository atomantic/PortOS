import { MemoryRouter } from '../../../lib/router/index.js';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { api, socket } = vi.hoisted(() => {
  const handlers = new Map();
  return {
    api: {
      listMusicVideoProjectSummaries: vi.fn(), listWritersRoomWorks: vi.fn(), listCreativeDirectorProjects: vi.fn(),
      listRecentPipelineIssues: vi.fn(), listCodeAnimationProjects: vi.fn(), listStorySessionsPage: vi.fn(), listStoryboards: vi.fn(), listThreads: vi.fn(),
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
vi.mock('../../../services/apiBrainThreads.js', () => ({ listThreads: api.listThreads, attachToThread: vi.fn() }));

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
  api.listRecentPipelineIssues.mockResolvedValue({ items: [], total: 0 });
  api.listStoryboards.mockResolvedValue({ items: [], total: 0 });
  api.listCodeAnimationProjects.mockResolvedValue({ items: [], total: 0, nextCursor: null });
  api.listStorySessionsPage.mockResolvedValue({ items: [], total: 0 });
  api.listThreads.mockResolvedValue({ threads: [], total: 0 });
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
    expect(api.listMusicVideoProjectSummaries).toHaveBeenCalledWith({ limit: 8, statusFilter: 'in-progress', sort: 'updated' }, { silent: true });
    expect(api.listWritersRoomWorks).toHaveBeenCalledWith({ kind: 'screenplay', status: 'active', sort: 'recent', limit: 50 }, { silent: true });
  });

  it('lists a long-lived project edited a minute ago and counts the server total behind Show all', async () => {
    // The server already cut the Music Video page to the 8 most recently updated of 10.
    const page = Array.from({ length: 8 }, (_, i) => ({
      id: `mv-${i}`, name: i === 0 ? 'Old But Hot' : `Take ${i}`, stage: 'board', updatedAt: iso(-(i === 0 ? 1 / 60 : 10 + i) * HOUR),
    }));
    api.listMusicVideoProjectSummaries.mockResolvedValue({ items: page, total: 10 });
    api.listWritersRoomWorks.mockResolvedValue({ items: [], total: 0 });
    api.listCreativeDirectorProjects.mockResolvedValue([]);
    renderWidget();
    expect(await screen.findByText('Old But Hot')).toBeTruthy();
    expect(rowNames()[0]).toMatch(/Old But Hot/);
    // 8 rows came back of the server's 10, so two are not listed.
    expect(screen.getByRole('button', { name: 'Show all (+2 more)' })).toBeTruthy();

    api.listMusicVideoProjectSummaries.mockResolvedValue({ items: page, total: 14 });
    await act(async () => { socket.receive('music-video:project:changed', { id: 'mv-0' }); });
    expect(await screen.findByRole('button', { name: 'Show all (+6 more)' })).toBeTruthy();
  });

  it('shows an interrupted Music Video run as waiting on you with its stage', async () => {
    api.listMusicVideoProjectSummaries.mockResolvedValue({
      items: [{ id: 'mv-int', name: 'Stalled Song', stage: 'cast-sets', runInterrupted: true, runAwaiting: false, updatedAt: iso(-HOUR) }],
      total: 1,
    });
    renderWidget();
    const link = (await screen.findByText('Stalled Song')).closest('a');
    expect(within(link).getByText('Waiting on you')).toBeTruthy();
    expect(within(link).getByText('· Run interrupted · Look')).toBeTruthy();
  });

  it('lists a storyboard and marks its pinned thread', async () => {
    api.listStoryboards.mockResolvedValue({ items: [{ id: 'sb-1', name: 'Harbor Board', updatedAt: iso(-HOUR) }], total: 1 });
    api.listThreads.mockResolvedValue({ threads: [{ id: 'th-pin', title: 'Pinned reel', status: 'open', pinned: true, refs: [{ kind: 'storyboard', id: 'sb-1' }] }] });
    renderWidget();
    expect(await screen.findByText('Harbor Board')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Pinned' })).toBeTruthy();
    expect(screen.getByText('Pinned reel')).toBeTruthy();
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

  describe('Pipeline issues, Code Animation films and Story Builder stories', () => {
    const issues = [
      { id: 'iss-1', seriesId: 'ser-1', seriesName: 'Salt Run', number: 3, title: 'The Foundry', status: 'running', updatedAt: iso(-2 * HOUR) },
      { id: 'iss-2', seriesId: 'ser-1', seriesName: 'Salt Run', number: 4, title: 'Slag Heap', status: 'needs-review', updatedAt: iso(-30 * HOUR) },
    ];
    const films = [{ id: 'film-1', title: 'Cube Ballet', kind: 'film', updatedAt: iso(-4 * HOUR) }];
    const stories = [
      { id: 'stb-1', title: 'Glass Orchard', currentStep: 'plotArc', steps: { plotArc: { status: 'in-progress', locked: false } }, updatedAt: iso(-6 * HOUR) },
      { id: 'stb-2', title: 'Tide Tables', currentStep: 'characters', steps: { characters: { status: 'ready', locked: false } }, updatedAt: iso(-60 * HOUR) },
    ];
    beforeEach(() => {
      api.listMusicVideoProjectSummaries.mockResolvedValue({ items: [], total: 0 });
      api.listWritersRoomWorks.mockResolvedValue({ items: [], total: 0 });
      api.listCreativeDirectorProjects.mockResolvedValue([]);
      api.listRecentPipelineIssues.mockResolvedValue({ items: issues, total: 2 });
      api.listCodeAnimationProjects.mockResolvedValue({ items: films, total: 1, nextCursor: null });
      api.listStorySessionsPage.mockResolvedValue({ items: stories, total: 2 });
    });

    it('lists each with its status and a working link, asking each source only for in-flight work', async () => {
      renderWidget();
      await screen.findByText('Cube Ballet');

      const hrefs = (name) => screen.getByText(name).closest('a').getAttribute('href');
      expect(hrefs('#3 The Foundry')).toBe('/pipeline/issues/iss-1/concept');
      expect(hrefs('Cube Ballet')).toBe('/code-animation/production/films/film-1/shots');
      expect(hrefs('Glass Orchard')).toBe('/story-builder/stb-1');

      const issueLink = screen.getByText('#3 The Foundry').closest('a');
      expect(within(issueLink).getByText('Pipeline issue')).toBeTruthy();
      expect(within(issueLink).getByText('· Salt Run')).toBeTruthy();
      expect(within(issueLink).getByText('· Running')).toBeTruthy();
      expect(within(screen.getByText('Glass Orchard').closest('a')).getByText('· Plot Arc')).toBeTruthy();

      // A needs-review issue and a generated story step wait on the user.
      expect(within(screen.getByText('#4 Slag Heap').closest('a')).getByText('Waiting on you')).toBeTruthy();
      expect(within(screen.getByText('Tide Tables').closest('a')).getByText('Waiting on you')).toBeTruthy();
      expect(within(screen.getByText('Cube Ballet').closest('a')).queryByText('Waiting on you')).toBeNull();

      expect(api.listRecentPipelineIssues).toHaveBeenCalledWith({ limit: 8, status: 'draft,running,needs-review' }, { silent: true });
      expect(api.listCodeAnimationProjects).toHaveBeenCalledWith({ limit: 8, kind: 'film', sort: 'updated' });
      expect(api.listStorySessionsPage).toHaveBeenCalledWith({ limit: 8, status: 'in-progress' }, { silent: true });
    });

    it('counts rows beyond each source page from its server total', async () => {
      api.listRecentPipelineIssues.mockResolvedValue({ items: issues, total: 12 });
      renderWidget();
      expect(await screen.findByRole('button', { name: 'Show all (+10 more)' })).toBeTruthy();
    });

    it('drops a finished story and refreshes issues on their series channel', async () => {
      const allLocked = Object.fromEntries(['idea', 'universeAesthetic', 'plotArc', 'readerMap', 'characters', 'issues', 'production']
        .map((id) => [id, { status: 'locked', locked: true }]));
      api.listStorySessionsPage.mockResolvedValue({ items: [{ id: 'stb-9', title: 'Wrapped Tale', currentStep: 'production', steps: allLocked, updatedAt: iso(-HOUR) }], total: 1 });
      renderWidget();
      await screen.findByText('Cube Ballet');
      expect(screen.queryByText('Wrapped Tale')).toBeNull();

      api.listRecentPipelineIssues.mockResolvedValue({ items: [{ ...issues[0], id: 'iss-9', title: 'Fresh Draft', number: 9, status: 'draft' }], total: 1 });
      await act(async () => { socket.receive('pipeline-series:changed', { id: 'ser-1' }); });
      expect(await screen.findByText('#9 Fresh Draft')).toBeTruthy();
    });

    it('re-reads stories when the server announces a session change', async () => {
      renderWidget();
      await screen.findByText('Glass Orchard');

      api.listStorySessionsPage.mockResolvedValue({ items: [{ id: 'stb-7', title: 'Agent Tale', currentStep: 'idea', steps: {}, updatedAt: iso(-HOUR) }], total: 1 });
      await act(async () => { socket.receive('story-builder:changed', { id: 'stb-7' }); });
      expect(await screen.findByText('Agent Tale', {}, { timeout: 4000 })).toBeTruthy();
    });

    it('shows "could not load" for the one failed new source while every other row still renders', async () => {
      api.listCodeAnimationProjects.mockRejectedValue(new Error('down'));
      renderWidget();
      await screen.findByText('#3 The Foundry');
      expect(screen.getByRole('alert').textContent).toMatch(/Could not load Code Animation films/);
      expect(screen.getByText('Glass Orchard')).toBeTruthy();
      expect(screen.queryByText('Cube Ballet')).toBeNull();
      expect(screen.queryByText(/Nothing in progress/)).toBeNull();
    });

    it('says nothing is in progress only when every source loaded empty', async () => {
      api.listRecentPipelineIssues.mockResolvedValue({ items: [], total: 0 });
      api.listCodeAnimationProjects.mockResolvedValue({ items: [], total: 0, nextCursor: null });
      api.listStorySessionsPage.mockResolvedValue({ items: [], total: 0 });
      renderWidget();
      expect(await screen.findByText(/Nothing in progress/)).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('next step from the open thread', () => {
    const thread = (over) => ({
      id: 't-1', title: 'Finish the harbor edit', status: 'open', nextAction: 'Cut the second verse',
      dueAt: null, updatedAt: iso(-HOUR), refs: [], ...over,
    });
    const asRow = (name) => screen.getByText(name).closest('li');

    it('shows the thread next line, with its due date, under the row it references', async () => {
      api.listThreads.mockResolvedValue({ threads: [
        thread({ refs: [{ kind: 'music-video', id: 'mv-song' }], dueAt: iso(5 * 24 * HOUR) }),
        thread({ id: 't-2', title: 'Chase the grade', status: 'waiting', waitingOn: 'the colorist', nextAction: '', refs: [{ kind: 'creative-director', id: 'cd-run' }] }),
      ] });
      renderWidget();
      await screen.findByText('Night Drive');

      expect(api.listThreads).toHaveBeenCalledWith({ status: 'open,waiting' }, { silent: true });
      const mv = asRow('Night Drive');
      expect(within(mv).getByText('Cut the second verse')).toBeTruthy();
      expect(mv.textContent).toMatch(/Next: Cut the second verse\s*due /);
      expect(within(mv).queryByRole('button', { name: /Add next step/ })).toBeNull();
      expect(within(asRow('Harbor Reel')).getByText('Waiting on the colorist')).toBeTruthy();
    });

    it('sorts a row with an overdue thread first, ahead of newer rows already waiting on you', async () => {
      // "Paused Promo" waits on you and is the oldest; "Glass Sea" also waits and is newer; "Night Drive" is active.
      api.listThreads.mockResolvedValue({ threads: [
        thread({ refs: [{ kind: 'creative-director', id: 'cd-stuck' }], dueAt: iso(-24 * HOUR) }),
        thread({ id: 't-3', title: 'Not yet due', refs: [{ kind: 'music-video', id: 'mv-song' }], dueAt: iso(24 * HOUR) }),
      ] });
      renderWidget();
      await screen.findByText('Night Drive');

      const items = screen.getAllByRole('listitem');
      expect(items[0].textContent).toMatch(/Paused Promo/);
      expect(within(items[0]).getByText('Waiting on you')).toBeTruthy();
      expect(items[0].textContent).toMatch(/overdue /);
      expect(items[1].textContent).toMatch(/Glass Sea/);
      // A thread that is not yet due does not lift an active row.
      expect(within(asRow('Night Drive')).queryByText('Waiting on you')).toBeNull();
    });

    it('lifts an active row to waiting on you when its thread is overdue', async () => {
      api.listThreads.mockResolvedValue({ threads: [
        thread({ refs: [{ kind: 'creative-director', id: 'cd-run' }], dueAt: iso(-24 * HOUR) }),
      ] });
      renderWidget();
      await screen.findByText('Night Drive');
      const row = asRow('Harbor Reel');
      expect(within(row).getByText('Waiting on you')).toBeTruthy();
      expect(screen.getAllByRole('listitem').indexOf(row)).toBeLessThan(screen.getAllByRole('listitem').indexOf(asRow('Night Drive')));
    });

    it('offers Add next step on a row with no thread and opens the add-to-thread control for that record', async () => {
      renderWidget();
      await screen.findByText('Night Drive');
      const button = within(asRow('Night Drive')).getByRole('button', { name: /Add next step/ });
      await act(async () => { fireEvent.click(button); });
      const dialog = await screen.findByRole('dialog', { name: 'Add to Brain thread' });
      expect(within(dialog).getByText('Night Drive')).toBeTruthy();
    });

    it('links the next step to its Brain thread', async () => {
      api.listThreads.mockResolvedValue({ threads: [thread({ id: 't a/1', refs: [{ kind: 'music-video', id: 'mv-song' }] })] });
      renderWidget();
      await screen.findByText('Night Drive');
      expect(within(asRow('Night Drive')).getByText('Cut the second verse').closest('a')).toHaveAttribute('href', '/brain/threads?thread=t%20a%2F1');
    });

    it('subscribes to the code-animation room so film changes refresh the widget', async () => {
      renderWidget();
      await screen.findByText('Night Drive');
      expect(socket.emit).toHaveBeenCalledWith('code-animation:subscribe');
    });

    it('refreshes next steps on the thread channel with no timer', async () => {
      renderWidget();
      await screen.findByText('Night Drive');
      expect(within(asRow('Night Drive')).getByRole('button', { name: /Add next step/ })).toBeTruthy();

      api.listThreads.mockResolvedValue({ threads: [thread({ refs: [{ kind: 'music-video', id: 'mv-song' }] })] });
      await act(async () => { socket.receive('brain:threads:changed', {}); });
      expect(await within(asRow('Night Drive')).findByText('Cut the second verse')).toBeTruthy();
      expect(within(asRow('Night Drive')).queryByRole('button', { name: /Add next step/ })).toBeNull();
    });

    it('does not claim a row has no thread when threads could not be read', async () => {
      api.listThreads.mockRejectedValue(new Error('down'));
      renderWidget();
      await screen.findByText('Night Drive');
      expect(screen.getByRole('alert').textContent).toMatch(/Could not load next steps/);
      expect(screen.queryByRole('button', { name: /Add next step/ })).toBeNull();
      expect(screen.getByText('Harbor Reel')).toBeTruthy();
    });
  });
});
