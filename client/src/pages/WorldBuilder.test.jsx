/** World Builder's list and workspace through their real routes; only the API modules and the socket are doubled. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';
import { itemPath } from '../../../server/lib/worldBuilder/itemPath.js';
import { recordVisit } from '../lib/navWorkingSet.js';
import { WORLD_BUILDER_TABS, WORLD_ROLES } from '../lib/worldBuilder.js';

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({ default: {
  on: (event, fn) => { if (!socketHandlers.has(event)) socketHandlers.set(event, new Set()); socketHandlers.get(event).add(fn); },
  off: (event, fn) => socketHandlers.get(event)?.delete(fn),
  emit: vi.fn(),
} }));
vi.mock('../services/apiWorldBuilder.js', () => ({
  listWorldProjects: vi.fn(), createWorldProject: vi.fn(), getWorldProject: vi.fn(), updateWorldProject: vi.fn(), deleteWorldProject: vi.fn(),
  editWorldItem: vi.fn(), addWorldConcept: vi.fn(), updateWorldConcept: vi.fn(), removeWorldConcept: vi.fn(),
  setWorldRoles: vi.fn(), composeWorldRun: vi.fn(), startWorldRun: vi.fn(), cancelWorldRun: vi.fn(), followUpWorldRun: vi.fn(), buildAllWorldConcepts: vi.fn(),
  saveWorldProposal: vi.fn(), getWorldScene: vi.fn(), createWorldScene: vi.fn(), refreshWorldSceneStarter: vi.fn(), addNewWorldSceneModels: vi.fn(), updateWorldSceneModel: vi.fn(), setWorldSceneOutdoors: vi.fn(),
  saveWorldPlacements: vi.fn(), saveWorldBeats: vi.fn(), saveWorldDirection: vi.fn(), setWorldConceptModel: vi.fn(),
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
vi.mock('../services/apiCatalog', () => ({ listCatalogIngredients: vi.fn(async () => ({ items: [{ id: 'lamp', name: 'Lamp' }] })) }));
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => [
  { id: 'track-1', title: 'Night drive', audioFilename: 'night.mp3' }, { id: 'track-2', title: 'No audio yet', audioFilename: null },
]) }));
vi.mock('../components/music/AlbumTrackPicker', () => ({ default: ({ open, tracks, onAdd }) => (open
  ? <div>{tracks.map((track) => <button key={track.id} type="button" onClick={() => onAdd([track])}>song {track.title}</button>)}</div> : null) }));
vi.mock('../services/apiCodeAnimation.js', async (original) => {
  const real = await original();
  return {
    ...real, promoteFilm: vi.fn(), codeAnimationFilmApi: { ...real.codeAnimationFilmApi, getMusicVideoBlender: vi.fn() },
    getCodeAnimationExecution: vi.fn(), findCodeAnimationBlender: vi.fn(), updateCodeAnimationExecutionTools: vi.fn(), probeCodeAnimationExecution: vi.fn(),
  };
});
vi.mock('../hooks/useImageRenderSettings', () => ({ default: () => ({
  backends: [{ id: 'codex', label: 'Codex' }, { id: 'gemini', label: 'Gemini' }], imageCfg: { mode: 'codex' },
}) }));
vi.mock('../services/apiUniverseBuilder.js', () => ({
  listUniverseNames: vi.fn(async () => [{ id: 'u1', name: 'Paper City' }]), listUniverseStyles: vi.fn(async () => []),
}));
vi.mock('../services/apiMoodBoard.js', () => ({ listMoodBoardNames: vi.fn(async () => [{ id: 'b1', name: 'Dusk' }]) }));
import { listCatalogIngredients } from '../services/apiCatalog';
import * as api from '../services/apiWorldBuilder.js';
import { codeAnimationFilmApi, findCodeAnimationBlender, getCodeAnimationExecution, probeCodeAnimationExecution, promoteFilm, updateCodeAnimationExecutionTools } from '../services/apiCodeAnimation.js';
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
/** A linked item as the server describes it, with its five steps. */
const worldItem = (item, runs = []) => {
  const full = { imageKey: null, description: '', pictures: {}, maps: [], views: [], dimensions: null, ...item };
  return { ...full, path: itemPath(full, runs) };
};
const says = (event, payload) => act(async () => { for (const fn of socketHandlers.get(event) || []) fn(payload); });
const changed = () => says('world-project:changed', { id: ID });
/** The scene film as its own page's server describes it: two shots, and what is rendered of them. */
const filmState = (extra = {}) => ({
  settings: { fps: 24 }, timeline: { durationSec: 4 }, audioUrl: null, renders: {}, jobs: [], finalStale: null, acceptedOutput: null,
  manifest: { shots: [{ id: 's010', label: 'Wide', start: 0, end: 2, frames: 48 }, { id: 's020', label: 'Reader', start: 2, end: 4, frames: 48 }] }, ...extra,
});
const rendered = (quality, ids = ['s010', 's020']) => Object.fromEntries(ids.map((id) => [id, { [quality]: { complete: true, stale: false, file: `${id}/${quality}.mp4`, finishedAt: '2026-01-01T00:00:00.000Z' } }]));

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
  codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue(filmState());
});

describe('World Builder list', () => {
  it('creates a project and opens it', async () => {
    api.listWorldProjects.mockResolvedValue([]);
    api.createWorldProject.mockResolvedValue(project());
    renderAt('/world-builder');
    expect(await screen.findByText('No worlds yet')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Name'), 'Reading room');
    await userEvent.click(screen.getByRole('button', { name: 'New world' }));
    expect(api.createWorldProject).toHaveBeenCalledWith({ name: 'Reading room' }, { silent: true });
    await waitFor(() => expect(location()).toBe(`/world-builder/${ID}/assets`));
  });

  it('shows a project made elsewhere, and a failed read as an error instead of an empty list', async () => {
    api.listWorldProjects.mockRejectedValueOnce(new Error('offline'));
    renderAt('/world-builder');
    expect(await screen.findByText(/offline/)).toBeInTheDocument();
    expect(screen.queryByText('No worlds yet')).not.toBeInTheDocument();
    api.listWorldProjects.mockResolvedValue([project({ pictures: ['lamp.png'] })]);
    await changed();
    const link = await screen.findByRole('link', { name: /Reading room/ });
    expect(link).toHaveAttribute('href', `/world-builder/${ID}/assets`);
    expect(link.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/lamp.webp');
  });

  it.each(WORLD_BUILDER_TABS.map((tab) => tab.id))('offers %s in navigation and opens it for the chosen project', async (tab) => {
    expect(NAV_COMMANDS.some((command) => command.path === `/world-builder/${tab}`)).toBe(true);
    renderAt(`/world-builder/${tab}`);
    expect(await screen.findByRole('link', { name: /Reading room/ })).toHaveAttribute('href', `/world-builder/${ID}/${tab}`);
  });
});

describe('World Project workspace', () => {
  it('renames the project and keeps an unsaved edit across a tab switch', async () => {
    renderAt(`/world-builder/${ID}/settings`);
    const name = await screen.findByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Library');
    await userEvent.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(location()).toBe(`/world-builder/${ID}/runs`);
    await userEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Library');
    await userEvent.click(screen.getByRole('button', { name: 'Save details' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { name: 'Library', description: 'A quiet room' }, { silent: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'Library' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save details' })).toBeDisabled();
  });

  it.each([['concepts', 'assets'], ['overview', 'settings']])('keeps the old %s link working', async (old, current) => {
    renderAt(`/world-builder/${ID}/${old}?from=bookmark`);
    await screen.findByRole('heading', { name: 'Reading room' });
    expect(location()).toBe(`/world-builder/${ID}/${current}`);
  });

  it('chooses where the world\'s views and maps come from, including depth on this machine', async () => {
    api.updateWorldProject.mockResolvedValue(project({ depthProvider: 'local-depth' }));
    renderAt(`/world-builder/${ID}/settings`);
    const source = await screen.findByLabelText('Make views and maps with');
    expect(source).toHaveValue('gemini');
    await userEvent.selectOptions(source, 'local-depth');
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { depthProvider: 'local-depth' }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Make views and maps with')).toHaveValue('local-depth'));
  });

  it('says that the source of views and maps is switched off, and switches to one that is on', async () => {
    api.getWorldProject.mockResolvedValue(project({ depthProvider: 'grok', mapSource: { id: 'grok', ready: false, reason: 'Grok is switched off for making images.' } }));
    api.updateWorldProject.mockResolvedValue(project({ depthProvider: 'codex', mapSource: { id: 'codex', ready: true, reason: null } }));
    renderAt(`/world-builder/${ID}/settings`);
    expect(await screen.findByText(/Grok is switched off for making images/)).toBeInTheDocument();
    expect(screen.getByLabelText('Make views and maps with')).toHaveValue('grok');
    await userEvent.click(screen.getByRole('button', { name: 'Use Codex' }));
    expect(api.updateWorldProject).toHaveBeenCalledWith(ID, { depthProvider: 'codex' }, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Make views and maps with')).toHaveValue('codex'));
    expect(screen.queryByText(/is switched off/)).toBeNull();
  });

  it('says who does each job, takes one AI for every job or another for a single job, and says why a job\'s own AI cannot do it', async () => {
    renderAt(`/world-builder/${ID}/settings`);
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
    renderAt(`/world-builder/${ID}/settings`);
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
    renderAt(`/world-builder/${ID}/settings`);
    await userEvent.type(await screen.findByLabelText('Name'), ' two');
    await userEvent.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save details' })).toBeEnabled());
    expect(screen.getByLabelText('Name')).toHaveValue('Reading room two');
  });

  describe('Blender is not ready', () => {
    const execution = (blender, ready = false) => ({ platform: 'darwin', tools: { blender: { engine: 'CYCLES', ...blender } }, lanes: { blender: { ready, reason: ready ? null : 'Blender did not render the test scene.' } } });
    beforeEach(() => api.getWorldProject.mockResolvedValue(project({ tool: { ready: false, reason: 'Needs Trusted local mode.' } })));

    it('says why and links to its setup when there is nothing to offer', async () => {
      // Someone who may not change the setup gets no path.
      getCodeAnimationExecution.mockResolvedValue(execution({}));
      renderAt(`/world-builder/${ID}/scene`);
      expect(await screen.findByText(/Needs Trusted local mode/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open Blender setup' })).toHaveAttribute('href', '/code-animation/production#blender-execution');
      expect(screen.queryByRole('button', { name: /Blender/ })).toBeNull();
      expect(findCodeAnimationBlender).not.toHaveBeenCalled();
    });

    it('sets up the Blender on this computer in one click, and says when its check fails', async () => {
      getCodeAnimationExecution.mockResolvedValue(execution({ executable: null }));
      findCodeAnimationBlender.mockResolvedValue({ candidates: [{ executable: '/Applications/Example.app/Blender', version: '5.2.3' }] });
      probeCodeAnimationExecution.mockResolvedValueOnce(execution({}));
      renderAt(`/world-builder/${ID}/scene`);
      await userEvent.click(await screen.findByRole('button', { name: 'Use Blender 5.2.3' }));
      expect(updateCodeAnimationExecutionTools).toHaveBeenCalledWith(
        { blender: { executable: '/Applications/Example.app/Blender', executionMode: 'trusted-local', engine: 'CYCLES' } }, { silent: true });
      expect(await screen.findByRole('alert')).toHaveTextContent('Blender did not render the test scene.');

      probeCodeAnimationExecution.mockResolvedValueOnce(execution({}, true));
      api.getWorldProject.mockResolvedValue(project());
      await userEvent.click(screen.getByRole('button', { name: 'Use Blender 5.2.3' }));
      await waitFor(() => expect(screen.queryByText(/Blender cannot build models yet/)).toBeNull());
    });
  });

  it('deletes after a confirmation and returns to the list, with unsaved edits too', async () => {
    api.deleteWorldProject.mockResolvedValue({ ok: true });
    renderAt(`/world-builder/${ID}/settings`);
    await userEvent.type(await screen.findByLabelText('Name'), ' two');
    await userEvent.click(await screen.findByRole('button', { name: 'Delete world' }));
    expect(api.deleteWorldProject).not.toHaveBeenCalled();
    await userEvent.click(within(screen.getByRole('group', { name: /Confirm deleting/ })).getByRole('button', { name: 'Delete' }));
    expect(api.deleteWorldProject).toHaveBeenCalledWith(ID, { silent: true });
    await waitFor(() => expect(location()).toBe('/world-builder'));
  });

  it('follows a change made elsewhere, including a deletion', async () => {
    renderAt(`/world-builder/${ID}/settings`);
    await screen.findByRole('heading', { level: 1, name: 'Reading room' });
    api.getWorldProject.mockResolvedValue(project({ name: 'Library' }));
    await changed();
    expect(await screen.findByRole('heading', { level: 1, name: 'Library' })).toBeInTheDocument();
    api.getWorldProject.mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    await changed();
    expect(await screen.findByText('This world no longer exists.')).toBeInTheDocument();
  });

  it('makes the scene once an item has a model, then lists what is in it, its problems and what happens, and takes in new models', async () => {
    const concepts = [{ catalogId: 'desk', type: 'object', approved: true, modelBuildId: 'run-1', blenderModelId: 'bmodel-1' }];
    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [{ ...concepts[0], item: { name: 'Writing desk', model: { id: 'bmodel-1' } } }], runs: [] }));
    api.getWorldScene.mockResolvedValue({ filmId: null, assets: [], anchors: [], room: null, findings: [], dataValid: null });
    const room = { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null };
    const desk = { slug: 'writing-desk', catalogId: 'desk', name: 'Writing desk', type: 'object', sizeMeters: { x: 1.2, y: 0.6, z: 0.75 },
      placement: { slug: 'writing-desk', position: [0, 1, 0], rotationDeg: 30, tip: { toward: 'back', deg: 90 } }, copied: true, updateAvailable: true };
    const scene = { filmId: 'film-9', dataValid: true, room, assets: [desk],
      anchors: [{ id: 'desk_chair', label: 'Desk chair', position: [0, 0.4, 0], facingDeg: 180, slug: 'writing-desk' }],
      findings: [{ severity: 'error', code: 'FLOATING', target: 'writing-desk', message: 'Writing desk floats 0.10 m above the floor with nothing under it.' }],
      beats: [{ index: 0, kind: 'use', prop: 'writing-desk', action: 'open', start: 0, end: 1 }, { index: 1, kind: 'use', prop: 'writing-desk', action: 'open', reverse: true, start: 1, end: 2.5 }] };
    const lamp = { catalogId: 'lamp', type: 'object', item: { name: 'Brass lamp', model: { id: 'bmodel-2', renders: {} } } };
    api.createWorldScene.mockResolvedValue(project({ concepts, conceptItems: [{ ...concepts[0], item: { name: 'Writing desk', model: { id: 'bmodel-1' } } }, lamp], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    renderAt(`/world-builder/${ID}/scene`);
    api.getWorldScene.mockResolvedValue(scene);
    await userEvent.click(await screen.findByRole('button', { name: 'Make scene' }));
    expect(api.createWorldScene).toHaveBeenCalledWith(ID, { silent: true });
    expect(await screen.findByRole('link', { name: 'the film\'s own page' })).toHaveAttribute('href', '/code-animation/production/films/film-9');
    expect(await screen.findByText(/The room is 4 m wide, 3 m deep and 2.6 m high, with plain walls/)).toBeInTheDocument();
    expect(screen.getByText('Writing desk: 1.2 × 0.6 × 0.75 m, at 0, 1, 0, turned 30°, lying on its back')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Layout problems' })).getByText(/floats 0.10 m/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'What happens, in order' })).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['1 0.0–1.0 s Writing desk: open', '2 1.0–2.5 s Writing desk: open, backward']);

    api.updateWorldSceneModel.mockResolvedValue({ ...scene, assets: [{ ...desk, updateAvailable: false }], findings: [] });
    await userEvent.click(screen.getByRole('button', { name: 'Use the new model' }));
    expect(api.updateWorldSceneModel).toHaveBeenCalledWith(ID, 'writing-desk', { silent: true });
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Layout problems' })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Use the new model' })).toBeNull();

    // A model made since, or an item taken out of the world, waits for one click.
    expect(screen.getByText('Not in the scene yet: Brass lamp.')).toBeInTheDocument();
    api.addNewWorldSceneModels.mockResolvedValue({ ...scene, assets: [{ ...desk, inWorld: false }, { ...desk, slug: 'brass-lamp', catalogId: 'lamp', name: 'Brass lamp' }] });
    await userEvent.click(screen.getByRole('button', { name: 'Update the scene' }));
    expect(api.addNewWorldSceneModels).toHaveBeenCalledWith(ID, { silent: true });
    expect(await screen.findByText('No longer in this world: Writing desk.')).toBeInTheDocument();

    // The models with their layout and the film's files download, and a song sends the scene film to Music Video.
    expect(screen.getByRole('link', { name: 'Models and layout' })).toHaveAttribute('href', `/api/world-builder/projects/${ID}/scene/asset-pack`);
    expect(screen.getByRole('link', { name: 'Film project' })).toHaveAttribute('href', '/api/code-animation/films/film-9/bundle-stream');
    promoteFilm.mockResolvedValue({ project: { id: 'mv-1', name: 'Reading room' } });
    await userEvent.click(screen.getByRole('button', { name: 'Send to Music Video' }));
    expect(screen.queryByRole('button', { name: 'song No audio yet' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'song Night drive' }));
    expect(promoteFilm).toHaveBeenCalledWith('film-9', { trackId: 'track-1' }, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open Reading room in Music Video' })).toHaveAttribute('href', '/music-video/mv-1');
  });

  describe('moving things by hand', () => {
    const asset = (slug, name, sizeMeters, placement) => ({ slug, catalogId: slug, name, type: 'object', sizeMeters, copied: true, updateAvailable: false, placement });
    const desk = { slug: 'desk', position: [0, 1, 0], rotationDeg: 0 };
    const lamp = { slug: 'lamp', position: [1.2, 0, 0.4], rotationDeg: 0 };
    const floats = { severity: 'error', code: 'FLOATING', target: 'lamp', message: 'Lamp floats 0.40 m above the floor with nothing under it.' };
    const read = (revision, places = { desk, lamp }, extra = {}) => ({
      filmId: 'film-9', dataValid: true, revision, renders: [], beats: [], anchors: [], findings: [floats],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null },
      assets: [asset('desk', 'Desk', { x: 1.2, y: 0.6, z: 0.75 }, places.desk), asset('lamp', 'Lamp', { x: 0.2, y: 0.2, z: 0.5 }, places.lamp)], ...extra,
    });
    const openButton = () => screen.getByRole('button', { name: 'Move things by hand' });
    const onMap = (name) => within(screen.getByRole('group', { name: 'The scene from above' })).getByRole('button', { name });
    const row = (name) => screen.getByRole('group', { name });
    const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));
    beforeEach(async () => {
      api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
      api.getWorldScene.mockResolvedValue(read('rev-1'));
      renderAt(`/world-builder/${ID}/scene`);
      expect(within(await screen.findByRole('list', { name: 'Layout problems' })).getByText(floats.message)).toBeInTheDocument();
      expect(screen.getByText('Move it here, or arrange the scene.')).toBeInTheDocument();
      act(() => openButton().focus());
      await userEvent.keyboard('{Enter}');
    });

    it('moves a model with the arrow keys alone, says what is wrong beside it, and saves only the places', async () => {
      expect(screen.getByRole('group', { name: 'Move things by hand' })).toHaveFocus();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      // The problem is beside the model it names.
      expect(within(row('Lamp')).getByText(floats.message)).toBeInTheDocument();
      expect(within(row('Desk')).queryByRole('list')).toBeNull();
      await userEvent.tab();
      expect(onMap('Desk: 0 m right, 1 m back')).toHaveFocus();
      await userEvent.keyboard('{ArrowRight}{Shift>}{ArrowDown}{/Shift}{ArrowDown}');
      expect(onMap('Desk: 0.05 m right, 0.45 m back')).toHaveFocus();
      expect(within(row('Desk')).getByRole('spinbutton', { name: 'Back (m)' })).toHaveValue(0.45);
      await userEvent.keyboard('{Shift>}{ArrowRight}{ArrowRight}{/Shift}');
      // Into the lamp: both rows say so at once, and the move can be saved all the same.
      for (const name of ['Desk', 'Lamp']) expect(within(row(name)).queryByText(/pass through each other/)).toBeNull();
      await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
      for (const name of ['Desk', 'Lamp']) expect(within(row(name)).getByText('Desk and Lamp pass through each other.')).toBeInTheDocument();

      // On the floor the button has nothing left to do, and the keyboard stays at the lamp.
      act(() => within(row('Lamp')).getByRole('button', { name: 'Stand on the floor' }).focus());
      await userEvent.keyboard('{Enter}');
      expect(row('Lamp')).toHaveFocus();
      expect(within(row('Lamp')).queryByText(floats.message)).toBeNull();
      expect(screen.getByText(/Save or cancel your changes above first/)).toBeInTheDocument();

      const places = { desk: { ...desk, position: [1.05, -0.05, 0] }, lamp: { ...lamp, position: [1.2, 0, 0] } };
      const overlap = { severity: 'error', code: 'OVERLAP', target: 'desk+lamp', message: 'Desk and Lamp pass through each other.' };
      const byHand = Object.fromEntries(Object.entries(places).map(([slug, place]) => [slug, { ...place, byHand: true }]));
      api.saveWorldPlacements.mockResolvedValueOnce({ saved: true, findings: [overlap], scene: read('rev-2', byHand, { findings: [overlap] }) });
      await save();
      expect(api.saveWorldPlacements).toHaveBeenCalledWith(ID, [places.desk, places.lamp], 'rev-1', { silent: true });
      expect(api.startWorldRun).not.toHaveBeenCalled();
      expect(within(await screen.findByRole('list', { name: 'Layout problems' })).getByText(overlap.message)).toBeInTheDocument();
      expect(screen.queryByText(/Not saved yet/)).toBeNull();
      expect(screen.getByText(/What you placed or took out by hand stays that way/)).toBeInTheDocument();
    });

    it('drags a model on the map, turns it by number and takes another out of the scene', async () => {
      const map = screen.getByRole('group', { name: 'The scene from above' });
      // 100 pixels to the meter: the room of 4 by 3 m and the space around it.
      vi.spyOn(map, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 448, height: 348 });
      const box = onMap(/^Desk/);
      fireEvent.pointerDown(box, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });
      fireEvent.pointerMove(box, { pointerId: 1, clientX: 170, clientY: 150 });
      // Nothing but the box moves until it is let go.
      expect(within(row('Desk')).getByRole('spinbutton', { name: 'Right (m)' })).toHaveValue(0);
      fireEvent.pointerUp(box, { pointerId: 1, clientX: 170, clientY: 150 });
      expect(within(row('Desk')).getByRole('spinbutton', { name: 'Right (m)' })).toHaveValue(-0.3);
      expect(screen.getByText('Desk: 0.3 m left, 0.5 m back')).toBeInTheDocument();
      const turn = within(row('Desk')).getByRole('spinbutton', { name: 'Turn (°)' });
      await userEvent.clear(turn);
      await userEvent.type(turn, '90');

      await userEvent.click(within(row('Lamp')).getByRole('checkbox', { name: 'Not placed' }));
      expect(screen.queryByRole('button', { name: /^Lamp/ })).toBeNull();
      expect(within(row('Lamp')).queryByRole('spinbutton')).toBeNull();
      // Put back, it stands where it stood.
      await userEvent.click(within(row('Lamp')).getByRole('checkbox', { name: 'Not placed' }));
      expect(onMap('Lamp: 1.2 m right, 0 m back')).toBeInTheDocument();
      await userEvent.click(within(row('Lamp')).getByRole('checkbox', { name: 'Not placed' }));
      api.saveWorldPlacements.mockResolvedValueOnce({ saved: false, findings: [{ severity: 'error', code: 'LAYOUT_INVALID', target: 'layout', message: 'The layout cannot be read.' }], scene: read('rev-1') });
      await save();
      expect(api.saveWorldPlacements).toHaveBeenCalledWith(ID, [{ slug: 'desk', position: [-0.3, 0.5, 0], rotationDeg: 90 }], 'rev-1', { silent: true });
      // Refused, the edits stay.
      expect(within(await screen.findByRole('list', { name: 'Problems' })).getByText('The layout cannot be read.')).toBeInTheDocument();
      expect(onMap('Desk: 0.3 m left, 0.5 m back')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.saveWorldPlacements).toHaveBeenCalledTimes(1);
      expect(openButton()).toBeInTheDocument();
    });

    it('asks which version to keep when things were moved somewhere else, and before leaving the world', async () => {
      const refusal = Object.assign(new Error('The scene changed'), { code: 'WORLD_SCENE_CHANGED', status: 409 });
      act(() => onMap(/^Desk/).focus());
      await userEvent.keyboard('{ArrowLeft}');
      await userEvent.click(screen.getByRole('link', { name: 'All worlds' }));
      const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
      expect(within(leave).getByText(/unsaved places\?/)).toBeInTheDocument();
      await userEvent.click(within(leave).getByRole('button', { name: 'Keep editing' }));

      const theirs = { ...desk, position: [-1, -1, 0] };
      api.saveWorldPlacements.mockRejectedValueOnce(refusal);
      api.getWorldScene.mockResolvedValue(read('rev-2', { desk: theirs, lamp }));
      await save();
      expect(await screen.findByText(/changed somewhere else while you were editing/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      await userEvent.click(screen.getByRole('button', { name: 'Keep my changes' }));
      const mine = { ...desk, position: [-0.05, 1, 0] };
      api.saveWorldPlacements.mockResolvedValueOnce({ saved: true, findings: [], scene: read('rev-3', { desk: mine, lamp }, { findings: [] }) });
      await save();
      expect(api.saveWorldPlacements).toHaveBeenLastCalledWith(ID, [mine, lamp], 'rev-2', { silent: true });
      await waitFor(() => expect(openButton()).toBeEnabled());
    });

    it('saves the other moves when a moved model has left the scene', async () => {
      for (const name of [/^Desk/, /^Lamp/]) {
        act(() => onMap(name).focus());
        await userEvent.keyboard('{ArrowLeft}');
      }
      const without = (scene) => ({ ...scene, assets: scene.assets.filter(({ slug }) => slug !== 'lamp'), findings: [] });
      api.getWorldScene.mockResolvedValue(without(read('rev-2')));
      await changed();
      await userEvent.click(await screen.findByRole('button', { name: 'Keep my changes' }));
      const mine = { ...desk, position: [-0.05, 1, 0] };
      api.saveWorldPlacements.mockResolvedValueOnce({ saved: true, findings: [], scene: without(read('rev-3', { desk: mine })) });
      await save();
      expect(api.saveWorldPlacements).toHaveBeenCalledWith(ID, [mine], 'rev-2', { silent: true });
    });
  });

  it.each([
    ['the whole of a place of 20 by 10 m', 20, 10, (20 + 2.4) / (10 + 2.4)], ['what is around the things on a place of 60 by 40 m', 60, 40, 1],
  ])('puts a model back where it stood before it was taken out, on a map that holds still while things move and shows %s', async (_shows, widthM, depthM, shape) => {
    const thing = (slug, name, placement, extra) => ({ slug, catalogId: slug, name, type: 'object', sizeMeters: { x: 1, y: 1, z: 1 }, copied: true, placement, ...extra });
    const last = { slug: 'boat', position: [3, -2, 0], rotationDeg: 45 };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    api.getWorldScene.mockResolvedValue({
      filmId: 'film-9', dataValid: true, revision: 'rev-1', renders: [], beats: [], anchors: [], findings: [],
      room: { widthM, depthM, heightM: 4, cameraHeightM: 1.2, fovDeg: 60, shell: 'shore', outdoors: true },
      assets: [{ ...thing('shore', 'Shore', { slug: 'shore', position: [0, 0, 0], rotationDeg: 0 }), type: 'place', sizeMeters: { x: widthM, y: depthM, z: 4 } },
        thing('fish', 'Fish', { slug: 'fish', position: [0, 0, 0], rotationDeg: 0 }), thing('boat', 'Boat', null, { lastPlacement: last })],
    });
    renderAt(`/world-builder/${ID}/scene`);
    await userEvent.click(await screen.findByRole('button', { name: 'Move things by hand' }));
    const map = screen.getByRole('group', { name: 'The scene from above' });
    const fish = within(map).getByRole('button', { name: /^Fish/ });
    const view = map.getAttribute('viewBox');
    const [, , width, height] = view.split(' ').map(Number);
    expect(width / height).toBeCloseTo(shape, 3);
    const at = fish.getAttribute('transform');
    act(() => fish.focus());
    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(map.getAttribute('viewBox')).toBe(view);
    expect(fish.getAttribute('transform')).not.toBe(at);

    await userEvent.click(within(screen.getByRole('group', { name: 'Boat' })).getByRole('checkbox', { name: 'Not placed' }));
    expect(within(map).getByRole('button', { name: 'Boat: 3 m right, 2 m front' })).toBeInTheDocument();
    // Past the edge the map widens, and stays so when it comes back.
    const back = within(screen.getByRole('group', { name: 'Fish' })).getByRole('spinbutton', { name: 'Back (m)' });
    const move = async (to) => { await userEvent.clear(back); await userEvent.type(back, `${to}{Enter}`); return map.getAttribute('viewBox'); };
    const wider = await move(12);
    expect(wider).not.toBe(view);
    expect(await move(0)).toBe(wider);
    api.saveWorldPlacements.mockResolvedValueOnce({ saved: false, findings: [], scene: await api.getWorldScene() });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.saveWorldPlacements.mock.calls[0][1]).toContainEqual(last);
  });

  it('changes the times of what happens or removes a part by hand, onto the scene the person read', async () => {
    const walk = { index: 0, kind: 'walk_to', actor: 'fish', anchor: 'shore', start: 0.5, end: 4.5, speedMps: 0.6 };
    const talk = { index: 2, kind: 'act', actor: 'fish', action: 'talk', repeat: 4, seconds: 1.7, start: 13.3, end: 15 };
    const blink = { index: 1, kind: 'act', actor: 'fish', action: 'blink', start: 5, end: 6 };
    const read = { filmId: 'film-9', dataValid: true, revision: 'rev-1', room: null, findings: [], renders: [], beats: [walk, blink, talk],
      anchors: [{ id: 'shore', label: 'The shore', position: [0, 0, 0], facingDeg: 0, slug: null }],
      assets: [{ slug: 'fish', catalogId: 'fish', name: 'Fish', type: 'character', actions: ['walk', 'talk', 'blink'] }] };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    api.getWorldScene.mockResolvedValue(read);
    renderAt(`/world-builder/${ID}/scene`);
    const open = () => userEvent.click(screen.getByRole('button', { name: 'Change times or remove parts' }));
    await screen.findByRole('list', { name: 'What happens, in order' });
    await open();
    const parts = () => within(screen.getByRole('list', { name: 'Times to change' })).getAllByRole('listitem');
    const set = async (part, field, value) => {
      const input = within(parts()[part]).getByRole('spinbutton', { name: field });
      await userEvent.clear(input);
      await userEvent.type(input, value);
    };
    // Open and unchanged, there is nothing to save, and Animate can still start.
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(within(parts()[0]).queryByRole('spinbutton', { name: 'Times' })).toBeNull();
    // A walk that lasts twice as long goes half as fast; words sung on the beat start on it.
    await set(0, 'Lasts (s)', '8');
    await set(2, 'Starts at (s)', '13.75');
    await set(2, 'Times', '6');
    await userEvent.click(screen.getByRole('button', { name: 'Remove Fish: blink' }));
    expect(screen.getByText(/Save or cancel your changes above first/)).toBeInTheDocument();

    const { index: _walk, end: _walked, ...walked } = walk;
    const { index: _talk, end: _talked, ...talked } = talk;
    const sent = [{ ...walked, speedMps: 0.3 }, { ...talked, start: 13.75, repeat: 6, seconds: expect.closeTo(1.7, 6) }];
    api.saveWorldBeats.mockResolvedValueOnce({ saved: false, findings: [{ severity: 'error', code: 'BEAT_TOO_FAST', target: 'beat 2', message: 'Beat 2 is too fast to see.' }], scene: read });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.saveWorldBeats).toHaveBeenCalledWith(ID, sent, 'rev-1', { silent: true });
    expect(within(await screen.findByRole('list', { name: 'Problems' })).getByText('Beat 2 is too fast to see.')).toBeInTheDocument();
    // The part it names counts as second now that one before it is gone.
    expect(parts()[1]).toHaveTextContent(/^2\s*Fish: talk, 6 times/);

    api.saveWorldBeats.mockResolvedValueOnce({ saved: true, findings: [], scene: { ...read, revision: 'rev-2', beats: [{ ...walk, end: 8.5 }, { ...talk, index: 1, start: 13.75, end: 15.45 }] } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('list', { name: 'What happens, in order' })).textContent).toContain('0.5–8.5 s');

    // With every part gone, nothing happens in the scene. The keyboard keeps its place all along.
    const press = async (name) => {
      act(() => screen.getByRole('button', { name }).focus());
      await userEvent.keyboard('{Enter}');
    };
    for (const name of ['Change times or remove parts', 'Remove Fish goes to The shore', 'Remove Fish: talk, 4 times']) {
      await press(name);
      expect(screen.getByRole('group', { name: 'Change times or remove parts' })).toHaveFocus();
    }
    expect(screen.getByText('Nothing happens in the scene once you save this.')).toBeInTheDocument();
    await press('Cancel');
    expect(screen.getByRole('button', { name: 'Change times or remove parts' })).toHaveFocus();
    expect(within(screen.getByRole('list', { name: 'What happens, in order' })).getAllByRole('listitem')).toHaveLength(2);
  });

  it('arranges the scene as the person asks, shows its pictures and reports the run on the Activity tab', async () => {
    const concepts = [{ catalogId: 'desk', type: 'object', approved: true, modelBuildId: 'run-1', blenderModelId: 'bmodel-1' }];
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [{ ...concepts[0], item: { name: 'Writing desk', model: { id: 'bmodel-1' } } }], runs: [], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null, ceiling: true,
      openings: [{ wall: 'left', kind: 'door', offsetM: 0, widthM: 0.9, heightM: 2.1, sillM: 0 }, { wall: 'back', kind: 'window', offsetM: 0, widthM: 1, heightM: 1, sillM: 1 }] },
      assets: [], anchors: [], findings: [], renders: [{ shotId: 's010', label: 'Wide', path: 's010/stills/t000000001.png' }] });
    const run = { id: 'run-a', kind: 'assemble', status: 'complete', agent: null, startedAt: null, finishedAt: null, error: null, target: null, verdict: 'pass',
      attempts: [{ round: 0, attempt: 1, saved: false, notes: '', findings: [{ code: 'OVERLAP', message: 'Lamp and desk pass through each other.' }] }, { round: 0, attempt: 2, saved: false, changed: true, notes: '', findings: [] },
        { round: 0, attempt: 3, saved: true, notes: 'Desk by the wall.', findings: [] }],
      reviews: [{ round: 0, verdict: 'pass', findings: [] }], findings: [] };
    const asked = { ...run, brief: 'The desk stands by the door.', verdict: undefined, attempts: [], reviews: [] };
    api.startWorldRun.mockResolvedValue(project({ concepts, conceptItems: [], runs: [{ ...asked, status: 'running' }], scene }));
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByRole('img', { name: 'Wide render of the scene' })).toHaveAttribute('src', '/api/code-animation/films/film-9/blender/media?path=s010%2Fstills%2Ft000000001.png');
    expect(screen.getByText(/with plain walls, 1 door, 1 window, and a ceiling\./)).toBeInTheDocument();
    // The pictures alone are enough to start from; words are optional.
    expect(screen.getByRole('button', { name: 'Arrange the scene' })).toBeEnabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Where should things be? (optional)' }), 'The desk stands by the door.');
    await userEvent.click(screen.getByRole('button', { name: 'Arrange the scene' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'assemble', brief: 'The desk stands by the door.' }, { silent: true });
    expect(await screen.findByText(/Arranging the scene now. You can leave/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Arrange the scene' })).toBeDisabled();
    api.cancelWorldRun.mockResolvedValue(project({ concepts, conceptItems: [], runs: [{ ...asked, status: 'canceled' }], scene }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(api.cancelWorldRun).toHaveBeenCalledWith(ID, 'run-a', { silent: true });
    // The words went with the run, and come back when it did not finish.
    expect(await screen.findByText(/Arranging the scene was stopped/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Where should things be? (optional)' })).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Use the same words again' }));
    expect(screen.getByRole('textbox', { name: 'Where should things be? (optional)' })).toHaveValue('The desk stands by the door.');

    api.getWorldProject.mockResolvedValue(project({ concepts, conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    expect(within(await screen.findByRole('list', { name: 'Tries and checks' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Try 1: not saved. Lamp and desk pass through each other.', 'Try 2: not saved. The scene changed meanwhile.', 'Try 3: saved. Desk by the wall.', 'Check of try 3: found nothing to fix']);
    expect(screen.getByText(/· the scene/)).toBeInTheDocument();
  });

  describe('the film of the scene', () => {
    const still = { shotId: 's010', label: 'Wide', path: 's010/stills/t000000001.png', stale: false };
    const world = (run) => project({ concepts: [], conceptItems: [], runs: run ? [{ id: 'run-f', kind: 'film', agent: null, target: null, error: null, ...run }] : [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } });
    /** The server's news: the film's state, then the world's. */
    const now = async (film, run) => {
      codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue(filmState(film));
      api.getWorldProject.mockResolvedValue(world(run));
      await says('code-animation:film', { projectId: 'film-9', kind: 'state' });
      await changed();
    };
    const open = async (film, run) => {
      codeAnimationFilmApi.getMusicVideoBlender.mockResolvedValue(filmState(film));
      api.getWorldProject.mockResolvedValue(world(run));
      renderAt(`/world-builder/${ID}/scene`);
      return within(await screen.findByRole('region', { name: 'The film' }));
    };
    beforeEach(() => api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [], findings: [], renders: [still],
      anchors: [{ id: 'chair', label: 'Chair', position: [0, 0, 0], facingDeg: 0, slug: null }] }));

    it('is previewed with one click, says how far it is, plays where the pictures were, and becomes a video to download', async () => {
      const film = await open();
      expect(film.getByRole('img', { name: 'Wide render of the scene' })).toBeInTheDocument();
      api.startWorldRun.mockResolvedValue(world({ status: 'running' }));
      await userEvent.click(film.getByRole('button', { name: 'Make a preview' }));
      expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'film' }, { silent: true });
      await now({ renders: rendered('preview', ['s010']) }, { status: 'running' });
      await says('code-animation:film', { projectId: 'film-9', kind: 'job', job: { id: 'j', kind: 'render', shotId: 's020', quality: 'preview', status: 'running', index: 24, total: 48 } });
      expect(film.getByRole('status')).toHaveTextContent(/^Making a preview\. You can leave this page\.$/);
      expect(film.getByText('1 of 2 shots done.')).toBeInTheDocument();
      expect(film.getByRole('progressbar', { name: 'Film progress' })).toHaveAttribute('aria-valuenow', '75');
      expect(screen.getAllByText('Making the film now. You can start this when it is done.')).toHaveLength(2);

      await now({ renders: rendered('preview') }, { status: 'complete' });
      expect(await film.findByRole('button', { name: 'Play film' })).toBeInTheDocument();
      expect(film.queryByRole('img')).toBeNull();
      expect(film.queryByRole('button', { name: 'Make a preview' })).toBeNull();

      api.startWorldRun.mockResolvedValue(world({ status: 'running', final: true }));
      await userEvent.click(film.getByRole('button', { name: 'Make the final video' }));
      expect(api.startWorldRun).toHaveBeenLastCalledWith(ID, { kind: 'film', final: true }, { silent: true });
      const video = { finalStale: false, acceptedOutput: { videoId: 'v-1', path: '/data/videos/film-1.mp4' } };
      await now({ renders: rendered('final'), ...video }, { status: 'complete', final: true });
      expect(await film.findByRole('link', { name: 'Download the video' })).toHaveAttribute('href', '/data/videos/film-1.mp4');
      expect(film.getByRole('link', { name: 'Media History' })).toHaveAttribute('href', '/media/history?preview=video%3Av-1');
      expect(film.queryByRole('button', { name: /^Make/ })).toBeNull();
    });

    it('is not shown once the scene has changed, and says what stopped it from being made', async () => {
      const old = { s010: { preview: { complete: true, stale: true, file: 's010/preview.mp4' } }, s020: { preview: { complete: true, stale: false, file: 's020/preview.mp4' } } };
      const film = await open({ renders: old, finalStale: true, acceptedOutput: { path: '/data/videos/film-1.mp4' } }, { status: 'failed', error: 'Blender ran out of memory.' });
      expect(film.getByText('Making the preview failed: Blender ran out of memory.')).toBeInTheDocument();
      expect(film.queryByRole('button', { name: 'Play film' })).toBeNull();
      for (const name of ['Make a preview', 'Make the final video']) expect(film.getByRole('button', { name })).toBeEnabled();
      // The film goes on by itself after a restart, and its own page can render it as well.
      await now({ renders: old, jobs: [{ id: 'j', kind: 'render', shotId: 's010', quality: 'preview', status: 'running' }] }, { status: 'failed', error: 'PortOS restarted. Try again to continue.' });
      expect(await film.findByText('Making the film now. You can start this when it is done.')).toBeInTheDocument();
      expect(film.queryByText(/failed/)).toBeNull();
      for (const name of ['Make a preview', 'Make the final video']) expect(film.getByRole('button', { name })).toBeDisabled();

      await now({ renders: old }, { status: 'running', final: true });
      api.cancelWorldRun.mockResolvedValue(world({ status: 'canceled', final: true }));
      await userEvent.click(film.getByRole('button', { name: 'Stop' }));
      expect(api.cancelWorldRun).toHaveBeenCalledWith(ID, 'run-f', { silent: true });
      expect(await film.findByRole('button', { name: 'Make a preview' })).toBeEnabled();
      await userEvent.click(screen.getByRole('tab', { name: 'Activity' }));
      expect(await screen.findByText(/^Final video · the scene/)).toBeInTheDocument();
    });

    it('reserves an aspect-video skeleton while loading and frames scene stills at 16:9', async () => {
      let resolveScene;
      api.getWorldScene.mockReturnValueOnce(new Promise((resolve) => { resolveScene = resolve; }));
      api.getWorldProject.mockResolvedValue(world());
      renderAt(`/world-builder/${ID}/scene`);
      const skeleton = await screen.findByRole('status', { name: 'Loading scene film' });
      expect(skeleton.querySelector('.aspect-video')).not.toBeNull();
      expect(screen.queryByRole('region', { name: 'The film' })).toBeNull();

      await act(async () => resolveScene({
        filmId: 'film-9', dataValid: true, room: null, assets: [], findings: [], renders: [still],
        anchors: [{ id: 'chair', label: 'Chair', position: [0, 0, 0], facingDeg: 0, slug: null }],
      }));
      const film = within(await screen.findByRole('region', { name: 'The film' }));
      const img = film.getByRole('img', { name: 'Wide render of the scene' });
      expect(img.parentElement).toHaveClass('aspect-video');
    });

    it('stays mounted across Scene and Direct tab switches without refetching and previews saved direction changes in place', async () => {
      const baseScene = {
        filmId: 'film-9', dataValid: true, revision: 'rev-1', direction: null, room: null, assets: [], findings: [], beats: [],
        shots: [{ label: 'Wide', framing: 'wide', subject: null, start: 0, end: 4 }],
        renders: [still],
        anchors: [{ id: 'chair', label: 'Chair', position: [0, 0, 0], facingDeg: 0, slug: null }],
      };
      api.getWorldScene.mockResolvedValue(baseScene);
      api.getWorldProject.mockResolvedValue(world());
      renderAt(`/world-builder/${ID}/direct`);
      const film = within(await screen.findByRole('region', { name: 'The film' }));
      expect(film.getByRole('img', { name: 'Wide render of the scene' })).toBeInTheDocument();
      expect(screen.queryByText(/Watch the result on/)).toBeNull();
      expect(api.getWorldScene).toHaveBeenCalledTimes(1);
      expect(codeAnimationFilmApi.getMusicVideoBlender).toHaveBeenCalledTimes(1);

      // Switching between Direct and Scene keeps the film preview mounted without refetching or losing unsaved edits.
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'dusk');
      await userEvent.click(screen.getByRole('tab', { name: 'Scene' }));
      expect(await screen.findByRole('heading', { name: 'Where everything is' })).toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'The film' })).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Loading scene film' })).toBeNull();
      expect(api.getWorldScene).toHaveBeenCalledTimes(1);
      expect(codeAnimationFilmApi.getMusicVideoBlender).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole('tab', { name: 'Camera and light' }));
      expect(await screen.findByRole('combobox', { name: 'Mood' })).toHaveValue('dusk');
      expect(api.getWorldScene).toHaveBeenCalledTimes(1);
      expect(codeAnimationFilmApi.getMusicVideoBlender).toHaveBeenCalledTimes(1);

      // Saving direction marks stills stale in the sticky preview pane and allows starting a preview directly.
      api.saveWorldDirection.mockResolvedValueOnce({
        saved: true, findings: [],
        scene: { ...baseScene, revision: 'rev-2', direction: { lighting: { preset: 'dusk', practicals: [] } }, renders: [{ ...still, stale: true }] },
      });
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await film.findByText('The scene has changed since these pictures. Make a preview to see how it looks now.')).toBeInTheDocument();
      api.startWorldRun.mockResolvedValueOnce(world({ status: 'running' }));
      await userEvent.click(film.getByRole('button', { name: 'Make a preview' }));
      expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'film' }, { silent: true });
    });
  });

  it('turns a room into an outdoor scene with one click, and says that the pictures are older than the change', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    const room = { widthM: 40, depthM: 30, heightM: 5, cameraHeightM: 1.2, fovDeg: 60, shell: 'beach' };
    const read = { filmId: 'film-9', dataValid: true, room, assets: [], anchors: [], findings: [], renders: [{ shotId: 's010', label: 'Wide', path: 's010/stills/t000000001.png', stale: false }] };
    api.getWorldScene.mockResolvedValue(read);
    renderAt(`/world-builder/${ID}/scene`);
    const outdoors = await screen.findByRole('checkbox', { name: /^Outdoors/ });
    await waitFor(() => expect(outdoors).toBeEnabled());
    expect(outdoors).not.toBeChecked();
    expect(screen.queryByText(/changed since these pictures/)).toBeNull();
    api.setWorldSceneOutdoors.mockResolvedValue({ ...read, room: { ...room, outdoors: true }, renders: [{ ...read.renders[0], stale: true }] });
    await userEvent.click(outdoors);
    expect(api.setWorldSceneOutdoors).toHaveBeenCalledWith(ID, true, { silent: true });
    await waitFor(() => expect(outdoors).toBeChecked());
    expect(screen.getByText('The scene has changed since these pictures. Make a preview to see how it looks now.')).toBeInTheDocument();
    expect(screen.getByText(/The scene is outdoors, on the place model, 40 m wide and 30 m deep/)).toBeInTheDocument();
  });

  it('animates the scene from a brief and reports its tries and reviews on the Activity tab', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [{ slug: 'reader', catalogId: 'reader', name: 'Reader', type: 'character', actions: ['walk', 'sit'] }], anchors: [], beats: [], findings: [], renders: [] });
    const brief = 'She walks to the desk and reads.';
    const run = { id: 'run-b', kind: 'animate', status: 'complete', brief, agent: null, startedAt: null, finishedAt: null, error: null, target: null, verdict: 'needs-work',
      attempts: [{ round: 0, attempt: 1, saved: false, notes: '', findings: [{ code: 'BEAT_NOT_HOLDING', message: 'Beat 2: she holds nothing to read.' }] }, { round: 0, attempt: 2, saved: true, notes: 'Walks, then reads.', findings: [] },
        { round: 1, attempt: 1, saved: true, notes: 'Holds the book up.', findings: [] }],
      reviews: [{ round: 0, verdict: 'needs-work', findings: [{ severity: 'major', target: 'beat 2', summary: 'The book is out of frame.' }], beatsShown: [1, 3, 4, 6, 7, 9, 10, 12], beatCount: 12 },
        { round: 1, verdict: 'needs-work', findings: [{ severity: 'minor', target: 'beat 2', summary: 'The book is small in frame.' }], beatsShown: [1, 3, 4, 6, 7, 9, 10, 12], beatCount: 12 }],
      coverage: { beatsShown: [1, 3, 4, 6, 7, 9, 10, 12], beatCount: 12 }, findings: [] };
    api.startWorldRun.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [{ ...run, status: 'running', verdict: undefined, attempts: [], reviews: [] }], scene }));
    renderAt(`/world-builder/${ID}/scene`);
    const animate = await screen.findByRole('button', { name: 'Animate' });
    expect(animate).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'What should happen?' }), brief);
    await userEvent.click(animate);
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'animate', brief }, { silent: true });
    expect(await screen.findByText(/Animating the scene now. You can leave/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Animate' })).toBeDisabled();
    // One scene run at a time, and the others say what they wait for.
    expect(screen.getAllByText('Animating the scene now. You can start this when it is done.')).toHaveLength(2);
    for (const name of ['Arrange the scene', 'Make a preview']) expect(screen.getByRole('button', { name })).toBeDisabled();

    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    // In the order things happened: each check follows the try it looked at.
    const steps = [...(await screen.findByRole('list', { name: 'Tries and checks' })).children].map((li) => li.textContent);
    expect(steps).toEqual([
      'Try 1: not saved. Beat 2: she holds nothing to read.', 'Try 2: saved. Walks, then reads.',
      'Check of try 2 on beats 1, 3, 4, 6, 7, 9, 10, 12 of 12: has suggestionsmajor · beat 2: The book is out of frame.', 'Try 3: saved. Holds the book up.',
      'Check of try 3 on beats 1, 3, 4, 6, 7, 9, 10, 12 of 12: has suggestionsminor · beat 2: The book is small in frame.',
    ]);
    expect(screen.getByText(`Request: ${brief}`)).toBeInTheDocument();
  });

  it('gives a cast member its movement where the person says what happens, and the scene can use it when it is done', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    const rig = { id: 'run-m', kind: 'rig', status: 'running', agent: null, startedAt: null, finishedAt: null, error: null, target: { type: 'concept', catalogId: 'crab' } };
    const world = (runs = [], concept = {}, extra = {}) => project({ concepts: [], runs, scene, ...extra,
      conceptItems: [{ catalogId: 'crab', type: 'character', ...concept, item: worldItem({ name: 'Crab', type: 'character', model: { id: 'bmodel-1', renders: {} } }, runs) }] });
    const read = (actions) => ({ filmId: 'film-9', dataValid: true, room: null, anchors: [], beats: [], findings: [], renders: [],
      assets: [{ slug: 'crab', catalogId: 'crab', name: 'Crab', type: 'character', actions, inWorld: true }, { slug: 'shell', catalogId: 'shell', name: 'Shell', type: 'object', inWorld: true }] });
    api.getWorldProject.mockResolvedValue(world());
    api.getWorldScene.mockResolvedValue(read());
    renderAt(`/world-builder/${ID}/scene`);
    const cast = within(await screen.findByRole('list', { name: 'Cast that cannot move yet' }));
    expect(cast.getAllByRole('listitem')).toHaveLength(1);
    const happens = () => within(screen.getByRole('region', { name: 'What happens' }));
    await userEvent.type(happens().getByLabelText('What should happen?'), 'Crab goes to Shell.');
    expect(happens().getByRole('button', { name: 'Animate' })).toBeDisabled();
    api.startWorldRun.mockResolvedValue(world([rig]));
    await userEvent.click(cast.getByRole('button', { name: 'Make Crab move' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'rig', target: { type: 'concept', catalogId: 'crab' } }, { silent: true });
    expect(await screen.findByText('Crab: Adding movement')).toBeInTheDocument();
    api.cancelWorldRun.mockResolvedValue(world([{ ...rig, status: 'failed', error: 'The rig still had build errors.' }]));
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(api.cancelWorldRun).toHaveBeenCalledWith(ID, 'run-m', { silent: true });
    // What went wrong stands beside the button that tries again.
    expect(await screen.findByText('The rig still had build errors.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make Crab move' })).toBeEnabled();

    api.getWorldProject.mockResolvedValue(world([], {}, { agents: everyJob({ ...codex, error: 'Codex CLI cannot do this job.' }) }));
    await changed();
    expect(await screen.findByRole('button', { name: 'Make Crab move' })).toBeDisabled();
    expect(happens().getAllByText(/Codex CLI cannot do this job\./)[0]).toBeInTheDocument();

    api.getWorldProject.mockResolvedValue(world([{ ...rig, status: 'complete' }], { rigActions: ['walk', 'look_up'] }));
    api.getWorldScene.mockResolvedValue(read(['walk', 'look_up']));
    await changed();
    expect(await screen.findByText('Crab can walk and look up.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Cast that cannot move yet' })).toBeNull();
    expect(happens().getByRole('button', { name: 'Animate' })).toBeEnabled();
  });

  it('directs the scene: lighting by mood with a lamp, and shots framed around a subject, saved onto the revision read', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    const at = (position) => ({ position, rotationDeg: 0 });
    const read = {
      filmId: 'film-9', dataValid: true, revision: 'rev-1', direction: null, findings: [], renders: [],
      beats: [{ index: 0, kind: 'walk_to', actor: 'reader', anchor: 'desk_front', start: 2.0833, end: 6 }],
      shots: [{ label: 'Wide', framing: 'wide', subject: null, start: 0, end: 2.0833 }, { label: 'Reader, alongside', framing: 'dolly', subject: 'reader', start: 2.0833, end: 9 }],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null },
      assets: [
        { slug: 'reader', name: 'Reader', type: 'character', sizeMeters: { x: 0.5, y: 0.3, z: 1.7 }, placement: at([0, 0, 0]) },
        { slug: 'desk-lamp', name: 'Desk lamp', type: 'object', sizeMeters: { x: 0.2, y: 0.2, z: 0.5 }, placement: at([1, 1, 0.75]) },
      ],
      anchors: [{ id: 'desk_front', label: 'At the desk', position: [0, 0, 0], facingDeg: 0, slug: null }],
    };
    api.getWorldScene.mockResolvedValue(read);
    renderAt(`/world-builder/${ID}/direct`);
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    const own = () => screen.queryByRole('list', { name: 'The film\'s own shots' });
    expect(within(own()).getAllByRole('listitem').map((shot) => shot.textContent)).toEqual(['0.0–2.1 s Wide', '2.1–9.0 s Reader, alongside']);

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'warm_desk_lamp');
    await userEvent.click(screen.getByRole('button', { name: 'Fine-tune the light' }));
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Main light (×)' }), '0.5');
    await userEvent.click(screen.getByRole('button', { name: 'Add a lamp' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Item' }), 'desk-lamp');
    // Its own shots are what the person starts from, and the keyboard goes to them.
    act(() => screen.getByRole('button', { name: 'Change these shots' }).focus());
    await userEvent.keyboard('{Enter}');
    expect(own()).toBeNull();
    expect(screen.getByRole('list', { name: 'Shots' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
    const second = within(screen.getByRole('list', { name: 'Shots' })).getAllByRole('listitem')[1];
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Camera' }), 'All of it');
    // A shot looks at a spot or an item, never both.
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Looks at' }), 'At the desk');
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Looks at' }), 'Reader');
    await userEvent.selectOptions(within(second).getByRole('combobox', { name: 'Movement' }), 'push_in');

    const direction = {
      lighting: { preset: 'warm_desk_lamp', key: 0.5, practicals: [{ slug: 'desk-lamp' }] },
      shots: [
        { id: 'shot-1', label: 'Wide', start: 0, framing: 'wide' },
        { id: 'shot-2', label: 'Reader, alongside', start: 2.08, framing: 'full', subject: 'reader', move: 'push_in' },
        { id: 'shot-3', label: 'Shot 3', start: 4.08, framing: 'medium' },
      ],
    };
    // A refusal shows the problems and keeps the edits.
    api.saveWorldDirection.mockResolvedValueOnce({ saved: false, findings: [{ severity: 'error', code: 'DIRECTION_SHOT_ORDER', target: 'shot', message: 'Shot 2 starts too soon.' }], scene: read });
    await userEvent.click(save);
    expect(api.saveWorldDirection).toHaveBeenCalledWith(ID, direction, 'rev-1', { silent: true });
    expect(within(await screen.findByRole('list', { name: 'Problems' })).getByText('Shot 2 starts too soon.')).toBeInTheDocument();

    api.saveWorldDirection.mockResolvedValueOnce({ saved: true, findings: [], scene: { ...read, revision: 'rev-2', direction } });
    await userEvent.click(save);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    expect(screen.queryByRole('list', { name: 'Problems' })).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Shots' })).getAllByRole('listitem')).toHaveLength(3);

    // Back to the scene's first lights and the film's own shots: the direction is cleared.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), '');
    await userEvent.click(screen.getByRole('button', { name: 'Go back to the film\'s own shots' }));
    expect(own()).toBeInTheDocument();
    api.saveWorldDirection.mockResolvedValueOnce({ saved: true, findings: [], scene: { ...read, revision: 'rev-3' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, null, 'rev-2', { silent: true });
  });

  it('says how long the film is, warns of saved shots it leaves out, and how much longer saving makes it', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    const shots = [0, 10, 12].map((start, i) => ({ id: `shot-${i + 1}`, label: `Shot ${i + 1}`, start, framing: 'wide' }));
    const read = (revision, durationSec) => ({ filmId: 'film-9', dataValid: true, revision, durationSec, soundtrack: false, direction: { shots },
      findings: [], renders: [], beats: [], anchors: [], shots: [], assets: [], room: null });
    api.getWorldScene.mockResolvedValue(read('rev-1', 9));
    api.saveWorldDirection.mockResolvedValueOnce({ saved: true, findings: [], scene: read('rev-2', 14) });
    renderAt(`/world-builder/${ID}/direct`);

    expect(await screen.findByText('The film is 9 s long.')).toBeInTheDocument();
    expect(screen.getByText('Shots 2 and 3 start after the end (9 s). Save to make the film longer.')).toBeInTheDocument();
    expect(screen.getByText('The film gets 5 s longer.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.saveWorldDirection).toHaveBeenCalledWith(ID, { shots }, 'rev-1', { silent: true });
    expect(await screen.findByText('The film is 14 s long.')).toBeInTheDocument();
    expect(screen.queryByText(/start after the end|longer/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  describe('while the scene moves on under the Camera and light tab', () => {
    const film = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    const read = (revision, direction = null) => ({ filmId: 'film-9', dataValid: true, revision, direction, findings: [], renders: [], beats: [], anchors: [],
      shots: [{ label: 'Wide', framing: 'wide', subject: null, start: 0, end: 9 }],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] });
    const saved = (revision, direction) => ({ saved: true, findings: [], scene: read(revision, direction) });
    const dusk = { lighting: { preset: 'dusk' } };
    const mood = () => screen.getByRole('combobox', { name: 'Mood' });
    const shotCount = () => screen.queryAllByRole('button', { name: 'Remove Wide' }).length;
    const saveIt = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const refusal = Object.assign(new Error('The scene changed'), { code: 'WORLD_SCENE_CHANGED', status: 409 });
    const shotOne = { shots: [{ id: 'shot-1', label: 'Wide', start: 0, framing: 'wide' }] };
    beforeEach(async () => {
      api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [{ id: 'run-a', kind: 'assemble', status: 'running' }], scene: film }));
      api.getWorldScene.mockResolvedValue(read('rev-1', dusk));
      renderAt(`/world-builder/${ID}/direct`);
      await screen.findByRole('combobox', { name: 'Mood' });
    });

    it('keeps the edits made during an assembly and saves them onto the scene it left', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Change these shots' }));
      api.getWorldScene.mockResolvedValue(read('rev-2', dusk));
      await changed();
      expect(shotCount()).toBe(1);
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-3', { ...dusk, ...shotOne }));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenCalledWith(ID, { lighting: { preset: 'dusk', practicals: [] }, ...shotOne }, 'rev-2', { silent: true });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());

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
      await userEvent.click(screen.getByRole('button', { name: 'Change these shots' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'How should it be filmed and lit?' }), 'Push in at dusk.');
      await typeBrief('Scene', 'What should happen?', 'She sits.');
      await userEvent.click(screen.getByRole('tab', { name: 'Assets' }));
      await userEvent.click(screen.getByRole('button', { name: 'Suggest cast, objects and places' }));
      await userEvent.type(screen.getByLabelText('What would you like to add?'), 'A porter.');
      await userEvent.click(screen.getByRole('tab', { name: 'Camera and light' }));
      expect(await screen.findByRole('button', { name: 'Remove Wide' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
      expect(screen.getByRole('textbox', { name: 'How should it be filmed and lit?' })).toHaveValue('Push in at dusk.');
      await userEvent.click(screen.getByRole('tab', { name: 'Scene' }));
      expect(await screen.findByRole('textbox', { name: 'What should happen?' })).toHaveValue('She sits.');
      await userEvent.click(screen.getByRole('tab', { name: 'Assets' }));
      expect(await screen.findByRole('textbox', { name: 'What would you like to add?' })).toHaveValue('A porter.');

      api.listWorldProjects.mockResolvedValue([project({ id: 'world-2', name: 'Workshop' })]);
      await userEvent.click(screen.getByRole('link', { name: 'All worlds' }));
      const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
      expect(within(leave).getByText(/unsaved shots and lights and instructions\?/)).toBeInTheDocument();
      expect(location()).toBe(`/world-builder/${ID}/assets`);
      await userEvent.click(within(leave).getByRole('button', { name: 'Discard' }));
      await userEvent.click(await screen.findByRole('link', { name: /Workshop/ }));
      await userEvent.click(await screen.findByRole('tab', { name: 'Camera and light' }));
      await screen.findByRole('button', { name: 'Change these shots' });
      expect(shotCount()).toBe(0);
      expect(screen.getByRole('textbox', { name: 'How should it be filmed and lit?' })).toHaveValue('');
    });

    it('saves once more when only the rest of the scene changed since it was read', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Change these shots' }));
      api.saveWorldDirection.mockRejectedValueOnce(refusal).mockResolvedValueOnce(saved('rev-3', shotOne));
      api.getWorldScene.mockResolvedValue(read('rev-2', dusk));
      await saveIt();
      expect(api.saveWorldDirection.mock.calls.map((call) => call[2])).toEqual(['rev-1', 'rev-2']);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    });

    it('asks which version to keep when camera or light itself changed, and either one can be saved', async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Change these shots' }));
      api.saveWorldDirection.mockRejectedValueOnce(refusal);
      api.getWorldScene.mockResolvedValue(read('rev-2', { lighting: { preset: 'noir' } }));
      await saveIt();
      expect(await screen.findByText(/were changed somewhere else/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      expect(shotCount()).toBe(1);
      await userEvent.click(screen.getByRole('button', { name: 'Keep my changes' }));
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-3', shotOne));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'dusk', practicals: [] }, ...shotOne }, 'rev-2', { silent: true });
      await waitFor(() => expect(mood()).toHaveValue(''));

      await userEvent.click(screen.getByRole('button', { name: 'Add a shot' }));
      api.getWorldScene.mockResolvedValue(read('rev-4', { lighting: { preset: 'noir' } }));
      await changed();
      await userEvent.click(await screen.findByRole('button', { name: 'Use the newer version' }));
      expect(mood()).toHaveValue('noir');
      expect(shotCount()).toBe(0);
      expect(screen.queryByText(/were changed somewhere else/)).toBeNull();
      await userEvent.selectOptions(mood(), 'studio');
      // Undo goes back to the newest scene read, not the first one.
      await userEvent.click(screen.getByRole('button', { name: 'Undo changes' }));
      expect(mood()).toHaveValue('noir');
      await userEvent.selectOptions(mood(), 'studio');
      api.saveWorldDirection.mockResolvedValueOnce(saved('rev-5', { lighting: { preset: 'studio' } }));
      await saveIt();
      expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'studio', practicals: [] } }, 'rev-4', { silent: true });
    });
  });

  it('sets camera and light from an instruction once edits are saved, and reports the run on the Activity tab', async () => {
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
    const go = await screen.findByRole('button', { name: 'Set camera and light' });
    await userEvent.type(screen.getByRole('textbox', { name: 'How should it be filmed and lit?' }), brief);
    // Unsaved edits hold it back: it starts from what is saved.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'dusk');
    expect(go).toBeDisabled();
    expect(screen.getByText(/Save or undo your changes below first/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo changes' }));
    expect(go).toBeEnabled();
    await userEvent.click(go);
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'direct', brief }, { silent: true });
    expect(await within(screen.getByRole('region', { name: 'Describe the look' })).findByText(/Setting camera and light now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Set camera and light' })).toBeDisabled();
    // Nothing can be edited while the director works, so its result never replaces an edit made meanwhile.
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Change these shots' })).toBeDisabled();

    // Minutes later the run finishes: the tab reads the director's direction and says the review saw a sample.
    const sampled = { ...run, coverage: { shotsShown: [1, 3], shotCount: 5 }, findings: [{ severity: 'minor', target: 'shot 2', summary: 'The desk is dark.', suggestedFix: 'Raise the main light.' }] };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [sampled], scene }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, revision: 'rev-2', direction: { lighting: { preset: 'dusk' } }, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] });
    await changed();
    expect(await screen.findByText(/Set\. The check on shots 1, 3 of 5 suggests:/)).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Suggestions' })).getByText('Shot 2: The desk is dark. Raise the main light.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use the suggestions' }));
    expect(screen.getByRole('textbox', { name: 'How should it be filmed and lit?' })).toHaveValue('Shot 2: The desk is dark. Raise the main light.');
    expect(screen.queryByRole('button', { name: 'Use the suggestions' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Mood' })).toHaveValue('dusk'));
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeEnabled();

    // A save in flight locks the editor too, until its answer is adopted.
    let answer;
    api.saveWorldDirection.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mood' }), 'noir');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(api.saveWorldDirection).toHaveBeenLastCalledWith(ID, { lighting: { preset: 'noir', practicals: [] } }, 'rev-2', { silent: true });
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeDisabled();
    await act(async () => answer({ saved: true, findings: [], scene: { filmId: 'film-9', dataValid: true, revision: 'rev-3', direction: { lighting: { preset: 'noir' } }, findings: [], renders: [], beats: [], anchors: [],
      room: { widthM: 4, depthM: 3, heightM: 2.6, cameraHeightM: 1.2, fovDeg: 60, shell: null }, assets: [] } }));
    expect(screen.getByRole('combobox', { name: 'Mood' })).toBeEnabled();

    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [run], scene }));
    renderAt(`/world-builder/${ID}/runs`);
    expect(within(await screen.findByRole('list', { name: 'Tries and checks' })).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['Try 1: saved. Dusk, then a push-in.', 'Check of try 1: found nothing to fix']);
  });

  it('holds arranging and animating while camera and light are being set, and says so', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    const world = (status) => project({ concepts: [], conceptItems: [], runs: [{ id: 'run-d', kind: 'direct', status }], scene });
    api.getWorldProject.mockResolvedValue(world('running'));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [{ slug: 'reader', catalogId: 'reader', name: 'Reader', type: 'character', actions: ['walk', 'sit'] }], anchors: [], findings: [], renders: [] });
    renderAt(`/world-builder/${ID}/scene`);
    await waitFor(() => expect(screen.getAllByText('Setting camera and light now. You can start this when it is done.')).toHaveLength(3));
    await userEvent.type(screen.getByRole('textbox', { name: 'What should happen?' }), 'She sits.');
    for (const name of ['Arrange the scene', 'Animate']) expect(screen.getByRole('button', { name })).toBeDisabled();
    api.getWorldProject.mockResolvedValue(world('complete'));
    await changed();
    await waitFor(() => expect(screen.queryByText(/You can start this when it is done/)).toBeNull());
    for (const name of ['Arrange the scene', 'Animate']) expect(screen.getByRole('button', { name })).toBeEnabled();
  });

  it('says when the scene film\'s own code was edited and goes back to PortOS\'s version on request', async () => {
    const scene = { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], scene }));
    const base = { filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] };
    api.getWorldScene.mockResolvedValue({ ...base, starter: { edited: ['kit/stage.py'] } });
    api.refreshWorldSceneStarter.mockResolvedValue({ ...base, starter: { edited: [] } });
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByText(/edited this scene's own code \(kit\/stage.py\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Arrange the scene' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Use PortOS\'s version' }));
    expect(api.refreshWorldSceneStarter).toHaveBeenCalledWith(ID, { silent: true });
    await waitFor(() => expect(screen.queryByText(/own code/)).toBeNull());
    expect(screen.getByRole('button', { name: 'Arrange the scene' })).toBeEnabled();
  });

  it('asks before leaving with instructions nothing was started with, and not once they were sent', async () => {
    api.startWorldRun.mockResolvedValue(project({ runs: [{ id: 'run-c', kind: 'concept', status: 'running', brief: 'A porter.' }] }));
    renderAt(`/world-builder/${ID}/assets`);
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest cast, objects and places' }));
    await userEvent.type(screen.getByLabelText('What would you like to add?'), 'A porter.');
    await userEvent.click(screen.getByRole('link', { name: 'All worlds' }));
    const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
    expect(within(leave).getByText(/unsaved instructions\?/)).toBeInTheDocument();
    await userEvent.click(within(leave).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('What would you like to add?')).toHaveValue('A porter.');
    await userEvent.click(screen.getByRole('button', { name: 'Design' }));
    await userEvent.click(screen.getByRole('link', { name: 'All worlds' }));
    await waitFor(() => expect(location()).toBe('/world-builder'));
  });

  it('asks before leaving with a half-typed new item', async () => {
    renderAt(`/world-builder/${ID}/assets`);
    const cast = within(await screen.findByRole('region', { name: 'Cast' }));
    await userEvent.click(cast.getByRole('button', { name: /Add/ }));
    await userEvent.type(cast.getByLabelText('Name'), 'Porter');
    await userEvent.click(screen.getByRole('link', { name: 'All worlds' }));
    const leave = await screen.findByRole('group', { name: 'Discard unsaved changes to Reading room' });
    expect(within(leave).getByText(/unsaved new item\?/)).toBeInTheDocument();
    await userEvent.click(within(leave).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(location()).toBe('/world-builder'));
  });

  it('holds arranging, animating and lighting while Blender is not ready, and says so', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], tool: { ready: false, reason: 'It was not checked yet.' }, scene: { filmId: 'film-9', createdAt: '2026-01-01T00:00:00.000Z' } }));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-9', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] });
    renderAt(`/world-builder/${ID}/scene`);
    await userEvent.type(await screen.findByRole('textbox', { name: 'What should happen?' }), 'She sits.');
    for (const name of ['Arrange the scene', 'Animate']) expect(screen.getByRole('button', { name })).toBeDisabled();
    await userEvent.click(screen.getByRole('tab', { name: 'Camera and light' }));
    await userEvent.type(await screen.findByRole('textbox', { name: 'How should it be filmed and lit?' }), 'Push in.');
    expect(screen.getByRole('button', { name: 'Set camera and light' })).toBeDisabled();
    expect(within(screen.getByRole('region', { name: 'Describe the look' })).getByText(/not ready on this machine/)).toBeInTheDocument();
  });

  it('offers Make scene again once the scene film was deleted', async () => {
    const concepts = [{ catalogId: 'desk', blenderModelId: 'bmodel-1' }];
    const world = (filmId) => project({ concepts, conceptItems: [{ ...concepts[0], item: { name: 'Writing desk', model: { id: 'bmodel-1' } } }], runs: [], scene: { filmId, createdAt: '2026-01-01T00:00:00.000Z' } });
    api.getWorldProject.mockResolvedValue(world('film-gone'));
    api.getWorldScene.mockRejectedValue(Object.assign(new Error('The scene film was deleted. Make the scene again.'), { code: 'WORLD_SCENE_FILM_MISSING', status: 409 }));
    renderAt(`/world-builder/${ID}/direct`);
    expect(await screen.findByText(/The scene film was deleted/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Go to scene' }));
    const make = await screen.findByRole('button', { name: 'Make scene' });
    api.createWorldScene.mockResolvedValue(world('film-new'));
    api.getWorldScene.mockResolvedValue({ filmId: 'film-new', dataValid: true, room: null, assets: [], anchors: [], findings: [], renders: [] });
    await userEvent.click(make);
    expect(await screen.findByRole('link', { name: 'the film\'s own page' })).toHaveAttribute('href', '/code-animation/production/films/film-new');
    await userEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete world' }));
    expect(screen.getByText(/its scene film stays in Productions/)).toBeInTheDocument();
  });

  it('holds Make scene until a concept has a built model', async () => {
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [] }));
    api.getWorldScene.mockResolvedValue({ filmId: null, assets: [], anchors: [], room: null, findings: [], dataValid: null });
    renderAt(`/world-builder/${ID}/scene`);
    expect(await screen.findByRole('link', { name: 'Go to assets' })).toHaveAttribute('href', `/world-builder/${ID}/assets`);
    expect(screen.queryByRole('button', { name: 'Make scene' })).toBeNull();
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
    expect(await screen.findByRole('link', { name: 'Who does the work' })).toHaveAttribute('href', `/world-builder/${ID}/settings`);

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
    renderAt(`/world-builder/${ID}/assets`);
    await userEvent.click(await screen.findByRole('button', { name: 'Suggest cast, objects and places' }));
    await userEvent.type(await screen.findByLabelText('What would you like to add?'), 'Night desk staff');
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
      conceptItems: [{ ...porter, item: worldItem({ id: 'porter', name: 'Night porter', type: 'character', dimensions: { heightM: 1.85 } }) }],
      runs: [{ ...designRun, proposals: [{ ...proposal, catalogId: 'porter' }] }] }));
    await userEvent.click(screen.getByRole('button', { name: 'Add to world' }));
    expect(api.saveWorldProposal).toHaveBeenCalledWith(ID, 'run-c', 0, { silent: true });
    expect(await screen.findByRole('link', { name: 'Open' })).toBeInTheDocument();
  });

  it('keeps an older design run in view while it has a proposal left to save', async () => {
    const run = (n, catalogId) => ({ id: `run-${n}`, kind: 'concept', status: 'complete', agent: null, startedAt: null, target: null, brief: `Brief ${n}`,
      proposals: [{ type: 'object', name: `Thing ${n}`, description: 'A thing.', record: {}, catalogId }] });
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], roles: {},
      runs: [run(1, null), run(2, 'saved-2'), run(3, 'saved-3'), run(4, 'saved-4'), run(5, 'saved-5')] }));
    renderAt(`/world-builder/${ID}/assets`);
    expect(await screen.findByText('Request: Brief 1')).toBeInTheDocument();
    expect(screen.queryByText('Request: Brief 2')).not.toBeInTheDocument();
    expect(screen.getByText('Request: Brief 5')).toBeInTheDocument();
  });

  it('folds the design form once the world has concepts, unless a proposal is left to save', async () => {
    const lamp = { catalogId: 'lamp', type: 'object', approved: false, modelBuildId: null };
    const base = { concepts: [lamp], conceptItems: [{ ...lamp, item: worldItem({ id: 'lamp', name: 'Desk lamp', type: 'object' }) }], roles: {} };
    api.getWorldProject.mockResolvedValue(project({ ...base, runs: [] }));
    const first = renderAt(`/world-builder/${ID}/assets`);
    const toggle = await screen.findByRole('button', { name: 'Suggest cast, objects and places' });
    expect(screen.queryByLabelText('What would you like to add?')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByLabelText('What would you like to add?')).toBeInTheDocument();
    first.unmount();

    api.getWorldProject.mockResolvedValue(project({ ...base, runs: [{ id: 'run-c', kind: 'concept', status: 'complete', agent: null, startedAt: null, target: null, brief: 'Seats',
      proposals: [{ type: 'object', name: 'Stool', description: 'A stool.', record: {}, catalogId: null }] }] }));
    renderAt(`/world-builder/${ID}/assets`);
    expect(await screen.findByRole('button', { name: 'Add to world' })).toBeInTheDocument();
  });

  it('asks once who does the work, holds the start buttons until then, and takes the suggestion for every job', async () => {
    const blocked = { error: 'Example TUI, the active provider, cannot do it.' };
    const suggestedAgent = { providerId: 'codex', model: 'gpt-x', effort: 'high' };
    api.getWorldProject.mockResolvedValue(project({ concepts: [], conceptItems: [], runs: [], agents: everyJob(blocked), suggestedAgent }));
    renderAt(`/world-builder/${ID}/assets`);
    const notice = within(await screen.findByRole('region', { name: 'Who should do the work?' }));
    expect(notice.getByText(/Choose one AI for every job in this world\./)).toBeInTheDocument();
    expect(notice.getByText('Example TUI, the active provider, cannot do it.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Suggest cast, objects and places' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'What would you like to add?' }), 'A porter.');
    expect(screen.getByRole('button', { name: 'Design' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Choose an AI' })).toHaveAttribute('href', `/world-builder/${ID}/settings`);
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

describe('Assets', () => {
  const fish = ({ rigActions, ...extra } = {}, runs = []) => {
    const item = worldItem({ id: 'fish', name: 'Sister', type: 'character', description: 'A spotted fish.', ...extra }, runs);
    const ref = { catalogId: 'fish', type: 'character', approved: true, blenderModelId: item.model?.id, rigActions };
    return project({ runs, concepts: [ref], conceptItems: [{ ...ref, item }] });
  };

  it('adds on Enter, keeps the next name ready and follows the server through preparation, Stop and completion', async () => {
    renderAt(`/world-builder/${ID}`);
    const cast = within(await screen.findByRole('region', { name: 'Cast' }));
    expect(screen.getByRole('tab', { name: 'Assets' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(cast.getByRole('button', { name: /Add/ }));
    api.addWorldConcept.mockResolvedValue(fish());
    await userEvent.type(cast.getByLabelText('Name'), 'Sister');
    await userEvent.type(cast.getByLabelText('What does it look like?'), 'A spotted fish.{Enter}');
    const make = await cast.findByRole('button', { name: 'Make the model' });
    expect(api.addWorldConcept).toHaveBeenCalledWith(ID, { type: 'character', name: 'Sister', description: 'A spotted fish.' }, { silent: true });
    expect(cast.getByLabelText('Name')).toHaveFocus();
    expect(api.startWorldRun).not.toHaveBeenCalled();
    const job = { id: 'job', kind: 'prepare', status: 'running', stage: 'Drawing the side view, 2 of 3', target: { type: 'concept', catalogId: 'fish' } };
    api.startWorldRun.mockResolvedValue(fish({}, [job]));
    await userEvent.click(make);
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'prepare', target: job.target }, { silent: true });
    expect(await cast.findByText(job.stage)).toBeInTheDocument();
    api.cancelWorldRun.mockResolvedValue(fish({}, [{ ...job, status: 'canceled' }]));
    await userEvent.click(cast.getByRole('button', { name: 'Stop' }));
    expect(api.cancelWorldRun).toHaveBeenCalledWith(ID, 'job', { silent: true });
    await userEvent.click(await cast.findByRole('button', { name: 'Make the model' }));
    const model = { id: 'bmodel-1', buildId: 'one', renders: { 'three-quarter': '/data/sister-model.png', back: '/data/back.png' },
      movement: { picture: '/data/moves.jpg', actions: ['walk', 'look_up'] }, findings: [{ summary: 'The fins are short.', suggestedFix: 'Lengthen them.' }], earlier: [] };
    api.getWorldProject.mockResolvedValue(fish({ model, imageKey: 'sister.png' }));
    await changed();
    expect(await cast.findByRole('img', { name: '3D model' })).toHaveAttribute('src', model.renders['three-quarter']);
    expect(cast.getByRole('img', { name: 'Picture' })).toHaveAttribute('src', '/data/image-thumbnails/sister.webp');
    await userEvent.click(cast.getByRole('link', { name: 'Sister' }));
    expect(location()).toBe(`/world-builder/${ID}/assets/fish`);
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText(/You can use this model/)).toBeInTheDocument();
    expect(drawer.getByText(/The fins are short/)).toBeInTheDocument();
    await userEvent.click(drawer.getByRole('button', { name: 'Back' }));
    expect(drawer.getByRole('img', { name: 'Model from the Back' })).toHaveAttribute('src', '/data/back.png');
    await userEvent.click(drawer.getByRole('button', { name: 'Movement' }));
    expect(drawer.getByRole('img', { name: 'Model in motion: walk and look up' })).toHaveAttribute('src', '/data/moves.jpg');
    expect(drawer.getByText('look up')).toHaveStyle({ top: '50%' });
    await userEvent.click(drawer.getByRole('button', { name: 'Close item' }));
    expect(location()).toBe(`/world-builder/${ID}/assets`);
    expect(recordVisit(location(), [`/world-builder/${ID}/assets/fish`, `/world-builder/${ID}/runs`])).toEqual([location()]);
  });

  it('sends a pasted picture and optional size in the same request as the item', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:picture');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const saved = fish({ imageKey: 'sister.png', dimensions: { widthM: 0.2 } });
    api.addWorldConcept.mockResolvedValue(saved);
    renderAt(`/world-builder/${ID}/assets`);
    await userEvent.click(await screen.findByRole('button', { name: 'Add cast member' }));
    const input = screen.getByLabelText('Name');
    await userEvent.type(input, 'Sister');
    fireEvent.paste(input, { clipboardData: { files: [new File(['fish'], 'picture.png', { type: 'image/png' })] } });
    expect(await screen.findByText('Change picture')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Real size in meters (optional)'));
    await userEvent.type(screen.getByLabelText('Width (m)'), '0.2');
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }));
    await screen.findByRole('link', { name: 'Sister' });
    expect(api.addWorldConcept).toHaveBeenCalledWith(ID, {
      type: 'character', name: 'Sister', description: '', dataBase64: 'ZmlzaA==', dimensions: { widthM: 0.2 },
    }, { silent: true });
    expect(api.addWorldConcept).toHaveBeenCalledTimes(1);
    expect(api.startWorldRun).not.toHaveBeenCalled();
  });

  it('changes a finished model in the person\'s own words, from the suggestions too, and keeps the words of a change that failed', async () => {
    const model = { id: 'bmodel-1', buildId: 'one', renders: {}, findings: [{ summary: 'The fins are short.', suggestedFix: 'Lengthen them.' }], earlier: [] };
    const ready = { model, imageKey: 'sister.png', dimensions: { widthM: 1 } };
    api.getWorldProject.mockResolvedValue(fish(ready));
    renderAt(`/world-builder/${ID}/assets/fish`);
    let drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByRole('button', { name: 'Change the model' })).toBeDisabled();
    await userEvent.type(drawer.getByLabelText('What should change?'), 'Make the tail red.');
    // Closing the item keeps what was typed.
    await userEvent.click(drawer.getByRole('button', { name: 'Close item' }));
    await userEvent.click(await screen.findByRole('link', { name: 'Sister' }));
    drawer = within(await screen.findByRole('dialog'));
    const words = drawer.getByLabelText('What should change?');
    await userEvent.click(drawer.getByRole('button', { name: 'Use the suggestions' }));
    const brief = 'Make the tail red.\nThe fins are short. Lengthen them.';
    expect(words).toHaveValue(brief);
    expect(drawer.queryByRole('button', { name: 'Use the suggestions' })).toBeNull();

    const job = { id: 'job', kind: 'build', status: 'running', startedAt: '2026-01-01T00:00:00Z', brief, target: { type: 'concept', catalogId: 'fish' } };
    api.startWorldRun.mockResolvedValue(fish(ready, [job]));
    await userEvent.click(drawer.getByRole('button', { name: 'Change the model' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'build', target: job.target, brief }, { silent: true });
    expect(await drawer.findByText(/^Changing the model.*You can leave this page\.$/)).toBeInTheDocument();
    expect(words).toBeDisabled();

    // The model stays, and the words are there after a reload to try again.
    await userEvent.click(drawer.getByRole('button', { name: 'Close item' }));
    api.getWorldProject.mockResolvedValue(fish(ready, [{ ...job, status: 'failed', blenderModelId: 'bmodel-1', error: 'The AI did not answer.' }]));
    await changed();
    await userEvent.click(await screen.findByRole('link', { name: 'Sister' }));
    const again = within(await screen.findByRole('dialog'));
    expect(again.getByText('Model ready. The AI did not answer.')).toBeInTheDocument();
    expect(again.getByLabelText('What should change?')).toHaveValue(brief);
    expect(again.getByRole('button', { name: 'Change the model' })).toBeEnabled();
    expect(again.queryByText(/another movement/)).toBeNull();

    // One that moves already can be asked for more, in the same words the scene uses for what it can do.
    api.getWorldProject.mockResolvedValue(fish({ ...ready, rigActions: ['walk', 'look_up'] }));
    await changed();
    expect(await again.findByText('It can walk and look up. You can ask for another movement here.')).toBeInTheDocument();
  });

  it('corrects the estimated size inside a deep-linked item and waits for a click before redrawing', async () => {
    api.getWorldProject.mockResolvedValue(fish({ estimated: true, dimensions: { widthM: 1 }, pictures: { front: 'sister.png' }, imageKey: 'sister.png' }));
    renderAt(`/world-builder/${ID}/assets/fish`);
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByText(/Real size in meters .*AI estimate/)).toBeInTheDocument();
    await userEvent.clear(drawer.getByLabelText('Width (m)'));
    await userEvent.type(drawer.getByLabelText('Width (m)'), '0.4');
    expect(drawer.getByRole('button', { name: 'Redraw front view' })).toBeDisabled();
    const corrected = fish({ dimensions: { widthM: 0.4 }, pictures: { front: 'sister.png' }, imageKey: 'sister.png' });
    api.editWorldItem.mockResolvedValue(corrected);
    await userEvent.click(drawer.getByRole('button', { name: 'Save changes' }));
    expect(api.editWorldItem).toHaveBeenCalledWith(ID, 'fish', { dimensions: { widthM: 0.4 } }, { silent: true });
    expect(drawer.queryByText(/AI estimate/)).toBeNull();
    expect(api.startWorldRun).not.toHaveBeenCalled();
    api.startWorldRun.mockResolvedValue(corrected);
    await userEvent.click(drawer.getByRole('button', { name: 'Redraw front view' }));
    expect(api.startWorldRun).toHaveBeenCalledWith(ID, { kind: 'prepare', target: { type: 'concept', catalogId: 'fish' }, redraw: 'front' }, { silent: true });
  });

  it('keeps typed item details when the drawer closes, says so on the card and asks before leaving the world', async () => {
    api.getWorldProject.mockResolvedValue(fish());
    renderAt(`/world-builder/${ID}/assets/fish`);
    const text = async () => within(await screen.findByRole('dialog')).getByLabelText('What does it look like?');
    await userEvent.type(await text(), ' With glasses.');
    await userEvent.click(screen.getByRole('button', { name: 'Close item' }));
    const card = within(screen.getByRole('article', { name: 'Sister' }));
    expect(card.getByText(/Not saved: your changes/)).toBeInTheDocument();
    // The model would be made from the old text.
    expect(card.getByRole('button', { name: 'Make the model' })).toBeDisabled();
    await userEvent.click(card.getByRole('link', { name: 'Sister' }));
    expect(await text()).toHaveValue('A spotted fish. With glasses.');
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close item' }));
    expect(card.queryByText(/Not saved/)).toBeNull();
    expect(card.getByRole('button', { name: 'Make the model' })).toBeEnabled();
  });

  it('gives the keyboard back to Add on Done, and does not go to an open form when the tab opens again', async () => {
    renderAt(`/world-builder/${ID}/assets`);
    (await screen.findByRole('button', { name: 'Add place' })).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByLabelText('Name')).toHaveFocus();
    await userEvent.type(screen.getByLabelText('Name'), 'Attic');
    await userEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    await userEvent.click(screen.getByRole('tab', { name: 'Assets' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Attic');
    expect(screen.getByLabelText('Name')).not.toHaveFocus();
    act(() => screen.getByRole('button', { name: 'Cancel' }).focus());
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Add place' })).toHaveFocus();
  });

  it('searches existing objects within Add, links one without creating it and stays in the world', async () => {
    api.addWorldConcept.mockResolvedValue(project({ conceptItems: [{ catalogId: 'lamp', type: 'object', approved: true,
      item: worldItem({ id: 'lamp', name: 'Lamp', type: 'object' }) }] }));
    renderAt(`/world-builder/${ID}/assets`);
    await userEvent.click(await screen.findByRole('button', { name: 'Add object' }));
    await userEvent.click(screen.getByText('Use something you already have'));
    await userEvent.type(await screen.findByLabelText('Search the catalog'), 'Lamp');
    await userEvent.click(await screen.findByRole('button', { name: 'Lamp' }));
    expect(api.addWorldConcept).toHaveBeenCalledWith(ID, { catalogId: 'lamp' }, { silent: true });
    expect(await screen.findByRole('article', { name: 'Lamp' })).toHaveTextContent('Needs a picture or a description');
    expect(location()).toBe(`/world-builder/${ID}/assets`);
  });

  it('offers items to add when the first ones in the catalog are all in the world', async () => {
    const catalog = Array.from({ length: 14 }, (_, i) => ({ id: `o${i}`, name: `Object ${i}` }));
    listCatalogIngredients.mockImplementation(async ({ limit }) => ({ items: catalog.slice(0, limit) }));
    api.getWorldProject.mockResolvedValue(project({ conceptItems: catalog.slice(0, 12).map((o) => ({ catalogId: o.id, type: 'object', approved: true, item: worldItem({ ...o, type: 'object' }) })) }));
    renderAt(`/world-builder/${ID}/assets`);
    await userEvent.click(await screen.findByRole('button', { name: 'Add object' }));
    await userEvent.click(screen.getByText('Use something you already have'));
    expect(await screen.findByRole('button', { name: 'Object 13' })).toBeInTheDocument();
  });

  it('only includes eligible items and keeps reuse and removal under More', async () => {
    const two = (change) => {
      const world = fish();
      const [sister] = world.conceptItems;
      return { ...world, conceptItems: [{ ...sister, ...change }, { ...sister, catalogId: 'crab', item: { ...sister.item, id: 'crab', name: 'Crab' } }] };
    };
    api.getWorldProject.mockResolvedValue(two());
    renderAt(`/world-builder/${ID}/assets`);
    api.buildAllWorldConcepts.mockResolvedValue({ ...two(), buildAll: { started: 2, skipped: [] } });
    await userEvent.click(await screen.findByRole('button', { name: 'Make all models (2)' }));
    expect(api.buildAllWorldConcepts).toHaveBeenCalledWith(ID, { kind: 'prepare' }, { silent: true });
    const card = within(screen.getByRole('article', { name: 'Sister' }));
    await userEvent.click(card.getByRole('button', { name: 'More' }));
    const left = two({ approved: false });
    api.updateWorldConcept.mockResolvedValue(left);
    await userEvent.click(card.getByRole('checkbox', { name: 'Leave out of Make all models' }));
    expect(api.updateWorldConcept).toHaveBeenCalledWith(ID, 'fish', { approved: false }, { silent: true });
    // Only the crab is left to build, and its own button does that.
    expect(screen.queryByRole('button', { name: /^Make all models/ })).toBeNull();
    expect(card.getByRole('button', { name: 'Make the model' })).toBeEnabled();
    const picker = card.getByLabelText('Choose an existing model');
    expect(within(picker).queryByRole('option', { name: 'Draft chair' })).toBeNull();
    api.setWorldConceptModel.mockResolvedValue(left);
    await userEvent.selectOptions(picker, 'Brass lamp');
    expect(api.setWorldConceptModel).toHaveBeenCalledWith(ID, 'fish', 'bmodel-lamp', { silent: true });
    api.removeWorldConcept.mockResolvedValue({ ...left, conceptItems: left.conceptItems.slice(1) });
    await userEvent.click(card.getByRole('button', { name: 'Remove from this world' }));
    await userEvent.click(card.getByRole('button', { name: 'Remove' }));
    expect(api.removeWorldConcept).toHaveBeenCalledWith(ID, 'fish', { silent: true });
    expect(screen.queryByText('Sister')).toBeNull();
  });
});
