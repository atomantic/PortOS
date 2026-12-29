import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../hooks/useInstanceFeatures.js', () => ({
  useInstanceFeatures: () => ({ isFeatureEnabled: () => true }),
}));

import SettingsTabsHeader from './SettingsTabsHeader.jsx';

describe('SettingsTabsHeader', () => {
  it('renders General first on the left ahead of sibling Settings groups', () => {
    render(
      <MemoryRouter initialEntries={['/settings/general']}>
        <SettingsTabsHeader activeTab="general" />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    const links = Array.from(nav.querySelectorAll('ul a'));
    expect(links.map((link) => link.textContent)).toEqual([
      'General',
      'Backup',
      'Database',
      'Features',
      'Software',
    ]);
    expect(links[0]).toHaveAttribute('aria-current', 'page');

    // System group sits before the collapsed sibling group triggers.
    const desktopStrip = nav.querySelector('[role="group"]').parentElement;
    const groupButtons = Array.from(desktopStrip.querySelectorAll('button[aria-haspopup="menu"]'));
    expect(groupButtons.map((btn) => btn.textContent)).toEqual([
      'Access',
      'Agents',
      'Integrations',
    ]);
    expect(desktopStrip.firstElementChild.getAttribute('role')).toBe('group');
    expect(screen.getByRole('link', { name: 'House Rules' })).toHaveAttribute('href', '/settings/house-rules');
  });
});
