import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import DashboardDockView from './DashboardDockView.jsx';

const widgets = [
  { id: 'apps', label: 'Apps Grid' },
  { id: 'cos', label: 'Chief of Staff' },
  { id: 'health', label: 'System Health' },
];

const grid = widgets.map(({ id }, index) => ({ id, x: index * 4, w: 4, order: index, h: 3 }));

describe('DashboardDockView', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('renders widgets inside dockable panes and switches to tabbed deck preset', () => {
    render(
      <DashboardDockView
        layoutId="fixture"
        menuHost={document.body}
        grid={grid}
        visibleWidgets={widgets}
        renderWidget={({ id }) => <div>Widget body: {id}</div>}
      />,
    );

    expect(screen.getByText('Widget body: apps')).toBeVisible();
    expect(screen.getByText('Widget body: cos')).toBeVisible();
    expect(screen.getByText('Widget body: health')).toBeVisible();
    const panels = screen.getAllByRole('tabpanel');

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard dock layout' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Single tabbed deck' }));
    expect(screen.getByText('Widget body: apps')).toBeVisible();
    expect(screen.getByText('Widget body: cos')).not.toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Chief of Staff' }));
    expect(screen.getByText('Widget body: cos')).toBeVisible();
    // Neither the preset nor the tab mounted a widget again.
    expect(screen.getAllByRole('tabpanel', { hidden: true })).toEqual(panels);
  });
  it('preserves prior presets and custom tab placement by arrangement, and resets only the open one', () => {
    const everythingKey = 'portos.dock.dashboard-fixture.v1';
    const focusKey = 'portos.dock.dashboard-focus.v1';
    const pane = (id, tabs, activeTab) => ({ type: 'pane', id, tabs, activeTab });
    const priorPreset = {
      presetId: 'cols-3',
      tree: { type: 'split', id: 'legacy', direction: 'row', sizes: [1, 1, 1], children: [
        pane('legacy-apps', ['apps'], 'apps'), pane('legacy-cos', ['cos'], 'cos'), pane('legacy-health', ['health'], 'health'),
      ] },
    };
    const custom = { presetId: null, tree: pane('custom-focus', ['health', 'apps', 'cos'], 'cos') };
    localStorage.setItem(everythingKey, JSON.stringify(priorPreset));
    localStorage.setItem(focusKey, JSON.stringify(custom));

    const view = (id, name, visible = widgets) => <DashboardDockView
      key={id}
      layoutId={id}
      menuHost={document.body}
      layoutName={name}
      grid={grid.filter(({ id }) => visible.some((widget) => widget.id === id))}
      visibleWidgets={visible}
      renderWidget={({ id }) => <div>Widget body: {id}</div>}
    />;
    const { rerender } = render(view('fixture', 'Everything'));
    const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(screen.getByRole('tab', { name: 'Apps Grid' }).closest('[data-pane-id]')).toHaveAttribute('data-pane-id', 'legacy-apps');
    rerender(view('focus', 'Focus', widgets.filter(({ id }) => id !== 'apps')));
    expect(tabNames()).toEqual(['System Health', 'Chief of Staff']);
    rerender(view('focus', 'Focus'));
    expect(tabNames()).toEqual(['System Health', 'Apps Grid', 'Chief of Staff']);
    expect(screen.getByRole('tab', { name: 'Chief of Staff' })).toHaveAttribute('aria-selected', 'true');

    rerender(view('fixture', 'Everything'));
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard dock layout' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Match Everything arrangement' }));
    expect(screen.getByRole('tab', { name: 'Apps Grid' }).closest('[data-pane-id]')).toHaveAttribute('data-pane-id', 'widget-apps');
    expect(localStorage.getItem(everythingKey)).toBeNull();
    expect(JSON.parse(localStorage.getItem(focusKey))).toEqual(custom);

    rerender(view('focus', 'Focus'));
    expect(tabNames()).toEqual(['System Health', 'Apps Grid', 'Chief of Staff']);
    expect(screen.getByRole('tab', { name: 'Chief of Staff' })).toHaveAttribute('aria-selected', 'true');
  });

  it('restores hidden tabs and custom positions after focusing or editing while filtered', () => {
    const focusKey = 'portos.dock.dashboard-focus.v1';
    const filteredKey = `${focusKey}.filtered`;
    const pane = (id, tabs, activeTab) => ({ type: 'pane', id, tabs, activeTab });
    const custom = {
      presetId: null,
      tree: {
        type: 'split',
        id: 'custom-split',
        direction: 'row',
        sizes: [0.6, 0.4],
        children: [
          pane('pane-main', ['health', 'apps'], 'health'),
          pane('pane-side', ['cos'], 'cos'),
        ],
      },
    };
    localStorage.setItem(focusKey, JSON.stringify(custom));

    const renderDock = (visible, isFiltered) => (
      <DashboardDockView
        key="focus"
        layoutId="focus"
        menuHost={document.body}
        layoutName="Focus"
        grid={grid.filter(({ id }) => visible.some((widget) => widget.id === id))}
        visibleWidgets={visible}
        isFiltered={isFiltered}
        renderWidget={({ id }) => <div>Widget body: {id}</div>}
      />
    );

    // Hide 'apps' (domain filtered)
    const filteredWidgets = widgets.filter(({ id }) => id !== 'apps');
    const { rerender } = render(renderDock(filteredWidgets, true));
    expect(screen.getByRole('tab', { name: 'System Health' }).closest('[data-pane-id]')).toHaveAttribute('data-pane-id', 'pane-main');
    expect(screen.getByRole('tab', { name: 'Chief of Staff' }).closest('[data-pane-id]')).toHaveAttribute('data-pane-id', 'pane-side');

    // Edit while filtered: switch to Single tabbed deck and focus Chief of Staff tab
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard dock layout' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Single tabbed deck' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Chief of Staff' }));
    expect(screen.getByText('Widget body: cos')).toBeVisible();
    expect(localStorage.getItem(filteredKey)).not.toBeNull();
    expect(JSON.parse(localStorage.getItem(focusKey))).toEqual(custom);

    // Show all sections again: hidden 'apps' tab returns to its original custom pane and tab order
    rerender(renderDock(widgets, false));
    const mainPane = document.querySelector('[data-pane-id="pane-main"]');
    const sidePane = document.querySelector('[data-pane-id="pane-side"]');
    expect([...mainPane.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      'System Health',
      'Apps Grid',
    ]);
    expect([...sidePane.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual([
      'Chief of Staff',
    ]);
    expect(screen.getByRole('tab', { name: 'System Health' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Chief of Staff' })).toHaveAttribute('aria-selected', 'true');
  });

});
