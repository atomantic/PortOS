vi.mock('../services/apiMusic.js', () => ({ listMusicEngines: vi.fn(() => Promise.resolve({ engines: [] })) }));
vi.mock('../services/apiTracks.js', async (importOriginal) => ({
  ...await importOriginal(),
  listTrackSummaries: vi.fn().mockResolvedValue([]),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const socketHandlers = vi.hoisted(() => ({}));
vi.mock('../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn((event, handler) => { socketHandlers[event] = handler; }) }));
import { MemoryRouter, Routes, Route } from '../lib/router/index.js';

vi.mock('../services/apiCreativeDirector.js', () => ({
  listCreativeDirectorProjects: vi.fn(() => Promise.resolve([])),
  updateCreativeDirectorProject: vi.fn(() => Promise.resolve({})),
  createCreativeDirectorProject: vi.fn(() => Promise.resolve({})),
  createSmokeTestCreativeDirectorProject: vi.fn(() => Promise.resolve({ id: 'smoke-1', name: 'CD smoke test (colored ball)', status: 'planning' })),
  deleteCreativeDirectorProject: vi.fn(() => Promise.resolve({})),
  startCreativeDirectorProject: vi.fn(() => Promise.resolve({})),
  pauseCreativeDirectorProject: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../services/apiCatalog.js', () => ({ listCatalogIngredients: vi.fn(() => Promise.resolve([])), listCatalogIngredientsByIds: vi.fn(() => Promise.resolve([])) }));
vi.mock('../services/apiImageVideo.js', () => ({ listVideoModels: vi.fn(() => Promise.resolve([{ id: 'model-a', name: 'Model A' }])) }));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseNames: vi.fn(() => Promise.resolve([])) }));
vi.mock('../services/apiPipeline.js', () => ({ listPipelineSeriesNames: vi.fn(() => Promise.resolve([])) }));
vi.mock('../components/creative-director/CreativeDirectorModelsDrawer.jsx', () => ({ default: () => null }));
vi.mock('../components/ui/Toast');

import * as cdApi from '../services/apiCreativeDirector.js';
import { listCatalogIngredientsByIds } from '../services/apiCatalog.js';
import { listVideoModels } from '../services/apiImageVideo.js';
import toast from '../components/ui/Toast';
import CreativeDirector from './CreativeDirector';

const MENU_LABEL = 'More Creative Director actions';
const ITEM_LABEL = 'Render a 6s test clip';
const CONFIRM_LABEL = 'Render test clip';

const renderPage = async () => {
  render(<MemoryRouter><CreativeDirector /></MemoryRouter>);
  await screen.findByRole('button', { name: 'New project' });
  await act(async () => {});
};

const openMenu = async (user) => {
  await user.click(screen.getByRole('button', { name: MENU_LABEL }));
};

describe('CreativeDirector header action hierarchy (#3287)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects.mockResolvedValue([]);
    cdApi.createSmokeTestCreativeDirectorProject.mockResolvedValue({ id: 'smoke-1', name: 'CD smoke test (colored ball)', status: 'planning' });
  });

  it('shows the requested provider on a project card instead of the local model', async () => {
    cdApi.listCreativeDirectorProjects.mockResolvedValue([{
      id: 'fictional-render', name: 'Test render', status: 'rendering', aspectRatio: '16:9',
      quality: 'standard', modelId: 'unrelated-local-model', targetDurationSeconds: 10,
      renderBackend: { video: { mode: 'grok' } },
    }]);
    await renderPage();
    expect(await screen.findByText(/Grok \(requested\)/)).toBeVisible();
    expect(screen.queryByText(/unrelated-local-model/)).not.toBeInTheDocument();
  });

  it('keeps the smoke test out of the resting header bar', async () => {
    await renderPage();

    expect(screen.queryByRole('button', { name: /smoke test/i })).toBeNull();
    expect(screen.queryByRole('button', { name: ITEM_LABEL })).toBeNull();
    // The bar itself is New directive · Model defaults · … · New project.
    expect(screen.getByRole('button', { name: 'New directive' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Model defaults' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: MENU_LABEL })).toBeTruthy();
  });

  it('exposes the test-clip render only through the overflow menu, labelled by outcome', async () => {
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    expect(screen.getByRole('menuitem', { name: ITEM_LABEL })).toBeTruthy();
  });

  it('does not spend render budget until the inline confirm is accepted', async () => {
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));

    expect(cdApi.createSmokeTestCreativeDirectorProject).not.toHaveBeenCalled();
    expect(screen.getByText(/spends real render time/i)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: CONFIRM_LABEL }));
    await waitFor(() => expect(cdApi.createSmokeTestCreativeDirectorProject).toHaveBeenCalledTimes(1));
    // The confirm is consumed by the run, not left armed.
    expect(screen.queryByRole('button', { name: CONFIRM_LABEL })).toBeNull();
  });

  it('cancelling the confirm runs nothing and returns focus to the "…" trigger', async () => {
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(cdApi.createSmokeTestCreativeDirectorProject).not.toHaveBeenCalled();
    expect(screen.queryByText(/spends real render time/i)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: MENU_LABEL }));
  });

  it('returns focus to the "…" trigger after confirming, instead of stranding it on <body>', async () => {
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));
    await user.click(screen.getByRole('button', { name: CONFIRM_LABEL }));

    await waitFor(() => expect(cdApi.createSmokeTestCreativeDirectorProject).toHaveBeenCalled());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: MENU_LABEL }));
  });

  it('adds the started test-clip project to the list', async () => {
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));
    await user.click(screen.getByRole('button', { name: CONFIRM_LABEL }));

    await screen.findByText('CD smoke test (colored ball)');
  });

  it('leaves the list untouched when the render fails to start', async () => {
    cdApi.createSmokeTestCreativeDirectorProject.mockRejectedValue(new Error('no video model'));
    const user = userEvent.setup();
    await renderPage();

    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));
    await user.click(screen.getByRole('button', { name: CONFIRM_LABEL }));

    await waitFor(() => expect(cdApi.createSmokeTestCreativeDirectorProject).toHaveBeenCalled());
    // Menu item is re-enabled so the user can retry after fixing the model.
    await openMenu(user);
    await waitFor(() => expect(screen.getByRole('menuitem', { name: ITEM_LABEL }).disabled).toBe(false));
  });
});


describe('Video workspace draft creation', () => {
  it('saves an inert draft and links existing project IDs within Creative Director', async () => {
    const user = userEvent.setup();
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects.mockResolvedValue([{ id: 'existing-project', name: 'Existing project', status: 'draft', workspace: 'video' }]);
    cdApi.createCreativeDirectorProject.mockResolvedValue({ id: 'new-draft', name: 'Example short', workspace: 'video', status: 'draft' });
    render(<MemoryRouter initialEntries={['/creative-director']}><CreativeDirector /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Existing project' })).toHaveAttribute('href', '/creative-director/existing-project/overview');
    await user.click(screen.getByRole('button', { name: 'New video draft' }));
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
    await user.type(screen.getByLabelText('Name'), 'Example short');
    await user.type(screen.getByRole('textbox', { name: 'Brief' }), 'A traveler returns home.');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(cdApi.createCreativeDirectorProject).toHaveBeenCalledWith(expect.objectContaining({
      workspace: 'video', name: 'Example short', userStory: 'A traveler returns home.',
      videoDraft: expect.objectContaining({ durationRange: { min: 30, max: 60 }, reviewPolicy: 'review', checkpoints: ['script-shot-plan', 'references', 'rough-cut', 'final-cut'] }),
    }), { silent: true }));
    expect(cdApi.startCreativeDirectorProject).not.toHaveBeenCalled();
  });
});

it('keeps a video remix open and forwards source IDs once on save', async () => {
  vi.clearAllMocks();
  cdApi.listCreativeDirectorProjects.mockResolvedValue([]);
  cdApi.createCreativeDirectorProject.mockResolvedValue({ id: 'remix-draft', name: 'Example remix', workspace: 'video', status: 'draft' });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[{ pathname: '/creative-director', search: '?view=all&new=video', hash: '#drafts', state: { remix: { ingredientIds: ['source-example'] } } }]}><Routes><Route path="/creative-director" element={<CreativeDirector />} /><Route path="/creative-director/:id/overview" element={<div>Saved draft</div>} /></Routes></MemoryRouter>);
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Example remix');
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(cdApi.createCreativeDirectorProject).toHaveBeenCalledTimes(1));
  expect(cdApi.createCreativeDirectorProject).toHaveBeenCalledWith(expect.objectContaining({ catalogIngredientIds: ['source-example'], videoDraft: expect.objectContaining({ sources: [{ kind: 'catalog', id: 'source-example' }] }) }), { silent: true });
});


it('lists completed commission videos in Creative Director', async () => {
  vi.clearAllMocks();
  cdApi.listCreativeDirectorProjects.mockResolvedValue([{ id: 'commission-video', name: 'Example commission video', status: 'complete', commissionId: 'example-commission' }]);
  await renderPage();
  expect(await screen.findByRole('link', { name: 'Example commission video' })).toHaveAttribute('href', '/creative-director/commission-video/overview');
});

describe('Project library discovery', () => {
  const projects = [
    { id: 'finished', name: 'Alpha finished', status: 'complete', createdAt: '2026-09-08', updatedAt: '2026-09-09' },
    { id: 'older', name: 'Beta paused', status: 'paused', createdAt: '2026-09-01', updatedAt: '2026-09-08', userStory: 'Mountain traveler' },
    { id: 'new', name: 'Zeta draft', status: 'draft', createdAt: '2026-09-07', updatedAt: '2026-09-07' },
    { id: 'legacy', name: 'Legacy project', status: 'failed' },
  ];
  const names = () => screen.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent);
  beforeEach(() => { vi.clearAllMocks(); cdApi.listCreativeDirectorProjects.mockResolvedValue(projects); });

  it('lists the last updated first and supports alternate ordering and a compact view', async () => {
    const user = userEvent.setup();
    await renderPage();
    expect(names()).toEqual(['Alpha finished', 'Beta paused', 'Zeta draft', 'Legacy project']);
    await user.selectOptions(screen.getByLabelText('Sort'), 'unfinished');
    expect(names()).toEqual(['Zeta draft', 'Beta paused', 'Legacy project', 'Alpha finished']);
    await user.selectOptions(screen.getByLabelText('Sort'), 'newest');
    expect(names()[0]).toBe('Alpha finished');
    await user.selectOptions(screen.getByLabelText('Sort'), 'name');
    await user.selectOptions(screen.getByLabelText('View'), 'list');
    expect(names()).toEqual(['Alpha finished', 'Beta paused', 'Legacy project', 'Zeta draft']);
    expect(screen.queryByText('no render yet')).toBeNull();
    expect(screen.getByRole('link', { name: 'Zeta draft' })).toHaveAttribute('href', '/creative-director/new/overview');
  });

  it('combines bookmarkable text and status filters and recovers from no matches', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/creative-director?q=TRAVELER%20mountain&status=unfinished&layout=list']}><CreativeDirector /></MemoryRouter>);
    await screen.findByText('Showing 1 of 4 projects');
    expect(names()).toEqual(['Beta paused']);
    await user.selectOptions(screen.getByLabelText('Status'), 'draft');
    expect(screen.getByText('No projects match your search and filters.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(names()).toHaveLength(4);
    expect(screen.getByLabelText('View')).toHaveValue('list');
    expect(cdApi.listCreativeDirectorProjects).toHaveBeenCalledTimes(1);
  });

  it('shows newly created work even when the previous filters hid drafts', async () => {
    const user = userEvent.setup();
    cdApi.createCreativeDirectorProject.mockResolvedValue({ id: 'created', name: 'Newly created', status: 'draft', createdAt: '2026-09-10' });
    render(<MemoryRouter initialEntries={['/creative-director?status=complete&sort=name&q=Alpha']}><CreativeDirector /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: 'New project' }));
    await user.type(screen.getByLabelText('Name'), 'Newly created');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await screen.findByRole('link', { name: 'Newly created' });
    expect(names()[0]).toBe('Newly created');
    expect(screen.getByLabelText('Search projects')).toHaveValue('');
    expect(screen.getByLabelText('Status')).toHaveValue('all');
  });
});

 it('reveals a smoke-test project when started from a filtered library', async () => {
  vi.clearAllMocks();
  cdApi.listCreativeDirectorProjects.mockResolvedValue([{ id: 'finished', name: 'Finished example', status: 'complete' }]);
  cdApi.createSmokeTestCreativeDirectorProject.mockResolvedValue({ id: 'smoke-new', name: 'New test clip', status: 'planning', createdAt: '2026-09-09' });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={['/creative-director?status=complete&q=Finished']}><CreativeDirector /></MemoryRouter>);
  await screen.findByRole('button', { name: 'New project' });
  await openMenu(user);
  await user.click(screen.getByRole('menuitem', { name: ITEM_LABEL }));
  await user.click(screen.getByRole('button', { name: CONFIRM_LABEL }));
  await screen.findByRole('link', { name: 'New test clip' });
  expect(screen.getByLabelText('Status')).toHaveValue('all');
  expect(screen.getByLabelText('Search projects')).toHaveValue('');
});

describe('Video project card status (#17221)', () => {
  it('shows the live status headline and never claims production is not enabled', async () => {
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects.mockResolvedValue([
      { id: 'video-draft', name: 'Video draft', status: 'draft', workspace: 'video' },
      { id: 'video-done', name: 'Video done', status: 'complete', workspace: 'video' },
    ]);
    render(<MemoryRouter initialEntries={['/creative-director?view=all']}><CreativeDirector /></MemoryRouter>);
    expect(await screen.findByText(/Draft · waiting for you to start · open the project to start/)).toBeInTheDocument();
    expect(screen.getByText('Complete · final video ready')).toBeInTheDocument();
    expect(screen.queryByText(/production not enabled/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Video draft' }));
    expect(screen.queryByRole('menuitem', { name: 'Start' })).toBeNull();
    expect(cdApi.startCreativeDirectorProject).not.toHaveBeenCalled();
  });
});

it('renders summary counts, keeps the scene preview, and moves Start to the correct status', async () => {
  vi.clearAllMocks();
  cdApi.listCreativeDirectorProjects.mockResolvedValue([
    { id: 'treated', name: 'Has treatment', status: 'draft', hasTreatment: true, sceneCount: 3, acceptedSceneCount: 2,
      renderPreview: { kind: 'video', jobId: 'example-job', label: 'Scene 2' } },
    { id: 'untreated', name: 'No treatment', status: 'draft', hasTreatment: false, sceneCount: 0, acceptedSceneCount: 0 },
  ]);
  const user = userEvent.setup();
  await renderPage();
  expect(cdApi.listCreativeDirectorProjects).toHaveBeenCalledWith({ view: 'summary', silent: true });
  expect(screen.getByText('2/3 scenes accepted')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Play Scene 2' })).toBeInTheDocument();
  for (const name of ['Has treatment', 'No treatment']) {
    await user.click(screen.getByRole('button', { name: `More actions for ${name}` }));
    await user.click(screen.getByRole('menuitem', { name: 'Start' }));
  }
  expect(screen.getByText('rendering')).toBeInTheDocument();
  expect(screen.getByText('planning')).toBeInTheDocument();
});

describe('CreativeDirector failed list read', () => {
  it('shows a Retry instead of the empty copy, and recovers on Retry', async () => {
    const user = userEvent.setup();
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects
      .mockRejectedValueOnce(new Error('503 down'))
      .mockResolvedValue([{ id: 'existing-project', name: 'Existing project', status: 'draft', workspace: 'video' }]);
    render(<MemoryRouter><CreativeDirector /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Creative Director projects');
    expect(screen.queryByText(/No projects yet/)).toBeNull();
    expect(screen.queryByText(/All projects/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Existing project' })).toBeInTheDocument();
  });
});

describe('CreativeDirector list updates', () => {
  it('refreshes from project change events and waits for confirmation before deleting', async () => {
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects
      .mockResolvedValueOnce([{ id: 'project-example', name: 'Example project', status: 'rendering', workspace: 'video' }])
      .mockResolvedValueOnce([{ id: 'project-example', name: 'Example project', status: 'complete', workspace: 'video', sceneCount: 2, acceptedSceneCount: 2 }]);
    const user = userEvent.setup();
    await renderPage();
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'project-example' }); });
    expect(await screen.findByText('complete')).toBeInTheDocument();
    expect(screen.getByText(/2\/2 scenes accepted/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More actions for Example project' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(cdApi.deleteCreativeDirectorProject).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(cdApi.deleteCreativeDirectorProject).toHaveBeenCalledWith('project-example', { silent: true }));
  });
});

describe('CreativeDirector project picker reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cdApi.listCreativeDirectorProjects.mockResolvedValue([]);
    cdApi.createCreativeDirectorProject.mockResolvedValue({ id: 'created', name: 'Example project', status: 'draft' });
  });

  it('blocks creation while the model read has failed and restores the default on retry', async () => {
    listVideoModels.mockRejectedValueOnce(new Error('Models offline'));
    const user = userEvent.setup();
    await renderPage();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load video models');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Example project');
    const create = screen.getByRole('button', { name: 'Create' });
    expect(create).toBeDisabled();
    await user.click(create);
    expect(cdApi.createCreativeDirectorProject).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'Model A' })).toBeInTheDocument();
    await user.click(create);
    expect(cdApi.createCreativeDirectorProject).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'model-a' }), { silent: true });
  });

  it('shows the actual empty-model message after a successful empty read', async () => {
    listVideoModels.mockResolvedValueOnce([]);
    const user = userEvent.setup();
    await renderPage();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect(toast.error).toHaveBeenCalledWith('No video model available');
  });

  it.each([false, true])('shows Retry after a failed remix read and only submits visible ingredients (retry %s)', async (retry) => {
    listCatalogIngredientsByIds.mockRejectedValueOnce(new Error('Catalog offline'));
    if (retry) listCatalogIngredientsByIds.mockResolvedValueOnce([{ id: 'example-source', name: 'Example source' }]);
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={[{ pathname: '/creative-director', state: { remix: { ingredientIds: ['example-source', 'missing-source'] } } }]}>
      <CreativeDirector />
    </MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load remix ingredients');
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Example project');
    const retryButton = screen.getByRole('button', { name: 'Retry' });
    expect(retryButton).toBeEnabled();
    expect(screen.queryByText('Example source')).not.toBeInTheDocument();
    if (retry) {
      await user.click(retryButton);
      expect(await screen.findByText('Example source')).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: 'Create' }));
    const [payload] = cdApi.createCreativeDirectorProject.mock.lastCall;
    if (retry) expect(payload.catalogIngredientIds).toEqual(['example-source']);
    else expect(payload).not.toHaveProperty('catalogIngredientIds');
  });
});
