import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';

// Mock the API surface EditAppDrawer touches on mount, plus the work-tracker
// resolver and the update path used on save.
const { getInstanceFeatures } = vi.hoisted(() => ({ getInstanceFeatures: vi.fn() }));
vi.mock('../../services/apiApps.js', () => ({
  getAppWorkTracker: vi.fn(),
  getAppRepositorySources: vi.fn(),
  updateApp: vi.fn(),
  upgradeAppTls: vi.fn(),
  getDatadogInstances: vi.fn(),
}));

vi.mock('../../services/apiDockerContainment.js', () => ({ getAppSandboxStatus: vi.fn(), prepareAppSandbox: vi.fn() }));

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures,
}));

import {
  getDatadogInstances,
  getAppWorkTracker,
  getAppRepositorySources,
  updateApp,
  upgradeAppTls,
} from '../../services/apiApps.js';
import { getAppSandboxStatus, prepareAppSandbox } from '../../services/apiDockerContainment.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { PORTOS_APP_ID } from '../../services/apiCore';
import EditAppDrawer from './EditAppDrawer';

const APP = {
  id: 'app-1',
  name: 'My App',
  repoPath: '/repo',
  workTracker: 'auto',
};

// The drawer is now tabbed and deep-links its active tab via a URL search param
// (useDrawerTab), so every render needs a real router around it.
function renderDrawer(props = {}, children = null) {
  return render(
    <MemoryRouter>
      <EditAppDrawer app={APP} onClose={() => {}} onSave={() => {}} {...props} />
      {children}
    </MemoryRouter>
  );
}

// Switch to a named tab pill (both a desktop tab button and a mobile <select>
// option render; target the tab button).
async function openTab(name) {
  const tab = await screen.findByRole('tab', { name });
  await act(async () => { fireEvent.click(tab); });
}

beforeEach(() => {
  __resetInstanceFeatureCache();
  getDatadogInstances.mockResolvedValue({ instances: {} });
  getInstanceFeatures.mockResolvedValue({
    features: [
      { id: 'datadog', label: 'DataDog', enabled: true },
      { id: 'jira', label: 'JIRA', enabled: true },
    ],
  });
  getAppWorkTracker.mockResolvedValue({
    configured: 'auto',
    resolved: 'github',
    host: 'github.com',
    forge: 'gh',
    source: 'origin',
  });
  getAppRepositorySources.mockResolvedValue({ sources: [] });
  getAppSandboxStatus.mockResolvedValue({ sandboxed: false, docker: { state: 'disabled', ready: false, message: 'Off.' }, otherOwner: null });
  updateApp.mockResolvedValue({});
  upgradeAppTls.mockResolvedValue({ helperPath: 'lib/tailscale-https.js', snippet: 'startTls()', certDirHint: '/certs' });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EditAppDrawer tabbed layout', () => {
  it('guards route exits while dirty but allows switching drawer tabs', async () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter initialEntries={['/apps/app-1?appTab=general']}>
        <Link to="/elsewhere">Leave editor</Link>
        <Routes>
          <Route path="/apps/:id" element={<EditAppDrawer app={APP} onClose={onClose} onSave={() => {}} />} />
          <Route path="/elsewhere" element={<div>Elsewhere</div>} />
        </Routes>
      </MemoryRouter>
    );
    await screen.findByRole('tab', { name: 'General' });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Changed' } });
    await openTab('Commands');
    expect(screen.queryByText('Discard your unsaved app settings and leave?')).not.toBeInTheDocument();
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByText('Leave editor'));
    expect(screen.getByText('Discard your unsaved app settings and leave?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(onClose).not.toHaveBeenCalled();
    await openTab('General');
    expect(screen.getByLabelText('Name')).toHaveValue('Changed');
    fireEvent.click(screen.getByText('Leave editor'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Elsewhere')).toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('stores the owner’s app commands without keeping the PM2 controls visible', async () => {
    renderDrawer({ app: { ...APP, apiPort: 9000, startCommands: ['npm run dev'] } });
    await openTab('Commands');
    fireEvent.change(screen.getByLabelText('Runtime control'), { target: { value: 'commands' } });
    expect(screen.queryByLabelText(/PM2 Process Names/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Start command')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Start command'), { target: { value: 'npm start' } });
    fireEvent.change(screen.getByLabelText('Stop command'), { target: { value: 'npm stop' } });
    fireEvent.change(screen.getByLabelText('Restart command'), { target: { value: 'npm restart' } });
    fireEvent.change(screen.getByLabelText('Launch URL (optional)'), { target: { value: 'https://app.example.com/' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].lifecycle).toEqual({
      start: 'npm start', stop: 'npm stop', restart: 'npm restart', statusPort: 9000, launchUrl: 'https://app.example.com/',
    });
  });

  it('loads only the explicitly saved native Start command', async () => {
    renderDrawer({ app: { ...APP, startCommands: ['npm run dev'], lifecycle: {
      start: 'docker compose up -d', stop: 'docker compose stop', restart: 'docker compose restart', statusPort: 9000,
    } } });
    await openTab('Commands');
    expect(screen.getByLabelText('Runtime control')).toHaveValue('commands');
    expect(screen.getByLabelText('Start command')).toHaveValue('docker compose up -d');
  });

  it('opens on the General tab with the name field visible', async () => {
    renderDrawer();
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
    // Work Tracker lives on a different tab, so it should not be mounted yet.
    expect(screen.queryByLabelText('Work Tracker')).not.toBeInTheDocument();
  });

  it('renders all five section tabs', async () => {
    renderDrawer();
    for (const label of ['General', 'Ports & TLS', 'Commands', 'Workflow', 'Features']) {
      expect(await screen.findByRole('tab', { name: label })).toBeInTheDocument();
    }
  });

  it('has no JIRA tab — that config moved to the app detail page JIRA tab', async () => {
    renderDrawer();
    await screen.findByRole('tab', { name: 'General' });
    expect(screen.queryByRole('tab', { name: 'JIRA' })).not.toBeInTheDocument();
  });

  it('lets each managed-app feature inherit or override the global setting', async () => {
    renderDrawer();
    await openTab('Features');

    expect(screen.getByLabelText('DataDog availability')).toHaveValue('inherit');
    expect(screen.getByLabelText('JIRA availability')).toHaveValue('inherit');

    fireEvent.change(screen.getByLabelText('JIRA availability'), { target: { value: 'enabled' } });
    fireEvent.change(screen.getByLabelText('DataDog availability'), { target: { value: 'disabled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].featureOverrides).toEqual({
      datadog: false,
      jira: true,
    });
  });
});

describe('EditAppDrawer unsaved changes', () => {
  it('closes cleanly after the TLS upgrade persists its port', async () => {
    const onClose = vi.fn();
    renderDrawer({ app: { ...APP, uiPort: 3000 }, onClose });
    await openTab('Ports & TLS');

    fireEvent.click(screen.getByRole('button', { name: 'Upgrade to TLS' }));
    await waitFor(() => expect(upgradeAppTls).toHaveBeenCalledWith(APP.id, { tlsPort: 4000, force: false }));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('group', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
  });

  it('keeps unrelated edits dirty and excludes the persisted TLS port from save', async () => {
    renderDrawer({ app: { ...APP, uiPort: 3000 } });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Updated App' } });
    await openTab('Ports & TLS');

    fireEvent.click(screen.getByRole('button', { name: 'Upgrade to TLS' }));
    await waitFor(() => expect(upgradeAppTls).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalledWith(APP.id, { name: 'Updated App' }, { silent: true }));
  });

  it.each(['Close Edit App', 'Cancel'])('closes a clean drawer immediately via %s', async (action) => {
    const onClose = vi.fn();
    renderDrawer({ onClose });
    await openTab('Workflow');
    fireEvent.click(screen.getByRole('button', { name: action }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole('group', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
  });

  it('keeps changes from multiple tabs until discard is confirmed', async () => {
    const onClose = vi.fn();
    renderDrawer({ onClose });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Updated App' } });
    await openTab('Commands');
    fireEvent.change(screen.getByLabelText('Build Command'), { target: { value: 'npm run build' } });

    fireEvent.click(screen.getByRole('button', { name: 'Close Edit App' }));
    const prompt = screen.getByRole('group', { name: 'Discard unsaved changes?' });
    expect(prompt).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole('button', { name: 'Keep editing' }));
    expect(prompt).not.toBeInTheDocument();
    expect(screen.getByLabelText('Build Command')).toHaveValue('npm run build');
    await openTab('General');
    expect(screen.getByLabelText('Name')).toHaveValue('Updated App');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(updateApp).not.toHaveBeenCalled();
  });

  it('closes without confirmation when a feature override is restored', async () => {
    const onClose = vi.fn();
    renderDrawer({ onClose });
    await openTab('Features');
    const setting = screen.getByLabelText('JIRA availability');
    fireEvent.change(setting, { target: { value: 'enabled' } });
    fireEvent.change(setting, { target: { value: 'inherit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([false, true])('navigates to the JIRA tab only after any required confirmation (dirty: %s)', async (dirty) => {
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <MemoryRouter>
          {open && <EditAppDrawer app={{ ...APP, workTracker: 'jira' }} onClose={() => {
            onClose();
            setOpen(false);
          }} />}
          <Routes>
            <Route path="/apps/app-1/jira" element={<h1>JIRA board</h1>} />
            <Route path="*" element={null} />
          </Routes>
        </MemoryRouter>
      );
    }
    render(<Harness />);
    await openTab('Workflow');
    if (dirty) fireEvent.change(screen.getByLabelText('GitHub Account'), { target: { value: 'example-bot' } });

    const jira = screen.getByRole('link', { name: 'JIRA tab' });
    fireEvent.click(jira);
    if (dirty) {
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByText('JIRA board')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.getByLabelText('GitHub Account')).toHaveValue('example-bot');
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(jira);
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    }
    expect(onClose).toHaveBeenCalledOnce();
    expect(await screen.findByRole('heading', { name: 'JIRA board' })).toBeInTheDocument();
  });
});

describe('EditAppDrawer guarded exits and text limits', () => {
  it('confirms before the Configure DataDog link discards unsaved changes', async () => {
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <MemoryRouter>
          {open && <EditAppDrawer app={APP} onClose={() => {
            onClose();
            setOpen(false);
          }} />}
          <Routes>
            <Route path="/devtools/datadog" element={<h1>DataDog settings</h1>} />
            <Route path="*" element={null} />
          </Routes>
        </MemoryRouter>
      );
    }
    render(<Harness />);
    await openTab('Features');
    fireEvent.click(screen.getByLabelText('Enable DataDog Monitoring'));
    fireEvent.click(await screen.findByRole('link', { name: 'Configure DataDog' }));

    expect(screen.queryByText('DataDog settings')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(await screen.findByRole('heading', { name: 'DataDog settings' })).toBeInTheDocument();
  });

  it('returns to the Workflow tab when Save finds the deployment model over its limit', async () => {
    const [tab, field, limit] = ['Workflow', 'Deployment model for quality audits', 2000];
    renderDrawer();
    await openTab(tab);
    fireEvent.change(await screen.findByLabelText(field), { target: { value: 'x'.repeat(limit + 1) } });
    await openTab('General');
    const save = screen.getByRole('button', { name: 'Save Changes' });
    expect(save).toBeEnabled();
    await act(async () => { fireEvent.click(save); });

    expect(screen.getByRole('alert')).toHaveTextContent(`${field} must be ${limit.toLocaleString('en-US')} characters or fewer.`);
    expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
    expect(updateApp).not.toHaveBeenCalled();
  });
});

describe('EditAppDrawer work tracker selector', () => {
  it('renders a labeled select with the five tracker options on the Workflow tab', async () => {
    renderDrawer();
    await openTab('Workflow');

    const select = await screen.findByLabelText('Work Tracker');
    expect(select).toBeInTheDocument();
    expect(select).toHaveValue('auto');

    const optionValues = Array.from(select.querySelectorAll('option')).map(o => o.value);
    expect(optionValues).toEqual(['auto', 'plan', 'github', 'gitlab', 'jira']);
  });

  it('shows the resolved auto target from the work-tracker endpoint', async () => {
    renderDrawer();
    await openTab('Workflow');

    await screen.findByLabelText('Work Tracker');
    expect(getAppWorkTracker).toHaveBeenCalledWith('app-1');
    await waitFor(() =>
      expect(screen.getByText(/Auto → GitHub Issues \(origin: github\.com\)/)).toBeInTheDocument()
    );
  });

  it('updates the selection locally and includes workTracker in the save payload', async () => {
    renderDrawer();
    await openTab('Workflow');

    const select = await screen.findByLabelText('Work Tracker');
    fireEvent.change(select, { target: { value: 'gitlab' } });
    expect(select).toHaveValue('gitlab');

    // The Save button lives in the footer and is present on every tab.
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    const [id, payload] = updateApp.mock.calls[0];
    expect(id).toBe('app-1');
    expect(payload.workTracker).toBe('gitlab');
  });

  it('saves a trimmed GitHub account pin and defaults it to blank', async () => {
    renderDrawer();
    await openTab('Workflow');

    const input = await screen.findByLabelText('GitHub Account');
    // Blank is the documented "infer from the repo owner" default, so an app
    // that never set one must not send a value that looks deliberate.
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: '  acme-bot  ' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].forgeAccount).toBe('acme-bot');
  });

  it('omits `jira` from the save payload so a drawer save cannot clobber the JIRA tab config', async () => {
    // The server shallow-merges the PUT, so an ABSENT `jira` key preserves the
    // stored config. Sending `{ enabled: false }` (what the removed drawer tab
    // did when its checkbox was unmounted) would silently disable an app's JIRA
    // integration on an unrelated save.
    renderDrawer({ app: { ...APP, jira: { enabled: true, instanceId: 'inst-1', projectKey: 'PROJ' } } });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Renamed' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1]).not.toHaveProperty('jira');
    expect(updateApp.mock.calls[0][1]).not.toHaveProperty('datadog');
  });

  it('selects upstream contribution without mutating ordinary workflow preferences', async () => {
    getAppRepositorySources.mockResolvedValue({ sources: [{
      id: 'primary', branch: 'portos-runtime', origin: { fullName: 'owner/fork' },
      upstream: { fullName: 'org/canonical', branch: 'stable' },
    }] });
    renderDrawer({ app: { ...APP, defaultOpenPR: false, defaultPrCompletion: 'draft', useAutoMerge: true } });
    await openTab('Workflow');
    const select = screen.getByLabelText('Contribution workflow');
    expect(select).toHaveValue('origin');
    fireEvent.change(select, { target: { value: 'upstream' } });
    expect(await screen.findByText('Current runtime checkout: portos-runtime')).toBeInTheDocument();
    expect(screen.getByText('Contribution base: org/canonical · stable')).toBeInTheDocument();
    expect(screen.getByLabelText('Default PR completion')).toHaveValue('leave-open');
    expect(screen.getByLabelText('Default PR completion')).toBeDisabled();
    expect(screen.getByLabelText('Use auto-merge')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1]).toEqual({ contributionMode: 'upstream' });
  });

  it('follows the contribution mode until Docker or this machine is chosen, and warns about a repository someone else owns', async () => {
    getAppSandboxStatus.mockResolvedValue({ sandboxed: false, docker: { ready: false, message: 'Off.' }, otherOwner: 'example-owner' });
    renderDrawer();
    await openTab('Workflow');
    const select = screen.getByLabelText('Run installs and tests in');
    expect(within(select).getByRole('option', { name: 'Default (this machine)' }).selected).toBe(true);
    expect(await screen.findByText(/belongs to example-owner/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Contribution workflow'), { target: { value: 'upstream' } });
    expect(within(select).getByRole('option', { name: 'Default (Docker)' }).selected).toBe(true);
    expect(screen.getByText(/Save to turn this on/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Contribution workflow'), { target: { value: 'origin' } });

    fireEvent.change(select, { target: { value: 'docker' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1]).toEqual({ sandbox: 'docker' });
  });

  it('gets Docker ready from the drawer and can go back to the default', async () => {
    getAppSandboxStatus.mockResolvedValue({ sandboxed: true, docker: { ready: false, message: 'Docker is not running.' }, otherOwner: null });
    prepareAppSandbox.mockResolvedValue({ sandboxed: true, docker: { ready: true, message: 'Ready.' }, otherOwner: null });
    renderDrawer({ app: { ...APP, sandbox: 'docker' } });
    await openTab('Workflow');
    expect(await screen.findByText('Docker is not running.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get Docker ready' }));
    expect(await screen.findByText('Docker is ready.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Run installs and tests in'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1]).toEqual({ sandbox: null });
  });

  it('saves the selected default PR completion policy', async () => {
    renderDrawer({ app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true } });
    await openTab('Workflow');

    const select = await screen.findByLabelText('Default PR completion');
    expect(select).toHaveValue('review-then-merge');
    fireEvent.change(select, { target: { value: 'leave-open' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].defaultPrCompletion).toBe('leave-open');
  });
  it('says on PortOS itself that claims merge first, until the app has its own choice', async () => {
    const app = { ...APP, id: PORTOS_APP_ID, defaultUseWorktree: true, defaultOpenPR: true };
    renderDrawer({ app });
    await openTab('Workflow');
    expect(await screen.findByText(/Issue claims on PortOS itself merge first/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Default PR completion'), { target: { value: 'leave-open' } });
    expect(screen.queryByText(/Issue claims on PortOS itself merge first/)).not.toBeInTheDocument();
  });
  it('preserves an app draft default when saving another field', async () => {
    renderDrawer({ app: { ...APP, defaultUseWorktree: true, defaultOpenPR: true, defaultPrCompletion: 'draft' } });
    await openTab('Workflow');
    expect(await screen.findByLabelText('Default PR completion')).toHaveValue('draft');
    expect(screen.getByText(/Per-run choices override this default/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Work Tracker'), { target: { value: 'gitlab' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1]).not.toHaveProperty('defaultPrCompletion');
  });

  it('defaults Use auto-merge off for a managed app and on for PortOS, and saves the choice', async () => {
    renderDrawer({ app: { ...APP } });
    await openTab('Workflow');
    const toggle = await screen.findByLabelText('Use auto-merge');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].useAutoMerge).toBe(true);
  });

  it('defaults Use auto-merge on for PortOS itself', async () => {
    renderDrawer({ app: { ...APP, id: 'portos-default' } });
    await openTab('Workflow');
    expect(await screen.findByLabelText('Use auto-merge')).toBeChecked();
  });

  // Publishing writes to the app's own repo, so the stored value must round-trip
  // exactly: an app that opted in stays checked, and turning it back off has to
  // reach the server as `false` rather than being dropped from the payload.
  it('round-trips the opt-in repo quality snapshot toggle', async () => {
    renderDrawer({ app: { ...APP, publishQualitySnapshot: true } });
    await openTab('Workflow');

    const toggle = await screen.findByLabelText(/Publish quality snapshot to repo/);
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].publishQualitySnapshot).toBe(false);
  });

  describe('audit priorities editor', () => {
    const saved = () => updateApp.mock.calls[0][1];
    const save = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
      await waitFor(() => expect(updateApp).toHaveBeenCalled());
    };

    it('adds, edits and saves a priority row with its paths split per line', async () => {
      renderDrawer();
      await openTab('Workflow');
      fireEvent.click(await screen.findByRole('button', { name: 'Add audit priority' }));
      const row = screen.getByRole('group', { name: 'Audit priority 1' });
      fireEvent.change(within(row).getByLabelText('Name'), { target: { value: ' Legacy importer ' } });
      fireEvent.change(within(row).getByLabelText('Priority'), { target: { value: 'P3' } });
      fireEvent.change(within(row).getByLabelText('Paths (one glob per line)'), { target: { value: 'legacy/**\n\n scripts/import-*.js ' } });
      await save();
      expect(saved().featurePriorities).toEqual([
        { id: expect.any(String), label: 'Legacy importer', paths: ['legacy/**', 'scripts/import-*.js'], priority: 'P3' },
      ]);
    });

    it('edits and removes stored rows, keeping the stored id and note', async () => {
      const featurePriorities = [
        { id: 'checkout', label: 'Checkout', paths: ['src/checkout/**'], priority: 'P0', note: 'revenue' },
        { id: 'legacy', label: 'Legacy', paths: ['legacy/**'], priority: 'P3' },
      ];
      renderDrawer({ app: { ...APP, featurePriorities } });
      await openTab('Workflow');
      const first = await screen.findByRole('group', { name: 'Audit priority 1' });
      expect(within(first).getByLabelText('Name')).toHaveValue('Checkout');
      fireEvent.change(within(first).getByLabelText('Priority'), { target: { value: 'P2' } });
      fireEvent.click(within(screen.getByRole('group', { name: 'Audit priority 2' })).getByRole('button', { name: 'Remove' }));
      await save();
      expect(saved().featurePriorities).toEqual([{ id: 'checkout', label: 'Checkout', paths: ['src/checkout/**'], priority: 'P2', note: 'revenue' }]);
    });

    it('sends an empty array when the last row is removed so the server clears it', async () => {
      renderDrawer({ app: { ...APP, featurePriorities: [{ id: 'a', label: 'A', paths: ['a/**'], priority: 'P3' }] } });
      await openTab('Workflow');
      fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
      await save();
      expect(saved().featurePriorities).toEqual([]);
    });

    it('leaves the field out of an unrelated save', async () => {
      renderDrawer({ app: { ...APP, featurePriorities: [{ id: 'a', label: 'A', paths: ['a/**'], priority: 'P3' }] } });
      fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Renamed' } });
      await save();
      expect(saved()).not.toHaveProperty('featurePriorities');
    });

    it('blocks the save on an incomplete or prompt-unsafe row and says why', async () => {
      renderDrawer();
      await openTab('Workflow');
      fireEvent.click(await screen.findByRole('button', { name: 'Add audit priority' }));
      const row = screen.getByRole('group', { name: 'Audit priority 1' });
      fireEvent.change(within(row).getByLabelText('Name'), { target: { value: 'Quoted' } });
      fireEvent.change(within(row).getByLabelText('Paths (one glob per line)'), { target: { value: "src/it's/**" } });
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('no quotes or backticks');
      expect(screen.getByRole('tabpanel')).not.toContainElement(alert);
      expect(updateApp).not.toHaveBeenCalled();
    });

    it('blocks the save when a P3 path contains a P0 path, since that would drop prioritized code from audits', async () => {
      renderDrawer({ app: { ...APP, featurePriorities: [
        { id: 'a', label: 'Checkout', paths: ['src/checkout/**'], priority: 'P0' },
        { id: 'b', label: 'Everything else', paths: ['src/**'], priority: 'P3' },
      ] } });
      await openTab('Workflow');
      fireEvent.change(await screen.findByLabelText('Note (optional, not sent to audits)', { selector: '#a-note' }), { target: { value: 'edited' } });
      expect(screen.getByText(/overlaps/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('"Everything else" (P3) path src/** overlaps "Checkout" (P0)');
      expect(updateApp).not.toHaveBeenCalled();
    });

    it('is not offered for PortOS itself, which scopes audits from its feature catalog', async () => {
      renderDrawer({ app: { ...APP, id: PORTOS_APP_ID } });
      await openTab('Workflow');
      await screen.findByLabelText(/Publish quality snapshot to repo/);
      expect(screen.queryByRole('button', { name: 'Add audit priority' })).not.toBeInTheDocument();
    });
  });

  it('leaves repo snapshot publishing off for an app that never opted in', async () => {
    renderDrawer();
    await openTab('Workflow');

    expect(await screen.findByLabelText(/Publish quality snapshot to repo/)).not.toBeChecked();
  });
});

describe('EditAppDrawer task defaults', () => {
  const worktree = () => screen.getByRole('checkbox', { name: 'Default to Worktree for new tasks' });
  const openPR = () => screen.getByRole('checkbox', { name: 'Default to Open PR for new tasks' });
  const save = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalledOnce());
    const [id, payload] = updateApp.mock.calls[0];
    expect(id).toBe(APP.id);
    return payload;
  };

  it.each([
    ['inherited', {}, true],
    ['explicit', { defaultUseWorktree: true, defaultOpenPR: false }, false],
  ])('preserves %s defaults during a name change', async (_label, defaults, prChecked) => {
    const app = { ...APP, isGitRepo: true, ...defaults };
    renderDrawer({ app });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Updated App' } });
    await openTab('Workflow');
    expect(worktree()).toBeChecked();
    expect(openPR().checked).toBe(prChecked);

    const payload = await save();
    expect(payload.name).toBe('Updated App');
    expect(payload).not.toHaveProperty('defaultUseWorktree');
    expect(payload).not.toHaveProperty('defaultOpenPR');
  });

  it.each([
    ['PR', openPR, true],
    ['worktree', worktree, false],
  ])('persists the explicit opt-out when disabling %s', async (_label, toggle, worktreeChecked) => {
    const app = { ...APP, isGitRepo: true };
    const { unmount } = renderDrawer({ app });
    await openTab('Workflow');
    fireEvent.click(toggle());

    const payload = await save();
    expect(payload.defaultUseWorktree).toBe(worktreeChecked);
    expect(payload.defaultOpenPR).toBe(false);

    unmount();
    renderDrawer({ app: { ...app, ...payload } });
    await openTab('Workflow');
    expect(worktree().checked).toBe(worktreeChecked);
    expect(openPR()).not.toBeChecked();
  });

  it('keeps both defaults off and disabled for a non-Git app', async () => {
    renderDrawer({ app: { ...APP, isGitRepo: false, defaultUseWorktree: true, defaultOpenPR: true } });
    await openTab('Workflow');
    expect(worktree()).not.toBeChecked();
    expect(worktree()).toBeDisabled();
    expect(openPR()).not.toBeChecked();
    expect(openPR()).toBeDisabled();
  });
});

describe('EditAppDrawer non-PM2 apps', () => {
  it.each(['ios-native', 'macos-native', 'xcode', 'swift'])('hides PM2 settings for %s in default runtime mode', async type => {
    renderDrawer({ app: { ...APP, type, uiPort: 9000 } });

    await openTab('Commands');
    expect(screen.getByLabelText('Runtime control')).toHaveValue('default');
    expect(screen.queryByLabelText('Start Commands (one per line)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Background Process Names (PM2, comma-separated)')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Separate native launch action')).toBeInTheDocument();
    for (const label of ['Update Command', 'Build Command', 'Editor Command']) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }

    await openTab('Ports & TLS');
    for (const label of ['UI Port', 'Dev UI Port', 'API Port', 'TLS Port (HTTPS)']) {
      expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    }
    expect(screen.queryByText('ecosystem.config.cjs')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to TLS' })).not.toBeInTheDocument();
  });

  it('saves custom lifecycle commands and launch ports for a native app', async () => {
    renderDrawer({ app: { ...APP, type: 'swift' } });
    await openTab('Commands');
    fireEvent.change(screen.getByLabelText('Runtime control'), { target: { value: 'commands' } });
    for (const [label, value] of [
      ['Start command', './start'],
      ['Stop command', './stop'],
      ['Restart command', './restart'],
      ['Local status port', '9000'],
      ['Launch URL (optional)', 'https://app.example.com/'],
    ]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }

    await openTab('Ports & TLS');
    expect(screen.getByText(/These are launch destinations only/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upgrade to TLS' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('UI Port'), { target: { value: '9001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalledWith(APP.id, {
      uiPort: 9001,
      lifecycle: {
        start: './start', stop: './stop', restart: './restart', statusPort: 9000, launchUrl: 'https://app.example.com/',
      },
    }, { silent: true }));
  });

  it('preserves stored ports and omits hidden port drafts when disabling custom lifecycle', async () => {
    renderDrawer({ app: {
      ...APP,
      type: 'swift',
      apiPort: '9000.5',
      lifecycle: { start: './start', stop: './stop', restart: './restart', statusPort: 9000 },
    } });
    await openTab('Ports & TLS');
    fireEvent.change(screen.getByLabelText('UI Port'), { target: { value: '9001' } });
    await openTab('Commands');
    fireEvent.change(screen.getByLabelText('Runtime control'), { target: { value: 'default' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalledWith(APP.id, { lifecycle: null }, { silent: true }));
  });
});

describe('EditAppDrawer native launch target', () => {
  it('edits the separate native action without changing standard web fields', async () => {
    renderDrawer({
      app: {
        ...APP,
        uiPort: 3000,
        nativeLaunch: {
          label: 'Godot',
          command: './scripts/game run',
          processName: 'my-app-game'
        }
      }
    });
    await openTab('Commands');

    expect(screen.getByLabelText('Separate native launch action')).toBeChecked();
    fireEvent.change(screen.getByLabelText('Button Label'), { target: { value: 'Play Game' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    // The whole native group travels together; the untouched web port does not.
    expect(updateApp.mock.calls[0][1]).toEqual({
      nativeLaunch: {
        label: 'Play Game',
        command: './scripts/game run',
        processName: 'my-app-game'
      }
    });
  });
});

describe('EditAppDrawer update command', () => {
  it('saves the explicitly configured app update routine', async () => {
    renderDrawer();
    await openTab('Commands');

    fireEvent.change(screen.getByLabelText('Update Command'), { target: { value: 'npm run update' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(updateApp.mock.calls[0][1].updateCommand).toBe('npm run update');
  });
});

describe('EditAppDrawer cleared fields', () => {
  it('sends cleared commands and process names so the server drops the stored values', async () => {
    renderDrawer({ app: {
      id: 'app-1', name: 'My App', repoPath: '/repo/my-app',
      buildCommand: 'npm run build', updateCommand: 'npm run update', pm2ProcessNames: ['my-app'],
    } });
    await openTab('Commands');
    for (const label of ['Build Command', 'Update Command', 'Background Process Names (PM2, comma-separated)']) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(updateApp).toHaveBeenCalled());
    expect(JSON.parse(JSON.stringify(updateApp.mock.calls[0][1]))).toMatchObject({
      buildCommand: '', updateCommand: '', pm2ProcessNames: [],
    });
  });

  it('keeps the drawer open with the save error outside the scrolling Workflow tab', async () => {
    updateApp.mockRejectedValueOnce(new Error('Port in use'));
    const onSave = vi.fn();
    renderDrawer({ onSave });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Renamed' } });
    await openTab('Workflow');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Port in use');
    expect(screen.getByRole('dialog', { name: 'Edit App' })).toContainElement(alert);
    expect(screen.getByRole('tabpanel')).not.toContainElement(alert);
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('EditAppDrawer footer actions', () => {
  it('keeps Save and Cancel in the footer, outside the scrolling tab body, with Save bound to the form', async () => {
    renderDrawer();
    await openTab('Workflow');

    const save = screen.getByRole('button', { name: 'Save Changes' });
    expect(save).toHaveAttribute('type', 'submit');
    expect(save).toHaveAttribute('form', 'edit-app-form');
    expect(document.getElementById('edit-app-form')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).not.toContainElement(save);
    expect(screen.getByRole('tabpanel')).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('disables Save and Cancel while the save is in flight', async () => {
    let resolveSave;
    updateApp.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    renderDrawer({ onSave: vi.fn() });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Renamed' } });
    await openTab('Workflow');

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    const saving = await screen.findByRole('button', { name: 'Saving...' });
    expect(saving).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await act(async () => { resolveSave({}); });
  });
});

describe('EditAppDrawer required-field validation across tabs', () => {
  // The required Name/Repository Path inputs live on the General tab and are
  // unmounted while another tab is active, so browser `required` validation
  // can't block a Save from another tab. handleSubmit must validate explicitly.
  it('blocks Save from a non-General tab when Name is empty and surfaces General', async () => {
    renderDrawer({ app: { ...APP, name: '' } });
    await openTab('Workflow');

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() =>
      expect(screen.getByText('Name and Repository Path are required.')).toBeInTheDocument()
    );
    expect(updateApp).not.toHaveBeenCalled();
    // The General tab is surfaced so the offending field is visible again.
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
  });

  it('blocks Save when Repository Path is empty', async () => {
    renderDrawer({ app: { ...APP, repoPath: '   ' } });
    await openTab('Workflow');

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() =>
      expect(screen.getByText('Name and Repository Path are required.')).toBeInTheDocument()
    );
    expect(updateApp).not.toHaveBeenCalled();
  });

  it('blocks Save when a hidden port field holds a non-integer value', async () => {
    renderDrawer({ app: { ...APP, uiPort: '1.5' } });
    // Leave the Ports tab and try to save; the unmounted number input can't
    // self-validate, so handleSubmit must catch it and surface the Ports tab.
    await openTab('Workflow');

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() =>
      expect(screen.getByText('UI Port must be a whole number between 1 and 65535.')).toBeInTheDocument()
    );
    expect(updateApp).not.toHaveBeenCalled();
    expect(await screen.findByLabelText('UI Port')).toBeInTheDocument();
  });
});

describe('EditAppDrawer failed reads', () => {
  it('shows a retryable error instead of "no instances configured" when the DataDog read fails', async () => {
    getDatadogInstances.mockRejectedValueOnce(new Error('boom'));
    getDatadogInstances.mockResolvedValue({ instances: { dd1: { id: 'dd1', name: 'Prod', site: 'datadoghq.com' } } });
    renderDrawer({ app: { ...APP, datadog: { enabled: true, instanceId: 'dd1' } } });
    await openTab('Features');

    expect(await screen.findByText(/Could not load DataDog instances/)).toBeInTheDocument();
    expect(screen.queryByText(/No DataDog instances configured/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('DataDog Instance')).toHaveValue('dd1');
  });
});

it('adds and clears an app’s watched external PR authors from Workflow', async () => {
  renderDrawer({ app: { ...APP, prReviewerAuthorPolicy: { repository: 'github.com/example/repo', logins: ['octocat'] } } });
  await openTab('Workflow');
  const input = screen.getByRole('textbox', { name: 'Watch PRs from these GitHub users' });
  expect(input).toHaveValue('octocat');
  fireEvent.change(input, { target: { value: 'octocat, another-user' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await waitFor(() => expect(updateApp).toHaveBeenLastCalledWith(APP.id, expect.objectContaining({ prReviewerAuthors: ['octocat', 'another-user'] }), { silent: true }));
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await waitFor(() => expect(updateApp).toHaveBeenLastCalledWith(APP.id, expect.objectContaining({ prReviewerAuthors: [] }), { silent: true }));
});

describe('EditAppDrawer save payload sends only changed fields', () => {
  const save = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateApp).toHaveBeenCalledOnce());
    return updateApp.mock.calls[0][1];
  };

  it('sends only the name after a name-only edit, writing no inherited default', async () => {
    renderDrawer({ app: { ...APP, uiPort: 3000, buildCommand: 'npm run build' } });
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Renamed' } });
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('sends a field cleared to blank so the server drops the stored value', async () => {
    renderDrawer({ app: { ...APP, editorCommand: 'cursor .', deploymentModel: 'self-hosted' } });
    await openTab('Commands');
    const editorInput = screen.getByLabelText('Editor Command');
    expect(editorInput).toHaveAccessibleDescription(/Allowlisted editor name only.*remove any old flags/i);
    fireEvent.change(editorInput, { target: { value: '' } });
    expect(await save()).toEqual({ editorCommand: '' });
  });

  it('sends an explicitly changed default but not the untouched ones beside it', async () => {
    renderDrawer({ app: APP });
    await openTab('Workflow');
    fireEvent.click(screen.getByRole('checkbox', { name: /Use auto-merge/ }));
    expect(await save()).toEqual({ useAutoMerge: true });
  });

  it('sends the whole DataDog group when one of its fields changes', async () => {
    getDatadogInstances.mockResolvedValue({ instances: { 'dd-1': { id: 'dd-1', name: 'Prod', site: 'datadoghq.com' } } });
    renderDrawer({ app: { ...APP, datadog: { enabled: true, instanceId: 'dd-1', serviceName: 'svc', environment: 'prod' } } });
    await openTab('Features');
    await screen.findByLabelText('DataDog Instance');
    fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: 'svc-2' } });
    expect(await save()).toEqual({
      datadog: { enabled: true, instanceId: 'dd-1', serviceName: 'svc-2', environment: 'prod' },
    });
  });
});
