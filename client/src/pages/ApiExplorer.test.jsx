import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getApiCatalog: vi.fn(),
  getOpenApiSpec: vi.fn(),
  getPersistentMindTools: vi.fn(),
  getCosToolCatalog: vi.fn(),
  getSocketEventCatalog: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('../services/apiSystem.js', () => ({
  getApiCatalog: api.getApiCatalog,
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
  stats: { operations: 2050, sourceFiles: 221, domains: 124, mounts: 145, modeled: 10, generated: 2040, specVersion: '1.7.1', openApiVersion: '3.0.3' },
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

  const expectMobileField = (element) => {
    expect(element.className).toContain('text-base');
    expect(element.className).toContain('sm:text-sm');
    expect(element.className).toContain('min-h-[44px]');
    expect(element.className).toContain('sm:min-h-0');
    expect(element.className).toContain('w-full');
  };

  it('links API access settings to the in-app settings path', async () => {
    renderPage('/api-reference/catalog');
    const link = screen.getByRole('link', { name: 'API access settings' });
    expect(link).toHaveAttribute('href', '/settings/api-access');
    expect(link.className).toContain('inline-flex');
    expect(link.className).toContain('min-h-[44px]');
    expect(link.className).toContain('sm:min-h-0');
    expect(screen.queryByRole('button', { name: 'API access settings' })).toBeNull();
    expect(await screen.findByText('2050')).toBeTruthy();
  });

  it('clears catalog search and selects, including from the empty state', async () => {
    renderPage('/api-reference/catalog');
    expect(await screen.findByText('/api/cos/mind/tools')).toBeTruthy();
    expect(screen.getByText('Spec version').parentElement.className).toContain('col-span-2');
    expect(screen.getByText('Spec version').parentElement.className).toContain('md:col-span-1');
    const search = screen.getByPlaceholderText('Search method, path, summary, or domain');
    const method = screen.getByRole('combobox', { name: 'Method' });
    const domain = screen.getByRole('combobox', { name: 'Domain' });
    const contract = screen.getByRole('combobox', { name: 'Contract' });
    expectMobileField(search);
    expectMobileField(method);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    fireEvent.change(search, { target: { value: 'restart' } });
    fireEvent.change(method, { target: { value: 'POST' } });
    fireEvent.change(domain, { target: { value: 'apps' } });
    fireEvent.change(contract, { target: { value: 'generated' } });
    expect(screen.queryByText('/api/cos/mind/tools')).toBeNull();
    expect(screen.getByText('/api/apps/:id/restart')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('/api/cos/mind/tools')).toBeTruthy();
    expect(screen.getByText('/api/apps')).toBeTruthy();
    expect(search).toHaveValue('');
    expect(method).toHaveValue('all');
    expect(domain).toHaveValue('all');
    expect(contract).toHaveValue('all');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    fireEvent.change(search, { target: { value: 'no-such-operation' } });
    const empty = screen.getByText('No operations match these filters.').parentElement;
    expect(within(empty).getByRole('button', { name: 'Clear filters' })).toBeTruthy();
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('/api/cos/mind/tools')).toBeTruthy();
    expect(search).toHaveValue('');
  });

  it('clears REST reference filters without leaving the selected surface', async () => {
    renderPage('/api-reference/rest');
    expect(await screen.findByText('/api/cos/mind/tools')).toBeTruthy();
    const search = screen.getByPlaceholderText('Search method, path, summary, or tag');
    const method = screen.getByRole('combobox', { name: 'Method' });
    expectMobileField(search);
    expectMobileField(method);
    fireEvent.change(method, { target: { value: 'POST' } });
    fireEvent.change(search, { target: { value: 'restart' } });
    expect(screen.queryByText('/api/cos/mind/tools')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('/api/cos/mind/tools')).toBeTruthy();
    expect(method).toHaveValue('all');
    expect(screen.getByRole('button', { name: 'Internal' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));
    expect(await screen.findByText('/api/voice/public/synthesize')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('Search method, path, summary, or tag'), { target: { value: 'missing' } });
    const empty = screen.getByText('No operations match these filters.').parentElement;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('/api/voice/public/synthesize')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Exposed' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByPlaceholderText('Search method, path, summary, or tag')).toHaveValue('');
  });

  it('clears event catalog filters from the bar and the empty state', async () => {
    renderPage('/api-reference/events');
    expect(await screen.findByText('cos:mind:event')).toBeTruthy();
    expect(screen.getByText('Spec version').parentElement.className).toContain('col-span-2');
    expect(screen.getByText('Spec version').parentElement.className).toContain('md:col-span-1');
    const search = screen.getByPlaceholderText('Search event, summary, or domain');
    const direction = screen.getByRole('combobox', { name: 'Direction' });
    const domain = screen.getByRole('combobox', { name: 'Domain' });
    const contract = screen.getByRole('combobox', { name: 'Contract' });
    expectMobileField(search);
    expectMobileField(direction);
    fireEvent.change(direction, { target: { value: 'client-to-server' } });
    fireEvent.change(domain, { target: { value: 'cos' } });
    fireEvent.change(contract, { target: { value: 'modeled' } });
    expect(screen.queryByText('cos:mind:event')).toBeNull();
    const empty = screen.getByText('No events match these filters.').parentElement;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('cos:mind:event')).toBeTruthy();
    expect(search).toHaveValue('');
    expect(direction).toHaveValue('all');
    expect(domain).toHaveValue('all');
    expect(contract).toHaveValue('all');

    fireEvent.change(search, { target: { value: 'mind' } });
    expect(screen.getByText('cos:mind:event')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('filters agent tools by name, provider, description, grant, and scope', async () => {
    const tool = (name, providerName, description, granted) => ({
      name, providerName, description, granted,
      input_schema: { type: 'object', properties: {} },
      policy: { sideEffect: granted ? 'read' : 'supervised-write' },
    });
    const mindCatalog = {
      stats: { total: 4, granted: 2 },
      tools: [
        tool('cos.create-task', 'cos_create_task', 'Queue a bounded task.', false),
        tool('brain.search', 'brain_search', 'Search the memory index.', true),
        tool('recipe.project-check', 'recipe_project_check', 'Read a project check-in.', true),
        tool('files.write', 'files_write', 'Write a managed file.', false),
      ],
    };
    const agentCatalog = {
      stats: { total: 2, granted: 1 },
      tools: [
        tool('recipe.project-check', 'recipe_project_check', 'Read a project check-in.', true),
        tool('files.write', 'files_write', 'Write a managed file.', false),
      ],
    };
    api.getCosToolCatalog.mockImplementation(({ scope }) => Promise.resolve(scope === 'agent' ? agentCatalog : mindCatalog));

    renderPage('/api-reference/tools');
    expect(await screen.findByText('cos.create-task')).toBeTruthy();
    expect(screen.getByText('brain.search')).toBeTruthy();
    expect(screen.getByText('recipe.project-check')).toBeTruthy();
    expect(screen.getByText('files.write')).toBeTruthy();
    expect(screen.getByText('4 matching tools')).toBeTruthy();
    const search = screen.getByPlaceholderText('Search name, provider, or description');
    const grant = screen.getByRole('combobox', { name: 'Grant' });
    const scope = screen.getByRole('combobox', { name: 'Scope' });
    expectMobileField(search);
    expectMobileField(grant);
    expectMobileField(scope);
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    fireEvent.change(search, { target: { value: 'memory' } });
    expect(screen.getByText('brain.search')).toBeTruthy();
    expect(screen.queryByText('cos.create-task')).toBeNull();
    expect(screen.getByText('1 matching tools')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    fireEvent.change(search, { target: { value: 'files_write' } });
    expect(screen.getByText('files.write')).toBeTruthy();
    expect(screen.queryByText('brain.search')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    fireEvent.change(search, { target: { value: 'check-in' } });
    expect(screen.getByText('recipe.project-check')).toBeTruthy();
    expect(screen.queryByText('files.write')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('4 matching tools')).toBeTruthy();

    fireEvent.change(grant, { target: { value: 'disabled' } });
    expect(screen.getByText('cos.create-task')).toBeTruthy();
    expect(screen.getByText('files.write')).toBeTruthy();
    expect(screen.queryByText('brain.search')).toBeNull();
    expect(screen.queryByText('recipe.project-check')).toBeNull();
    fireEvent.change(grant, { target: { value: 'granted' } });
    expect(screen.getByText('brain.search')).toBeTruthy();
    expect(screen.getByText('recipe.project-check')).toBeTruthy();
    expect(screen.queryByText('cos.create-task')).toBeNull();
    fireEvent.change(scope, { target: { value: 'mcp' } });
    expect(screen.getByText('recipe.project-check')).toBeTruthy();
    expect(screen.queryByText('brain.search')).toBeNull();
    expect(screen.queryByText('files.write')).toBeNull();
    fireEvent.change(grant, { target: { value: 'all' } });
    fireEvent.change(scope, { target: { value: 'mind-only' } });
    expect(screen.getByText('cos.create-task')).toBeTruthy();
    expect(screen.getByText('brain.search')).toBeTruthy();
    expect(screen.queryByText('recipe.project-check')).toBeNull();
    expect(screen.queryByText('files.write')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(grant).toHaveValue('all');
    expect(scope).toHaveValue('all');
    expect(screen.getByText('files.write')).toBeTruthy();

    fireEvent.change(search, { target: { value: 'no-such-tool' } });
    const empty = screen.getByText('No tools match these filters.').parentElement;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('4 matching tools')).toBeTruthy();
    expect(search).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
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

  it('renders all eight HTTP methods in CatalogView and omits separator artifacts on empty summaries', async () => {
    api.getApiCatalog.mockResolvedValueOnce({
      ...catalog,
      operations: [
        ...catalog.operations,
        { method: 'OPTIONS', path: '/api/apps/preflight', summary: '', domain: 'apps', domainLabel: 'Apps', contractStatus: 'generated', sideEffect: 'read', access: 'authenticated-ui' },
      ],
    });

    renderPage('/api-reference/catalog');
    expect(await screen.findByText('/api/apps/preflight')).toBeInTheDocument();

    const methodSelect = screen.getByRole('combobox', { name: 'Method' });
    const optionValues = Array.from(methodSelect.querySelectorAll('option')).map((option) => option.value);
    expect(optionValues).toEqual(['all', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'TRACE']);

    fireEvent.change(methodSelect, { target: { value: 'OPTIONS' } });
    expect(screen.getByText('/api/apps/preflight')).toBeInTheDocument();
    expect(screen.getByText('authenticated-ui')).toBeInTheDocument();
    expect(screen.queryByText(/·\s*authenticated-ui/)).toBeNull();
  });

  it('paginates AgentToolsView at 100 tools per page and resets pagination when filters change', async () => {
    const tools = Array.from({ length: 125 }, (_, index) => ({
      name: `tool.item-${String(index + 1).padStart(3, '0')}`,
      providerName: `tool_item_${index + 1}`,
      description: `Tool description ${index + 1}`,
      granted: index % 2 === 0,
      input_schema: { type: 'object', properties: {} },
      policy: { sideEffect: 'read' },
    }));
    api.getCosToolCatalog.mockImplementation(({ scope }) => Promise.resolve(
      scope === 'agent'
        ? { stats: { total: 0, granted: 0 }, tools: [] }
        : { stats: { total: tools.length, granted: 63 }, tools },
    ));

    renderPage('/api-reference/tools');
    expect(await screen.findByText('tool.item-001')).toBeInTheDocument();
    expect(screen.getByText('tool.item-100')).toBeInTheDocument();
    expect(screen.queryByText('tool.item-101')).toBeNull();
    expect(screen.getByText('125 matching tools')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show 25 more' }));
    expect(screen.getByText('tool.item-125')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show .* more/ })).toBeNull();

    // Changing a filter resets the visible window back to PAGE_SIZE.
    fireEvent.change(screen.getByPlaceholderText('Search name, provider, or description'), { target: { value: 'tool.item-125' } });
    expect(screen.getByText('tool.item-125')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.queryByText('tool.item-101')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show 25 more' })).toBeInTheDocument();
  });

  it('displays server specVersion and openApiVersion on the Internal REST reference surface', async () => {
    renderPage('/api-reference/rest');
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    const openApiCard = screen.getByText('OpenAPI').parentElement;
    const specVersionCard = screen.getByText('Spec version').parentElement;
    expect(within(openApiCard).getByText('3.0.3')).toBeInTheDocument();
    expect(within(specVersionCard).getByText('1.7.1')).toBeInTheDocument();
  });

  it('shows an explanatory empty state with a settings link when Exposed REST has zero paths and no active filters', async () => {
    api.getOpenApiSpec.mockResolvedValue({
      openapi: '3.0.3',
      info: { title: 'PortOS Public API', version: '1.7.1' },
      paths: {},
    });

    renderPage('/api-reference/rest');
    expect(await screen.findByText('/api/cos/mind/tools')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Exposed' }));

    expect(await screen.findByText(/No REST APIs are exposed externally yet/i)).toBeInTheDocument();
    expect(screen.queryByText('No operations match these filters.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    const settingsLink = screen.getByRole('link', { name: /Configure API access/i });
    expect(settingsLink).toHaveAttribute('href', '/settings/api-access');

    // Applying a filter switches back to the filter-miss state with Clear filters.
    fireEvent.change(screen.getByPlaceholderText('Search method, path, summary, or tag'), { target: { value: 'voice' } });
    expect(screen.getByText('No operations match these filters.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Configure API access/i })).toBeNull();
    const empty = screen.getByText('No operations match these filters.').parentElement;
    fireEvent.click(within(empty).getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText(/No REST APIs are exposed externally yet/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Configure API access/i })).toHaveAttribute('href', '/settings/api-access');
  });

  it('shows non-filter-blaming unfiltered empty states in CatalogView, EventCatalogView, and AgentToolsView', async () => {
    api.getApiCatalog.mockResolvedValueOnce({
      ...catalog,
      stats: { ...catalog.stats, operations: 0, domains: 0, modeled: 0, generated: 0 },
      domains: [],
      operations: [],
    });
    const catalogRender = renderPage('/api-reference/catalog');
    expect(await screen.findByText('No API operations are available.')).toBeInTheDocument();
    expect(screen.queryByText('No operations match these filters.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    catalogRender.unmount();

    api.getSocketEventCatalog.mockResolvedValueOnce({
      stats: { events: 0, sourceFiles: 0, clientToServer: 0, serverToClient: 0, modeled: 0, generated: 0 },
      domains: [],
      events: [],
    });
    const eventsRender = renderPage('/api-reference/events');
    expect(await screen.findByText('No Socket.IO events are available.')).toBeInTheDocument();
    expect(screen.queryByText('No events match these filters.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
    eventsRender.unmount();

    api.getCosToolCatalog.mockImplementation(({ scope }) => Promise.resolve(
      scope === 'agent'
        ? { stats: { total: 0, granted: 0 }, tools: [] }
        : { stats: { total: 0, granted: 0 }, tools: [] },
    ));
    renderPage('/api-reference/tools');
    expect(await screen.findByText('No agent tools are available.')).toBeInTheDocument();
    expect(screen.queryByText('No tools match these filters.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('matches multi-word domainLabel queries in CatalogView and EventCatalogView', async () => {
    api.getApiCatalog.mockResolvedValueOnce({
      ...catalog,
      domains: [
        ...catalog.domains,
        { id: 'image-gen', label: 'Image Gen', operations: 1 },
      ],
      operations: [
        ...catalog.operations,
        { method: 'GET', path: '/api/image-gen/models', summary: 'Read Models', domain: 'image-gen', domainLabel: 'Image Gen', contractStatus: 'generated', sideEffect: 'read', access: 'authenticated-ui' },
      ],
    });
    const catalogRender = renderPage('/api-reference/catalog');
    expect(await screen.findByText('/api/image-gen/models')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search method, path, summary, or domain'), { target: { value: 'Image Gen' } });
    expect(screen.getByText('/api/image-gen/models')).toBeInTheDocument();
    expect(screen.queryByText('/api/cos/mind/tools')).toBeNull();
    catalogRender.unmount();

    api.getSocketEventCatalog.mockResolvedValueOnce({
      stats: { events: 2, sourceFiles: 2, clientToServer: 0, serverToClient: 2, modeled: 0, generated: 2 },
      domains: [
        { id: 'cos', label: 'Cos', events: 1 },
        { id: 'video-gen', label: 'Video Gen', events: 1 },
      ],
      events: [
        ...socketEvents.events,
        {
          event: 'video-gen:progress', directions: ['server-to-client'], summary: 'Render progress update',
          domain: 'video-gen', domainLabel: 'Video Gen', contractStatus: 'generated', modeledDirections: [], payloadSchemas: {},
        },
      ],
    });
    renderPage('/api-reference/events');
    expect(await screen.findByText('video-gen:progress')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search event, summary, or domain'), { target: { value: 'Video Gen' } });
    expect(screen.getByText('video-gen:progress')).toBeInTheDocument();
    expect(screen.queryByText('cos:mind:event')).toBeNull();
  });
});
