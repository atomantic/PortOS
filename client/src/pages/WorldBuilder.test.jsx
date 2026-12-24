/** World Builder's list and workspace through their real routes; only the API modules and the socket are doubled. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';
import { WORLD_BUILDER_TABS, WORLD_ROLES } from '../lib/worldBuilder.js';

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({ default: {
  on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
  off: (event, fn) => socketHandlers.get(event)?.delete(fn),
} }));
vi.mock('../services/apiWorldBuilder.js', () => ({
  listWorldProjects: vi.fn(), createWorldProject: vi.fn(), getWorldProject: vi.fn(), updateWorldProject: vi.fn(), deleteWorldProject: vi.fn(),
  addWorldConcept: vi.fn(), updateWorldConcept: vi.fn(), removeWorldConcept: vi.fn(),
  setWorldRoles: vi.fn(), composeWorldRun: vi.fn(), startWorldRun: vi.fn(), cancelWorldRun: vi.fn(), followUpWorldRun: vi.fn(), buildAllWorldConcepts: vi.fn(),
  saveWorldProposal: vi.fn(), getWorldScene: vi.fn(), createWorldScene: vi.fn(), refreshWorldSceneStarter: vi.fn(), addNewWorldSceneModels: vi.fn(), updateWorldSceneModel: vi.fn(),
  saveWorldDirection: vi.fn(), setWorldConceptModel: vi.fn(),
}));
vi.mock('../services/apiProviders.js', async (original) => ({ ...await original(), getProviderCatalog: vi.fn() }));
vi.mock('../services/apiBlenderModels.js', () => ({ listBlenderModelSummaries: vi.fn(async () => ({ models: [
  { id: 'bmodel-lamp', name: 'Brass lamp', status: 'published' }, { id: 'bmodel-draft', name: 'Draft chair', status: 'draft' },
] })) }));
vi.mock('../components/worldBuilder/WorldAgentPicker', () => ({ default: ({ label, value, emptyLabel, onChange }) => (
  <button type="button" onClick={() => onChange({ providerId: 'example-cli', model: '', effort: 'high' })}>
    {label}: {value?.providerId || emptyLabel}
  </button>
) }));
vi.mock('../services/apiCatalog', () => ({ createCatalogIngredient: vi.fn() }));
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => [
  { id: 'track-1', title: 'Night drive', audioFilename: 'night.mp3' }, { id: 'track-2', title: 'No audio yet', audioFilename: null },
]) }));
vi.mock('../components/music/AlbumTrackPicker', () => ({ default: ({ open, tracks, onAdd }) => (open
  ? <div>{tracks.map((track) => <button key={track.id} type="button" onClick={() => onAdd([track])}>song {track.title}</button>)}</div> : null) }));
vi.mock('../services/apiCodeAnimation.js', async (original) => ({ ...await original(), promoteFilm: vi.fn() }));
vi.mock('../hooks/useImageRenderSettings', () => ({ default: () => ({
  backends: [{ id: 'codex', label: 'Codex' }, { id: 'gemini', label: 'Gemini' }], imageCfg: { mode: 'codex' },
}) }));
vi.mock('../components/IngredientPicker', () => ({ default: ({ open, type, onSelect }) => (open
  ? <button type="button" onClick={() => onSelect({ id: `picked-${type}` })}>pick {type}</button> : null) }));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: vi.fn(async () => [{ id: 'u1', name: 'Paper City' }]), listUniverseStyles: vi.fn(async () => []),
}));
vi.mock('../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn(async () => [{ id: 'b1', name: 'Dusk' }]) }));
import * as api from '../services/apiWorldBuilder.js';
import { createCatalogIngredient } from '../services/apiCatalog';
import { promoteFilm } from '../services/apiCodeAnimation.js';
import { getProviderCatalog } from '../services/apiProviders.js';
import { __resetProviderCatalogCache } from '../hooks/useProviderCatalog';
import WorldBuilderRoutes from '../routes/WorldBuilderRoutes';

const ID = 'world-1';
const everyJob = (agent) => Object.fromEntries(Object.keys(WORLD_ROLES).map((role) => [role, agent]));
const codex = { providerId: 'codex', providerName: 'Codex CLI', model: 'gpt-x', effort: 'high', source: 'active' };
const project = (extra = {}) => ({
  id: ID, name: 'Reading room', description: 'A quiet room', depthProvider: 'gemini', updatedAt: '2026-01-01T00:00:00.000Z',
  style: { universeId: null, moodBoardId: null, styleSnapshot: null },
  agent: null, roles: {}, agents: everyJob(codex), suggestedAgent: null, mapSource: { id: 'gemini', ready: true, reason: null },
  tool: { ready: true, reason: null, executionMode: 'trusted-local', version: '5.3.0' }, ...extra,
});
const changed = () => act(async () => { for (const fn of socketHandlers.get('world-project:changed') || []) fn({ id: ID }); });

function Probe() {
  return <output aria-label="Current location">{useLocation().pathname}</output>;
}
const renderAt = (entry) => render(
  <MemoryRouter initialEntries={[entry]}>
    <Routes><Route path="/world-builder/*" element={<WorldBuilderRoutes />} /></Routes>
    <Probe />
  </MemoryRouter>,
);
const location = () => screen.getByLabelText('Current location').textContent;

beforeEach(() => {
  vi.clearAllMocks();
  socketHandlers.clear();
  __resetProviderCatalogCache();
  // No `activeProvider`: unknown, so nothing is refused unless a test says which is active.
  getProviderCatalog.mockResolvedValue({ presets: [] });
  api.listWorldProjects.mockResolvedValue([project()]);
  api.getWorldProject.mockResolvedValue(project());
  api.updateWorldProject.mockImplementation(async (_id, patch) => project(patch));
  api.getWorldScene.mockResolvedValue({ filmId: null, assets: [], anchors: [], room: null, findings: [], dataValid: null });
});

describe('World Builder list', () => {
  it('creates a project and opens it', async () => {
    api.listWorldProjects.mockResolvedValue([]);
    api.createWorldProject.mockResolvedValue(project());
    renderAt('/world-builder');
    expect(await screen.findByText('No World Projects yet')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Name'), 'Reading room');
    await userEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(api.createWorldProject).toHaveBeenCalledWith({ name: 'Reading room', description: '' }, { silent: true });
    await waitFor(() => expect(location()).toBe(`/world-builder/${ID}`));
  });

  it('shows a project made elsewhere, and a failed read as an error instead of an empty list', async () => {
    api.listWorldProjects.mockRejectedValueOnce(new Error('offline'));
    renderAt('/world-builder');
    expect(await screen.findByText(/offline/)).toBeInTheDocument();
    expect(screen.queryByText('No World Projects yet')).not.toBeInTheDocument();
    await changed();
    expect(await screen.findByRole('link', { name: /Reading room/ })).toHaveAttribute('href', `/world-builder/${ID}`);
  });

  it.each(WORLD_BUILDER_TABS.map((tab) => tab.id))('offers %s in navigation and opens it for the chosen project', async (tab) => {
    expect(NAV_COMMANDS.some((command) => command.path === `/world-builder/${tab}`)).toBe(true);
    renderAt(`/world-builder/${tab}`);
    expect(await screen.findByRole('link', { name: /Reading room/ })).toHaveAttribute('href', `/world-builder/${ID}/${tab}`);
  });
});

describe('World Project workspace', () => {
  it('renames the project and keeps an unsaved edit across a tab switch', async () => {
    renderAt(`/world-builder/${ID}`);
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Library');
    await userEvent.click(screen.getByRole('tab', { name: 'Runs' }));
    expect(location()).toBe(`/world-builder/${ID}/runs`);
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Library');
    await userEvent.click(screen.getByRole('button', { name: 'Save details' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { name: 'Library', description: 'A quiet room' }, { silent: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'Library' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
  });

  it('opens Concepts for a link to the old Assets tab', async () => {
    renderAt(`/world-builder/${ID}/assets?from=bookmark`);
    expect(await screen.findByRole('tab', { name: 'Concepts' })).toHaveAttribute('aria-selected', 'true');
    expect(location()).toBe(`/world-builder/${ID}/concepts`);
    expect(screen.queryByRole('tab', { name: 'Assets' })).toBeNull();
  });

  it('chooses where the world\'s views and maps come from, including depth on this machine', async () => {
    api.updateWorldProject.mockResolvedValue(project({ depthProvider: 'local-depth' }));
    renderAt(`/world-builder/${ID}`);
    const source = await screen.findByLabelText('Make views and maps with');
    expect(source).toHaveValue('gemini');
    await userEvent.selectOptions(source, 'local-depth');
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { depthProvider: 'local-depth' }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Make views and maps with')).toHaveValue('local-depth'));
  });

  it('says that the source of views and maps is switched off, and switches to one that is on', async () => {
    api.getWorldProject.mockResolvedValue(project({ depthProvider: 'grok', mapSource: { id: 'grok', ready: false, reason: 'Grok is switched off for making images.' } }));
    api.updateWorldProject.mockResolvedValue(project({ depthProvider: 'codex', mapSource: { id: 'codex', ready: true, reason: null } }));
    renderAt(`/world-builder/${ID}`);
    expect(await screen.findByText(/Grok is switched off for making images/)).toBeInTheDocument();
    expect(screen.getByLabelText('Make views and maps with')).toHaveValue('grok');
    await userEvent.click(screen.getByRole('button', { name: 'Use Codex' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { depthProvider: 'codex' }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Make views and maps with')).toHaveValue('codex'));
    expect(screen.queryByText(/is switched off/)).toBeNull();
  });

  it('says who does each job, takes one AI for every job or another for a single job, and says why a job\'s own AI cannot do it', async () => {
    renderAt(`/world-builder/${ID}`);
    expect(await screen.findByText('Every job: Codex CLI, gpt-x, high effort')).toBeInTheDocument();

    const picked = { providerId: 'example-cli', model: null, effort: 'high' };
    const example = { providerId: 'example-cli', providerName: 'Example CLI', model: null, effort: 'high', source: 'world' };
    api.updateWorldProject.mockResolvedValue(project({ agent: picked, agents: { ...everyJob(example), modeler: codex, reviewer: codex } }));
    await userEvent.click(screen.getByRole('button', { name: 'AI for every job: Active provider' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { agent: picked }, { silent: true });
    expect(await screen.findByText('Modeling, Checking: Codex CLI, gpt-x, high effort. All other jobs: Example CLI, high effort')).toBeInTheDocument();

    await userEvent.click(screen.getByText('Choose a different AI for single jobs'));
    expect(screen.getByRole('button', { name: 'Ideas: World\'s AI: Example CLI' })).toBeInTheDocument();
    const own = { ...example, source: 'role' };
    api.setWorldRoles.mockResolvedValue(project({ agent: picked, roles: { reviewer: picked }, agents: { ...everyJob(example), modeler: codex, reviewer: own } }));
    await userEvent.click(screen.getByRole('button', { name: 'Checking: Active provider: Codex CLI' }));
    expect(api.setWorldRoles).toHaveBeenCalledWith(ID, { reviewer: picked }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Checking: example-cli' })).toBeInTheDocument();

    // The AI chosen for one job was switched off since: it says so at that job, and another AI for every job would not help.
    api.getWorldProject.mockResolvedValue(project({ roles: { reviewer: picked }, agents: { ...everyJob(codex), reviewer: { error: 'Example CLI is switched off.' } } }));
    await changed();
    expect(await screen.findByText('Example CLI is switched off.')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Who should do the work?' })).toBeNull();
  });

  it('links a universe and a board, then refreshes the saved copy with the same links', async () => {
    const style = { universeId: 'u1', moodBoardId: 'b1' };
    const styleSnapshot = { universe: { id: 'u1', name: 'Paper City', text: 'cut paper' }, moodBoard: { id: 'b1', name: 'Dusk', text: 'warm lamps' }, capturedAt: '2026-01-01T00:00:00.000Z' };
    api.updateWorldProject.mockResolvedValue(project({ style: { ...style, styleSnapshot } }));
    renderAt(`/world-builder/${ID}`);
    await screen.findByRole('option', { name: 'Paper City' });
    expect(screen.getByRole('button', { name: 'Save style' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('Universe'), 'u1');
    await userEvent.selectOptions(screen.getByLabelText('Mood board'), 'b1');
    await userEvent.click(screen.getByRole('button', { name: 'Save style' }));
    expect(api.updateWorldProject).toHaveBeenLastCalledWith(ID, { style }, { silent: true });
    expect(await screen.findByText('cut paper')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh style copy' }));
    expect(api.updateWorldProject).toHaveBeenCalledTimes(2);
    expect(api.updateWorldProject).toHaveBeenLastCalledWith(ID, { style }, { silent: true });
  });

  it('keeps the edit when saving fails', async () => {
    api.updateWorldProject.mockRejectedValue(new Error('offline'));
    renderAt(`/world-builder/${ID}`);
    await userEvent.type(await screen.findByLabelText('Name'), ' two');
    await userEvent.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled());
    expect(screen.getByLabelText('Name')).toHaveValue('Reading room two');
  });

  it('says why Blender is not ready and links to its setup', async () => {
    api.getWorldProject.mockResolvedValue(project({ tool: { ready: false, reason: 'Needs Trusted local mode.' } }));
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByText(/Needs Trusted local mode/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Blender setup' })).toHaveAttribute('href', '/code-animation/production#blender-execution');
  });

  it('deletes after a confirmation and returns to the list, with unsaved edits too', async () => {
    api.deleteWorldProject.mockResolvedValue({ ok: true });
    renderAt(`/world-builder/${ID}`);
    await userEvent.type(await screen.findByLabelText('Name'), ' two');
    await userEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    expect(api.deleteWorldProject).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('group', { name: /Confirm deleting/ })).getByRole('button', { name: 'Delete' }));
    expect(api.deleteWorldProject).toHaveBeenCalledWith(ID, { silent: true });
    await waitFor(() => expect(location()).toBe('/world-builder'));
  });

  it('follows a change made elsewhere, including a deletion', async () => {
    renderAt(`/world-builder/${ID}`);
    await screen.findByRole('heading', { level: 1, name: 'Reading room' });
    api.getWorldProject.mockResolvedValue(project({ name: 'Library' }));
    await changed();
    expect(await screen.findByRole('heading', { level: 1, name: 'Library' })).toBeInTheDocument();
    api.getWorldProject.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    await changed();
    expect(await screen.findByText('This project no longer exists.')).toBeInTheDocument();
  });

  it('links a catalog item, creates a new one, leaves one out of Build all and unlinks it', async () => {
    const item = (id, name, extra = {}) => ({ id, name, type: 'object', imageKey: null, views: ['front'],
      passingMaps: { depth: 1, normals: 0, mask: 0 }, models: 0, staleModels: 0, dimensions: null, ...extra });
    const lamp = { catalogId: 'picked-object', type: 'object', approved: true, modelBuildId: null };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [] }));
    api.addWorldConcept.mockResolvedValueOnce(project({ concepts: [lamp], conceptItems: [{ ...lamp, item: item('picked-object', 'Desk lamp') }] }));
    renderAt(`/world-builder/${ID}/concepts`);
    await userEvent.click(await screen.findByRole('button', { name: 'Objects' }));
    await userEvent.click(screen.getByRole('button', { name: /Add from Objects/ }));
    await userEvent.click(screen.getByRole('button', { name: 'pick object' }));
    expect(api.addWorldConcept).toHaveBeenCalledWith(ID, 'picked-object', { silent: true });
    const row = await screen.findByRole('link', { name: 'Desk lamp' });
    expect(row).toHaveAttribute('href', '/objects/picked-object/3d');
    expect(screen.getByText(/front view · maps: 1 depth · no measured size/)).toBeInTheDocument();

    createCatalogIngredient.mockResolvedValue({ id: 'new-chair', name: 'Chair' });
    const chair = { catalogId: 'new-chair', type: 'object', approved: true, modelBuildId: null };
    api.addWorldConcept.mockResolvedValueOnce(project({ concepts: [lamp, chair], conceptItems: [
      { ...lamp, item: item('picked-object', 'Desk lamp') }, { ...chair, item: item('new-chair', 'Chair', { views: [] }) }] }));
    await userEvent.type(screen.getByLabelText('New object'), 'Chair');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(createCatalogIngredient).toHaveBeenCalledWith({ type: 'object', name: 'Chair', tags: [], payload: {} }, { silent: true });
    expect(api.addWorldConcept).toHaveBeenLastCalledWith(ID, 'new-chair', { silent: true });
    expect(await screen.findByRole('link', { name: 'Chair' })).toBeInTheDocument();

    const leftOut = { ...lamp, approved: false };
    api.updateWorldConcept.mockResolvedValue(project({ concepts: [leftOut], conceptItems: [{ ...leftOut, item: item('picked-object', 'Desk lamp') }] }));
    await userEvent.click(screen.getAllByRole('checkbox', { name: 'Leave out of Build all' })[0]);
    expect(api.updateWorldConcept).toHaveBeenCalledWith(ID, 'picked-object', { approved: false }, { silent: true });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Leave out of Build all' })).toBeChecked());

    // A published Blender model made elsewhere can be the concept's model; a draft is not offered.
    const picker = screen.getByRole('combobox', { name: 'Use an existing 3D model for Desk lamp' });
    expect(within(picker).queryByRole('option', { name: 'Draft chair' })).toBeNull();
    const used = { ...leftOut, blenderModelId: 'bmodel-lamp' };
    api.setWorldConceptModel.mockResolvedValue(project({ concepts: [used], conceptItems: [{ ...used, item: item('picked-object', 'Desk lamp', { models: 1 }) }] }));
    await userEvent.selectOptions(picker, 'Brass lamp');
    expect(api.setWorldConceptModel).toHaveBeenCalledWith(ID, 'picked-object', 'bmodel-lamp', { silent: true });
    expect(await screen.findByRole('link', { name: 'Open its Blender model' })).toHaveAttribute('href', '/3d/blender/bmodel-lamp');

    api.removeWorldConcept.mockResolvedValue(project({ concepts: [], conceptItems: [] }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove Desk lamp from this world' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(api.removeWorldConcept).toHaveBeenCalledWith(ID, 'picked-object', { silent: true });
    expect(await screen.findByText(/Nothing here yet/)).toBeInTheDocument();
  });

  it('builds a concept, shows it building, and shows the build history with its Blender model', async () => {
    const lamp = { catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null };
    const item = { id: 'lamp', name: 'Desk lamp', type: 'object', imageKey: null, views: ['front'], passingMaps: { depth: 1, normals: 0, mask: 0 }, models: 0, staleModels: 0, dimensions: null };
    api.getWorldProject.mockResolvedValue(project({ concepts: [lamp], conceptItems: [{ ...lamp, item }], runs: [] }));
    const building = { id: 'run-b', kind: 'build', status: 'running', target: { type: 'concept', catalogId: 'lamp' }, agent: null, startedAt: '2026-01-01T00:00:00.000Z' };
    api.startWorldRun.mockResolvedValue(project({ concepts: [lamp], conceptItems: [{ ...lamp, item }], runs: [building] }));
    renderAt(`/world-builder/${ID}/concepts`);
    // Before the click, the page says what a build runs and where.
    expect(await screen.findByText(/runs that script in Blender on this computer with your permissions/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Build model' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'build', target: { type: 'concept', catalogId: 'lamp' } }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Building' })).toBeDisabled();

    const built = { ...lamp, modelBuildId: 'run-b', blenderModelId: 'bmodel-1' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [built], conceptItems: [{ ...built, item: { ...item, models: 1 } }], runs: [{
      ...building, status: 'complete', blenderModelId: 'bmodel-1', modelMediaKey: 'models/lamp.glb', notes: 'Used the front depth map.',
      attempts: [
        { buildId: 'b1', status: 'complete', publishable: false, error: null, findings: [{ severity: 'error', code: 'SIZE_MISMATCH', message: 'Too tall' }] },
        { buildId: 'b2', status: 'complete', publishable: true, error: null, findings: [], review: { verdict: 'pass', findings: [] } },
      ],
    }] }));
    await changed();
    expect(await screen.findByRole('button', { name: 'Rebuild model' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Open its Blender model' })).toHaveAttribute('href', '/3d/blender/bmodel-1');
    await userEvent.click(screen.getByRole('tab', { name: /Runs/ }));
    const builds = await screen.findByRole('list', { name: 'Builds' });
    expect(within(builds).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Build 1: 1 error(s) (SIZE_MISMATCH)', 'Build 2: no errors. Review: passes']);
    expect(screen.getByText('Notes: Used the front depth map.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Published and saved on the item/ })).toHaveAttribute('href', '/3d/blender/bmodel-1');

    // A built object can be rigged; the rig run shows what the model can play once it is done.
    const rigging = { id: 'run-r', kind: 'rig', status: 'running', target: { type: 'concept', catalogId: 'lamp' }, agent: null, startedAt: '2026-01-01T00:01:00.000Z' };
    api.startWorldRun.mockResolvedValue(project({ concepts: [built], conceptItems: [{ ...built, item: { ...item, models: 1 } }], runs: [rigging] }));
    await userEvent.click(screen.getByRole('tab', { name: /Concepts/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rig' }));
    expect(api.startWorldRun).toHaveBeenLastCalledWith(ID, { kind: 'rig', target: { type: 'concept', catalogId: 'lamp' } }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Rigging' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rebuild model' })).toBeDisabled();

    const rigged = { ...built, rigRunId: 'run-r', rigActions: ['open'] };
    api.getWorldProject.mockResolvedValue(project({ concepts: [rigged], conceptItems: [{ ...rigged, item: { ...item, models: 2 } }], runs: [{
      ...rigging, status: 'complete', blenderModelId: 'bmodel-1', notes: 'A hinge on the head.', rigActions: ['open'],
      attempts: [{ buildId: 'b3', status: 'complete', publishable: true, error: null, findings: [] }],
    }] }));
    await changed();
    expect(await screen.findByRole('button', { name: 'Rig again' })).toBeEnabled();
    expect(screen.getByText(/rigged: open/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Runs/ }));
    expect(await screen.findByText('Notes: A hinge on the head.')).toBeInTheDocument();
    expect(screen.getByText('Actions it can play: open')).toBeInTheDocument();
  });

  it('builds all concepts and says what started, what waits queued and what was skipped', async () => {
    const item = (id, name) => ({ id, name, type: 'object', imageKey: null, views: ['front'], passingMaps: { depth: 0, normals: 0, mask: 0 }, models: 0, staleModels: 0, dimensions: null });
    const lamp = { catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null };
    const chair = { catalogId: 'chair', type: 'object', approved: true, modelBuildId: null };
    const conceptItems = [{ ...lamp, item: item('lamp', 'Desk lamp') }, { ...chair, item: item('chair', 'Chair') }];
    api.getWorldProject.mockResolvedValue(project({ concepts: [lamp, chair], conceptItems, runs: [] }));
    const run = (catalogId, status) => ({ id: `run-${catalogId}`, kind: 'build', status, target: { type: 'concept', catalogId }, agent: null, startedAt: null });
    api.buildAllWorldConcepts.mockResolvedValue({ ...project({ concepts: [lamp, chair], conceptItems, runs: [run('lamp', 'running'), run('chair', 'queued')] }),
      buildAll: { started: 2, skipped: [{ catalogId: 'shelf', name: 'Shelf', reason: 'has an up-to-date model' }] } });
    renderAt(`/world-builder/${ID}/concepts`);
    await userEvent.click(await screen.findByRole('button', { name: 'Build all' }));
    expect(api.buildAllWorldConcepts).toHaveBeenCalledWith(ID, {}, { silent: true });
    expect(await screen.findByText('Started 2. Skipped: Shelf (has an up-to-date model).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Building' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Queued' })).toBeDisabled();
  });

  it('makes the scene once a concept has a model, then lists its assets, checks and anchors and updates a republished model', async () => {
    const concepts = [{ catalogId: 'desk', type: 'object', approved: true, modelBuildId: 'run-1', blenderModelId: 'bmodel-1' }];
    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [], runs: [] }));
    api.getWorldScene.mockResolvedValue({ filmId: null, assets: [], anchors: [], room: null, findings: [], dataValid: null });
    api.createWorldScene.mockResolvedValue(project({ concepts, conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    const room = { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null };
    const desk = { slug: 'writing-desk', catalogId: 'desk', name: 'Writing desk', type: 'object', sizeMeters: { x: 1.2, y: 0.6, z: 0.75 },
      placement: { slug: 'writing-desk', position: [0, 1, 0], rotationDeg: 0 }, copied: true, updateAvailable: true, sourceMissing: false };
    const scene = { filmId: 'film-9', dataValid: true, room, assets: [desk],
      anchors: [{ id: 'desk_chair', label: 'Desk chair', position: [0, 0.4, 0], facingDeg: 180, slug: 'writing-desk' }],
      findings: [{ severity: 'error', code: 'FLOATING', target: 'writing-desk', message: 'Writing desk floats 0.10 m above the floor with nothing under it.' }],
      beats: [{ index: 0, kind: 'use', prop: 'writing-desk', action: 'open', start: 0, end: 1 }, { index: 1, kind: 'use', prop: 'writing-desk', action: 'open', reverse: true, start: 1, end: 2.5 }] };
    renderAt(`/world-builder/${ID}/scene`);
    api.getWorldScene.mockResolvedValue(scene);
    await userEvent.click(await screen.findByRole('button', { name: 'Make scene' }));
    expect(api.createWorldScene).toHaveBeenCalledWith(ID, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open the scene film' })).toHaveAttribute('href', '/code-animation/production/films/film-9');
    expect(await screen.findByText(/Room 4 m wide, 3 m deep, 2.6 m high, plain walls/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Layout problems' })).getByText(/floats 0.10 m/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene anchors' })).getByText('desk_chair')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene beats' })).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['0.0–1.0 s · Writing desk plays open', '1.0–2.5 s · Writing desk plays open backward']);

    api.updateWorldSceneModel.mockResolvedValue({ ...scene, assets: [{ ...desk, updateAvailable: false }], findings: [] });
    await userEvent.click(screen.getByRole('button', { name: 'Update model' }));
    expect(api.updateWorldSceneModel).toHaveBeenCalledWith(ID, 'writing-desk', { silent: true });
    expect(await screen.findByText(/Every asset is placed, grounded/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update model' })).toBeNull();

    api.addNewWorldSceneModels.mockResolvedValue({ ...scene, assets: [{ ...desk, inWorld: false }] });
    await userEvent.click(screen.getByRole('button', { name: 'Update from concepts' }));
    expect(api.addNewWorldSceneModels).toHaveBeenCalledWith(ID, { silent: true });
    expect(await screen.findByText('· no longer in this world', { exact: false })).toBeInTheDocument();
    expect(screen.getByText(/Update from concepts above takes assets/)).toBeInTheDocument();

    // Share and export: the asset pack and film bundle download, and a song sends the scene film to Music Video.
    expect(screen.getByRole('link', { name: 'Asset pack' })).toHaveAttribute('href', `/api/world-builder/projects/${ID}/scene/asset-pack`);
    expect(screen.getByRole('link', { name: 'Film bundle' })).toHaveAttribute('href', '/api/code-animation/films/film-9/bundle-stream');
    promoteFilm.mockResolvedValue({ project: { id: 'mv-1', name: 'Reading room' } });
    await userEvent.click(screen.getByRole('button', { name: 'Send to Music Video' }));
    expect(screen.queryByRole('button', { name: 'song No audio yet' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'song Night drive' }));
    expect(promoteFilm).toHaveBeenCalledWith('film-9', { trackId: 'track-1' }, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open Reading room in Music Video' })).toHaveAttribute('href', '/music-video/mv-1');
  });

  it('assembles the scene, shows its renders and reports the run on the Runs tab', async () => {
    const concepts = [{ catalogId: 'desk', type: 'object', approved: true, modelBuildId: 'run-1', blenderModelId: 'bmodel-1' }];
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [], runs: [], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null, ceiling: true,
      openings: [{ wall: 'left', kind: 'door', offsetM: 0, widthM: 0.9, heightM: 2.1, sillM: 0 }, { wall: 'back', kind: 'window', offsetM: 0, widthM: 1, heightM: 1, sillM: 1 }] },
      assets: [], anchors: [], findings: [], renders: [{ shotId: 's010', label: 'Wide', path: 's010/stills/t000000001.png' }] });
    const run = { id: 'run-a', kind: 'assemble', status: 'complete', agent: null, startedAt: null, finishedAt: null, error: null, target: null, verdict: 'pass',
      attempts: [{ round: 0, attempt: 1, saved: false, notes: '', findings: [{ code: 'OVERLAP' }] }, { round: 0, attempt: 2, saved: false, changed: true, notes: '', findings: [] },
        { round: 0, attempt: 3, saved: true, notes: 'Desk by the wall.', findings: [] }],
      reviews: [{ round: 0, verdict: 'pass', findings: [] }], findings: [] };
    api.startWorldRun.mockResolvedValue(project({ concepts, conceptItems: [], runs: [{ ...run, status: 'running', verdict: undefined, attempts: [], reviews: [] }], scene }));
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByRole('img', { name: 'Wide render of the scene' })).toHaveAttribute('src', '/api/code-animation/films/film-9/blender/media?path=s010%2Fstills%2Ft000000001.png');
    expect(screen.getByText(/plain walls with 1 door, 1 window, a ceiling\./)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Assemble' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'assemble' }, { silent: true });
    expect(await screen.findByText(/Assembling the scene now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assemble' })).toBeDisabled();

    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    const layouts = await screen.findByRole('list', { name: 'Layouts' });
    expect(within(layouts).getByText(/Layout 1: failed the checks \(OVERLAP\)/)).toBeInTheDocument();
    expect(within(layouts).getByText(/Layout 2: not saved: the scene changed meanwhile/)).toBeInTheDocument();
    expect(within(layouts).getByText(/Layout 3: passed the checks and saved. Desk by the wall./)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene reviews' })).getByText(/Review 1: passes/)).toBeInTheDocument();
    expect(screen.getByText(/· the scene/)).toBeInTheDocument();
  });

  it('animates the scene from a brief and reports the beat lists and reviews on the Runs tab', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], beats: [], findings: [], renders: [] });
    const brief = 'She walks to the desk and reads.';
    const run = { id: 'run-b', kind: 'animate', status: 'complete', brief, agent: null, startedAt: null, finishedAt: null, error: null, target: null, verdict: 'needs-work',
      attempts: [{ round: 0, attempt: 1, saved: false, notes: '', findings: [{ code: 'BEAT_NOT_HOLDING' }] }, { round: 0, attempt: 2, saved: true, notes: 'Walks, then reads.', findings: [] }],
      reviews: [{ round: 0, verdict: 'needs-work', findings: [{ severity: 'minor', target: 'beat 2', summary: 'The book is small in frame.' }], beatsShown: [1, 3, 4, 6, 7, 9, 10, 12], beatCount: 12 }],
      coverage: { beatsShown: [1, 3, 4, 6, 7, 9, 10, 12], beatCount: 12 }, findings: [] };
    api.startWorldRun.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [{ ...run, status: 'running', verdict: undefined, attempts: [], reviews: [] }], scene }));
    renderAt(`/world-builder/${ID}/scene`);
    const animate = await screen.findByRole('button', { name: 'Animate' });
    expect(animate).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'What happens' }), brief);
    await userEvent.click(animate);
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'animate', brief }, { silent: true });
    expect(await screen.findByText(/Animating the scene now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Animate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Assemble' })).toBeDisabled();

    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    const lists = await screen.findByRole('list', { name: 'Beat lists' });
    expect(within(lists).getByText(/Beats 1: failed the checks \(BEAT_NOT_HOLDING\)/)).toBeInTheDocument();
    expect(within(lists).getByText(/Beats 2: passed the checks and saved. Walks, then reads./)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene reviews' })).getByText(/beat 2: The book is small in frame./)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene reviews' })).getByText(/Review 1: needs work on beats 1, 3, 4, 6, 7, 9, 10, 12 of 12/)).toBeInTheDocument();
    expect(screen.getByText(`Brief: ${brief}`)).toBeInTheDocument();
  });

  it('directs the scene: lighting by mood with a lamp, and shots framed around a subject, saved onto the revision read', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    const at = (position) => ({ position, rotationDeg: 0 });
    const read = {
      filmId: 'film-9', dataValid: true, revision: 'rev-1', direction: null, findings: [], renders: [], beats: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null },
      assets: [
        { slug: 'reader', name: 'Reader', type: 'character', sizeMeters: { x: 0.5, y: 0.3, z: 1.7 }, placement: at([0, 0, 0]) },
        { slug: 'desk-lamp', name: 'Desk lamp', type: 'object', sizeMeters: { x: 0.2, y: 0.2, z: 0.5 }, placement: at([1, 1, 0.75]) },
      ],
      anchors: [{ id: 'desk_front', label: 'At the desk', position: [0, 0, 0], facingDeg: 0, slug: null }],
    };
    api.getWorldScene.mockResolvedValue(read);
    renderAt(`/world-builder/${ID}/direct`);
    const save = await screen.findByRole('button', { name: 'Save direction' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/the scene is shot Wide, Plan and Hero/)).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'warm_desk_lamp');
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Key (× preset)' }), '0.5');
    await userEvent.click(screen.getByRole('button', { name: 'Add a lamp' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'On' }), 'desk-lamp');
    await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
    const second = within(screen.getByRole('list', { name: 'Directed shots' })).getAllByRole('listitem')[1];
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Framing' }), 'close_up');
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Subject' }), 'reader');
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Move' }), 'push_in');

    const direction = {
      lighting: { preset: 'warm_desk_lamp', key: 0.5, practicals: [{ slug: 'desk-lamp' }] },
      shots: [
        { id: 'shot-1', label: 'Shot 1', start: 0, framing: 'wide' },
        { id: 'shot-2', label: 'Shot 2', start: 2, framing: 'close_up', subject: 'reader', move: 'push_in' },
      ],
    };
    // A refusal shows the problems and keeps the edits.
    api.saveWorldDirection.mockResolvedValueOnce({ saved: false, findings: [{ severity: 'error', code: 'DIRECTION_SHOT_ORDER', target: 'shot', message: 'Shot 2 starts too soon.' }], scene: read });
    await userEvent.click(save);
    expect(api.saveWorldDirection).toHaveBeenCalledWith(ID, direction, 'rev-1', { silent: true });
    expect(within(await screen.findByRole('list', { name: 'Direction problems' })).getByText('Shot 2 starts too soon.')).toBeInTheDocument();

    api.saveWorldDirection.mockResolvedValueOnce({ saved: true, findings: [], scene: { ...read, revision: 'rev-2', direction } });
    await userEvent.click(save);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save direction' })).toBeDisabled());
    expect(screen.queryByRole('list', { name: 'Direction problems' })).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Directed shots' })).getAllByRole('listitem')).toHaveLength(2);

    // Back to the scene's first lights and its own shots: the direction is cleared.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), '');
    for (const remove of screen.getAllByRole('button', { name: /^Remove Shot/ })) await userEvent.click(remove);
    api.saveWorldDirection.mockResolvedValueOnce({ saved: true, findings: [], scene: { ...read, revision: 'rev-3' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save direction' }));
    expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, null, 'rev-2', { silent: true });
  });

  describe('while the scene moves on under the Direct tab', () => {
    const film = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    const read = (revision, direction = null) => ({ filmId: 'film-9', dataValid: true, revision, direction, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] });
    const saved = (revision, direction) => ({ saved: true, findings: [], scene: read(revision, direction) });
    const dusk = { lighting: { preset: 'dusk' } };
    const mood = () => screen.getByRole('combobox', { name: 'Mood' });
    const shotCount = () => screen.queryAllByRole('button', { name: /^Remove Shot/ }).length;
    const saveIt = () => userEvent.click(screen.getByRole('button', { name: 'Save direction' }));
    const refusal = Object.assign(new Error('The scene changed'), { code: 'WORLD_SCENE_CHANGED', status: 409 });
    const shotOne = { shots: [{ id: 'shot-1', label: 'Shot 1', start: 0, framing: 'wide' }] };
    beforeEach(async () => {
      api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [{ id: 'run-a', kind: 'assemble', status: 'running' }], scene: film }));
      api.getWorldScene.mockResolvedValue(read('rev-1', dusk));
      renderAt(`/world-builder/${ID}/direct`);
      await screen.findByRole('combobox', { name: 'Mood' });
    });

    it('keeps the edits made during an assembly and saves them onto the scene it left', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      api.getWorldScene.mockResolvedValue(read('rev-2', dusk));
      await changed();
      expect(shotCount()).toBe(1);
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-3', { ...dusk, ...shotOne }));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenCalledWith(ID, { lighting: { preset: 'dusk', practicals: [] }, ...shotOne }, 'rev-2', { silent: true });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save direction' })).toBeDisabled());

      // With nothing unsaved the tab follows the scene.
      api.getWorldScene.mockResolvedValue(read('rev-4', { lighting: { preset: 'noir' } }));
      await changed();
      await waitFor(() => expect(mood()).toHaveValue('noir'));
      expect(shotCount()).toBe(0);
    });

    it('keeps unsaved shots and the three briefs across tab switches, and asks before dropping them for another world', async () => {
      const typeBrief = async (tab, box, text) => {
        await userEvent.click(screen.getByRole('tab', { name: tab }));
        await userEvent.type(await screen.findByRole('textbox', { name: box }), text);
      };
      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Direction' }), 'Push in at dusk.');
      await typeBrief('Scene', 'What happens', 'She sits.');
      await typeBrief('Concepts', 'Brief', 'A porter.');
      await userEvent.click(screen.getByRole('tab', { name: 'Direct' }));
      expect(await screen.findByRole('button', { name: 'Remove Shot 1' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save direction' })).toBeEnabled();
      expect(screen.getByRole('textbox', { name: 'Direction' })).toHaveValue('Push in at dusk.');
      await userEvent.click(screen.getByRole('tab', { name: 'Scene' }));
      expect(await screen.findByRole('textbox', { name: 'What happens' })).toHaveValue('She sits.');
      await userEvent.click(screen.getByRole('tab', { name: 'Concepts' }));
      expect(await screen.findByRole('textbox', { name: 'Brief' })).toHaveValue('A porter.');

      api.listWorldProjects.mockResolvedValue([project({ id: 'world-2', name: 'Workshop' })]);
      await userEvent.click(screen.getByRole('link', { name: 'All projects' }));
      const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
      expect(within(leave).getByText(/unsaved shots and lights and agent briefs\?/)).toBeInTheDocument();
      expect(location()).toBe(`/world-builder/${ID}/concepts`);
      await userEvent.click(within(leave).getByRole('button', { name: 'Discard' }));
      await userEvent.click(await screen.findByRole('link', { name: /Workshop/ }));
      await userEvent.click(await screen.findByRole('tab', { name: 'Direct' }));
      await screen.findByRole('button', { name: 'Add a shot' });
      expect(shotCount()).toBe(0);
      expect(screen.getByRole('textbox', { name: 'Direction' })).toHaveValue('');
    });

    it('saves once more when only the rest of the scene changed since it was read', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      api.saveWorldDirection.mockRejectedValueOnce(refusal).mockResolvedValueOnce(saved('rev-3', shotOne));
      api.getWorldScene.mockResolvedValue(read('rev-2', dusk));
      await saveIt();
      expect(api.saveWorldDirection.mock.calls.map((call) => call[2])).toEqual(['rev-1', 'rev-2']);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save direction' })).toBeDisabled());
    });

    it('asks which direction to keep when the direction itself changed, and either one can be saved', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      api.saveWorldDirection.mockRejectedValueOnce(refusal);
      api.getWorldScene.mockResolvedValue(read('rev-2', { lighting: { preset: 'noir' } }));
      await saveIt();
      expect(await screen.findByText(/direction was changed somewhere else/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save direction' })).toBeDisabled();
      expect(shotCount()).toBe(1);
      await userEvent.click(screen.getByRole('button', { name: 'Keep my edits' }));
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-3', shotOne));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'dusk', practicals: [] }, ...shotOne }, 'rev-2', { silent: true });
      await waitFor(() => expect(mood()).toHaveValue(''));

      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      api.getWorldScene.mockResolvedValue(read('rev-4', { lighting: { preset: 'noir' } }));
      await changed();
      await userEvent.click(await screen.findByRole('button', { name: 'Use the new direction' }));
      expect(mood()).toHaveValue('noir');
      expect(shotCount()).toBe(0);
      expect(screen.queryByText(/direction was changed somewhere else/)).toBeNull();
      await userEvent.selectOptions(mood(), 'studio');
      // Undo goes back to the newest scene read, not the first one.
      await userEvent.click(screen.getByRole('button', { name: 'Undo edits' }));
      expect(mood()).toHaveValue('noir');
      await userEvent.selectOptions(mood(), 'studio');
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-5', { lighting: { preset: 'studio' } }));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'studio', practicals: [] } }, 'rev-4', { silent: true });
    });
  });

  it('starts the director from an instruction once edits are saved, and reports its run on the Runs tab', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, revision: 'rev-1', direction: null, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] });
    const brief = 'Warm dusk light, and push in on the desk.';
    const run = { id: 'run-d', kind: 'direct', status: 'complete', brief, agent: null, startedAt: null, finishedAt: '2026-01-01T00:01:00.000Z', error: null, target: null, verdict: 'pass',
      attempts: [{ round: 0, attempt: 1, saved: true, notes: 'Dusk, then a push-in.', findings: [] }],
      reviews: [{ round: 0, verdict: 'pass', findings: [], shotsShown: [1, 2], shotCount: 2 }], coverage: { shotsShown: [1, 2], shotCount: 2 }, findings: [] };
    api.startWorldRun.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [{ ...run, status: 'running', finishedAt: null, verdict: undefined, attempts: [], reviews: [] }], scene }));
    renderAt(`/world-builder/${ID}/direct`);
    const go = await screen.findByRole('button', { name: 'Direct' });
    await userEvent.type(screen.getByRole('textbox', { name: 'Direction' }), brief);
    // Unsaved edits hold the director back: it works from the saved direction.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'dusk');
    expect(go).toBeDisabled();
    expect(screen.getByText(/Save or undo your edits below first/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo edits' }));
    expect(go).toBeEnabled();
    await userEvent.click(go);
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'direct', brief }, { silent: true });
    expect(await screen.findByText(/Directing the scene now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Direct' })).toBeDisabled();
    // Nothing can be edited while the director works, so its result never replaces an edit made meanwhile.
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add a shot' })).toBeDisabled();

    // Minutes later the run finishes: the tab reads the director's direction and says the review saw a sample.
    const sampled = { ...run, coverage: { shotsShown: [1, 3], shotCount: 5 } };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [sampled], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, revision: 'rev-2', direction: { lighting: { preset: 'dusk' } }, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] });
    await changed();
    expect(await screen.findByText(/Last directed and passed review on shots 1, 3 of 5\./)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Mood' })).toHaveValue('dusk'));
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeEnabled();

    // A save in flight locks the editor too, until its answer is adopted.
    let answer;
    api.saveWorldDirection.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'noir');
    await userEvent.click(screen.getByRole('button', { name: 'Save direction' }));
    expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'noir', practicals: [] } }, 'rev-2', { silent: true });
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeDisabled();
    await act(async () => answer({ saved: true, findings: [], scene: { filmId: 'film-9', dataValid: true, revision: 'rev-3', direction: { lighting: { preset: 'noir' } }, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] } }));
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeEnabled();

    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    const lists = await screen.findByRole('list', { name: 'Directions' });
    expect(within(lists).getByText(/Direction 1: passed the checks and saved. Dusk, then a push-in./)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Scene reviews' })).getByText(/Review 1: passes/)).toBeInTheDocument();
  });

  it('holds Assemble and Animate while the director works on the scene, and says so', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    const world = (status) => project({ concepts: [], conceptItems: [], runs: [{ id: 'run-d', kind: 'direct', status }], scene });
    api.getWorldProject.mockResolvedValue(world('running'));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] });
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByText(/The director is working on the scene now/)).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'What happens' }), 'She sits.');
    for (const name of ['Assemble', 'Animate']) expect(screen.getByRole('button', { name })).toBeDisabled();
    api.getWorldProject.mockResolvedValue(world('complete'));
    await changed();
    await waitFor(() => expect(screen.queryByText(/The director is working/)).toBeNull());
    for (const name of ['Assemble', 'Animate']) expect(screen.getByRole('button', { name })).toBeEnabled();
  });

  it('says when the scene film\'s own code was edited and refreshes the starter on request', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    const base = { filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] };
    api.getWorldScene.mockResolvedValue({ ...base, starter: { edited: ['kit/stage.py'] } });
    api.refreshWorldSceneStarter.mockResolvedValue({ ...base, starter: { edited: [] } });
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByText(/own code was edited \(kit\/stage.py\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assemble' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Replace the edited files with the current starter' }));
    expect(api.refreshWorldSceneStarter).toHaveBeenCalledWith(ID, { silent: true });
    await waitFor(() => expect(screen.queryByText(/own code was edited/)).toBeNull());
    expect(screen.getByRole('button', { name: 'Assemble' })).toBeEnabled();
  });

  it('asks before leaving with a brief no run was started with, and not once it was sent', async () => {
    api.startWorldRun.mockResolvedValue(project({ runs: [{ id: 'run-c', kind: 'concept', status: 'running', brief: 'A porter.' }] }));
    renderAt(`/world-builder/${ID}/concepts`);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Brief' }), 'A porter.');
    await userEvent.click(screen.getByRole('link', { name: 'All projects' }));
    const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
    await userEvent.click(within(leave).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox', { name: 'Brief' })).toHaveValue('A porter.');
    await userEvent.click(screen.getByRole('button', { name: 'Design' }));
    await userEvent.click(screen.getByRole('link', { name: 'All projects' }));
    await waitFor(() => expect(location()).toBe('/world-builder'));
  });

  it('holds the build of an item without pictures and links to where to add one, but builds an item left out of Build all', async () => {
    const item = (id, name, views) => ({ id, name, type: 'object', imageKey: null, views, passingMaps: {}, models: 0, staleModels: 0, dimensions: null });
    const concept = (id, approved, views) => ({ catalogId: id, type: 'object', approved, modelBuildId: null, item: item(id, id, views) });
    api.getWorldProject.mockResolvedValue(project({ conceptItems: [concept('stool', true, []), concept('lamp', false, ['front'])] }));
    renderAt(`/world-builder/${ID}/concepts`);
    const row = async (name) => within((await screen.findByRole('link', { name })).closest('li'));
    const stool = await row('stool');
    expect(stool.getByRole('button', { name: 'Build model' })).toBeDisabled();
    expect(stool.getByRole('link', { name: 'Add a picture on its 3D tab first' })).toHaveAttribute('href', '/objects/stool/3d');
    const lamp = await row('lamp');
    expect(lamp.getByRole('checkbox', { name: 'Leave out of Build all' })).toBeChecked();
    expect(lamp.getByRole('button', { name: 'Build model' })).toBeEnabled();
    expect(lamp.queryByText(/Add a picture/)).toBeNull();
  });

  it('holds Assemble, Animate and Direct while Blender is not ready, and says so', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], tool: { ready: false, reason: 'It was not checked yet.' }, scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] });
    renderAt(`/world-builder/${ID}/scene`);
    await userEvent.type(await screen.findByRole('textbox', { name: 'What happens' }), 'She sits.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Update from concepts' })).toBeEnabled());
    for (const name of ['Assemble', 'Animate']) expect(screen.getByRole('button', { name })).toBeDisabled();
    await userEvent.click(screen.getByRole('tab', { name: 'Direct' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'Direction' }), 'Push in.');
    expect(screen.getByRole('button', { name: 'Direct' })).toBeDisabled();
    expect(screen.getByText(/not ready on this machine/)).toBeInTheDocument();
  });

  it('offers Make scene again once the scene film was deleted', async () => {
    const concepts = [{ catalogId: 'desk', blenderModelId: 'bmodel-1' }];
    const world = (filmId) => project({ concepts, conceptItems: [], runs: [], scene: { filmId, createdAt: '2026-01-01T00:00:00.000Z' } });
    api.getWorldProject.mockResolvedValue(world('film-gone'));
    api.getWorldScene.mockRejectedValue(Object.assign(new Error('The scene film was deleted. Make the scene again.'), { code: 'WORLD_SCENE_FILM_MISSING', status: 409 }));
    renderAt(`/world-builder/${ID}/direct`);
    expect(await screen.findByText(/The scene film was deleted/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Scene tab' }));
    const make = await screen.findByRole('button', { name: 'Make scene' });
    api.createWorldScene.mockResolvedValue(world('film-new'));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-new', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] });
    await userEvent.click(make);
    expect(await screen.findByRole('link', { name: 'Open the scene film' })).toHaveAttribute('href', '/code-animation/production/films/film-new');
    await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete project' }));
    expect(screen.getByText(/its scene film stays in Productions/)).toBeInTheDocument();
  });

  it('holds Make scene until a concept has a built model', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [] }));
    api.getWorldScene.mockResolvedValue({ filmId: null, assets: [], anchors: [], room: null, findings: [], dataValid: null });
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByRole('button', { name: 'Make scene' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Concepts tab' })).toHaveAttribute('href', `/world-builder/${ID}/concepts`);
  });

  it('holds the build until Blender is ready, and says so', async () => {
    const lamp = { catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null };
    const item = { id: 'lamp', name: 'Desk lamp', type: 'object', imageKey: null, views: ['front'], passingMaps: { depth: 0, normals: 0, mask: 0 }, models: 0, staleModels: 0, dimensions: null };
    api.getWorldProject.mockResolvedValue(project({ concepts: [lamp], conceptItems: [{ ...lamp, item }], tool: { ready: false, reason: 'Not trusted' } }));
    renderAt(`/world-builder/${ID}/concepts`);
    const button = await screen.findByRole('button', { name: 'Build model' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', expect.stringContaining('Blender cannot build models on this computer yet'));
  });

  it('previews and starts a check, then improves, stops and checks again from the history', async () => {
    const lamp = { catalogId: 'lamp', type: 'object', approved: true, modelBuildId: null };
    const lampItem = { ...lamp, item: { id: 'lamp', name: 'Desk lamp', type: 'object', views: ['front'], passingMaps: {}, models: 0, staleModels: 0, dimensions: null } };
    const target = { type: 'concept', catalogId: 'lamp' };
    const reviewRun = { id: 'run-1', kind: 'review', status: 'complete', verdict: 'needs-work', agent: { providerId: 'example-cli', model: null, effort: 'high' },
      startedAt: '2026-01-01T00:00:00.000Z', target, prompt: 'Review this',
      findings: [{ severity: 'blocker', target: 'side normal map', summary: 'Shows the photo.', suggestedFix: 'Make a new one.' }] };
    const base = { concepts: [lamp], conceptItems: [lampItem], runs: [] };
    api.getWorldProject.mockResolvedValue(project(base));
    renderAt(`/world-builder/${ID}/runs`);
    expect(await screen.findByRole('link', { name: 'Who does the work' })).toHaveAttribute('href', `/world-builder/${ID}/overview`);

    api.composeWorldRun.mockResolvedValue({ agent: { providerId: 'example-cli', model: null, effort: 'high' }, prompt: 'Review the lamp exactly', images: [{ label: 'front view', mediaKey: 'front.png' }] });
    await userEvent.click(screen.getByRole('button', { name: 'Preview prompt' }));
    expect(api.composeWorldRun).toHaveBeenCalledWith(ID, { kind: 'review', target }, { silent: true });
    expect(await screen.findByText('Review the lamp exactly')).toBeInTheDocument();

    api.startWorldRun.mockResolvedValueOnce(project({ ...base, runs: [reviewRun] }));
    await userEvent.click(screen.getByRole('button', { name: 'Check it' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'review', target }, { silent: true });
    expect(await screen.findByText(/side normal map: Shows the photo/)).toBeInTheDocument();

    const improveRun = { id: 'run-2', kind: 'improve', status: 'running', agent: null, startedAt: '2026-01-01T00:01:00.000Z', target, parentRunId: 'run-1' };
    api.startWorldRun.mockResolvedValueOnce(project({ ...base, runs: [reviewRun, improveRun] }));
    await userEvent.click(screen.getByRole('button', { name: 'Improve' }));
    expect(api.startWorldRun).toHaveBeenLastCalledWith(ID, { kind: 'improve', target, parentRunId: 'run-1' }, { silent: true });

    api.cancelWorldRun.mockResolvedValue(project({ ...base, runs: [reviewRun, { ...improveRun, status: 'canceled' }] }));
    await userEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    expect(api.cancelWorldRun).toHaveBeenCalledWith(ID, 'run-2', { silent: true });

    api.followUpWorldRun.mockResolvedValue(project({ ...base, runs: [reviewRun, { ...improveRun, status: 'canceled' }] }));
    await userEvent.click(screen.getByRole('button', { name: 'AI to use: Active provider: Codex CLI' }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Check again' })[1]);
    expect(api.followUpWorldRun).toHaveBeenCalledWith(ID, 'run-1', { agent: { providerId: 'example-cli', model: null, effort: 'high' } }, { silent: true });
  });

  it('designs concepts from a brief, then saves one to the catalog and into the world', async () => {
    const record = { type: 'character', name: 'Night porter', payload: { physicalDescription: 'Grey wool coat.', dimensions: { heightM: 1.85 } }, tags: [], universeId: 'u1' };
    const proposal = { type: 'character', name: 'Night porter', description: 'Grey wool coat.', dimensions: { heightM: 1.85 }, record, catalogId: null };
    const designRun = { id: 'run-c', kind: 'concept', status: 'complete', agent: null, startedAt: '2026-01-01T00:00:00.000Z', target: null, brief: 'Night desk staff', proposals: [proposal] };
    const base = { concepts: [], conceptItems: [], roles: {}, runs: [], style: { universeId: 'u1', moodBoardId: null, styleSnapshot: null } };
    api.getWorldProject.mockResolvedValue(project(base));
    renderAt(`/world-builder/${ID}/concepts`);
    await userEvent.type(await screen.findByLabelText('Brief'), 'Night desk staff');
    await userEvent.selectOptions(screen.getByLabelText('Kind'), 'character');
    api.composeWorldRun.mockResolvedValue({ agent: null, prompt: 'Design for the night desk', images: [] });
    await userEvent.click(screen.getByRole('button', { name: 'Preview prompt' }));
    expect(api.composeWorldRun).toHaveBeenCalledWith(ID, { kind: 'concept', brief: 'Night desk staff', conceptType: 'character' }, { silent: true });
    expect(await screen.findByText('Design for the night desk')).toBeInTheDocument();

    api.startWorldRun.mockResolvedValue(project({ ...base, runs: [designRun] }));
    await userEvent.click(screen.getByRole('button', { name: 'Design' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'concept', brief: 'Night desk staff', conceptType: 'character' }, { silent: true });
    expect(await screen.findByText('Grey wool coat.')).toBeInTheDocument();

    const porter = { catalogId: 'porter', type: 'character', approved: true, modelBuildId: null };
    api.saveWorldProposal.mockResolvedValue(project({ ...base, concepts: [porter],
      conceptItems: [{ ...porter, item: { id: 'porter', name: 'Night porter', type: 'character', imageKey: null, views: [], passingMaps: {}, models: 0, staleModels: 0, dimensions: { heightM: 1.85 } } }],
      runs: [{ ...designRun, proposals: [{ ...proposal, catalogId: 'porter' }] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Save to catalog' }));
    expect(api.saveWorldProposal).toHaveBeenCalledWith(ID, 'run-c', 0, { silent: true });
    expect(createCatalogIngredient).not.toHaveBeenCalled();
    expect(await screen.findByText('Saved · open its 3D tab')).toBeInTheDocument();
  });

  it('keeps an older design run in view while it has a proposal left to save', async () => {
    const run = (n, catalogId) => ({ id: `run-${n}`, kind: 'concept', status: 'complete', agent: null, startedAt: null, target: null, brief: `Brief ${n}`,
      proposals: [{ type: 'object', name: `Thing ${n}`, description: 'A thing.', record: {}, catalogId }] });
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], roles: {},
      runs: [run(1, null), run(2, 'saved-2'), run(3, 'saved-3'), run(4, 'saved-4'), run(5, 'saved-5')] }));
    renderAt(`/world-builder/${ID}/concepts`);
    expect(await screen.findByText('Brief: Brief 1')).toBeInTheDocument();
    expect(screen.queryByText('Brief: Brief 2')).not.toBeInTheDocument();
    expect(screen.getByText('Brief: Brief 5')).toBeInTheDocument();
  });

  it('folds the design form once the world has concepts, unless a proposal is left to save', async () => {
    const lamp = { catalogId: 'lamp', type: 'object', approved: false, modelBuildId: null };
    const item = { id: 'lamp', name: 'Desk lamp', type: 'object', imageKey: null, views: [], passingMaps: {}, models: 0, staleModels: 0, dimensions: null };
    const base = { concepts: [lamp], conceptItems: [{ ...lamp, item }], roles: {} };
    api.getWorldProject.mockResolvedValue(project({ ...base, runs: [] }));
    const first = renderAt(`/world-builder/${ID}/concepts`);
    const toggle = await screen.findByRole('button', { name: 'Design new cast, objects and environments' });
    expect(screen.queryByLabelText('Brief')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByLabelText('Brief')).toBeInTheDocument();
    first.unmount();

    api.getWorldProject.mockResolvedValue(project({ ...base, runs: [{ id: 'run-c', kind: 'concept', status: 'complete', agent: null, startedAt: null, target: null, brief: 'Seats',
      proposals: [{ type: 'object', name: 'Stool', description: 'A stool.', record: {}, catalogId: null }] }] }));
    renderAt(`/world-builder/${ID}/concepts`);
    expect(await screen.findByRole('button', { name: 'Save to catalog' })).toBeInTheDocument();
  });

  it('asks once who does the work, holds the start buttons until then, and takes the suggestion for every job', async () => {
    const blocked = { error: 'Example TUI, the active provider, cannot do it.' };
    const suggestedAgent = { providerId: 'codex', model: 'gpt-x', effort: 'high' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], agents: everyJob(blocked), suggestedAgent }));
    renderAt(`/world-builder/${ID}/concepts`);
    const notice = within(await screen.findByRole('region', { name: 'Who should do the work?' }));
    expect(notice.getByText(/No job has an AI yet\. Example TUI, the active provider, cannot do it\./)).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Brief' }), 'A porter.');
    expect(screen.getByRole('button', { name: 'Design' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Choose an AI' })).toHaveAttribute('href', `/world-builder/${ID}/overview`);
    expect(api.updateWorldProject).not.toHaveBeenCalled();

    const world = { ...codex, source: 'world' };
    api.updateWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], agent: suggestedAgent, agents: everyJob(world) }));
    expect(notice.getByRole('button', { name: 'AI for every job: codex' })).toBeInTheDocument();
    await userEvent.click(notice.getByRole('button', { name: 'Use this AI' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { agent: suggestedAgent }, { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Design' })).toBeEnabled());
    expect(screen.queryByRole('region', { name: 'Who should do the work?' })).toBeNull();

    // An AI for one run is a choice too, and a world where some jobs have an AI names the others.
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], agents: { ...everyJob(world), concept: blocked, modeler: blocked } }));
    await changed();
    expect(await screen.findByText(/These jobs have no AI yet: Ideas, Modeling\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Design' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'AI to use: Nobody yet' }));
    expect(screen.getByRole('button', { name: 'Design' })).toBeEnabled();
  });
});
