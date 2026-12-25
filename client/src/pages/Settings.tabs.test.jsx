import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { TABS } from '../components/settings/SettingsTabsHeader';
import { openGroupedTab, readGroupedTabs } from '../test/groupedTabs.js';

// Same stub as Settings.redirects.test.jsx — Settings.jsx imports every tab
// component, and those pull in the API client at import time.
// useInstanceFeatures reads apiAppShell.js directly, not the api barrel (#16562).
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: [] }),
}));

// The remaining Settings tabs this test distinguishes between.
vi.mock('../components/settings/GeneralTab', () => ({
  GeneralTab: () => <div data-testid="general-tab" />,
}));
vi.mock('../components/settings/InstanceFeaturesTab', () => ({
  default: () => <div data-testid="instance-features-tab" />,
}));
vi.mock('../components/settings/CredentialsTab', () => ({
  default: () => <div data-testid="credentials-tab" />,
}));

const Settings = (await import('./Settings')).default;

const renderTab = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/settings/:tab" element={<Settings />} />
    </Routes>
  </MemoryRouter>,
);

describe('Settings — Instance Features tab', () => {
  it('does not list Code Reviewers after it moved to Models', () => {
    expect(TABS.some(t => t.id === 'code-reviewers')).toBe(false);
  });

  it('does not list Providers after it moved to Models', () => {
    expect(TABS.some(t => t.id === 'providers')).toBe(false);
  });

  it('is listed in the settings sub-nav', () => {
    const tab = TABS.find(t => t.id === 'features');
    expect(tab?.to).toBe('/settings/features');
  });

  it('routes /settings/features to the feature participation panel', async () => {
    renderTab('/settings/features');
    await act(async () => {});
    expect(screen.getByTestId('instance-features-tab')).toBeTruthy();
    expect(screen.queryByTestId('general-tab')).toBeNull();
  });
});

describe('Settings — MortalLoom tab', () => {
  it('marks MortalLoom as part of the health-tracking feature', () => {
    const tab = TABS.find(t => t.id === 'mortalloom');
    expect(tab).toMatchObject({ to: '/settings/mortalloom', feature: 'health' });
  });
});

describe('Settings — Credentials tab', () => {
  it('is listed in the settings sub-nav', () => {
    const tab = TABS.find(t => t.id === 'credentials');
    expect(tab?.to).toBe('/settings/credentials');
  });

  it('routes /settings/credentials to the credential inventory', async () => {
    renderTab('/settings/credentials');
    await act(async () => {});
    expect(screen.getByTestId('credentials-tab')).toBeTruthy();
    expect(screen.queryByTestId('general-tab')).toBeNull();
  });
});

describe('Settings — Orchestration tab', () => {
  it('is listed in the settings sub-nav', () => {
    const tab = TABS.find(t => t.id === 'orchestration');
    expect(tab?.to).toBe('/settings/orchestration');
  });
});

describe('Settings — grouped navigation', () => {
  it('shows one current page across the tab groups and moves it to a tab picked from a menu', async () => {
    renderTab('/settings/general');
    await act(async () => {});
    const navigation = screen.getByRole('navigation', { name: 'Settings sections' });
    const links = within(navigation);
    expect(links.queryByRole('tablist')).toBeNull();
    expect(readGroupedTabs(navigation).map(([name]) => name)).toEqual(['System', 'Access', 'Agents', 'Integrations', 'Media']);
    const general = links.getByRole('link', { name: 'General', current: 'page' });
    expect(general.closest('[role="group"]')).toHaveAccessibleName('System');
    expect(general).toHaveAttribute('href', '/settings/general');
    expect(links.getAllByRole('link', { current: 'page' })).toEqual([general]);

    const credentialsItem = openGroupedTab(navigation, 'Credentials');
    expect(credentialsItem).toHaveAttribute('href', '/settings/credentials');
    fireEvent.click(credentialsItem);
    expect(await screen.findByTestId('credentials-tab')).toBeInTheDocument();
    const credentials = links.getByRole('link', { name: 'Credentials' });
    expect(credentials.closest('[role="group"]')).toHaveAccessibleName('Access');
    expect(links.getAllByRole('link', { current: 'page' })).toEqual([credentials]);
  });

  it('keeps the grouped phone select and its destinations', async () => {
    renderTab('/settings/general');
    const select = screen.getByRole('combobox', { name: 'Settings sections' });
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(['System', 'Access', 'Agents', 'Integrations', 'Media']);
    expect(select).toHaveValue('general');
    fireEvent.change(select, { target: { value: 'features' } });
    expect(await screen.findByTestId('instance-features-tab')).toBeInTheDocument();
    expect(select).toHaveValue('features');
  });
});
