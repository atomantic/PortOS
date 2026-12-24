import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getPersistentMindTools: vi.fn(),
  getMindRecipes: vi.fn().mockResolvedValue({ recipes: [] }),
  getProviders: vi.fn(),
  updateCosConfig: vi.fn(),
}));

vi.mock('../../services/apiAgents.js', () => ({
  getPersistentMindTools: api.getPersistentMindTools,
  getMindRecipes: api.getMindRecipes,
  updateCosConfig: api.updateCosConfig,
}));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));
vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import PersistentMindTools from './PersistentMindToolsPanel';

const response = (overrides = {}) => ({
  schemaVersion: 1,
  capabilities: { schemaVersion: 1, createTasks: false, toolExposureRetentionTurns: 3, toolExposureAllSchemas: false },
  tools: [{
    id: 'cos.create-task',
    capability: 'createTasks',
    name: 'Queue CoS agent tasks',
    description: 'Request a bounded, typed CoS task for an app using a configured coding provider.',
    kind: 'typed-action',
    defaultEnabled: false,
    granted: false,
    guardrails: ['Up to five requests per turn'],
  }],
  boundaries: ['No arbitrary shell or file-system access'],
  taskCatalog: null,
  managedApps: null,
  ...overrides,
});

const renderPage = () => render(
  <MemoryRouter initialEntries={['/cos/mind/tools']}>
    <PersistentMindTools />
  </MemoryRouter>,
);

describe('PersistentMindTools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getPersistentMindTools.mockResolvedValue(response());
    api.getProviders.mockResolvedValue({ providers: [] });
    api.updateCosConfig.mockResolvedValue({ success: true });
  });

  it('allows user recipe management with its separate Mind grant off and preserves the grant on later saves', async () => {
    const user = userEvent.setup();
    renderPage();
    const grant = await screen.findByRole('checkbox', { name: 'Allow mind to manage saved tool recipes' });
    expect(grant).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'New recipe' })).toBeEnabled();
    await user.click(grant);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindCapabilities: expect.objectContaining({ schemaVersion: 12, manageToolRecipes: true, readPortos: false }),
    }, { silent: true }));
    await user.click(screen.getByRole('checkbox', { name: 'Allow bounded PortOS reads' }));
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenLastCalledWith({
      persistentMindCapabilities: expect.objectContaining({ manageToolRecipes: true, readPortos: true }),
    }, { silent: true }));
  });

  it('updates executable tool access after changing a grant', async () => {
    api.getPersistentMindTools.mockResolvedValue(response({ semanticTools: [{
      name: 'eidoverse.augment', description: 'Build a private world', granted: false,
      input_schema: { type: 'object' }, policy: { requiredCapabilities: ['manageEidoverse'] },
    }] }));
    renderPage();
    expect(await screen.findByText('eidoverse.augment · Disabled')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('checkbox', { name: 'Allow private Eidoverse world management' }));
    expect(await screen.findByText('eidoverse.augment · Granted')).toBeInTheDocument();
  });

  it('saves peer travel as a separate default-off grant', async () => {
    renderPage();
    const toggle = await screen.findByRole('checkbox', { name: 'Allow guest travel and chat with federated worlds' });
    expect(toggle).not.toBeChecked();
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindCapabilities: expect.objectContaining({ schemaVersion: 12, visitEidoversePeers: true, manageEidoverse: false }),
    }, { silent: true }));
  });

  it('renders the server-described authority inventory and hard boundaries', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Access inventory' })).toBeInTheDocument();
    expect(screen.getByText(/persistent-mind capabilities granted/)).toHaveTextContent('0 of 1');
    expect(screen.getByText('No arbitrary shell or file-system access')).toBeInTheDocument();
    expect(screen.getByText('Off by default')).toBeInTheDocument();
  });

  it('edits the typed task grant and refreshes the newly available catalog', async () => {
    const user = userEvent.setup();
    api.getPersistentMindTools
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response({
        capabilities: { schemaVersion: 3, createTasks: true, manageMind: false, readPortos: false, writePortos: false },
        tools: [{ ...response().tools[0], granted: true }],
        taskCatalog: { providers: [{ id: 'codex', name: 'Codex', type: 'cli', models: [{ id: 'gpt-5', efforts: ['low', 'high'] }] }] },
        managedApps: [{ id: 'example-app', name: 'Example App', planOnly: true, forge: 'github', granted: true }],
      }));
    renderPage();

    const toggle = await screen.findByRole('checkbox', { name: 'Allow mind to queue Agent Ops agent tasks' });
    await user.click(toggle);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: { schemaVersion: 12, createTasks: true, fileIssues: false, auditReports: false, manageMind: false, manageToolRecipes: false, manageEidoverse: false, visitEidoversePeers: false, promoteEidoverseFoundations: false, installEidoverseControllers: false, callUser: false, adjustLocalContext: false, readPortos: false, writePortos: false, taskModelAllowlist: [] } },
      { silent: true },
    ));
    expect(await screen.findByText(/persistent-mind capabilities granted/)).toHaveTextContent('1 of 1');
    expect(screen.getByText('Granted')).toBeInTheDocument();
    expect(screen.queryByText('Coding providers, models, and effort')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Implementation or Plan & File Issue/)).not.toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Example App automation' })).toHaveAttribute('href', '/apps/example-app/automation');
    expect(api.getPersistentMindTools).toHaveBeenCalledTimes(2);
  });

  it('requires a separate opt-in to mkserve cache repair and saves only that grant', async () => {
    const user = userEvent.setup();
    renderPage();
    const toggle = await screen.findByRole('checkbox', { name: 'Allow Mind to repair the local mkserve engine cache' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: { repairManagedMkserve: true } }, { silent: true },
    ));
    expect(screen.getByRole('checkbox', { name: 'Allow bounded PortOS updates' })).not.toBeChecked();
  });

  it('grants self-maintenance separately from broader PortOS write access', async () => {
    const user = userEvent.setup();
    renderPage();

    const toggle = await screen.findByRole('checkbox', { name: 'Allow mind to clean up its mindspace' });
    await user.click(toggle);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: {
        schemaVersion: 12,
        createTasks: false,
        fileIssues: false, auditReports: false,
        manageMind: true,
        manageToolRecipes: false,
        manageEidoverse: false,
        visitEidoversePeers: false,
        promoteEidoverseFoundations: false,
        installEidoverseControllers: false,
        callUser: false,
        adjustLocalContext: false,
        readPortos: false,
        writePortos: false,
        taskModelAllowlist: [],
      } },
      { silent: true },
    ));
    expect(screen.getByRole('checkbox', { name: 'Allow bounded PortOS updates' })).not.toBeChecked();
  });

  it('allows all listed apps without changing maintenance scope or other permissions', async () => {
    const user = userEvent.setup();
    const allowedAppIds = ['unlisted', 'first', 'second'];
    api.getPersistentMindTools.mockResolvedValueOnce(response({
      capabilities: { createTasks: true, allowedAppIds: ['unlisted', 'first'] },
      managedApps: [
        { id: 'first', name: 'First', granted: true, forge: null },
        { id: 'second', name: 'Second', granted: false, forge: 'github' },
      ],
    }));
    api.updateCosConfig.mockResolvedValueOnce({ persistentMindCapabilities: { createTasks: true, allowedAppIds } });
    renderPage();
    const allow = await screen.findByRole('button', { name: 'Allow all listed apps' });
    await user.click(allow);
    expect(api.updateCosConfig).toHaveBeenCalledExactlyOnceWith({ persistentMindCapabilities: { allowedAppIds } }, { silent: true });
    expect(screen.getByLabelText('First')).toBeChecked();
    expect(screen.getByLabelText('Second')).toBeChecked();
    expect(allow).toBeDisabled();
    expect(screen.getByLabelText(/Allow mind to read and file/)).not.toBeChecked();
  });

  it('lets the user narrow task access to individual managed apps', async () => {
    const user = userEvent.setup();
    api.getPersistentMindTools.mockResolvedValueOnce(response({
      capabilities: { schemaVersion: 3, createTasks: true, manageMind: false, readPortos: false, writePortos: false },
      tools: [{ ...response().tools[0], granted: true }],
      taskCatalog: { providers: [] },
      managedApps: [
        { id: 'example-app', name: 'Example App', planOnly: false, forge: null, granted: true },
        { id: 'second-app', name: 'Second App', planOnly: true, forge: 'github', granted: true },
      ],
    }));
    renderPage();

    const secondApp = await screen.findByRole('checkbox', { name: 'Second App' });
    expect(secondApp).toBeChecked();
    await user.click(secondApp);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: {
        schemaVersion: 12,
        createTasks: true,
        fileIssues: false, auditReports: false,
        manageMind: false,
        manageToolRecipes: false,
        manageEidoverse: false,
        visitEidoversePeers: false,
        promoteEidoverseFoundations: false,
        installEidoverseControllers: false,
        callUser: false,
        adjustLocalContext: false,
        readPortos: false,
        writePortos: false,
        taskModelAllowlist: [],
        allowedAppIds: ['example-app'],
      } },
      { silent: true },
    ));
    expect(secondApp).not.toBeChecked();
    expect(screen.getByRole('link', { name: 'Example App automation' })).toHaveAttribute('href', '/apps/example-app/automation');
  });

  it('does not let a stale catalog refresh restore a revoked grant', async () => {
    const user = userEvent.setup();
    let resolveCatalog;
    api.getPersistentMindTools
      .mockResolvedValueOnce(response())
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveCatalog = resolve;
      }));
    renderPage();

    const toggle = await screen.findByRole('checkbox', { name: 'Allow mind to queue Agent Ops agent tasks' });
    await user.click(toggle);
    await waitFor(() => expect(api.getPersistentMindTools).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toggle).toBeChecked());

    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    resolveCatalog(response({
      capabilities: { schemaVersion: 3, createTasks: true, manageMind: false, readPortos: false, writePortos: false },
      tools: [{ ...response().tools[0], granted: true }],
      taskCatalog: { providers: [] },
      managedApps: [{ id: 'stale-app', name: 'Stale App', planOnly: false, forge: null, granted: true }],
    }));

    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(screen.queryByText('Stale App')).not.toBeInTheDocument();
  });

  it('grants issue filing independently and scopes it with the shared managed-app roster', async () => {
    const user = userEvent.setup();
    api.getPersistentMindTools
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response({
        capabilities: { schemaVersion: 12, createTasks: false, fileIssues: true },
        // The roster carries the PLAN.md app too, so narrowing the allowlist
        // here cannot silently revoke an app the task grant would need.
        managedApps: [
          { id: 'example-app', name: 'Example App', planOnly: true, forge: 'github', granted: true },
          { id: 'plan-app', name: 'Plan App', planOnly: false, forge: null, granted: true },
        ],
      }));
    renderPage();

    const toggle = await screen.findByRole('checkbox', { name: /Allow mind to read and file GitHub\/GitLab issues/ });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: expect.objectContaining({ schemaVersion: 12, fileIssues: true, createTasks: false }) },
      { silent: true },
    ));

    const planApp = await screen.findByRole('checkbox', { name: 'Plan App' });
    expect(screen.getByText(/No forge tracker/)).toBeInTheDocument();
    await user.click(planApp);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenLastCalledWith(
      { persistentMindCapabilities: expect.objectContaining({ fileIssues: true, allowedAppIds: ['example-app'] }) },
      { silent: true },
    ));
  });

  it('saves the progressive tool-exposure retention window on blur and shows its current value', async () => {
    const user = userEvent.setup();
    // Drain the initial fetch and passive capability-sync effects before
    // editing: finding the field alone is not a completed mount barrier.
    await act(async () => { renderPage(); });

    const retentionInput = await screen.findByLabelText('Retention window (extra turns)');
    expect(retentionInput).toHaveValue(3);
    await user.click(retentionInput);
    // Replace in one event; clearing a numeric input is a separate value (0).
    fireEvent.change(retentionInput, { target: { value: '5' } });
    expect(retentionInput).toHaveValue(5);
    await user.tab();

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindCapabilities: { toolExposureRetentionTurns: 5 },
    }, { silent: true }));
  });

  it('saves the all-schemas escape hatch as its own toggle without disturbing other grants', async () => {
    const user = userEvent.setup();
    renderPage();

    const allSchemasToggle = await screen.findByRole('checkbox', { name: /Send every schema on every turn/ });
    expect(allSchemasToggle).not.toBeChecked();
    await user.click(allSchemasToggle);

    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith({
      persistentMindCapabilities: { toolExposureAllSchemas: true },
    }, { silent: true }));
  });

  describe('a tap that leaves the retention field and presses another control', () => {
    const holdSaves = () => {
      const held = [];
      api.updateCosConfig.mockImplementation(() => new Promise((resolve, reject) => { held.push({ resolve, reject }); }));
      return held;
    };
    const sent = () => api.updateCosConfig.mock.calls.map(([config]) => config.persistentMindCapabilities);
    const settle = (run) => act(async () => run());
    const editRetentionThenTap = async (name) => {
      await act(async () => { renderPage(); });
      const retention = await screen.findByLabelText('Retention window (extra turns)');
      await userEvent.click(retention);
      fireEvent.change(retention, { target: { value: '5' } });
      await userEvent.click(screen.getByRole('checkbox', { name }));
      return retention;
    };

    it('saves the retention window first and then the checkbox', async () => {
      const held = holdSaves();
      const retention = await editRetentionThenTap(/Send every schema/);
      expect(screen.getByRole('checkbox', { name: /Send every schema/ })).toBeChecked();
      expect(sent()).toEqual([{ toolExposureRetentionTurns: 5 }]);
      await settle(() => held[0].resolve({ success: true }));
      expect(sent()[1]).toEqual({ toolExposureAllSchemas: true });
      await settle(() => held[1].resolve({ success: true }));
      expect(retention).toHaveValue(5);
      expect(screen.getByRole('checkbox', { name: /Send every schema/ })).toBeChecked();
    });

    it('still saves the checkbox when the retention save fails', async () => {
      const held = holdSaves();
      await editRetentionThenTap(/Send every schema/);
      await settle(() => held[0].reject(new Error('Not saved')));
      expect(toast.error).toHaveBeenCalledWith('Not saved');
      expect(sent()[1]).toEqual({ toolExposureAllSchemas: true });
      await settle(() => held[1].resolve({ success: true }));
      expect(screen.getByRole('checkbox', { name: /Send every schema/ })).toBeChecked();
    });

    it('keeps a grant that was saved while the retention save was still running', async () => {
      const held = holdSaves();
      const retention = await editRetentionThenTap('Allow mind to manage saved tool recipes');
      await settle(() => held[1].resolve({ persistentMindCapabilities: { ...response().capabilities, manageToolRecipes: true } }));
      await settle(() => held[0].resolve({ success: true }));
      expect(screen.getByRole('checkbox', { name: 'Allow mind to manage saved tool recipes' })).toBeChecked();
      expect(retention).toHaveValue(5);
    });
  });

  it('keeps the failure visible instead of presenting an empty inventory', async () => {
    api.getPersistentMindTools.mockRejectedValue(new Error('Server unreachable'));
    renderPage();

    expect(await screen.findByText('Tools unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/persistent-mind capabilities granted/)).not.toBeInTheDocument();
  });

  it('offers the call grant off by default and sends it as an explicit false alongside other edits', async () => {
    // A phone call is the one grant whose absence the user cannot notice by
    // looking at a screen, so the control must be visible even when off, and
    // an unrelated toggle must never quietly drop the field from the payload.
    const user = userEvent.setup();
    renderPage();

    const callToggle = await screen.findByRole('checkbox', { name: /Allow mind to call you on FaceTime Audio/ });
    expect(callToggle).not.toBeChecked();

    await user.click(callToggle);
    await waitFor(() => expect(api.updateCosConfig).toHaveBeenCalledWith(
      { persistentMindCapabilities: {
        schemaVersion: 12,
        createTasks: false,
        fileIssues: false, auditReports: false,
        manageMind: false,
        manageToolRecipes: false,
        manageEidoverse: false,
        visitEidoversePeers: false,
        promoteEidoverseFoundations: false,
        installEidoverseControllers: false,
        callUser: true,
        adjustLocalContext: false,
        readPortos: false,
        writePortos: false,
        taskModelAllowlist: [],
      } },
      { silent: true },
    ));
  });

  // A capability-only optimistic update used to overwrite the server's effective
  // report restriction after saving any grant on this page.
  it('keeps the server report restriction visible after a capability save', async () => {
    const user = userEvent.setup();
    const access = { granted: false, reason: 'The development maintainer role is disabled.', reasonCode: 'maintainer-disabled', apps: [] };
    api.getPersistentMindTools.mockResolvedValueOnce(response({
      capabilities: { auditReports: true, readPortos: true },
      tools: [{ id: 'reports.audit', capability: 'auditReports', name: 'Audit private reports', granted: false, access }],
      semanticTools: [{ name: 'reports.next', family: 'reports', granted: false, access,
        policy: { requiredCapabilities: ['auditReports', 'readPortos'] }, input_schema: {} }],
    })).mockImplementationOnce(() => new Promise(() => {}));
    renderPage();
    expect(await screen.findByText('Private report access restricted')).toBeInTheDocument();
    expect(screen.getAllByText('The development maintainer role is disabled.').length).toBeGreaterThan(0);
    expect(screen.getByText('reports.next · Disabled')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Allow mind to clean up its mindspace' }));
    await waitFor(() => expect(api.getPersistentMindTools).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Restricted')).toBeInTheDocument();
    expect(screen.getByText('reports.next · Disabled')).toBeInTheDocument();
  });
});
