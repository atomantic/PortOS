import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getApiCatalog: vi.fn(),
  getInternalOpenApiSpec: vi.fn(),
  getOpenApiSpec: vi.fn(),
  getPersistentMindTools: vi.fn(),
  getCosToolCatalog: vi.fn(),
  getSocketEventCatalog: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('../services/apiSystem.js', () => ({
  getApiCatalog: api.getApiCatalog,
  getInternalOpenApiSpec: api.getInternalOpenApiSpec,
  getOpenApiSpec: api.getOpenApiSpec,
  getSocketEventCatalog: api.getSocketEventCatalog,
  getSettings: api.getSettings,
}));
vi.mock('../services/apiAgents.js', () => ({
  getPersistentMindTools: api.getPersistentMindTools,
  getCosToolCatalog: api.getCosToolCatalog,
}));
vi.mock('../lib/clipboard', () => ({ copyToClipboard: vi.fn() }));

import ApiExplorer from './ApiExplorer';
import { expectNoDanglingAriaRefs } from '../test/ariaRefAssertions.js';

const catalog = {
  stats: { operations: 2050, sourceFiles: 221, domains: 124, mounts: 145, modeled: 10, generated: 2040 },
  domains: [
    { id: 'apps', label: 'Apps', operations: 2 },
    { id: 'cos', label: 'Cos', operations: 1 },
  ],
  operations: [
    { method: 'GET', path: '/api/apps', summary: 'Read Apps', domain: 'apps', domainLabel: 'Apps', contractStatus: 'generated', sideEffect: 'read', access: 'authenticated-ui' },
    { method: 'POST', path: '/api/apps/:id/restart', summary: 'Create Or Run Restart', domain: 'apps', domainLabel: 'Apps', contractStatus: 'generated', sideEffect: 'process-control', access: 'authenticated-ui' },
    { method: 'GET', path: '/api/cos/mind/tools', summary: 'Read Mind Tools', domain: 'cos', domainLabel: 'Cos', contractStatus: 'modeled', sideEffect: 'read', access: 'authenticated-ui' },
  ],
};

const mindTools = {
  boundaries: ['No arbitrary shell or file-system access'],
};
const semanticTools = {
  stats: { total: 1, read: 0, write: 1, granted: 0 },
  tools: [{
    name: 'cos.create-task', providerName: 'cos_create_task', description: 'Queue a bounded task.', granted: false,
    input_schema: { type: 'object', properties: {} }, policy: { sideEffect: 'supervised-write' },
  }],
};
const agentSemanticTools = { stats: { total: 0, read: 0, write: 0, granted: 0 }, tools: [] };
const agentContext = {
  enabled: false,
  tools: [],
  actions: { readPortos: false, writePortos: false, manageEidoverse: false },
};
const socketEvents = {
  stats: { events: 229, sourceFiles: 73, clientToServer: 41, serverToClient: 189, modeled: 13, generated: 216 },
  domains: [{ id: 'cos', label: 'Cos', events: 1 }],
  events: [{
    event: 'cos:mind:event', directions: ['server-to-client'], summary: 'Cos Mind Event Socket.IO event',
    domain: 'cos', domainLabel: 'Cos', contractStatus: 'generated', modeledDirections: [], payloadSchemas: {},
  }],
};

const renderPage = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/api-reference/:tab" element={<ApiExplorer />} />
    </Routes>
  </MemoryRouter>,
);

const internalSpec = {
  openapi: '3.0.3',
  info: { title: 'PortOS Internal API', version: '1.7.0' },
  paths: {
    '/api/apps': { get: { summary: 'List apps', tags: ['apps'] } },
    '/api/apps/{id}/restart': {
      post: { summary: 'Restart an app', tags: ['apps'] },
      parameters: [{ name: 'id', in: 'path' }],
    },
  },
};
const publicSpec = {
  openapi: '3.0.3',
  info: { title: 'PortOS Public API', version: '1.7.0' },
  paths: {
    '/api/voice/public/synthesize': { post: { summary: 'Synthesize speech', tags: ['voice'] } },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getApiCatalog.mockResolvedValue(catalog);
  api.getInternalOpenApiSpec.mockResolvedValue(internalSpec);
  api.getOpenApiSpec.mockResolvedValue(publicSpec);
  api.getPersistentMindTools.mockResolvedValue(mindTools);
  api.getCosToolCatalog.mockImplementation(({ scope }) => Promise.resolve(scope === 'agent' ? agentSemanticTools : semanticTools));
  api.getSocketEventCatalog.mockResolvedValue(socketEvents);
  api.getSettings.mockResolvedValue({ agentContext });
});

describe('ApiExplorer', () => {
  it('renders the searchable generated catalog and coverage counts', async () => {
    renderPage('/api-reference/catalog');
    expect(await screen.findByText('2050')).toBeTruthy();
    expect(screen.getByText('/api/cos/mind/tools')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Search method, path, summary, or domain'), { target: { value: 'restart' } });
    await waitFor(() => expect(screen.queryByText('/api/cos/mind/tools')).toBeNull());
    expect(screen.getByText('/api/apps/:id/restart')).toBeTruthy();
  });

  it('renders the native REST reference from the shared catalog and switches to the exposed surface', async () => {
    renderPage('/api-reference/rest');
    expect(await screen.findByText('/api/cos/mind/tools')).toBeTruthy();
    expect(screen.getByText('Read Mind Tools')).toBeTruthy();
    expect(screen.queryByText('/api/voice/public/synthesize')).toBeNull();
    expect(api.getApiCatalog).toHaveBeenCalledTimes(1);
    expect(api.getInternalOpenApiSpec).not.toHaveBeenCalled();
    expect(api.getOpenApiSpec).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Internal' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('link', { name: /Open JSON/i })).toHaveAttribute('href', '/api/api-docs/internal/openapi.json');
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    expect(await screen.findByText('/api/voice/public/synthesize')).toBeTruthy();
    expect(screen.queryByText('/api/cos/mind/tools')).toBeNull();
    expect(api.getOpenApiSpec).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Exposed' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('link', { name: /Open JSON/i })).toHaveAttribute('href', '/api/api-docs/openapi.json');
  });

  it('shows the persistent mind semantic tool boundary separately from raw HTTP', async () => {
    renderPage('/api-reference/tools');
    expect(await screen.findByText('cos.create-task')).toBeTruthy();
    expect(screen.getByText('No arbitrary shell or file-system access')).toBeTruthy();
    expect(screen.getByText('Mind: disabled')).toBeTruthy();
    expect(screen.getByText('Agent Tools (MCP)')).toBeTruthy();
  });

  it('shows saved recipe provenance, revision, read actions, and the agent disabled reason', async () => {
    const recipe = {
      name: 'recipe.project-check', providerName: 'recipe_project_check', description: 'Read a project check-in.', granted: true,
      input_schema: { type: 'object', properties: {} }, policy: { sideEffect: 'read' },
      recipe: { source: 'persistent-mind-library', revision: 3, underlyingTools: ['brain.search'] },
    };
    api.getCosToolCatalog.mockImplementation(({ scope }) => Promise.resolve(scope === 'agent'
      ? { stats: { total: 1, granted: 0 }, tools: [{ ...recipe, granted: false, recipe: { ...recipe.recipe, disabledReason: 'Saved recipe access is disabled for CoS Agent MCP.' } }] }
      : { stats: { total: 1, granted: 1 }, tools: [recipe] }));
    renderPage('/api-reference/tools');
    expect(await screen.findByText('recipe.project-check')).toBeTruthy();
    expect(screen.getByText(/Persistent Mind library · revision 3/)).toBeTruthy();
    expect(screen.getByText(/Read actions: brain.search/)).toBeTruthy();
    expect(screen.getByText(/Agent Tools: Saved recipe access is disabled/)).toBeTruthy();
  });

  it('keeps the current REST surface when earlier reads succeed or fail late', async () => {
    let finishCatalog;
    let failPublic;
    api.getApiCatalog.mockImplementationOnce(() => new Promise(resolve => { finishCatalog = resolve; }));
    renderPage('/api-reference/rest');
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    await screen.findByText('/api/voice/public/synthesize');
    await act(async () => { finishCatalog({
      stats: { operations: 2, domains: 1, mounts: 1, modeled: 1, generated: 1, sourceFiles: 1 },
      domains: [{ id: 'cos', label: 'CoS', operations: 2 }],
      operations: [{ method: 'GET', path: '/api/cos/mind/tools', domain: 'cos', domainLabel: 'CoS', summary: 'List Persistent Mind tools', contractStatus: 'modeled', sideEffect: 'read', access: 'operator' }],
    }); });
    expect(screen.queryByText('/api/cos/mind/tools')).not.toBeInTheDocument();
    expect(screen.getByText('/api/voice/public/synthesize')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));
    await screen.findByText('/api/cos/mind/tools');
    api.getOpenApiSpec.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPublic = reject; }));
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));
    await screen.findByText('/api/cos/mind/tools');
    await act(async () => { failPublic(new Error('Old public request failed')); });
    expect(screen.getByText('/api/cos/mind/tools')).toBeInTheDocument();
    expect(screen.queryByText(/OpenAPI spec unavailable/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open JSON/i })).toHaveAttribute('href', '/api/api-docs/internal/openapi.json');
  });

  it('renders the generated Socket.IO catalog and AsyncAPI link', async () => {
    renderPage('/api-reference/events');
    expect(await screen.findByText('229')).toBeTruthy();
    expect(screen.getByText('cos:mind:event')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open AsyncAPI JSON/i })).toHaveAttribute('href', '/api/api-docs/asyncapi.json');
  });

  // #7420: RouteTabsHeader passes no `controlsIdPrefix`, so the panel names
  // itself rather than borrowing an `aria-labelledby` from a tab id that
  // doesn't exist.
  it.each(['catalog', 'rest', 'events', 'tools'])('%s tab names the panel it points at, with no dangling refs', async (tab) => {
    const { container } = renderPage(`/api-reference/${tab}`);
    await waitFor(() => expect(screen.getByRole('tabpanel')).toBeInTheDocument());
    expectNoDanglingAriaRefs(container);
  });

  it('shows LoadFailedState with Retry on catalog failure and recovers in place', async () => {
    let resolveRetry;
    api.getApiCatalog
      .mockRejectedValueOnce(new Error('Catalog temporarily unavailable'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));

    renderPage('/api-reference/catalog');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('API catalog unavailable');
    expect(alert).toHaveTextContent('Catalog temporarily unavailable');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled();

    await act(async () => { resolveRetry(catalog); });
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    expect(api.getApiCatalog).toHaveBeenCalledTimes(2);
  });

  it('resets catalog request state on failure so switching tabs and returning refetches', async () => {
    api.getApiCatalog
      .mockRejectedValueOnce(new Error('Server restarting'))
      .mockResolvedValueOnce(catalog);

    renderPage('/api-reference/catalog');
    expect(await screen.findByRole('alert')).toHaveTextContent('Server restarting');

    fireEvent.click(screen.getByRole('tab', { name: 'Event API' }));
    expect(await screen.findByText('cos:mind:event')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'API Catalog' }));
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    expect(api.getApiCatalog).toHaveBeenCalledTimes(2);
  });

  it('loads the catalog after switching Catalog -> Events -> Catalog while the initial read is pending', async () => {
    let resolveCatalog;
    api.getApiCatalog.mockImplementationOnce(() => new Promise((resolve) => { resolveCatalog = resolve; }));

    renderPage('/api-reference/catalog');
    expect(api.getApiCatalog).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('tab', { name: 'Event API' }));
    expect(await screen.findByText('cos:mind:event')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'API Catalog' }));
    await act(async () => { resolveCatalog(catalog); });

    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    expect(api.getApiCatalog).toHaveBeenCalledTimes(1);
  });

  it('recovers cleanly when an initial catalog read fails off-tab and ignores stale overlapping failures', async () => {
    let failInitial;
    let failFirstPublic;
    let resolveSecondPublic;
    api.getApiCatalog
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failInitial = reject; }))
      .mockResolvedValueOnce(catalog);
    api.getOpenApiSpec
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirstPublic = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondPublic = resolve; }));

    renderPage('/api-reference/catalog');
    expect(api.getApiCatalog).toHaveBeenCalledTimes(1);

    // Leave Catalog before the initial read rejects, then fail while off-tab.
    fireEvent.click(screen.getByRole('tab', { name: 'Event API' }));
    expect(await screen.findByText('cos:mind:event')).toBeInTheDocument();
    await act(async () => { failInitial(new Error('Off-tab failure')); });

    // Returning to Catalog should perform a single fresh fetch and succeed.
    fireEvent.click(screen.getByRole('tab', { name: 'API Catalog' }));
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    expect(api.getApiCatalog).toHaveBeenCalledTimes(2);

    // Overlapping Exposed OpenAPI spec requests: second succeeds, first fails late.
    fireEvent.click(screen.getByRole('tab', { name: 'REST Reference' }));
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    await act(async () => { resolveSecondPublic(publicSpec); });
    expect(await screen.findByText('/api/voice/public/synthesize')).toBeInTheDocument();

    await act(async () => { failFirstPublic(new Error('Stale public failure')); });
    expect(screen.getByText('/api/voice/public/synthesize')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('recovers both internal and exposed REST reference surfaces after load failures', async () => {
    api.getApiCatalog
      .mockRejectedValueOnce(new Error('Internal catalog down'))
      .mockResolvedValueOnce(catalog);
    api.getOpenApiSpec
      .mockRejectedValueOnce(new Error('Public spec down'))
      .mockResolvedValueOnce(publicSpec);

    renderPage('/api-reference/rest');
    expect(await screen.findByRole('alert')).toHaveTextContent('API catalog unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OpenAPI spec unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('/api/voice/public/synthesize')).toBeInTheDocument();
  });

  it('recovers EventCatalogView and AgentToolsView via LoadFailedState Retry', async () => {
    api.getSocketEventCatalog
      .mockRejectedValueOnce(new Error('Events endpoint down'))
      .mockResolvedValueOnce(socketEvents);
    renderPage('/api-reference/events');
    expect(await screen.findByRole('alert')).toHaveTextContent('Event catalog unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('cos:mind:event')).toBeInTheDocument();

    api.getPersistentMindTools
      .mockRejectedValueOnce(new Error('Tools endpoint down'))
      .mockResolvedValueOnce(mindTools);
    renderPage('/api-reference/tools');
    expect(await screen.findByRole('alert')).toHaveTextContent('Agent tool catalog unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('cos.create-task')).toBeInTheDocument();
  });
});
