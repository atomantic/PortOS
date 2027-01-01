import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDockPane, createDockSplit, focusDockPanel } from '../../../lib/dockLayout.js';
import useDockLayout from '../../../hooks/useDockLayout.js';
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
      render(dock({ initialMobilePanel: 'stage', panelRequest: { panelId: 'script' } }));
      expect(screen.getByRole('tab', { name: 'script' })).toHaveAttribute('aria-selected', 'true');
      cleanup();
      render(dock());
      expect(screen.getByRole('tab', { name: 'shots' })).toHaveAttribute('aria-selected', 'true');
    } finally {
      width.mockRestore();
    }
  });

  it('makes the panel picked on a phone the open tab of the layout, so a panel that draws only while open is not blank', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    function Lazy() {
      const [layout, setLayout] = useState(() => createDockPane('main', ['stage', 'text'], 'stage'));
      return <DockWorkspace layout={layout} onLayoutChange={setLayout} panels={[
        { id: 'stage', title: 'Stage', content: <p>Picture</p> },
        { id: 'text', title: 'Text', content: layout.activeTab === 'text' ? <p>Words</p> : null },
      ]} />;
    }
    try {
      render(<Lazy />);
      fireEvent.click(screen.getByRole('tab', { name: 'Text' }));
      expect(screen.getByText('Words')).toBeVisible();
    } finally {
      width.mockRestore();
    }
  });

  it('keeps visible text labels on all mobile dock tabs even when five or more tabs have icons', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    const DummyIcon = () => <svg aria-hidden="true" />;
    try {
      const titles = ['Editor', 'Voice controls', 'Outputs', 'Library', 'Casting'];
      const panels = titles.map((title, i) => ({
        id: `p-${i}`,
        title,
        icon: DummyIcon,
        content: <p>{title} content</p>,
      }));
      render(
        <DockWorkspace
          layout={createDockPane('main', panels.map((p) => p.id))}
          panels={panels}
          onLayoutChange={() => {}}
          initialMobilePanel="p-0"
        />,
      );
      for (const title of titles) {
        const tab = screen.getByRole('tab', { name: title });
        expect(tab).toBeInTheDocument();
        expect(tab.querySelector('.max-sm\\:sr-only')).toBeNull();
      }
    } finally {
      width.mockRestore();
    }
  });

  it('honors repeated header focus requests in a narrow dock without locking tab changes', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
    try {
      const panels = ['shots', 'stage', 'script'].map(id => ({ id, title: id, content: <p>{id} content</p> }));
      const request = () => <DockWorkspace layout={createDockPane('main', ['shots', 'stage', 'script'])} panels={panels}
        onLayoutChange={() => {}} panelRequest={{ panelId: 'script' }} />;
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

  it('resizes horizontal and vertical splits and equalizes via single-pointer clicks in the Arrange menu while keeping the menu open', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const paneWidth = (id) => parseFloat(document.querySelector(`[data-pane-id="${id}"]`).style.width);
    const paneHeight = (id) => parseFloat(document.querySelector(`[data-pane-id="${id}"]`).style.height);

    // Shots sits in both a row split (root) and a col split (left).
    const initialShotsW = paneWidth('shots');
    const initialShotsH = paneHeight('shots');

    await user.click(screen.getByRole('button', { name: 'Arrange Shots' }));
    const widenBtn = screen.getByRole('menuitem', { name: 'Widen pane' });
    const tallerBtn = screen.getByRole('menuitem', { name: 'Taller pane' });

    // Repeated single-pointer clicks resize without closing the popover and keep focus on the clicked item.
    await user.click(widenBtn);
    expect(screen.getByRole('menu', { name: 'Arrange Shots' })).toBeInTheDocument();
    expect(widenBtn).toHaveFocus();
    const afterFirstWiden = paneWidth('shots');
    expect(afterFirstWiden).toBeGreaterThan(initialShotsW);
    expect(screen.getByRole('status')).toHaveTextContent(/^Shots width \d+%$/);

    await user.click(widenBtn);
    expect(screen.getByRole('menu', { name: 'Arrange Shots' })).toBeInTheDocument();
    expect(paneWidth('shots')).toBeGreaterThan(afterFirstWiden);
    expect(screen.getByRole('status')).toHaveTextContent(/^Shots width \d+%$/);

    // Vertical resize on the same pane
    await user.click(tallerBtn);
    expect(screen.getByRole('menu', { name: 'Arrange Shots' })).toBeInTheDocument();
    expect(tallerBtn).toHaveFocus();
    expect(paneHeight('shots')).toBeGreaterThan(initialShotsH);
    expect(screen.getByRole('status')).toHaveTextContent(/^Shots height \d+%$/);

    // Narrowing past the minimum floor clamps and announces the clamped boundary instead of claiming a shrink.
    const narrowBtn = screen.getByRole('menuitem', { name: 'Narrow pane' });
    for (let i = 0; i < 6; i += 1) {
      await user.click(narrowBtn);
    }
    expect(screen.getByRole('status')).toHaveTextContent(/^Shots at minimum width \(\d+%\)$/);

    // Equalize columns resets the 3-column root split to equal thirds
    await user.click(screen.getByRole('menuitem', { name: 'Equalize columns' }));
    expect(screen.getByRole('menu', { name: 'Arrange Shots' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Reset split proportions');
    expect(paneWidth('shots')).toBeCloseTo(paneWidth('main'), 0);

    // Escape closes the popover and returns focus to the trigger
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Arrange Shots' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Arrange Shots' })).toHaveFocus();
  });

  it('omits resize actions in Arrange menu when there is only a single pane', () => {
    const panels = [{ id: 'only', title: 'Only', content: <p>Solo</p> }];
    render(<DockWorkspace layout={createDockPane('solo', ['only'])} onLayoutChange={() => {}} panels={panels} />);
    fireEvent.click(screen.getByRole('button', { name: 'Arrange Only' }));
    expect(screen.queryByRole('menuitem', { name: 'Widen pane' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Taller pane' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /Equalize/ })).toBeNull();
  });
});

describe('the way from a tab to its panel', () => {
  afterEach(() => cleanup());

  const tab = (name) => screen.getByRole('tab', { name });
  const stops = async (user, count) => {
    const names = [];
    for (let i = 0; i < count; i += 1) {
      await user.tab();
      names.push(document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent);
    }
    return names;
  };

  it('goes from the selected tab through the buttons of its pane into its panel', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    tab('Shots').focus();
    expect(await stops(user, 7)).toEqual(['Arrange Shots', 'Collapse Shots', 'Fold Shots', 'Increment Shots', 'Prompt', 'Arrange Prompt', 'Collapse Prompt']);
    tab('Stage').focus();
    expect(await stops(user, 3)).toEqual(['Arrange Stage', 'Increment Stage', 'Cast']);
  });

  it('keeps a folded pane, which shows no panel, in its place', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Fold Prompt' }));
    screen.getByRole('button', { name: 'Increment Shots' }).focus();
    expect(await stops(user, 4)).toEqual(['Prompt', 'Arrange Prompt', 'Collapse Prompt', 'Unfold Prompt']);
  });

  it('keeps focus on a tab chosen with the arrow keys, and on a tab whose pane shows another panel by itself', async () => {
    const user = userEvent.setup();
    let showStage;
    function Page() {
      const [layout, setLayout] = useState(initialLayout);
      showStage = () => setLayout((prev) => focusDockPanel(prev, 'stage'));
      return <DockWorkspace layout={layout} onLayoutChange={setLayout} ariaLabel="Studio"
        panels={['shots', 'prompt', 'stage', 'script', 'cast'].map((id) => ({ id, title: id, content: <button type="button">Edit {id}</button> }))} />;
    }
    render(<Page />);
    tab('stage').focus();
    await user.keyboard('{ArrowRight}');
    expect(tab('script')).toHaveFocus();
    expect(tab('script')).toHaveAttribute('aria-selected', 'true');
    act(() => showStage());
    expect(tab('stage')).toHaveAttribute('aria-selected', 'true');
    expect(tab('script')).toHaveFocus();
  });

  it('never takes a panel out of the page, not even to move it', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    const panelsNow = () => [...container.querySelectorAll('[role="tabpanel"]')];
    const before = panelsNow();
    const removed = [];
    const observer = new MutationObserver((records) => removed.push(...records.flatMap(({ removedNodes }) => [...removedNodes])));
    observer.observe(container, { childList: true, subtree: true });

    tab('Stage').focus();
    await user.keyboard('{ArrowRight}');
    await user.click(screen.getByRole('button', { name: 'Arrange Script' }));
    await user.click(screen.getByRole('menuitem', { name: 'Into Shots' }));
    await user.click(screen.getByRole('button', { name: 'Collapse Script' }));
    await user.click(screen.getByRole('button', { name: 'Workspace layout' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Studio' }));

    await vi.waitFor(() => expect(removed.length).toBeGreaterThan(0));
    observer.disconnect();
    expect(removed.filter((node) => before.includes(node))).toEqual([]);
    expect(panelsNow()).toEqual(before);
  });
});

describe('dock menus', () => {
  afterEach(() => cleanup());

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

  it('supports custom trigger props, menu sizing, presetsLabel, and leadingSection', async () => {
    const user = userEvent.setup();
    const onBounce = vi.fn();
    const onSuno = vi.fn();
    const DummyIcon = ({ className }) => <svg data-testid="leading-icon" className={className} />;
    render(
      <DockLayoutMenu
        presets={[{ id: 'arrange', label: 'Arrange' }]}
        activePresetId="arrange"
        label="Tools and layout"
        title="Export tools & workspace layout"
        presetsLabel="Layout Presets"
        menuWidth={240}
        menuClassName="w-60"
        minBottomSpace={320}
        triggerClassName="port-studio-btn custom-trigger"
        triggerContent={<span>Tools</span>}
        leadingSection={{
          label: 'Export & Tools',
          items: [
            { id: 'bounce', label: 'Bounce', disabled: true, onSelect: onBounce },
            { id: 'suno', label: 'Suno', icon: DummyIcon, onSelect: onSuno },
          ],
        }}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Tools and layout' });
    expect(trigger).toHaveAttribute('title', 'Export tools & workspace layout');
    expect(trigger).toHaveClass('custom-trigger');
    expect(trigger).toHaveTextContent('Tools');
    trigger.getBoundingClientRect = () => ({ bottom: window.innerHeight - 40, right: 600 });

    // Open via keyboard: disabled Bounce is skipped, Suno gets initial focus.
    trigger.focus();
    await user.keyboard('{Enter}');
    const menu = screen.getByRole('menu', { name: 'Tools and layout' });
    expect(menu).toHaveClass('w-60');
    expect(parseFloat(menu.style.top)).toBe(window.innerHeight - 320);
    expect(parseFloat(menu.style.left)).toBe(600 - 240);
    expect(screen.getByText('Export & Tools')).toBeInTheDocument();
    expect(screen.getByText('Layout Presets')).toBeInTheDocument();
    expect(screen.getByTestId('leading-icon')).toBeInTheDocument();

    const bounceItem = screen.getByRole('menuitem', { name: 'Bounce' });
    const sunoItem = screen.getByRole('menuitem', { name: 'Suno' });
    expect(bounceItem).toBeDisabled();
    expect(bounceItem).toHaveClass('disabled:opacity-40');
    expect(sunoItem).toHaveFocus();

    // Keyboard activation of Suno closes menu, invokes onSelect, and returns focus to trigger.
    await user.keyboard('{Enter}');
    expect(onSuno).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();

    // Pointer click on Suno closes menu and invokes onSelect without refocusing trigger.
    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: 'Suno' }));
    expect(onSuno).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).not.toHaveFocus();
  });
});

describe('the Arrange menu of a pane near the bottom of the window', () => {
  it('scrolls inside the window, so its last choices can be reached', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Arrange Stage' });
    trigger.getBoundingClientRect = () => ({ bottom: window.innerHeight - 40, right: 600 });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'Arrange Stage' });
    const top = parseFloat(menu.style.top);
    expect(top).toBe(window.innerHeight - 240);
    expect(menu.style.maxHeight).toBe(`calc(100dvh - ${top + 8}px)`);
    expect(menu).toHaveClass('overflow-y-auto');
  });
});

describe('keyboard focus after a layout change', () => {
  const panelIds = ['shots', 'prompt', 'stage', 'script', 'cast'];
  const titleOf = (id) => id[0].toUpperCase() + id.slice(1);
  const presets = [{ id: 'studio', label: 'Studio', layout: initialLayout() }];

  function Page() {
    const dock = useDockLayout({ workspaceId: 'focus-test', defaultLayout: presets[0].layout, presets, panelIds });
    const panels = panelIds.map((id) => ({
      id, title: titleOf(id), content: id === 'stage' ? <button type="button" onClick={() => dock.showPanel('script')}>Edit script</button>
        : id === 'script' ? <button type="button" onClick={() => dock.showPanel('script')}>Open file</button> : <p>{id} body</p>,
    }));
    return (
      <>
        <button type="button" onClick={() => dock.focusPanel('script')}>Open script from code</button>
        <DockLayoutMenu presets={presets} activePresetId={dock.activePresetId} panels={panels}
          onApplyPreset={dock.applyPreset} onFocusPanel={dock.showPanel} onResetLayout={dock.resetLayout} />
        <DockWorkspace layout={dock.layout} onLayoutChange={dock.setLayout} panelRequest={dock.panelRequest} panels={panels} ariaLabel="Studio" />
      </>
    );
  }
  const activate = async (user, role, name) => {
    const control = screen.getByRole(role, { name });
    control.focus();
    await user.keyboard('{Enter}');
  };
  const tab = (name) => screen.getByRole('tab', { name });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it('follows a moved panel, a collapsed column and an expanded one', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await activate(user, 'button', 'Arrange Stage');
    await activate(user, 'menuitem', 'Into Cast');
    expect(tab('Stage')).toHaveFocus();
    expect(tab('Stage').closest('[data-pane-id]')).toHaveAttribute('data-pane-id', 'right');

    await activate(user, 'button', 'Collapse Stage');
    expect(screen.getByRole('button', { name: 'Expand Stage' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(tab('Stage')).toHaveFocus();
  });

  it('goes to a panel chosen in the layout menu and stays on the menu after a preset or reset', async () => {
    const user = userEvent.setup();
    render(<Page />);
    const menu = screen.getByRole('button', { name: 'Workspace layout' });
    await activate(user, 'button', 'Workspace layout');
    await activate(user, 'menuitem', 'Script');
    expect(tab('Script')).toHaveFocus();
    expect(tab('Script')).toHaveAttribute('aria-selected', 'true');

    for (const [role, name] of [['menuitemradio', 'Studio'], ['menuitem', 'Reset layout']]) {
      await activate(user, 'button', 'Workspace layout');
      await activate(user, role, name);
      expect(screen.queryByRole('menu')).toBeNull();
      expect(menu).toHaveFocus();
    }
  });

  it('leaves focus alone when a panel is opened by code or with a pointer', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await activate(user, 'button', 'Open script from code');
    expect(tab('Script')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Open script from code' })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Workspace layout' }));
    await user.click(screen.getByRole('menuitem', { name: 'Cast' }));
    await user.click(screen.getByRole('button', { name: 'Collapse Cast' }));
    await user.click(screen.getByRole('button', { name: 'Expand Cast' }));
    expect(tab('Cast')).not.toHaveFocus();
  });

  it('goes on in the panel that covers the one with focus', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await activate(user, 'button', 'Edit script');
    expect(screen.getByRole('tabpanel', { name: 'Script' })).toHaveFocus();
  });

  it('selects and focuses a chosen panel in one column', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
    try {
      const user = userEvent.setup();
      render(<Page />);
      await activate(user, 'button', 'Workspace layout');
      await activate(user, 'menuitem', 'Cast');
      expect(screen.getByText('cast body')).toBeVisible();
      expect(tab('Cast')).toHaveFocus();

      // A panel that asks for itself (a file opened by its link) keeps focus where it is.
      await activate(user, 'tab', 'Stage');
      await activate(user, 'button', 'Edit script');
      expect(screen.getByRole('tabpanel', { name: 'Script' })).toHaveFocus();
      await activate(user, 'button', 'Open file');
      expect(screen.getByRole('button', { name: 'Open file' })).toHaveFocus();
    } finally { width.mockRestore(); }
  });
});
