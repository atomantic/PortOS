import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const HEALTH = {
  overallHealth: 'warning',
  warnings: [],
  thresholds: { memoryWarn: 85, memoryCritical: 95, diskWarn: 90, diskCritical: 98 },
  system: {
    uptimeFormatted: '3h 12m',
    memory: { usagePercent: 40, usedFormatted: '12 GB', totalFormatted: '32 GB' },
    cpu: { usagePercent: 20, cores: 8, loadAvg1m: 1.2 },
    disk: { usagePercent: 92, usedFormatted: '900 GB', totalFormatted: '1 TB' },
  },
  topProcesses: [],
};

const withWarnings = warnings => ({ ...HEALTH, warnings });

vi.mock('../services/apiImageVideo.js', () => ({
  deleteCachedModel: vi.fn(),
  deleteLora: vi.fn(),
}));
vi.mock('../services/apiLocalLlm.js', () => ({
  deleteLocalLlmModel: vi.fn(),
}));

vi.mock('../hooks/useProviderModels', () => ({
  default: () => ({
    providers: [],
    selectedProviderId: '',
    selectedModel: '',
    availableModels: [],
    setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(),
    loading: false,
  }),
}));

vi.mock('../components/ui/Toast');

// useHealthWarningDismiss (client/src/hooks/) calls apiSystem.js directly
// rather than through the '../services/api' barrel — mock it separately so
// dismiss/undo assertions observe what the hook actually calls.
vi.mock('../services/apiSystem.js', () => ({
  dismissHealthWarning: vi.fn(() => Promise.resolve({ message: 'x', dismissedAt: '2026-01-01T00:00:00.000Z' })),
  undismissHealthWarning: vi.fn(() => Promise.resolve({ success: true })),
  getSystemHealth: vi.fn(),
  getFileDescriptorPressureDetails: vi.fn(),
  updateHealthThresholds: vi.fn(() => Promise.resolve({})),
  runSystemResourceReport: vi.fn(),
  triageSystemResources: vi.fn(),
  purgeDataCategory: vi.fn(),
  getSpaceRecovery: vi.fn(() => Promise.resolve({ level: null, plan: null })),
  scanDiskReclaim: vi.fn(() => Promise.resolve({
    generatedAt: '2026-01-01T00:00:00.000Z', volume: null, safeBytes: 0, unavailable: [],
    categories: [{ id: 'cache:uv', label: 'uv package cache', group: 'safe', estimatedBytes: 3 * 1024 ** 3, busy: false, reason: 'uv downloads again.', consequence: 'Empties the uv package cache folder.' }],
    explanations: [{ id: 'macos-purgeable', label: 'macOS purgeable space', estimatedBytes: null, explanation: 'macOS manages this.', links: [{ label: 'Storage', to: '/system-resources/storage' }] }],
  })),
  freeDiskReclaimCategory: vi.fn(),
  getSystemBuild: vi.fn(() => Promise.resolve({ commit: null, shortCommit: null, branch: null, dirty: null })),
}));
vi.mock('../services/apiInstances.js', () => ({
  getInstances: vi.fn(() => Promise.resolve({ peers: [] })),
}));

vi.mock('../services/apiAgents.js', () => ({
  getCosHealth: vi.fn(() => Promise.resolve({ lastCheck: '2026-01-01T00:00:00.000Z', issues: [] })),
  forceHealthCheck: vi.fn(),
  getCosTasks: vi.fn(),
  forceSpawnTask: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', () => ({
  getFeaturePriorities: vi.fn(() => Promise.resolve({ areas: [], evidenceDays: 30, minEvidenceDays: 14 })),
  setFeaturePriorityPin: vi.fn(),
}));

import { getCosHealth, forceHealthCheck } from '../services/apiAgents.js';
import {
  dismissHealthWarning,
  getSystemHealth,
  getFileDescriptorPressureDetails,
  updateHealthThresholds,
  runSystemResourceReport,
  purgeDataCategory,
} from '../services/apiSystem.js';
import SystemHealthPage, { RESOURCE_TABS } from './SystemHealthPage';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';
import { expectNoDanglingAriaRefs } from '../test/ariaRefAssertions.js';

const renderPage = (path = '/system-resources/overview') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/system-resources/:tab" element={<SystemHealthPage />} />
    </Routes>
  </MemoryRouter>
);

describe('SystemHealthPage remediation links', () => {
  it('uses the server-provided folder access action', async () => {
    getSystemHealth.mockResolvedValueOnce(withWarnings([{
      type: 'folder-access',
      severity: 'warning',
      message: 'macOS is blocking PortOS from the backup destination. Grant Full Disk Access to restore it.',
      action: { label: 'Show steps', to: '/settings/backup?snapshots=1' },
    }]));
    renderPage();
    expect(await screen.findByRole('link', { name: /Show steps/ })).toHaveAttribute('href', '/settings/backup?snapshots=1');
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('links a disk alert to the disk usage breakdown', async () => {
    getSystemHealth.mockResolvedValue(withWarnings([
      { type: 'disk', message: 'Disk usage at or above 90%' },
    ]));
    renderPage();

    const banner = (await screen.findByText('Disk usage at or above 90%')).parentElement;
    // The alert itself carries the link, not just the drill-in nav below it.
    expect(within(banner).getByRole('link', { name: /Disk usage breakdown/ })).toHaveAttribute('href', '/system-resources/storage');
  });

  it('shows the app probe warning without offering dismissal', async () => {
    getSystemHealth.mockResolvedValue(withWarnings([
      { type: 'probe-unavailable', source: 'apps', status: 'unavailable', severity: 'warning', message: 'Apps unavailable', dismissible: false },
    ]));
    renderPage();
    expect(await screen.findByText('Apps unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss warning: Apps unavailable' })).not.toBeInTheDocument();
  });

  it('renders an unavailable disk card when the disk probe fails', async () => {
    getSystemHealth.mockResolvedValue({
      ...HEALTH,
      system: { ...HEALTH.system, disk: null },
      warnings: [{ type: 'probe-unavailable', source: 'disk', status: 'unavailable', severity: 'warning', message: 'Disk status unavailable', dismissible: false }],
    });
    renderPage();

    expect(await screen.findByLabelText('Disk status unavailable')).toHaveTextContent('Unavailable');
    expect(screen.queryByRole('button', { name: 'Dismiss warning: Disk status unavailable' })).not.toBeInTheDocument();
  });

  it('links memory, process and app alerts to their own remediation page', async () => {
    getSystemHealth.mockResolvedValue(withWarnings([
      { type: 'memory', message: 'Memory usage at or above 85%' },
      { type: 'apps', message: 'App status unavailable for 2 app(s) — PM2 read failed' },
      { type: 'database', message: 'PostgreSQL disconnected' },
    ]));
    renderPage();

    await screen.findByText('Memory usage at or above 85%');
    expect(screen.getByRole('link', { name: /Database settings/ })).toHaveAttribute('href', '/settings/database');
    expect(screen.getAllByRole('link', { name: /All processes/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: /^Apps/ }).length).toBeGreaterThan(0);
  });

  it('leaves an alert with no in-app remedy as a plain statement', async () => {
    getSystemHealth.mockResolvedValue(withWarnings([
      { type: 'forge', message: 'GitHub CLI unusable (unauthenticated)' },
    ]));
    renderPage();

    const banner = (await screen.findByText('GitHub CLI unusable (unauthenticated)')).closest('div');
    expect(within(banner).queryByRole('link')).toBeNull();
    // The drill-in nav is unaffected — it always offers its three destinations.
    const nav = screen.getByRole('navigation', { name: 'System drill-downs' });
    expect(within(nav).getAllByRole('link')).toHaveLength(3);
  });

  it('keeps corrupt health settings visible and disables threshold editing and dismissal', async () => {
    const message = 'System health settings are unavailable; default thresholds are being used and saved warning dismissals were ignored.';
    getSystemHealth.mockResolvedValue({
      ...HEALTH,
      thresholds: undefined,
      thresholdsAvailable: false,
      warnings: [
        { type: 'health-settings', severity: 'warning', message, dismissible: false },
        { type: 'disk', severity: 'warning', message: 'Disk usage at or above 90%', dismissible: false },
      ],
    });
    renderPage();

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText('Configured thresholds unavailable')).toBeInTheDocument();
    expect(screen.getByText('Default thresholds are being used for health checks. Repair the settings file before changing thresholds.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Dismiss warning: ${message}` })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss warning: Disk usage at or above 90%' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save thresholds' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Disk warn %')).not.toBeInTheDocument();
    expect(updateHealthThresholds).not.toHaveBeenCalled();
  });

  it('renders the drill-in links above the metric cards', async () => {
    getSystemHealth.mockResolvedValue(withWarnings([]));
    renderPage();

    const nav = await screen.findByRole('navigation', { name: 'System drill-downs' });
    const cards = screen.getByText('Memory').closest('section');
    expect(nav.compareDocumentPosition(cards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('refreshes the displayed stats from the page control', async () => {
    const user = userEvent.setup();
    getSystemHealth
      .mockResolvedValueOnce(HEALTH)
      .mockResolvedValueOnce({
        ...HEALTH,
        system: { ...HEALTH.system, memory: { ...HEALTH.system.memory, usagePercent: 55 } },
      });
    renderPage();

    await screen.findByText('40%');
    await user.click(screen.getByRole('button', { name: 'Refresh system health' }));

    await waitFor(() => expect(screen.getByText('55%')).toBeInTheDocument());
    expect(getSystemHealth).toHaveBeenCalledTimes(2);
  });

  it('dismisses a warning as resolved and refetches health', async () => {
    const user = userEvent.setup();
    getSystemHealth
      .mockResolvedValueOnce(withWarnings([{ type: 'disk', message: 'Disk usage at or above 90%' }]))
      .mockResolvedValueOnce(withWarnings([]));
    renderPage();

    await screen.findByText('Disk usage at or above 90%');
    await user.click(screen.getByRole('button', { name: 'Dismiss warning: Disk usage at or above 90%' }));

    expect(dismissHealthWarning).toHaveBeenCalledWith('disk', 'Disk usage at or above 90%', { silent: true });
    await waitFor(() => expect(screen.queryByText('Disk usage at or above 90%')).not.toBeInTheDocument());
  });

  it('toasts an error and does not refetch when dismissing fails', async () => {
    const user = userEvent.setup();
    getSystemHealth.mockResolvedValue(withWarnings([{ type: 'disk', message: 'Disk usage at or above 90%' }]));
    dismissHealthWarning.mockRejectedValueOnce(new Error('offline'));
    renderPage();

    await screen.findByText('Disk usage at or above 90%');
    await user.click(screen.getByRole('button', { name: 'Dismiss warning: Disk usage at or above 90%' }));

    await waitFor(() => expect(getSystemHealth).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Disk usage at or above 90%')).toBeInTheDocument();
  });

  it('keeps the active section in the URL and runs storage scans explicitly', async () => {
    runSystemResourceReport.mockResolvedValue({
      generatedAt: '2026-08-16T00:00:00.000Z',
      filesystem: { totalBytes: 1000, usedBytes: 750, freeBytes: 250, usagePercent: 75 },
      summary: { managedReclaimableBytes: 100 },
      storageAreas: [{
        id: 'cache', label: 'Cache', kind: 'cache', sizeBytes: 100,
        status: 'ready', managePath: null, protected: false, note: 'Reproducible data.',
      }],
      cleanupCandidates: [],
      sourceErrors: [],
      models: { downloaded: [], loaded: [], totals: { all: 0 } },
      queues: { media: { queued: 0, running: 0 }, agents: null },
    });
    renderPage('/system-resources/storage');

    expect(screen.getByRole('tab', { name: /Storage/ })).toHaveAttribute('aria-selected', 'true');
    expect(runSystemResourceReport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run system report' }));
    await waitFor(() => expect(runSystemResourceReport).toHaveBeenCalledWith({ silent: true }));
    expect(await screen.findByText('Known storage areas')).toBeInTheDocument();
  });

  it('locks every cleanup action and invalidates stale rows until reconciliation finishes', async () => {
    let finishRemoval;
    let finishRescan;
    const removal = new Promise((resolve) => { finishRemoval = resolve; });
    const rescan = new Promise((resolve) => { finishRescan = resolve; });
    const candidate = (key) => ({
      id: `data:${key}`,
      label: `Cache ${key.toUpperCase()}`,
      kind: 'data',
      estimatedBytes: 100,
      risk: 'low',
      reason: 'Reproducible cache.',
      loaded: false,
      busy: false,
      manualOnly: false,
      managePath: '/data',
      action: { type: 'data-category', key },
    });
    const firstReport = {
      generatedAt: '2026-08-16T00:00:00.000Z',
      filesystem: { totalBytes: 1000, usedBytes: 750, freeBytes: 250, usagePercent: 75 },
      summary: { managedReclaimableBytes: 200 },
      storageAreas: [],
      cleanupCandidates: [candidate('a'), candidate('b')],
      sourceErrors: [],
      models: { downloaded: [], loaded: [], totals: { all: 0 } },
      queues: { media: { queued: 0, running: 0 }, agents: null },
    };
    runSystemResourceReport
      .mockResolvedValueOnce(firstReport)
      .mockReturnValueOnce(rescan);
    purgeDataCategory.mockReturnValue(removal);
    renderPage('/system-resources/storage');

    fireEvent.click(screen.getByRole('button', { name: 'Run system report' }));
    expect(await screen.findByRole('button', { name: 'Remove Cache A' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Cache A' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm removal of Cache A' })).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(purgeDataCategory).toHaveBeenCalledWith('a', {}, { silent: true }));
    expect(screen.getByRole('button', { name: 'Remove Cache B' })).toBeDisabled();

    await act(async () => { finishRemoval({ success: true }); });
    await waitFor(() => expect(screen.queryByText('Cache A')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Remove Cache B' })).not.toBeInTheDocument();

    await act(async () => { finishRescan({ ...firstReport, generatedAt: '2026-08-16T00:01:00.000Z', cleanupCandidates: [] }); });
  });
});

// System Resources derives its tab bar from the nav manifest's
// `tabGroup: 'system-resources'` (#6383) — this pins the id/label/order the page
// means to render, and that every manifest tab has a presentation entry (icon)
// in SystemHealthPage.jsx, which would otherwise only surface as a thrown
// import-time error. The short labels come from the manifest's `tabLabel`; ⌘K
// and voice still show "System Resources"/"Storage Report"/"Active
// Queues" so each is unambiguous out of page context.
describe('SystemHealthPage process supervisor', () => {
  beforeEach(() => {
    getSystemHealth.mockResolvedValue(withWarnings([]));
  });

  const supervisor = async () => within(await screen.findByRole('region', { name: 'Process supervisor' }));

  it('lists the supervisor issues with the last check time', async () => {
    getCosHealth.mockResolvedValue({
      lastCheck: '2026-01-01T00:00:00.000Z',
      issues: [{ type: 'error', category: 'processes', message: 'example-app is errored' }],
    });
    renderPage();
    const card = await supervisor();

    expect(await card.findByText('example-app is errored')).toBeInTheDocument();
    expect(card.getByText(/^Last check:/)).toBeInTheDocument();
    expect(card.queryByText('No process issues detected')).not.toBeInTheDocument();
  });

  it('reports a clean check only when one has been observed', async () => {
    getCosHealth.mockResolvedValue({ lastCheck: '2026-01-01T00:00:00.000Z', issues: [] });
    renderPage();
    expect(await (await supervisor()).findByText('No process issues detected')).toBeInTheDocument();
  });

  it('does not call an install that never ran a check healthy', async () => {
    getCosHealth.mockResolvedValue({ lastCheck: null, issues: [] });
    renderPage();
    const card = await supervisor();

    expect(await card.findByText(/No supervisor check has run yet/)).toBeInTheDocument();
    expect(card.queryByText('No process issues detected')).not.toBeInTheDocument();
  });

  it('shows a failed first read as unavailable, never healthy', async () => {
    getCosHealth.mockRejectedValue(new Error('private failure detail'));
    renderPage();
    const card = await supervisor();

    expect(await card.findByRole('alert')).toHaveTextContent('Supervisor health unavailable');
    expect(card.queryByText('No process issues detected')).not.toBeInTheDocument();
    expect(screen.queryByText('private failure detail')).not.toBeInTheDocument();
  });

  it('runs a check and re-reads the recorded result', async () => {
    getCosHealth.mockResolvedValueOnce({ lastCheck: '2026-01-01T00:00:00.000Z', issues: [] });
    forceHealthCheck.mockResolvedValue({ metrics: { timestamp: '2026-01-01T00:05:00.000Z' }, issues: [] });
    renderPage();
    const card = await supervisor();
    await card.findByText('No process issues detected');

    getCosHealth.mockResolvedValue({
      lastCheck: '2026-01-01T00:05:00.000Z',
      issues: [{ type: 'warning', category: 'processes', message: 'example-app restarted often' }],
    });
    await userEvent.setup().click(card.getByRole('button', { name: 'Run check' }));

    expect(forceHealthCheck).toHaveBeenCalledWith({ silent: true });
    expect(await card.findByText('example-app restarted often')).toBeInTheDocument();
    expect(card.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks last-good empty results stale when a manual check fails', async () => {
    getCosHealth.mockResolvedValue({ lastCheck: '2026-01-01T00:00:00.000Z', issues: [] });
    forceHealthCheck.mockRejectedValueOnce(new Error('failed check')).mockResolvedValueOnce({ issues: [] });
    renderPage();
    const card = await supervisor();
    await card.findByText('No process issues detected');
    const user = userEvent.setup();

    await user.click(card.getByRole('button', { name: 'Run check' }));
    expect(await card.findByRole('alert')).toHaveTextContent('Supervisor results stale');
    expect(card.getByText(/Current health is unknown/)).toBeInTheDocument();
    expect(card.queryByText('No process issues detected')).not.toBeInTheDocument();

    await user.click(card.getByRole('button', { name: 'Run check' }));
    expect(await card.findByText('No process issues detected')).toBeInTheDocument();
    expect(card.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('RESOURCE_TABS ↔ nav manifest', () => {
  it('renders the system-resources tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(RESOURCE_TABS, ['overview:Overview', 'storage:Storage', 'queues:Queues']);
  });
});

// #7420: RouteTabsHeader passes no `controlsIdPrefix`, so the panel names
// itself rather than borrowing an `aria-labelledby` from a tab id that
// doesn't exist.
describe('SystemHealthPage — no dangling aria-controls/aria-labelledby', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSystemHealth.mockResolvedValue(HEALTH);
    runSystemResourceReport.mockResolvedValue({
      generatedAt: '2026-08-16T00:00:00.000Z',
      filesystem: { totalBytes: 1000, usedBytes: 750, freeBytes: 250, usagePercent: 75 },
      summary: { managedReclaimableBytes: 0 },
      storageAreas: [],
      cleanupCandidates: [],
      sourceErrors: [],
      models: { downloaded: [], loaded: [], totals: { all: 0 } },
      queues: { media: { queued: 0, running: 0 }, agents: null },
    });
  });

  it.each(['overview', 'storage'])('%s tab names the panel it points at, with no dangling refs', async (tab) => {
    const { container } = renderPage(`/system-resources/${tab}`);
    await waitFor(() => expect(screen.getByRole('tabpanel')).toBeInTheDocument());
    expectNoDanglingAriaRefs(container);
  });
});


it('shows labelled root and data capacity on the overview', async () => {
  getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, dataDisk: { usagePercent: 99, usedFormatted: '99 GB', totalFormatted: '100 GB' } } });
  renderPage();
  expect(await screen.findByText('Runtime data disk')).toBeInTheDocument();
  expect(screen.getByText('Root disk')).toBeInTheDocument();
  expect(screen.getByText('99%')).toBeInTheDocument();
});

it('shows unavailable data without substituting root capacity', async () => {
  getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, dataDisk: null } });
  renderPage();
  expect(await screen.findByLabelText('Runtime data disk status unavailable')).toHaveTextContent('Unavailable');
  expect(screen.getByText('92%')).toBeInTheDocument();
});

it('mounts the Audit priority section collapsed by default on overview', async () => {
  getSystemHealth.mockResolvedValue(HEALTH);
  const { container } = renderPage();
  expect(await screen.findByText('Audit priority')).toBeInTheDocument();
  const details = container.querySelector('details');
  expect(details).not.toHaveAttribute('open');
  fireEvent.click(screen.getByText('Audit priority'));
  expect(details).toHaveAttribute('open');
});

describe('SystemHealthPage free up space', () => {
  beforeEach(() => {
    getSystemHealth.mockResolvedValue(withWarnings([{ type: 'disk', severity: 'warning', message: 'Disk (before reclaiming space) usage at or above 90%' }]));
  });

  it('offers Free up space on the disk warning and the disk card, and scans when asked', async () => {
    const { scanDiskReclaim } = await import('../services/apiSystem.js');
    renderPage();
    const buttons = await screen.findAllByRole('button', { name: /Free up space/ });
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    expect(scanDiskReclaim).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Free up space on the root disk' }));
    await waitFor(() => expect(scanDiskReclaim).toHaveBeenCalled());
    expect(await screen.findByText('uv package cache')).toBeInTheDocument();
  });

  it('shows the Free up space panel on the Storage tab', async () => {
    renderPage('/system-resources/storage');
    expect(await screen.findByRole('heading', { name: 'Free up space' })).toBeInTheDocument();
    expect(await screen.findByText('macOS purgeable space')).toBeInTheDocument();
  });
});


describe('SystemHealthPage open-file panel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const expandHistory = async () => {
    const summary = screen.getByText('Open-file history and top processes');
    const details = summary.closest('details');
    await act(async () => {
      details.open = true;
      fireEvent(details, new Event('toggle'));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };

  it('shows measured open-file usage, remediation guidance, and lazy-loads history only on request', async () => {
    const sample = { status: 'ok', used: '80000', limit: '9223372036854775807', usagePercent: 80, severity: 'warning', observedAt: Date.now(), thresholds: { warn: 75, critical: 90 } };
    getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, fileDescriptors: sample } });
    getFileDescriptorPressureDetails.mockResolvedValue({ observations: [sample], lastCensus: { observedAt: Date.now(), rows: [{ pid: 123, name: 'worker', count: 1500 }], scanned: 1, skipped: 0, partial: false } });
    renderPage();
    expect(await screen.findByText('Open files')).toBeInTheDocument();
    expect(screen.getByText('80,000 / 9,223,372,036,854,775,807 open files / system limit')).toBeInTheDocument();
    expect(screen.getByText(/Open-file usage is elevated/)).toBeInTheDocument();
    expect(getFileDescriptorPressureDetails).not.toHaveBeenCalled();

    await expandHistory();
    const observations = await screen.findByRole('table', { name: 'Recent open-file usage readings' });
    expect(within(observations).getByText('80,000 / 9,223,372,036,854,775,807')).toBeInTheDocument();
    const census = screen.getByRole('table', { name: 'Top processes by open files' });
    expect(within(census).getByRole('columnheader', { name: 'Open files' })).toBeInTheDocument();
    expect(within(census).getByText('worker')).toBeInTheDocument();
    expect(within(census).getByText('1,500')).toBeInTheDocument();
    await act(async () => {});
    expect(getFileDescriptorPressureDetails).toHaveBeenCalledTimes(1);
  });

  it('shows plain-language status and remediation guidance for exhausted limits without POSIX codes', async () => {
    const sample = { status: 'unavailable', reason: 'system-file-table-exhausted', severity: 'critical', observedAt: Date.now(), thresholds: { warn: 75, critical: 90 } };
    getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, fileDescriptors: sample } });
    renderPage();
    expect(await screen.findByText('System limit reached')).toBeInTheDocument();
    expect(screen.queryByText('ENFILE')).not.toBeInTheDocument();
    expect(screen.getByText(/host has reached its open-file limit/i)).toBeInTheDocument();
  });

  it('shows plain-language app-limit text and critical guidance', async () => {
    const sample = { status: 'unavailable', reason: 'process-file-limit-exhausted', severity: 'critical', observedAt: Date.now(), thresholds: { warn: 75, critical: 90 } };
    getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, fileDescriptors: sample } });
    renderPage();
    expect(await screen.findByText('App limit reached')).toBeInTheDocument();
    expect(screen.queryByText('EMFILE')).not.toBeInTheDocument();
    expect(screen.getByText(/app has reached its open-file limit/i)).toBeInTheDocument();
  });

  it('explains operator access requirement without a retry button on HOST_CONTROL_FORBIDDEN or 403', async () => {
    const sample = { status: 'ok', used: '1000', limit: '100000', usagePercent: 1, severity: 'ok', observedAt: Date.now(), thresholds: { warn: 75, critical: 90 } };
    getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, fileDescriptors: sample } });
    getFileDescriptorPressureDetails.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { code: 'HOST_CONTROL_FORBIDDEN', status: 403 }));
    renderPage();
    await screen.findByText('Open files');
    await expandHistory();

    expect(await screen.findByText('Process open-file counts require operator access.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('shows a recoverable error with a working Try again button for timeouts and server errors', async () => {
    const user = userEvent.setup();
    const sample = { status: 'ok', used: '92000', limit: '100000', usagePercent: 92, severity: 'critical', observedAt: Date.now(), thresholds: { warn: 75, critical: 90 } };
    getSystemHealth.mockResolvedValue({ ...HEALTH, system: { ...HEALTH.system, fileDescriptors: sample } });
    getFileDescriptorPressureDetails
      .mockRejectedValueOnce(Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT', status: 408 }))
      .mockResolvedValueOnce({ observations: [sample], lastCensus: null });
    renderPage();
    await screen.findByText('Open files');
    expect(screen.getByText(/Open-file usage is critical/)).toBeInTheDocument();
    await expandHistory();

    expect(await screen.findByText(/timed out/i)).toBeInTheDocument();
    expect(screen.queryByText(/operator access/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/No recent process snapshot yet/)).toBeInTheDocument();
    expect(getFileDescriptorPressureDetails).toHaveBeenCalledTimes(2);
  });
});
