import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createDockPane, createDockSplit } from '../../../lib/dockLayout.js';
import DockLayoutMenu from './DockLayoutMenu.jsx';
import DockWorkspace from './DockWorkspace.jsx';

const initialLayout = () => createDockSplit('root', 'row', [
  createDockSplit('left', 'col', [
    createDockPane('shots', ['shots']),
    createDockPane('prompt', ['prompt']),
  ]),
  createDockPane('main', ['stage', 'script'], 'stage'),
  createDockPane('right', ['cast']),
], [0.25, 0.5, 0.25]);

function StatefulPanel({ name }) {
  const [count, setCount] = useState(0);
  return (
    <div>
      <span>{name} count: {count}</span>
      <button type="button" onClick={() => setCount((c) => c + 1)}>Increment {name}</button>
    </div>
  );
}

function Harness() {
  const [layout, setLayout] = useState(initialLayout);
  const panels = [
    { id: 'shots', title: 'Shots', content: <StatefulPanel name="Shots" /> },
    { id: 'prompt', title: 'Prompt', content: <StatefulPanel name="Prompt" /> },
    { id: 'stage', title: 'Stage', content: <StatefulPanel name="Stage" /> },
    { id: 'script', title: 'Script', content: <StatefulPanel name="Script" /> },
    { id: 'cast', title: 'Cast', content: <StatefulPanel name="Cast" /> },
  ];
  return (
    <div>
      <DockLayoutMenu
        presets={[{ id: 'studio', label: 'Studio' }]}
        activePresetId="studio"
        panels={panels}
        onApplyPreset={() => setLayout(initialLayout())}
        onResetLayout={() => setLayout(initialLayout())}
      />
      <DockWorkspace layout={layout} onLayoutChange={setLayout} panels={panels} ariaLabel="Studio" />
    </div>
  );
}

describe('DockWorkspace', () => {
  afterEach(() => cleanup());

  it('opens a narrow dock on initialMobilePanel unless a focus request names another panel', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
    try {
      const panels = ['shots', 'stage', 'script'].map(id => ({ id, title: id, content: <p>{id} content</p> }));
      const dock = (extra) => <DockWorkspace layout={createDockPane('main', ['shots', 'stage', 'script'])} panels={panels}
        onLayoutChange={() => {}} {...extra} />;
      render(dock({ initialMobilePanel: 'stage' }));
      expect(screen.getByRole('tab', { name: 'stage' })).toHaveAttribute('aria-selected', 'true');
      cleanup();
      render(dock({ initialMobilePanel: 'stage', mobileFocus: { panelId: 'script' } }));
      expect(screen.getByRole('tab', { name: 'script' })).toHaveAttribute('aria-selected', 'true');
      cleanup();
      render(dock());
      expect(screen.getByRole('tab', { name: 'shots' })).toHaveAttribute('aria-selected', 'true');
    } finally {
      width.mockRestore();
    }
  });

  it('honors repeated header focus requests in a narrow dock without locking tab changes', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
    try {
      const panels = ['shots', 'stage', 'script'].map(id => ({ id, title: id, content: <p>{id} content</p> }));
      const request = () => <DockWorkspace layout={createDockPane('main', ['shots', 'stage', 'script'])} panels={panels}
        onLayoutChange={() => {}} mobileFocus={{ panelId: 'script' }} />;
      const { rerender } = render(request());
      expect(screen.getByText('script content')).toBeVisible();
      fireEvent.click(screen.getByRole('tab', { name: 'shots' }));
      expect(screen.getByText('shots content')).toBeVisible();
      rerender(request());
      expect(screen.getByText('script content')).toBeVisible();
    } finally { width.mockRestore(); }
  });

  it('defers mounting inactive tabs until first selected and preserves their state afterward', () => {
    const mounted = [];
    function TrackedPanel({ name }) {
      const [count, setCount] = useState(() => {
        mounted.push(name);
        return 0;
      });
      return (
        <div>
          <span>{name} count: {count}</span>
          <button type="button" onClick={() => setCount((c) => c + 1)}>Increment {name}</button>
        </div>
      );
    }
    function LazyHarness() {
      const [layout, setLayout] = useState(initialLayout);
      const panels = [
        { id: 'shots', title: 'Shots', content: <TrackedPanel name="Shots" /> },
        { id: 'prompt', title: 'Prompt', content: <TrackedPanel name="Prompt" /> },
        { id: 'stage', title: 'Stage', content: <TrackedPanel name="Stage" /> },
        { id: 'script', title: 'Script', content: <TrackedPanel name="Script" /> },
        { id: 'cast', title: 'Cast', content: <TrackedPanel name="Cast" /> },
      ];
      return <DockWorkspace layout={layout} onLayoutChange={setLayout} panels={panels} ariaLabel="Studio" />;
    }

    render(<LazyHarness />);
    // Script sits in an inactive tab behind Stage, so it stays unmounted initially.
    expect(mounted).not.toContain('Script');
    expect(mounted).toContain('Stage');

    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(mounted).toContain('Script');
    fireEvent.click(screen.getByRole('button', { name: 'Increment Script' }));
    expect(screen.getByText('Script count: 1')).toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByText('Script count: 1')).toBeVisible();
  });

  it('switches tabs, moves panels across panes without unmounting state, collapses rails, folds panes, and resizes via keyboard', () => {
    render(<Harness />);

    // Increment state inside Stage before moving it
    fireEvent.click(screen.getByRole('button', { name: 'Increment Stage' }));
    expect(screen.getByText('Stage count: 1')).toBeVisible();

    // Switch tab in center pane to Script
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByText('Script count: 0')).toBeVisible();
    expect(screen.getByText('Stage count: 1')).not.toBeVisible();

    // Switch back to Stage -> state preserved
    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    expect(screen.getByText('Stage count: 1')).toBeVisible();

    // Move Stage into the Cast pane via the keyboard-accessible Arrange menu
    fireEvent.click(screen.getByRole('button', { name: 'Arrange Stage' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Into Cast' }));
    // Stage stays mounted with its exact state intact!
    expect(screen.getByText('Stage count: 1')).toBeVisible();

    // Collapse the right column (now holding Cast + Stage) into a rail, then expand it back
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Stage' }));
    expect(screen.getByRole('button', { name: 'Expand Stage' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Stage' }));
    expect(screen.getByText('Stage count: 1')).toBeVisible();

    // Fold the bottom stacked pane on the left
    fireEvent.click(screen.getByRole('button', { name: 'Fold Prompt' }));
    expect(screen.getByRole('button', { name: 'Unfold Prompt' })).toBeInTheDocument();

    // Keyboard resize + reset on a splitter
    const separators = screen.getAllByRole('separator');
    expect(separators.length).toBeGreaterThan(0);
    const before = Number(separators[0].getAttribute('aria-valuenow'));
    fireEvent.keyDown(separators[0], { key: 'ArrowRight' });
    expect(Number(screen.getAllByRole('separator')[0].getAttribute('aria-valuenow'))).toBeGreaterThan(before);

    // Reset layout from DockLayoutMenu restores defaults
    fireEvent.click(screen.getByRole('button', { name: 'Workspace layout' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reset layout' }));
    expect(screen.getByText('Stage count: 1')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Fold Prompt' })).toBeInTheDocument();
  });
});

describe('dock menus', () => {
  it.each(['Workspace layout', 'Arrange Stage'])('"%s" steps with arrows, then Escape returns focus to its trigger', (name) => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name });
    fireEvent.click(trigger);
    const first = document.activeElement;
    expect(screen.getByRole('menu')).toContainElement(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).not.toBe(first);

    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });
});
