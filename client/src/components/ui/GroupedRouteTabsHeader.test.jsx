import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useParams } from '../../lib/router/index.js';
import { buildPageNavGroups } from '../../lib/pageNavTabs.js';
import GroupedRouteTabsHeader from './GroupedRouteTabsHeader.jsx';

describe('buildPageNavGroups & GroupedRouteTabsHeader', () => {
  const sampleTabs = [
    { id: 'overview', label: 'Overview', to: '/hub/overview', navGroup: 'Core' },
    { id: 'status', label: 'Status', to: '/hub/status', navGroup: 'Core' },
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
      { label: 'Core', ids: ['overview', 'status'] },
      { label: 'Ops', ids: ['logs', 'metrics'] },
    ]);
  });

  it('renders active group inline, exposes sibling groups as compact menus, and omits nav when empty', async () => {
    const user = userEvent.setup();
    const groups = buildPageNavGroups(sampleTabs, (feature) => feature !== 'secret-feature');
    const { rerender } = render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader
          ariaLabel="Hub sections"
          groups={groups}
          activeTab="overview"
          className="print:hidden"
        />
      </MemoryRouter>,
    );

    const nav = screen.getByRole('navigation', { name: 'Hub sections' });
    expect(nav).toHaveClass('print:hidden');

    // Active group renders inline inside a single-row container
    const groupEls = [...nav.querySelectorAll('[role="group"]')];
    expect(groupEls).toHaveLength(1);
    expect(groupEls[0]).toHaveAccessibleName('Core');
    expect(groupEls[0]).toHaveAttribute('title', 'Core');
    expect(within(nav).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Status' })).not.toHaveAttribute('aria-current');
    expect(within(nav).queryByRole('link', { name: 'Secret' })).toBeNull();

    // Sibling group renders as a compact trigger button
    const opsTrigger = within(nav).getByRole('button', { name: 'Ops' });
    expect(opsTrigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(opsTrigger).toHaveAttribute('aria-expanded', 'false');

    // Phone select keeps all groups as optgroups
    const select = screen.getByRole('combobox', { name: 'Hub sections' });
    expect(select).toHaveClass('min-h-[44px]');
    expect([...select.querySelectorAll('optgroup')].map((el) => el.label)).toEqual(['Core', 'Ops']);

    // Opening sibling group menu exposes its links with capped width
    await user.click(opsTrigger);
    expect(opsTrigger).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu', { name: 'Ops' });
    expect(menu).toHaveClass('max-w-[calc(100vw-1rem)]');
    const logsItem = within(menu).getByRole('menuitem', { name: 'Logs' });
    const metricsItem = within(menu).getByRole('menuitem', { name: 'Metrics' });
    expect(logsItem).toHaveAttribute('href', '/hub/logs');
    expect(logsItem).not.toHaveAttribute('aria-current');
    expect(metricsItem).toHaveAttribute('href', '/hub/metrics');

    // Escape closes the menu and restores focus to the trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Ops' })).toBeNull();
    expect(opsTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(opsTrigger);

    rerender(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={[]} activeTab="overview" />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('navigation', { name: 'Hub sections' })).toBeNull();
  });

  it('supports keyboard navigation (ArrowDown, ArrowUp, Home, End, Escape) in sibling group menus', async () => {
    const user = userEvent.setup();
    const groups = buildPageNavGroups(sampleTabs, (feature) => feature !== 'secret-feature');
    render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="overview" />
      </MemoryRouter>,
    );

    const opsTrigger = screen.getByRole('button', { name: 'Ops' });
    opsTrigger.focus();
    await user.keyboard('{ArrowDown}');

    const menu = screen.getByRole('menu', { name: 'Ops' });
    const logsItem = within(menu).getByRole('menuitem', { name: 'Logs' });
    const metricsItem = within(menu).getByRole('menuitem', { name: 'Metrics' });
    expect(document.activeElement).toBe(logsItem);

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(metricsItem);

    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(logsItem);

    await user.keyboard('{End}');
    expect(document.activeElement).toBe(metricsItem);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Ops' })).toBeNull();
    expect(document.activeElement).toBe(opsTrigger);
  });

  it('keeps the keyboard on the tab picked from a menu after its group moves into the row', async () => {
    const user = userEvent.setup();
    function Hub() {
      const { tab } = useParams();
      return <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={buildPageNavGroups(sampleTabs)} activeTab={tab} />;
    }
    render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <Routes><Route path="/hub/:tab" element={<Hub />} /></Routes>
      </MemoryRouter>,
    );

    act(() => screen.getByRole('button', { name: 'Ops' }).focus());
    await user.keyboard('{ArrowUp}{Enter}');

    const metrics = screen.getByRole('link', { name: 'Metrics', current: 'page' });
    expect(metrics.closest('[role="group"]')).toHaveAccessibleName('Ops');
    expect(metrics).toHaveFocus();
  });

  it('opens a group that is clicked as soon as the header appears', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    onTestFinished(() => { root.unmount(); host.remove(); vi.unstubAllGlobals(); });
    const appeared = new Promise((resolve) => { new MutationObserver(resolve).observe(host, { childList: true }); });
    root.render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={buildPageNavGroups(sampleTabs, () => true)} activeTab="overview" />
      </MemoryRouter>,
    );
    await appeared;
    const opsTrigger = within(host).getByRole('button', { name: 'Ops' });
    opsTrigger.click();
    await vi.waitFor(() => expect(opsTrigger).toHaveAttribute('aria-expanded', 'true'));
  });

  afterEach(() => vi.restoreAllMocks());

  it('uses a direct link instead of a dropdown for a one-item group', () => {
    const groups = buildPageNavGroups(sampleTabs, feature => feature !== 'secret-feature' && feature !== 'ops-logs');
    render(<MemoryRouter><GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="overview" /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Ops' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Metrics' })).toHaveAttribute('href', '/hub/metrics');
  });

  it('keeps a hidden active destination selected as a disabled placeholder but never offers it in a group', () => {
    const groups = buildPageNavGroups(sampleTabs, feature => feature !== 'secret-feature');
    render(<MemoryRouter><GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="secret" activeLabel="Secret page" /></MemoryRouter>);
    const select = screen.getByRole('combobox', { name: 'Hub sections' });
    expect(select).toHaveValue('secret');
    expect(select.querySelector('option[value="secret"]')).toBeDisabled();
    expect(select.querySelector('optgroup option[value="secret"]')).toBeNull();
    expect(screen.queryByRole('link', { current: 'page' })).toBeNull();
  });

  it('falls back to a grouped select when the actual pane overflows at a desktop viewport', async () => {
    const observers = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
      observe(target) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
    });
    onTestFinished(() => vi.unstubAllGlobals());
    const user = userEvent.setup();
    const groups = buildPageNavGroups(sampleTabs, feature => feature !== 'secret-feature');
    render(<MemoryRouter><GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="overview" /><button type="button">Content action</button></MemoryRouter>);
    const nav = screen.getByRole('navigation', { name: 'Hub sections' });
    const row = nav.querySelector('[role="group"]').parentElement;
    let width = 900;
    Object.defineProperties(row, {
      clientWidth: { configurable: true, get: () => width },
      scrollWidth: { configurable: true, get: () => 700 },
    });
    await user.click(within(nav).getByRole('button', { name: 'Ops' }));
    expect(screen.getByRole('menu', { name: 'Ops' })).toBeInTheDocument();
    const resize = () => observers.filter(observer => observer.targets.has(row)).forEach(observer => observer.callback());
    width = 500;
    act(resize);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(row).toHaveAttribute('inert');
    expect(row).toHaveAttribute('aria-hidden', 'true');
    const select = within(nav).getByRole('combobox');
    expect(select).toHaveFocus();
    expect(select).toHaveValue('overview');
    width = 900;
    act(resize);
    expect(row).not.toHaveAttribute('inert');
    expect(within(nav).getByRole('link', { name: 'Overview', current: 'page' })).toHaveFocus();

    // An open menu is not permission to steal focus from an unrelated control.
    await user.click(within(nav).getByRole('button', { name: 'Ops' }));
    expect(screen.getByRole('menu', { name: 'Ops' })).toBeInTheDocument();
    const content = screen.getByRole('button', { name: 'Content action' });
    content.focus();
    width = 500;
    act(resize);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(content).toHaveFocus();
    width = 900;
    act(resize);
    expect(content).toHaveFocus();
  });

  it('closes an open desktop group menu when resizing below the sm breakpoint', async () => {
    const media = new EventTarget();
    media.matches = true;
    vi.spyOn(window, 'matchMedia').mockReturnValue(media);

    const user = userEvent.setup();
    const groups = buildPageNavGroups(sampleTabs, (feature) => feature !== 'secret-feature');
    render(
      <MemoryRouter initialEntries={['/hub/overview']}>
        <GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="overview" />
      </MemoryRouter>,
    );

    const opsTrigger = screen.getByRole('button', { name: 'Ops' });
    await user.click(opsTrigger);
    const menu = screen.getByRole('menu', { name: 'Ops' });
    expect(menu).toHaveAttribute('id', opsTrigger.getAttribute('aria-controls'));
    expect(opsTrigger).toHaveAttribute('aria-expanded', 'true');

    // Crossing below `sm` closes the portal and resets the trigger state
    act(() => {
      media.matches = false;
      const changeEvent = new Event('change');
      Object.defineProperty(changeEvent, 'matches', { value: false });
      media.dispatchEvent(changeEvent);
    });

    expect(screen.queryByRole('menu', { name: 'Ops' })).toBeNull();
    expect(opsTrigger).toHaveAttribute('aria-expanded', 'false');
    const select = screen.getByRole('combobox', { name: 'Hub sections' });
    expect(select).toHaveFocus();
    act(() => {
      media.matches = true;
      const changeEvent = new Event('change');
      Object.defineProperty(changeEvent, 'matches', { value: true });
      media.dispatchEvent(changeEvent);
    });
    expect(screen.getByRole('link', { name: 'Overview', current: 'page' })).toHaveFocus();
  });

  it('restores a visible fallback on widening an unmatched route and never steals content focus', () => {
    const media = new EventTarget();
    media.matches = false;
    vi.spyOn(window, 'matchMedia').mockReturnValue(media);
    const groups = buildPageNavGroups(sampleTabs, feature => feature !== 'secret-feature');
    render(<MemoryRouter><GroupedRouteTabsHeader ariaLabel="Hub sections" groups={groups} activeTab="secret" /><button type="button">Content action</button></MemoryRouter>);
    const change = matches => act(() => {
      media.matches = matches;
      media.dispatchEvent(new Event('change'));
    });
    const select = screen.getByRole('combobox', { name: 'Hub sections' });
    select.focus();
    change(true);
    const fallback = screen.getByRole('link', { name: 'Overview' });
    expect(fallback).toHaveFocus();
    change(false);
    expect(select).toHaveFocus();
    const content = screen.getByRole('button', { name: 'Content action' });
    content.focus();
    change(true);
    expect(content).toHaveFocus();
    change(false);
    expect(content).toHaveFocus();
  });
});
