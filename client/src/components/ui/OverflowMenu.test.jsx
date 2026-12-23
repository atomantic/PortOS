import { useRef } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import OverflowMenu from './OverflowMenu';
import Modal from './Modal';

const positioning = vi.hoisted(() => ({ controlled: false, style: null }));
vi.mock('../../hooks/usePopoverPosition.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    default: (options) => {
      const result = original.default(options);
      return positioning.controlled ? { ...result, style: positioning.style } : result;
    },
  };
});

const items = (overrides = {}) => ([
  { id: 'archive', label: 'Archive', onSelect: vi.fn(), ...overrides.archive },
  { id: 'delete', label: 'Delete', tone: 'danger', onSelect: vi.fn(), ...overrides.delete },
]);

describe('OverflowMenu', () => {
  it('renders nothing when there are no items', () => {
    const { container } = render(<OverflowMenu label="More actions" items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps trigger and rows touch-sized at every breakpoint', async () => {
    const user = userEvent.setup();
    render(<OverflowMenu label="More actions" items={items()} />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger.className).toMatch(/(^|\s)min-h-\[44px\](\s|$)/);
    expect(trigger.className).toMatch(/(^|\s)min-w-\[44px\](\s|$)/);
    expect(trigger.className).not.toMatch(/sm:min-[hw]-/);
    await user.click(trigger);
    const row = screen.getByRole('menuitem', { name: 'Archive' });
    expect(row.className).toMatch(/(^|\s)min-h-\[44px\](\s|$)/);
    expect(row.className).not.toMatch(/sm:min-h-/);
  });

  it('keeps items hidden until the trigger is clicked', async () => {
    const user = userEvent.setup();
    render(<OverflowMenu label="More actions" items={items()} />);

    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();

    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await user.click(trigger);

    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByRole('menu').parentElement).toBe(document.body);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Archive' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
  });

  it('invokes onSelect and closes the menu when an item is chosen', async () => {
    const user = userEvent.setup();
    const list = items();
    render(<OverflowMenu label="More actions" items={list} />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

    expect(list[1].onSelect).toHaveBeenCalledTimes(1);
    expect(list[0].onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' }));
  });

  it('is keyboard operable: ArrowDown opens and focuses the first item, arrows cycle, Escape closes', async () => {
    const user = userEvent.setup();
    render(<OverflowMenu label="More actions" items={items()} />);

    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Archive' }));

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Archive' }));

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('waits for positioning before entering and preserves focus across repositioning', async () => {
    positioning.controlled = true;
    positioning.style = null;
    try {
      const user = userEvent.setup();
      const menu = () => <OverflowMenu label="More actions" items={[...items({ archive: { disabled: true } }), { id: 'share', label: 'Share' }]} />;
      const { rerender } = render(menu());
      const trigger = screen.getByRole('button', { name: 'More actions' });
      trigger.focus();
      await user.keyboard('{ArrowDown}');
      expect(screen.getByRole('menu', { hidden: true })).toHaveStyle({ visibility: 'hidden' });
      expect(trigger).toHaveFocus();

      positioning.style = { left: '8px', top: '48px', width: '176px' };
      rerender(menu());
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();

      await user.keyboard('{ArrowDown}');
      expect(screen.getByRole('menuitem', { name: 'Share' })).toHaveFocus();
      positioning.style = { ...positioning.style, top: '64px' };
      rerender(menu());
      expect(screen.getByRole('menuitem', { name: 'Share' })).toHaveFocus();

      await user.keyboard('{Escape}');
      positioning.style = null;
      await user.keyboard('{Enter}');
      expect(trigger).toHaveFocus();
      positioning.style = { left: '8px', top: '48px', width: '176px' };
      rerender(menu());
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveFocus();
    } finally {
      positioning.controlled = false;
      positioning.style = null;
    }
  });

  it('skips disabled items when moving focus and never fires their handler', async () => {
    const user = userEvent.setup();
    const list = items({ archive: { disabled: true } });
    render(<OverflowMenu label="More actions" items={list} />);

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));

    await user.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(list[0].onSelect).not.toHaveBeenCalled();
  });

  it('exposes the trigger through an external triggerRef so callers can return focus to it', async () => {
    const user = userEvent.setup();
    const Harness = () => {
      const triggerRef = useRef(null);
      return (
        <div>
          <button type="button" onClick={() => triggerRef.current?.focus()}>refocus</button>
          <OverflowMenu label="More actions" items={items()} triggerRef={triggerRef} />
        </div>
      );
    };
    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'refocus' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' }));
  });

  it('closes on Tab and advances from the trigger rather than dropping focus on the body', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <OverflowMenu label="More actions" items={items()} />
        <button type="button">after</button>
      </div>
    );

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Archive' }));

    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'after' }));
  });

  it('closes on Shift+Tab and steps back to the control before the trigger', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">before</button>
        <OverflowMenu label="More actions" items={items()} />
      </div>
    );

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.tab({ shift: true });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'before' }));
  });

  it('closes on an outside click', async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">outside</button>
        <OverflowMenu label="More actions" items={items()} />
      </div>
    );

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menu')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  // A page header can demote its navigation actions here (#5653) only if they
  // stay real anchors — a <button> would lose middle-click / open-in-new-tab.
  it('renders a `to` item as a link and closes the menu on activation', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <OverflowMenu
          label="More actions"
          items={[{ id: 'compare', label: 'Compare local models', to: '/models/performance' }]}
        />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    const item = screen.getByRole('menuitem', { name: 'Compare local models' });
    expect(item.tagName).toBe('A');
    expect(item).toHaveAttribute('href', '/models/performance');

    const trigger = screen.getByRole('button', { name: 'More actions' });
    await user.click(item);
    expect(screen.queryByRole('menu')).toBeNull();
    // The activated anchor unmounts with the menu, so focus has to be handed
    // back or a keyboard user is stranded on <body>.
    expect(document.activeElement).toBe(trigger);
  });

  it('supports Home, End and trigger ArrowUp', async () => {
    const user = userEvent.setup();
    render(<OverflowMenu label="More actions" items={items()} />);
    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Archive' }));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it.each([true, false])('Escape closes only the menu inside a Modal (closeOnEsc=%s)', async (closeOnEsc) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} closeOnEsc={closeOnEsc} ariaLabel="dlg">
        <OverflowMenu label="More actions" items={items()} />
      </Modal>
    );
    const trigger = screen.getByRole('button', { name: 'More actions' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(closeOnEsc ? 1 : 0);
  });

  it('groups items with labeled sections and separators while preserving arrow navigation', async () => {
    const user = userEvent.setup();
    const onI2i = vi.fn();
    const onCopy = vi.fn();
    const onDelete = vi.fn();
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { id: 'i2i', label: 'Send to i2i', group: 'Create', onSelect: onI2i },
          { id: 'copy-id', label: 'Copy ID', group: 'Reference', onSelect: onCopy },
          { id: 'delete', label: 'Delete', group: 'File', tone: 'danger', onSelect: onDelete },
        ]}
      />
    );

    const trigger = screen.getByRole('button', { name: 'More actions' });
    trigger.focus();
    await user.keyboard('{ArrowDown}');

    expect(screen.getByRole('group', { name: 'Create' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Reference' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'File' })).toBeInTheDocument();
    expect(screen.getAllByRole('separator')).toHaveLength(2);

    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Send to i2i' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Copy ID' }));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it('renders an href item as a download anchor and a checked item as menuitemcheckbox', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { id: 'download', label: 'Download', href: '/data/images/a.png', download: true },
          { id: 'source', label: 'Source', href: 'https://example.com/', external: true },
          { id: 'bad', label: 'Bad', checked: true, onSelect: onToggle },
        ]}
      />
    );

    await user.click(screen.getByRole('button', { name: 'More actions' }));
    const download = screen.getByRole('menuitem', { name: 'Download' });
    expect(download.tagName).toBe('A');
    expect(download).toHaveAttribute('href', '/data/images/a.png');
    expect(download).toHaveAttribute('download');
    expect(download).not.toHaveAttribute('target');
    const source = screen.getByRole('menuitem', { name: 'Source' });
    expect(source).toHaveAttribute('target', '_blank');
    expect(source).toHaveAttribute('rel', 'noopener noreferrer');

    const bad = screen.getByRole('menuitemcheckbox', { name: 'Bad' });
    expect(bad).toHaveAttribute('aria-checked', 'true');
    await user.click(bad);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
