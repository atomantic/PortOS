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
        layoutId="default"
        grid={grid}
        visibleWidgets={widgets}
        renderWidget={({ id }) => <div>Widget body: {id}</div>}
      />,
    );

    expect(screen.getByText('Widget body: apps')).toBeVisible();
    expect(screen.getByText('Widget body: cos')).toBeVisible();
    expect(screen.getByText('Widget body: health')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard dock layout' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Single tabbed deck' }));
    expect(screen.getByText('Widget body: apps')).toBeVisible();
    expect(screen.getByText('Widget body: cos')).not.toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Chief of Staff' }));
    expect(screen.getByText('Widget body: cos')).toBeVisible();
  });
});
