import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

vi.mock('../services/apiDashboard.js', () => ({
  getDashboardLayouts: vi.fn(),
  setActiveDashboardLayout: vi.fn(() => Promise.resolve({})),
  getDailyDriverState: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../services/apiApps.js', () => ({ getApps: vi.fn(() => Promise.resolve([])) }));
vi.mock('../services/apiSystem.js', () => ({
  getSystemHealth: vi.fn(() => Promise.resolve({
    overallHealth: 'healthy',
    warnings: [],
    apps: { online: 1, total: 1 },
    system: { uptimeFormatted: '1 day', memory: { usagePercent: 40 }, cpu: { usagePercent: 10 }, disk: { usagePercent: 50 } },
  })),
}));
vi.mock('../services/apiTribe.js', () => ({ getTribeCareSummary: vi.fn(() => Promise.resolve({ hasPeople: true })) }));
vi.mock('../services/apiMessages.js', () => ({ getFeedStats: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiMeatspace.js', () => ({ getMeatspaceLoggingStats: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiCalendar.js', () => ({ getCalendarAgenda: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiBrain.js', () => ({ getBrainOnThisDay: vi.fn(() => Promise.resolve(null)) }));
vi.mock('../services/apiAppShell.js', () => ({
  getInstanceFeatures: vi.fn(() => Promise.resolve({ features: [] })),
}));
vi.mock('../components/onboarding/FirstRunCard.jsx', () => ({ default: () => null }));

let crashQuickBrain = true;
vi.mock('../components/dashboard/widgets/QuickBrainCapture', () => ({
  default: () => {
    if (crashQuickBrain) throw new Error('QuickBrain exploded');
    return <div>Quick capture healthy</div>;
  },
}));
vi.mock('../components/dashboard/widgets/TribeCareWidget', () => ({
  default: () => <div>Tribe sibling healthy</div>,
}));

import * as apiDashboard from '../services/apiDashboard.js';
import Dashboard from './Dashboard';
import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';

const LAYOUT = { id: 'mine', name: 'Mine', widgets: ['quick-brain', 'tribe-care'], grid: [] };

describe('Dashboard widget error isolation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    crashQuickBrain = true;
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    apiDashboard.getDashboardLayouts.mockResolvedValue({ layouts: [LAYOUT], activeLayoutId: 'mine' });
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('isolates a crashed widget to its card cell while sibling widgets and header stay usable, and recovers on Retry', async () => {
    render(<MemoryRouter><Dashboard /></MemoryRouter>);

    // Healthy sibling widget still renders.
    expect(await screen.findByText('Tribe sibling healthy')).toBeInTheDocument();

    // Crashed widget renders the compact card fallback.
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'card');
    expect(alert).toHaveTextContent('QuickBrain exploded');

    // Page header controls remain present.
    expect(screen.getByRole('heading', { name: /dashboard/i })).toBeInTheDocument();

    // Clicking Retry after the transient failure clears recovers the widget.
    crashQuickBrain = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(await screen.findByText('Quick capture healthy')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
