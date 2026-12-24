import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

import RouteTabsHeader from './RouteTabsHeader';
import { NAV_PRESENTATION } from '../../lib/navPresentation.js';
import { buildSectionNavTabs } from '../../lib/pageNavTabs.js';
import { getSectionNavTabs } from '../../../../server/lib/navManifest.js';

const settingsTabs = buildSectionNavTabs(getSectionNavTabs('Settings'), NAV_PRESENTATION, 'Settings');

const renderAt = (tabs, activeTab) => render(
  <MemoryRouter>
    <RouteTabsHeader tabs={tabs} activeTab={activeTab} ariaLabel="Demo sections" />
  </MemoryRouter>,
);

describe('RouteTabsHeader', () => {
  it('renders an icon row past the compact threshold instead of a select', async () => {
    renderAt(settingsTabs, 'general');

    expect(screen.queryByRole('combobox')).toBeNull();
    const bar = screen.getByRole('tablist', { name: 'Demo sections' });
    for (const tab of within(bar).getAllByRole('tab')) {
      // Item icons load as a lazy chunk; the placeholder swaps to the svg once it arrives.
      await waitFor(() => expect(tab.querySelector('svg')).toBeTruthy());
      if (tab.getAttribute('aria-selected') === 'true') {
        expect(tab.querySelector('.max-sm\\:sr-only')).toBeNull();
      } else {
        expect(tab.querySelector('.max-sm\\:sr-only')).toBeTruthy();
      }
    }
  });

  it('leaves a short bar\'s labels visible at every width', () => {
    renderAt(settingsTabs.slice(0, 3), settingsTabs[0].id);

    const bar = screen.getByRole('tablist', { name: 'Demo sections' });
    expect(within(bar).getAllByRole('tab')[0].querySelector('.max-sm\\:sr-only')).toBeNull();
    expect(within(bar).getAllByRole('tab')[1].querySelector('.max-sm\\:sr-only')).toBeNull();
    expect(screen.getByRole('tab', { selected: true }).getAttribute('aria-current')).toBe('page');
    for (const tab of screen.getAllByRole('tab', { selected: false })) {
      expect(tab.hasAttribute('aria-current')).toBe(false);
    }
  });

  it('compacts at the shared 4-tab threshold via TabPills auto mode', () => {
    renderAt(settingsTabs.slice(0, 4), settingsTabs[0].id);

    const bar = screen.getByRole('tablist', { name: 'Demo sections' });
    const tabs = within(bar).getAllByRole('tab');
    expect(tabs[0].querySelector('.max-sm\\:sr-only')).toBeNull();
    expect(tabs[1].querySelector('.max-sm\\:sr-only')).toBeTruthy();
  });
});
