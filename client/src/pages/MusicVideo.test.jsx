import { stagePreloads } from './MusicVideo.testFixtures.jsx';
import { describe, it, expect, vi } from 'vitest';
import {
  PROJECT_WITH_CLIP, PROJECT_NO_CLIP, pushSocket, renderMV, selectProject, LocationProbe, installMusicVideoPageHooks, alertBox, locationReadout, newProjectButton,
  noProjectsInProgressText, projectGrid, projectNotFoundText, projectSwitcher, projectTitleField, retryButton, saveButton,
  inertAround, searchReadout,
} from '../test/musicVideoPageMocks.jsx';
import { screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { useLocation } from '../lib/router/index.js';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import { listMusicVideoProjects, listMusicVideoProjectSummaries, cloneMusicVideoProject, updateMusicVideoProject, deleteMusicVideoProject, getMusicVideoProject, getMusicVideoCatalogCompletion } from '../services/apiMusicVideo.js';
import { locator } from '../test/locator.js';

const alphaHeading = locator('Role', 'heading', { name: 'Alpha' });
const clipProjectCard = locator('TestId', `mv-project-card-${PROJECT_WITH_CLIP.id}`);
const filterProjectsByNameField = locator('LabelText', 'Filter projects by name');
const finishedHeading = locator('Role', 'heading', { name: 'Finished' });
const newerVersionOfForkedButton = locator('Role', 'button', { name: 'Newer version of Forked' });
const projectCardA = locator('TestId', 'mv-project-card-mv-a');
const projectCardB = locator('TestId', 'mv-project-card-mv-b');
const sortField = locator('LabelText', 'Sort');
const statusFilterGroup = locator('Role', 'group', { name: 'Filter projects by status' });
const workingHeading = locator('Role', 'heading', { name: 'Working' });
const allButton = locator('Role', 'button', { name: 'All' }, statusFilterGroup);
const archiveButton = locator('Role', 'button', { name: 'Archive' }, statusFilterGroup);
const completedButton = locator('Role', 'button', { name: 'Completed' }, statusFilterGroup);
const inProgressButton = locator('Role', 'button', { name: 'In Progress' }, statusFilterGroup);
const confirmDeleteButton = locator('Role', 'button', { name: 'Delete' });
const deleteMenuItem = locator('Role', 'menuitem', { name: 'Delete' });

installMusicVideoPageHooks();

// A card's overflow menu; pass the card when the same project is drawn elsewhere.
const moreActionsButton = (project, card) => (card ? within(card) : screen).getByRole('button', { name: `More actions for ${project.name}` });
const openCardMenu = (project, card) => fireEvent.click(moreActionsButton(project, card));

describe('MusicVideo project load recovery (#9761)', () => {
  it('reports workspace readiness when a selected project never loads', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP, PROJECT_NO_CLIP]);
    renderMV();
    await selectProject(PROJECT_WITH_CLIP.id);
    getMusicVideoProject.mockImplementationOnce(() => new Promise(() => {}));

    await expect(selectProject(PROJECT_NO_CLIP.id)).rejects.toThrow(
      `Project workspace for "${PROJECT_NO_CLIP.id}" did not mount`,
    );
    expect(getMusicVideoProject).toHaveBeenLastCalledWith(PROJECT_NO_CLIP.id, { silent: true });
  });

  it.each(['/music-video', '/music-video/mv-2/board'])('keeps failures visible and recovers without changing %s', async (path) => {
    let resolveRetry;
    listMusicVideoProjects
      .mockRejectedValueOnce(new Error('Connection unavailable'))
      .mockRejectedValueOnce(new Error('Still unavailable'))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    renderMV(path, <LocationProbe />);

    expect(await alertBox.find()).toHaveTextContent('Connection unavailable');
    expect(noProjectsInProgressText.query()).not.toBeInTheDocument();
    expect(projectNotFoundText.query()).not.toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent(path);
    if (path === '/music-video') {
      expect(listMusicVideoProjectSummaries).toHaveBeenCalledWith(
        expect.objectContaining({ limit: 30 }),
        expect.objectContaining({ silent: true }),
      );
    } else {
      expect(getMusicVideoProject).toHaveBeenCalledWith('mv-2', { silent: true });
    }

    retryButton.click();
    await waitFor(() => expect(alertBox.get()).toHaveTextContent('Still unavailable'));
    const retry = retryButton.get();
    fireEvent.click(retry);
    expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled();
    fireEvent.click(retry);
    expect(path === '/music-video' ? listMusicVideoProjectSummaries : getMusicVideoProject).toHaveBeenCalledTimes(3);
    expect(noProjectsInProgressText.query()).not.toBeInTheDocument();
    expect(projectNotFoundText.query()).not.toBeInTheDocument();

    await act(async () => resolveRetry([PROJECT_NO_CLIP]));
    expect(alertBox.query()).not.toBeInTheDocument();
    expect(locationReadout.get()).toHaveTextContent(path);
    if (path === '/music-video') {
      expect(projectGrid.get()).toHaveTextContent(PROJECT_NO_CLIP.name);
    } else {
      // The workspace is its own chunk (#16565), so it renders once that import settles.
      expect(await screen.findByRole('heading', { level: 2, name: PROJECT_NO_CLIP.name })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: /^Storyboard/ })).toHaveAttribute('aria-selected', 'true');
    }
  });

  it.each([
    ['/music-video', /No projects in progress/],
    ['/music-video/missing-project', /Project not found/],
  ])('shows absence only after a successful read at %s', async (path, message) => {
    listMusicVideoProjects.mockResolvedValue(path === '/music-video' ? [] : [PROJECT_NO_CLIP]);
    renderMV(path);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(alertBox.query()).not.toBeInTheDocument();
    expect(retryButton.query()).not.toBeInTheDocument();
  });
});

function SearchProbe() {
  const loc = useLocation();
  return <div data-testid="search">{loc.search}</div>;
}

describe('MusicVideo project status filter', () => {
  it('keeps the status filter in the URL so a reload restores it', async () => {
    const scrap = { ...PROJECT_NO_CLIP, name: 'Scrap version', libraryArchived: true };
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = statusFilter === 'archived' ? [scrap] : [];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video?status=archived', <SearchProbe />);
    expect(await screen.findByRole('heading', { name: scrap.name })).toBeInTheDocument();
    expect(archiveButton.get()).toHaveAttribute('aria-pressed', 'true');
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledWith(expect.objectContaining({ statusFilter: 'archived' }), expect.anything());
    completedButton.click();
    await waitFor(() => expect(searchReadout.get()).toHaveTextContent('?status=completed'));
    inProgressButton.click();
    await waitFor(() => expect(searchReadout.get()).toHaveTextContent(/^$/));
  });

  it('sorts the library from the Sort select and keeps a non-default sort in the URL', async () => {
    const projects = [{ ...PROJECT_NO_CLIP, id: 'mv-a', name: 'Zulu' }, { ...PROJECT_NO_CLIP, id: 'mv-b', name: 'Alpha' }];
    listMusicVideoProjectSummaries.mockImplementation(async ({ sort }) => {
      const items = sort === 'name' ? [...projects].reverse() : projects;
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video', <SearchProbe />);
    await screen.findByRole('heading', { name: 'Zulu' });
    const select = sortField.get();
    expect(select).toHaveValue('updated');
    expect(searchReadout.get()).toHaveTextContent(/^$/);
    // The library always asks for its order; 'updated' is the default and is left out of the URL.
    expect(listMusicVideoProjectSummaries.mock.calls.every(([args]) => args.sort === 'updated')).toBe(true);

    fireEvent.change(select, { target: { value: 'name' } });
    await waitFor(() => expect(searchReadout.get()).toHaveTextContent('?sort=name'));
    await waitFor(() => expect(listMusicVideoProjectSummaries).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'name' }), expect.anything()));
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent).slice(0, 2)).toEqual(['Alpha', 'Zulu']));

    fireEvent.change(sortField.get(), { target: { value: 'created' } });
    await waitFor(() => expect(searchReadout.get()).toHaveTextContent('?sort=created'));
    await waitFor(() => expect(listMusicVideoProjectSummaries).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'created' }), expect.anything()));
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent).slice(0, 2)).toEqual(['Zulu', 'Alpha']));

    fireEvent.change(sortField.get(), { target: { value: 'updated' } });
    await waitFor(() => expect(searchReadout.get()).toHaveTextContent(/^$/));
  });

  it('still honours an old ?sort=created link', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_NO_CLIP]);
    listMusicVideoProjectSummaries.mockResolvedValue({ items: [PROJECT_NO_CLIP], total: 1, nextCursor: null });
    renderMV('/music-video?sort=created', <SearchProbe />);
    expect(await sortField.find()).toHaveValue('created');
    await waitFor(() => expect(listMusicVideoProjectSummaries).toHaveBeenCalledWith(expect.objectContaining({ sort: 'created' }), expect.anything()));
    expect(searchReadout.get()).toHaveTextContent('?sort=created');
  });

  it('shows archived versions only in Archive and notices a restore from another tab', async () => {
    const active = { ...PROJECT_WITH_CLIP, name: 'Working version' };
    let scrap = { ...PROJECT_NO_CLIP, rootProjectId: active.id, version: 2, name: 'Scrap version', libraryArchived: true };
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = statusFilter === 'archived' ? (scrap.libraryArchived ? [scrap] : []) : [active];
      return { items, total: items.length, nextCursor: null };
    });
    getMusicVideoProject.mockImplementation(async id => id === scrap.id ? scrap : active);
    renderMV();
    await screen.findByRole('heading', { name: active.name });
    openCardMenu(active);
    expect(deleteMenuItem.query()).not.toBeInTheDocument();
    allButton.click();
    expect(screen.queryByRole('heading', { name: scrap.name })).not.toBeInTheDocument();
    archiveButton.click();
    expect(await screen.findByRole('heading', { name: scrap.name })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: active.name })).not.toBeInTheDocument();
    scrap = { ...scrap, libraryArchived: false };
    await pushSocket('music-video:project:changed', { id: scrap.id });
    expect(await screen.findByText('No archived projects.')).toBeInTheDocument();
  });

  it('moves a Blender project out of Completed when its on-disk film becomes stale', async () => {
    const completed = { ...PROJECT_NO_CLIP, status: 'complete', isCompleted: true, renderHistoryId: 'final', composition: { mode: 'blender' } };
    const stale = { ...completed, isCompleted: false };
    let current = completed;
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = !statusFilter || current.isCompleted === (statusFilter === 'completed') ? [current] : [];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video');
    completedButton.click();
    await screen.findByRole('heading', { name: completed.name });
    current = stale;
    getMusicVideoProject.mockResolvedValue({ ...stale, isCompleted: undefined, renderDependencyState: { status: 'stale' } });
    await pushSocket('music-video:blender', { projectId: completed.id, kind: 'state' });
    await waitFor(() => expect(screen.queryByRole('heading', { name: completed.name })).not.toBeInTheDocument());
    inProgressButton.click();
    expect(await screen.findByRole('heading', { name: completed.name })).toBeInTheDocument();
  });

  it('does not trust an unpresented run event to reclassify a stale project', async () => {
    const stale = { ...PROJECT_NO_CLIP, status: 'complete', isCompleted: false, renderHistoryId: 'final', composition: { mode: 'blender' } };
    listMusicVideoProjectSummaries.mockResolvedValue({ items: [stale], total: 1, nextCursor: null });
    getMusicVideoProject.mockResolvedValue({ ...stale, isCompleted: undefined, renderDependencyState: { status: 'stale' } });
    renderMV('/music-video');
    await screen.findByRole('heading', { name: stale.name });
    await pushSocket('music-video:production', { projectId: stale.id, project: { ...stale, isCompleted: undefined } });
    await waitFor(() => expect(getMusicVideoProject).toHaveBeenCalledWith(stale.id, { silent: true }));
    expect(screen.getByRole('heading', { name: stale.name })).toBeInTheDocument();
  });

  it('reconciles an unlisted Blender project as it enters, leaves, and re-enters', async () => {
    const listed = { ...PROJECT_WITH_CLIP, id: 'mv-listed', name: 'Listed', status: 'complete', isCompleted: true };
    const hidden = { ...PROJECT_NO_CLIP, id: 'mv-hidden', name: 'Hidden', status: 'complete', isCompleted: false };
    let projects = [listed, hidden];
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = projects.filter((p) => !statusFilter || p.isCompleted === (statusFilter === 'completed'));
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video');
    completedButton.click();
    await screen.findByRole('heading', { name: listed.name });
    projects = [listed, { ...hidden, isCompleted: true }];
    getMusicVideoProject.mockResolvedValue({ ...hidden, isCompleted: undefined, renderDependencyState: { status: 'current' } });
    await pushSocket('music-video:blender', { projectId: hidden.id, kind: 'state' });
    expect(await screen.findByRole('heading', { name: hidden.name })).toBeInTheDocument();
    const calls = listMusicVideoProjectSummaries.mock.calls.length;
    await pushSocket('music-video:blender', { projectId: hidden.id, kind: 'state' });
    await waitFor(() => expect(getMusicVideoProject.mock.calls.filter(([id]) => id === hidden.id)).toHaveLength(2));
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledTimes(calls);
    projects = [listed, hidden];
    getMusicVideoProject.mockResolvedValue({ ...hidden, isCompleted: undefined, renderDependencyState: { status: 'stale' } });
    await pushSocket('music-video:blender', { projectId: hidden.id, kind: 'state' });
    await waitFor(() => expect(screen.queryByRole('heading', { name: hidden.name })).not.toBeInTheDocument());
    projects = [listed, { ...hidden, isCompleted: true }];
    getMusicVideoProject.mockResolvedValue({ ...hidden, isCompleted: undefined, renderDependencyState: { status: 'current' } });
    await pushSocket('music-video:blender', { projectId: hidden.id, kind: 'state' });
    expect(await screen.findByRole('heading', { name: hidden.name })).toBeInTheDocument();
  });

  it('batches linked catalog updates, adds an unlisted match and removes a match from a loaded later page', async () => {
    const first = { ...PROJECT_WITH_CLIP, id: 'mv-first', name: 'First Page' };
    const second = { ...PROJECT_NO_CLIP, id: 'mv-second', name: 'Second Page', status: 'complete', isCompleted: false };
    const kept = { ...first, id: 'mv-kept', name: 'Kept Page' };
    const hidden = { ...second, id: 'mv-hidden', name: 'Previously Completed', isCompleted: true };
    let projects = [hidden, first, second, kept];
    listMusicVideoProjectSummaries.mockImplementation(async ({ cursor, statusFilter }) => {
      const matching = projects.filter(project => !statusFilter || project.isCompleted !== true);
      const offset = Number(cursor ?? 0);
      return { items: matching.slice(offset, offset + 1), total: matching.length,
        nextCursor: offset + 1 < matching.length ? String(offset + 1) : null };
    });
    const filteredReads = () => listMusicVideoProjectSummaries.mock.calls.filter(([args]) => args.statusFilter);
    renderMV('/music-video');
    await screen.findByRole('heading', { name: first.name });
    fireEvent.click(screen.getByRole('button', { name: 'Load more projects' }));
    await screen.findByRole('heading', { name: second.name });
    fireEvent.click(screen.getByRole('button', { name: 'Load more projects' }));
    await screen.findByRole('heading', { name: kept.name });
    const reads = filteredReads().length;

    const unrelated = vi.fn(async () => []);
    getMusicVideoCatalogCompletion.mockImplementationOnce(unrelated);
    await pushSocket('catalog:assets-changed', { ingredientId: 'cat-unrelated' });
    await waitFor(() => expect(unrelated).toHaveBeenCalledTimes(1));
    expect(filteredReads()).toHaveLength(reads);

    const entering = { ...hidden, isCompleted: false };
    const leaving = { ...second, isCompleted: true };
    projects = [entering, first, leaving, kept];
    const completionRead = vi.fn(async () => [entering, leaving]);
    getMusicVideoCatalogCompletion.mockImplementationOnce(completionRead);
    await act(async () => {
      await pushSocket('catalog:assets-changed', { ingredientId: 'cat-first' });
      await pushSocket('catalog:primitive-changed', { ingredientId: 'cat-first' });
      await pushSocket('catalog:assets-changed', { ingredientId: 'cat-second' });
    });
    expect(await screen.findByRole('heading', { name: entering.name })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: leaving.name })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: kept.name })).toBeInTheDocument();
    expect(completionRead).toHaveBeenCalledExactlyOnceWith(['cat-first', 'cat-second'], expect.objectContaining({ silent: true }));
    expect(filteredReads()).toHaveLength(reads + 1);
    expect(getMusicVideoProject).not.toHaveBeenCalled();
  });

  it('keeps the grid on a failed catalog lookup and retries the same ingredients', async () => {
    const completed = { ...PROJECT_NO_CLIP, status: 'complete', isCompleted: true };
    const stale = { ...completed, isCompleted: false };
    let current = completed;
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = !statusFilter || current.isCompleted === (statusFilter === 'completed') ? [current] : [];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video');
    completedButton.click();
    await screen.findByRole('heading', { name: completed.name });
    current = stale;
    getMusicVideoCatalogCompletion.mockRejectedValueOnce(new Error('Catalog temporarily unavailable')).mockResolvedValueOnce([stale]);
    await pushSocket('catalog:assets-changed', { ingredientId: 'cat-temporary' });
    expect(await alertBox.find()).toHaveTextContent('Catalog temporarily unavailable');
    expect(screen.getByRole('heading', { name: completed.name })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    await screen.findByText('No completed projects.');
    expect(alertBox.query()).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: completed.name })).not.toBeInTheDocument();
    expect(getMusicVideoCatalogCompletion.mock.calls.map(([ids]) => ids)).toEqual([['cat-temporary'], ['cat-temporary']]);
  });

  it('keeps index options available while the unfiltered picker loads', async () => {
    let resolvePicker;
    listMusicVideoProjectSummaries.mockImplementation(({ statusFilter }) => statusFilter
      ? Promise.resolve({ items: [PROJECT_WITH_CLIP], total: 1, nextCursor: null })
      : new Promise(resolve => { resolvePicker = resolve; }));
    renderMV('/music-video');
    await screen.findByRole('heading', { name: PROJECT_WITH_CLIP.name });
    const picker = projectSwitcher.get();
    expect(within(picker).getByRole('option', { name: PROJECT_WITH_CLIP.name })).toBeInTheDocument();
    fireEvent.focus(picker);
    expect(within(picker).getByRole('option', { name: PROJECT_WITH_CLIP.name })).toBeInTheDocument();
    await act(async () => resolvePicker({ items: [PROJECT_WITH_CLIP, { ...PROJECT_NO_CLIP, status: 'complete' }], total: 2, nextCursor: null }));
    expect(within(picker).getByRole('option', { name: PROJECT_NO_CLIP.name })).toBeInTheDocument();
  });

  it('groups the full project picker by status and alphabetizes displayed labels across pages', async () => {
    const project = (id, name, fields = {}) => ({
      ...PROJECT_WITH_CLIP, id, name, rootProjectId: id, version: 1, ...fields,
    });
    const working = project('mv-working', 'zulu');
    const stale = project('mv-stale', 'Alpha', { status: 'complete', renderDependencyState: { status: 'stale' } });
    const completed = project('mv-completed', 'Zulu Done', { status: 'complete' });
    const marked = project('mv-marked', 'alpha Done', { isCompleted: true, status: 'ready' });
    const archived = project('mv-archived', 'Zulu Archive', { libraryArchived: true, status: 'complete' });
    const archivedWorking = project('mv-archived-working', 'Alpha Archive', { libraryArchived: true });
    const all = [archived, completed, working, marked, stale, archivedWorking];
    listMusicVideoProjectSummaries.mockImplementation(async ({ cursor, statusFilter }) => statusFilter
      ? { items: [working], total: 1, nextCursor: null }
      : { items: all.slice(Number(cursor ?? 0), Number(cursor ?? 0) + 2), total: all.length,
        nextCursor: Number(cursor ?? 0) + 2 < all.length ? String(Number(cursor ?? 0) + 2) : null });
    getMusicVideoProject.mockImplementation(async id => all.find(item => item.id === id));
    renderMV('/music-video', <LocationProbe />);
    await screen.findByRole('heading', { name: working.name });
    const picker = projectSwitcher.get();
    expect(listMusicVideoProjectSummaries.mock.calls.every(([args]) => args.statusFilter)).toBe(true);
    fireEvent.focus(picker);
    await within(picker).findByRole('option', { name: 'Alpha (v1)' });
    const groups = [...picker.querySelectorAll('optgroup')];
    expect(groups.map(group => group.label)).toEqual(['In Progress', 'Completed']);
    expect(groups.map(group => [...group.querySelectorAll('option')].map(option => option.textContent))).toEqual([
      ['Alpha (v1)', 'zulu (v1)'],
      ['alpha Done (v1)', 'Zulu Done (v1)'],
    ]);
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledWith(expect.objectContaining({ cursor: '4' }), expect.anything());
    fireEvent.change(picker, { target: { value: working.id } });
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent(`/music-video/${working.id}`));
    expect(await projectSwitcher.find()).toHaveValue(working.id);
  });

  it('lists an archived project in the picker only while it is open', async () => {
    const open = { ...PROJECT_WITH_CLIP, id: 'mv-open', name: 'Open Archive', libraryArchived: true };
    const other = { ...PROJECT_WITH_CLIP, id: 'mv-other', name: 'Other Archive', libraryArchived: true };
    listMusicVideoProjectSummaries.mockResolvedValue({ items: [open, other, PROJECT_NO_CLIP], total: 3, nextCursor: null });
    getMusicVideoProject.mockResolvedValue(open);
    renderMV(`/music-video/${open.id}`);
    // The loading header's picker is replaced once the project opens.
    await waitFor(() => expect(projectSwitcher.get()).toHaveValue(open.id));
    const picker = projectSwitcher.get();
    fireEvent.focus(picker);
    await within(picker).findByRole('option', { name: PROJECT_NO_CLIP.name });
    expect(picker).toHaveValue(open.id);
    expect(within(picker).getByRole('option', { name: open.name })).toBeInTheDocument();
    expect(within(picker).queryByRole('option', { name: other.name })).toBeNull();
  });

  it('filters before paging, switches accessible controls, and opens the selected project', async () => {
    const projects = [
      { ...PROJECT_WITH_CLIP, name: 'Working', status: 'ready' },
      { ...PROJECT_NO_CLIP, name: 'Finished', status: 'complete' },
      { ...PROJECT_NO_CLIP, id: 'mv-failed', name: 'Failed', status: 'failed' },
    ];
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = projects.filter(p => !statusFilter || statusFilter === 'all' || (p.status === 'complete') === (statusFilter === 'completed'));
      return { items, total: items.length, nextCursor: null };
    });
    getMusicVideoProject.mockImplementation(async id => projects.find(p => p.id === id));
    renderMV('/music-video', <LocationProbe />);
    expect(await workingHeading.find()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'In Progress', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Failed' })).toBeInTheDocument();
    expect(finishedHeading.query()).not.toBeInTheDocument();
    completedButton.click();
    expect(await finishedHeading.find()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Completed', pressed: true })).toBeInTheDocument();
    expect(workingHeading.query()).not.toBeInTheDocument();
    allButton.click();
    expect(await workingHeading.find()).toBeInTheDocument();
    expect(finishedHeading.get()).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('mv-project-card-mv-2')).getByRole('link', { name: /Finished/ }));
    await waitFor(() => expect(locationReadout.get()).toHaveTextContent('/music-video/mv-2'));
    expect(updateMusicVideoProject).not.toHaveBeenCalled();
  });
});

describe('MusicVideo name search spans every page (#16651)', () => {
  const alpha = { ...PROJECT_WITH_CLIP, id: 'mv-alpha', name: 'Alpha', status: 'ready' };
  const later = { ...PROJECT_NO_CLIP, id: 'mv-later', name: 'Zebra Finale', status: 'ready' };
  const done = { ...PROJECT_NO_CLIP, id: 'mv-done', name: 'Zebra Archive', status: 'complete' };
  const mockServer = () => listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter, q }) => {
    const items = [alpha, later, done]
      .filter(p => !statusFilter || statusFilter === 'all' || (p.status === 'complete') === (statusFilter === 'completed'))
      .filter(p => !q || p.name.toLowerCase().includes(q.toLowerCase()));
    // Without a query only the first page (Alpha) is loaded; the Zebra projects sit on a later page.
    const page = q ? items : items.filter(p => p.id === 'mv-alpha' || p.id === 'mv-done');
    return { items: page, total: items.length, nextCursor: q ? null : (page.length < items.length ? '1' : null) };
  });
  const queryCalls = () => listMusicVideoProjectSummaries.mock.calls.map(([args]) => args).filter(args => args.q);

  it('sends the typed query to the server with the status filter and keeps the box focused', async () => {
    mockServer();
    renderMV('/music-video', <LocationProbe />);
    await alphaHeading.find();
    const box = filterProjectsByNameField.get();
    box.focus();
    fireEvent.change(box, { target: { value: 'zebra' } });
    expect(await screen.findByRole('heading', { name: 'Zebra Finale' })).toBeInTheDocument();
    expect(queryCalls().at(-1)).toMatchObject({ q: 'zebra', statusFilter: 'in-progress' });
    expect(alphaHeading.query()).not.toBeInTheDocument();
    expect(filterProjectsByNameField.get()).toBe(box);
    expect(document.activeElement).toBe(box);
    completedButton.click();
    expect(await screen.findByRole('heading', { name: 'Zebra Archive' })).toBeInTheDocument();
    expect(queryCalls().at(-1)).toMatchObject({ q: 'zebra', statusFilter: 'completed' });
  });

  it('opens from a ?q= URL, shows the empty state, and clears back to the full list', async () => {
    mockServer();
    renderMV('/music-video?q=nomatch');
    expect(await screen.findByText(/No projects match/)).toBeInTheDocument();
    expect(queryCalls().every(args => args.q === 'nomatch')).toBe(true);
    fireEvent.change(filterProjectsByNameField.get(), { target: { value: '' } });
    expect(await alphaHeading.find()).toBeInTheDocument();
  });
});

describe('MusicVideo index follows projects changed elsewhere (#15724)', () => {
  const summary = (id, name) => ({
    id, name, version: 1, rootProjectId: id, versionRoot: id, stage: 'board', status: 'ready',
    runStatus: null, poster: null, preview: { kind: 'none', label: 'No render yet' },
    spend: { spentUsd: 0, capUsd: null }, updatedAt: '2026-10-04T00:00:00Z', createdAt: '2026-10-04T00:00:00Z',
    sceneCount: 1, shotSummary: '1 scene',
  });

  const renderIndex = async (items) => {
    listMusicVideoProjectSummaries.mockResolvedValue({ items, total: items.length, nextCursor: null });
    renderMV('/music-video');
    expect(await projectGrid.find()).toHaveTextContent(items[0].name);
  };

  it('shows a project created elsewhere without reloading the page', async () => {
    const existing = summary('mv-listed', 'Already Listed');
    const created = summary('mv-new', 'Arrived Elsewhere');
    let reads = 0;
    listMusicVideoProjectSummaries.mockImplementation(async () => {
      reads += 1;
      const items = reads === 1 ? [existing] : [created, existing];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video');
    expect(await projectGrid.find()).toHaveTextContent('Already Listed');
    expect(projectGrid.get()).not.toHaveTextContent('Arrived Elsewhere');
    await pushSocket('music-video:project:changed', { id: 'mv-new' });
    await waitFor(() => expect(projectGrid.get()).toHaveTextContent('Arrived Elsewhere'));
    expect(getMusicVideoProject).not.toHaveBeenCalledWith('mv-new', expect.anything());
  });

  it('renames a listed card from that one record and does not reread the summary page', async () => {
    const listed = summary('mv-listed', 'Old Name');
    await renderIndex([listed]);
    const summaryCalls = listMusicVideoProjectSummaries.mock.calls.length;
    getMusicVideoProject.mockResolvedValueOnce({ ...listed, name: 'New Name' });
    await pushSocket('music-video:project:changed', { id: 'mv-listed' });
    await waitFor(() => expect(projectGrid.get()).toHaveTextContent('New Name'));
    expect(projectGrid.get()).not.toHaveTextContent('Old Name');
    expect(getMusicVideoProject).toHaveBeenCalledWith('mv-listed', { silent: true });
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledTimes(summaryCalls);
  });

  it('removes a listed card when the record read is a 404', async () => {
    const listed = summary('mv-listed', 'Going Away');
    const kept = summary('mv-kept', 'Stays');
    let reads = 0;
    listMusicVideoProjectSummaries.mockImplementation(async () => {
      reads += 1;
      const items = reads === 1 ? [listed, kept] : [kept];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV('/music-video');
    expect(await projectGrid.find()).toHaveTextContent('Going Away');
    getMusicVideoProject.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    await pushSocket('music-video:project:changed', { id: 'mv-listed' });
    await waitFor(() => expect(projectGrid.get()).not.toHaveTextContent('Going Away'));
    expect(projectGrid.get()).toHaveTextContent('Stays');
  });

  it('ignores an event this tab originated', async () => {
    const socket = (await import('../services/socket.js')).default;
    socket.id = 'tab-socket';
    const listed = summary('mv-listed', 'Untouched');
    await renderIndex([listed]);
    const summaryCalls = listMusicVideoProjectSummaries.mock.calls.length;
    getMusicVideoProject.mockClear();
    await pushSocket('music-video:project:changed', { id: 'mv-new', origin: 'tab-socket' });
    await pushSocket('music-video:project:changed', { id: 'mv-listed', origin: 'tab-socket' });
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledTimes(summaryCalls);
    expect(getMusicVideoProject).not.toHaveBeenCalled();
    expect(projectGrid.get()).toHaveTextContent('Untouched');
    expect(projectGrid.get()).not.toHaveTextContent('mv-new');
  });

  it('updates a different project in the header picker while one project is open', async () => {
    const other = summary('mv-other', 'Other Project');
    getMusicVideoProject.mockImplementation(async (id) => {
      if (id === PROJECT_WITH_CLIP.id) return PROJECT_WITH_CLIP;
      if (id === other.id) return { ...other, name: 'Renamed Other', status: 'complete' };
      return null;
    });
    listMusicVideoProjectSummaries.mockResolvedValue({
      items: [summary(PROJECT_WITH_CLIP.id, PROJECT_WITH_CLIP.name), other],
      total: 2,
      nextCursor: null,
    });
    renderMV('/music-video/mv-1/board');
    await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name });
    expect(listMusicVideoProjectSummaries).not.toHaveBeenCalled();
    fireEvent.focus(projectSwitcher.get());
    await waitFor(() => expect(screen.getByRole('option', { name: 'Other Project (v1)' })).toBeInTheDocument());
    const summaryCalls = listMusicVideoProjectSummaries.mock.calls.length;
    await pushSocket('music-video:project:changed', { id: 'mv-other' });
    await waitFor(() => expect(screen.getByRole('option', { name: 'Renamed Other (v1)' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: 'Other Project (v1)' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Renamed Other (v1)' }).closest('optgroup')).toHaveAttribute('label', 'Completed');
    expect(getMusicVideoProject).toHaveBeenCalledWith('mv-other', { silent: true });
    expect(listMusicVideoProjectSummaries).toHaveBeenCalledTimes(summaryCalls);
  });
});

describe('MusicVideo main page project cards', () => {
  it('renders richly detailed cards for each project below the new project card', async () => {
    listUniverseNames.mockResolvedValue([{ id: 'cyber-tokyo', name: 'Cyber Tokyo' }]);
    const projectWithRender = {
      ...PROJECT_WITH_CLIP,
      id: 'mv-render-1',
      name: 'Electric Skyline',
      status: 'complete',
      renderHistoryId: 'rh-final-1',
      audioAnalysis: { bpm: 124, durationSec: 210 },
      videoSettings: { backend: 'fal', modelId: 'hunyuan_video', generationMode: 'image', audioReactiveLora: 'reactive.safetensors' },
      concept: { universeId: 'cyber-tokyo', style: 'hyper-detailed synthwave' },
      visualSpec: { palette: ['#ff0055', '#00ffee'], references: [] },
      vocalStemFilename: 'electric-vocals.wav',
      midiTranscription: 'electric-midi.mid',
    };
    listMusicVideoProjects.mockResolvedValue([projectWithRender, PROJECT_NO_CLIP]);
    renderMV();

    // The header's New project button is the only one (no duplicate card buttons)
    expect(await newProjectButton.find()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New music video/i })).toBeNull();

    // Completed projects are available under All.
    allButton.click();
    // Project cards grid exists below new project card
    const grid = await projectGrid.find();
    expect(grid).toBeInTheDocument();

    // Richly detailed cards rendered
    expect(within(grid).getByText('Electric Skyline')).toBeInTheDocument();
    expect(within(grid).getByText('No Clips')).toBeInTheDocument();

    // Status, preview and the one line of facts on the Electric Skyline card
    const card = screen.getByTestId('mv-project-card-mv-render-1');
    expect(within(card).getByText('complete')).toBeInTheDocument();
    expect(within(card).getByText('Final video')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('hunyuan_video');
    openCardMenu(projectWithRender, card);
    expect(screen.getByRole('menuitem', { name: 'Open universe' })).toHaveAttribute('href', '/universes/cyber-tokyo');
  });

  it('navigates to project when clicking Open on its card', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderMV();

    const card = await clipProjectCard.find();
    const openBtn = within(card).getByRole('link', { name: new RegExp(PROJECT_WITH_CLIP.name) });

    await act(async () => {
      fireEvent.click(openBtn);
    });

    // Navigates and loads the project board
    expect(await screen.findByRole('heading', { level: 2, name: PROJECT_WITH_CLIP.name })).toBeInTheDocument();
  });

  it('renames a version straight from its project card', async () => {
    listMusicVideoProjects.mockResolvedValue([PROJECT_WITH_CLIP]);
    renderMV();
    const card = await clipProjectCard.find();
    await act(async () => {
      openCardMenu(PROJECT_WITH_CLIP, card);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    });
    const input = await projectTitleField.find();
    expect(input).toHaveValue(PROJECT_WITH_CLIP.name);
    updateMusicVideoProject.mockImplementationOnce(async (_id, patch) => ({ ...PROJECT_WITH_CLIP, ...patch }));
    fireEvent.change(input, { target: { value: 'Card Renamed' } });
    saveButton.click();
    await waitFor(() => expect(updateMusicVideoProject).toHaveBeenCalledWith(PROJECT_WITH_CLIP.id, { name: 'Card Renamed' }, { silent: false }));
    await screen.findByRole('heading', { level: 2, name: 'Card Renamed' });
  });

  it('opens an existing final directly in Final render from the project card', async () => {
    await stagePreloads.review();
    const project = { ...PROJECT_WITH_CLIP, renderHistoryId: 'example-final' };
    listMusicVideoProjects.mockResolvedValue([project]);
    renderMV('/music-video', <LocationProbe />);
    const card = await screen.findByTestId(`mv-project-card-${project.id}`);
    openCardMenu(project, card);
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Review video' })));
    expect(locationReadout.get()).toHaveTextContent(`/music-video/${project.id}/review`);
    expect(screen.getByRole('tab', { name: /^Final render/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('handles forking a project directly from its card', async () => {
    // The clone stays in flight so the busy menu item can be observed.
    cloneMusicVideoProject.mockReturnValueOnce(new Promise(() => {}));
    listMusicVideoProjects.mockResolvedValueOnce([PROJECT_WITH_CLIP]);
    renderMV();

    const card = await clipProjectCard.find();
    const openMenu = () => openCardMenu(PROJECT_WITH_CLIP, card);
    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Fork' }));
    expect(cloneMusicVideoProject).toHaveBeenCalledExactlyOnceWith(PROJECT_WITH_CLIP.id, {}, { silent: true });
    // The fork is in flight: the menu still offers it, busy and disabled, so a second pick cannot start another copy.
    openMenu();
    expect(await screen.findByRole('menuitem', { name: 'Forking…' })).toBeDisabled();
    expect(cloneMusicVideoProject).toHaveBeenCalledTimes(1);
  });

  const requestDeleteFrom = (card, project) => {
    openCardMenu(project, card);
    deleteMenuItem.click();
  };

  const openArchive = (projects) => {
    listMusicVideoProjectSummaries.mockImplementation(async ({ statusFilter }) => {
      const items = statusFilter === 'archived' ? projects : [];
      return { items, total: items.length, nextCursor: null };
    });
    renderMV();
    archiveButton.click();
  };

  it('handles deleting an archived project from its card with confirmation', async () => {
    deleteMusicVideoProject.mockResolvedValueOnce({ ok: true });
    openArchive([{ ...PROJECT_WITH_CLIP, libraryArchived: true }]);

    const card = await clipProjectCard.find();

    requestDeleteFrom(card, PROJECT_WITH_CLIP);
    expect(within(card).getByText(`Delete "${PROJECT_WITH_CLIP.name}"?`)).toBeInTheDocument();

    const confirmBtn = confirmDeleteButton.get(within(card));
    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(deleteMusicVideoProject).toHaveBeenCalledWith(PROJECT_WITH_CLIP.id, { silent: true });
  });

  describe('deleting from the project grid keeps the reader in place', () => {
    const A = { ...PROJECT_WITH_CLIP, id: 'mv-a', name: 'Alpha Video', libraryArchived: true, createdAt: '2026-10-03T00:00:00.000Z' };
    const B = { ...PROJECT_NO_CLIP, id: 'mv-b', name: 'Bravo Video', libraryArchived: true, createdAt: '2026-10-02T00:00:00.000Z' };
    const C = { ...PROJECT_WITH_CLIP, id: 'mv-c', name: 'Charlie Video', libraryArchived: true, createdAt: '2026-10-01T00:00:00.000Z' };
    const confirmDeleteOf = async (project) => {
      const card = await screen.findByTestId(`mv-project-card-${project.id}`);
      requestDeleteFrom(card, project);
      const confirm = confirmDeleteButton.get(within(card));
      confirm.focus();
      await act(async () => { fireEvent.click(confirm); });
    };

    it('collapses the card, then moves focus to the next surviving card without scrolling', async () => {
      const projects = [A, B, C];
      deleteMusicVideoProject.mockImplementationOnce(async (id) => {
        projects.splice(projects.findIndex(project => project.id === id), 1);
        return { ok: true };
      });
      openArchive(projects);
      const grid = await projectGrid.find();
      const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
      await confirmDeleteOf(B);
      await waitFor(() => expect(projectCardB.query()).toBeNull());
      expect(projectGrid.get()).toBe(grid);
      const charlie = screen.getByTestId('mv-project-card-mv-c');
      expect(document.activeElement).toBe(charlie.closest('[tabindex="-1"]'));
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      focusSpy.mockRestore();
    });

    it('falls back to the previous card for the last one and to the grid when none remain', async () => {
      const projects = [A, B];
      deleteMusicVideoProject.mockImplementation(async (id) => {
        projects.splice(projects.findIndex(project => project.id === id), 1);
        return { ok: true };
      });
      openArchive(projects);
      const grid = await projectGrid.find();
      await confirmDeleteOf(B);
      await waitFor(() => expect(projectCardB.query()).toBeNull());
      expect(document.activeElement).toBe(projectCardA.get().closest('[tabindex="-1"]'));
      await confirmDeleteOf(A);
      await waitFor(() => expect(projectCardA.query()).toBeNull());
      expect(projectGrid.get()).toBe(grid);
      expect(document.activeElement).toBe(grid);
    });

    it('keeps the card and its delete action when the delete fails', async () => {
      deleteMusicVideoProject.mockRejectedValueOnce(new Error('Disk busy'));
      openArchive([A, B]);
      await confirmDeleteOf(A);
      await waitFor(() => expect(deleteMusicVideoProject).toHaveBeenCalledTimes(1));
      const card = projectCardA.get();
      expect(inertAround(card)).toBeNull();
      expect(moreActionsButton(A, card)).toBeInTheDocument();
      expect(projectCardB.get()).toBeInTheDocument();
    });
  });

  it('keeps the server order of the library cards', async () => {
    const older = { ...PROJECT_WITH_CLIP, id: 'mv-old', name: 'Older Video', createdAt: '2026-09-01T00:00:00.000Z' };
    const middle = { ...PROJECT_NO_CLIP, id: 'mv-mid', name: 'Middle Video', createdAt: '2026-09-15T00:00:00.000Z' };
    const newest = { ...PROJECT_WITH_CLIP, id: 'mv-new', name: 'Newest Video', createdAt: '2026-10-01T00:00:00.000Z' };

    // The server returns the page in the requested order; the client does not re-sort it.
    listMusicVideoProjects.mockResolvedValueOnce([newest, middle, older]);
    renderMV();

    const grid = await projectGrid.find();
    const cards = within(grid).getAllByTestId(/^mv-project-card-/);
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveAttribute('data-testid', 'mv-project-card-mv-new');
    expect(cards[1]).toHaveAttribute('data-testid', 'mv-project-card-mv-mid');
    expect(cards[2]).toHaveAttribute('data-testid', 'mv-project-card-mv-old');
  });
});

describe('MusicVideo forked project card (#25822)', () => {
  const version = (id, number, updatedAt) => ({
    id, name: 'Forked', version: number, rootProjectId: 'fk1', createdAt: '2026-10-01T00:00:00Z', updatedAt,
    stage: 'board', status: 'ready', runStatus: null, poster: null, preview: { kind: 'none', label: 'No render yet' },
    spend: { spentUsd: 0, capUsd: null }, sceneCount: 1, shotSummary: '1 scene',
  });
  // v1 is the root and was edited last; v3 has the highest number and is the oldest edit.
  const items = [version('fk3', 3, '2026-10-02T00:00:00Z'), version('fk2', 2, '2026-10-05T00:00:00Z'), version('fk1', 1, '2026-10-09T00:00:00Z')];

  it('shows the version edited last and steps by version number from there', async () => {
    listMusicVideoProjectSummaries.mockResolvedValue({ items, total: items.length, nextCursor: null });
    renderMV('/music-video');
    const card = await screen.findByTestId('mv-project-card-fk1');
    expect(within(card).getByText('v1 of 3')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Older version of Forked' })).toBeDisabled();
    newerVersionOfForkedButton.click(within(card));
    expect(await within(card).findByText('v2 of 3')).toBeInTheDocument();
    newerVersionOfForkedButton.click(within(card));
    expect(await within(card).findByText('v3 of 3')).toBeInTheDocument();
    expect(newerVersionOfForkedButton.get(within(card))).toBeDisabled();
  });
});
