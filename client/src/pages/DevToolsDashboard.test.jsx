import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const isFeatureEnabled = vi.hoisted(() => ({ fn: () => true }));
const getSystemHealth = vi.hoisted(() => vi.fn(() => Promise.resolve({ overallHealth: 'healthy' })));
vi.mock('../hooks/useInstanceFeatures.js', () => ({
  useInstanceFeatures: () => ({ isFeatureEnabled: (id) => isFeatureEnabled.fn(id) }),
}));
vi.mock('../services/apiSystem.js', () => ({
  getSystemHealth,
}));
vi.mock('../components/dashboard/widgetRegistry', () => {
  const probe = (label) => ({ dashboardState }) => (
    <p data-testid="widget">{label}{dashboardState ? `:${dashboardState.health?.overallHealth}` : ''}</p>
  );
  return {
    WIDGETS_BY_ID: {
      'system-health': { label: 'System Health', needs: ['health'], Component: probe('System Health') },
      'active-processing': { label: 'Active Processing', Component: probe('Active Processing') },
      'autofix-metrics': { label: 'Auto-Fix Telemetry', Component: probe('Auto-Fix Telemetry') },
    },
  };
});

import DevToolsDashboard, { DEV_TOOL_BLURBS, devToolDestinations } from './DevToolsDashboard';
import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';

const renderPage = () => render(<MemoryRouter initialEntries={['/devtools/dashboard']}><DevToolsDashboard /></MemoryRouter>);

describe('DevToolsDashboard', () => {
  it('guides to every Dev Tools sidebar destination, each with a one-line blurb', () => {
    const tools = devToolDestinations(() => true);
    expect(tools.length).toBeGreaterThan(10);
    for (const tool of tools) expect(DEV_TOOL_BLURBS[tool.to] ?? DEV_TOOL_BLURBS[tool.label], tool.label).toBeTruthy();
    // A blurb for a retired destination is dead text.
    const keys = new Set(tools.flatMap((tool) => [tool.to, tool.label]));
    expect(Object.keys(DEV_TOOL_BLURBS).filter((key) => !keys.has(key))).toEqual([]);
  });

  it('links each tool, hides feature-gated ones, and shows live widgets', async () => {
    isFeatureEnabled.fn = (id) => id !== 'jira';
    renderPage();
    const nav = screen.getByRole('navigation', { name: 'Dev Tools' });
    expect(within(nav).getByRole('link', { name: /GitHub/ })).toHaveAttribute('href', '/devtools/github');
    expect(within(nav).getByRole('link', { name: /Autofixer/ })).toHaveAttribute('target', '_blank');
    expect(within(nav).queryByRole('link', { name: /JIRA/ })).toBeNull();
    expect(within(nav).queryByRole('link', { name: /^Dashboard/ })).toBeNull();
    expect(await screen.findByText('System Health:healthy')).toBeInTheDocument();
    expect(screen.getByText('Active Processing')).toBeInTheDocument();
    expect(screen.getByText('Auto-Fix Telemetry')).toBeInTheDocument();
    isFeatureEnabled.fn = () => true;
  });

  it('is the Dev Tools landing page that /devtools redirects to', () => {
    const dashboard = NAV_COMMANDS.find((command) => command.path === '/devtools/dashboard');
    expect(dashboard?.section).toBe('Dev Tools');
    expect(dashboard?.previousPaths).toContain('/devtools');
  });

  it('uses plain user-facing copy for the Processes destination blurb', () => {
    expect(DEV_TOOL_BLURBS['/devtools/processes']).toMatch(/Background processes/i);
    expect(DEV_TOOL_BLURBS['/devtools/processes']).not.toMatch(/\bPM2\b/);
  });

  it('shows a descriptive checking label while system health is loading', async () => {
    let resolveHealth;
    getSystemHealth.mockReturnValueOnce(new Promise((resolve) => { resolveHealth = resolve; }));
    renderPage();

    const status = screen.getByRole('status', { name: 'Checking system health…' });
    expect(within(status).getByText('System Health')).toBeInTheDocument();
    expect(within(status).getByText('Checking system health…')).toBeInTheDocument();

    await act(async () => {
      resolveHealth({ overallHealth: 'warning' });
    });
    expect(screen.getByText('System Health:warning')).toBeInTheDocument();
  });
});
