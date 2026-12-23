import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { buildPageNavGroups } from '../../lib/pageNavTabs.js';
import GroupedRouteTabsHeader from './GroupedRouteTabsHeader.jsx';

describe('buildPageNavGroups & GroupedRouteTabsHeader', () => {
  const sampleTabs = [
    { id: 'overview', label: 'Overview', to: '/hub/overview', navGroup: 'Core' },
    { id: 'secret', label: 'Secret', to: '/hub/secret', navGroup: 'Hidden', feature: 'secret-feature' },
    { id: 'logs', label: 'Logs', to: '/hub/logs', navGroup: 'Ops', feature: 'ops-logs' },
    { id: 'metrics', label: 'Metrics', to: '/hub/metrics', navGroup: 'Ops' },
  ];

  it('filters tabs with isFeatureEnabled and omits groups that become empty', () => {
    const groups = buildPageNavGroups(sampleTabs, (feature) => feature !== 'secret-feature');
    expect(groups.map((group) => ({
      label: group.label,
      ids: group.tabs.map((tab) => tab.id),
    }))).toEqual([
      { label: 'Core', ids: ['overview'] },
      { label: 'Ops', ids: ['logs', 'metrics'] },
    ]);
  });

  it('renders only non-empty groups and omits the nav when all groups are filtered out', () => {
    const groups = buildPageNavGroups(sampleTabs, (feature) => feature !== 'secret-feature');
    const { rerender } = render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader
          ariaLabel="Hub sections"
          groups={groups}
          activeId="overview"
          className="print:hidden"
        />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Hub sections' });
    expect(nav).toHaveClass('print:hidden');
    const groupEls = [...nav.querySelectorAll('[role="group"]')];
    expect(groupEls).toHaveLength(2);
    expect(groupEls[0]).toHaveAccessibleName('Core');
    expect(groupEls[1]).toHaveAccessibleName('Ops');
    expect(within(nav).queryByRole('link', { name: 'Secret' })).toBeNull();
    const select = screen.getByRole('combobox', { name: 'Hub sections' });
    expect(select).toHaveClass('min-h-[44px]');
    expect([...select.querySelectorAll('optgroup')].map((el) => el.label)).toEqual(['Core', 'Ops']);

    rerender(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={[]} activeId="overview" />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('navigation', { name: 'Hub sections' })).toBeNull();
  });
});
