import { useState } from 'react';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from '../lib/router/index.js';
import NotificationDropdown from './NotificationDropdown';
import { useEscLayer } from './ui/Modal';
vi.mock('../hooks/useActionQueue', () => ({
  useActionQueue: () => ({ data: { items: [], partial: false }, loading: false, error: null, refetch: vi.fn() }),
}));

const makeNotifications = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `n${i}`,
    type: 'agent_warning',
    title: `Notification ${i}`,
    description: `Description ${i}`,
    priority: 'medium',
    read: false,
    timestamp: new Date('2026-01-01T00:00:00Z').toISOString()
  }));

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="location-probe">{location.pathname}{location.search}</span>;
}

const renderDropdown = ({ notifications = makeNotifications(3), observeLocation = false, initialEntries = ['/'], ...overrides } = {}) => {
  const handlers = {
    onMarkAsRead: vi.fn(),
    onMarkAllAsRead: vi.fn(),
    onRemove: vi.fn(),
    ...overrides
  };
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <NotificationDropdown
        notifications={notifications}
        {...handlers}
      />
      {observeLocation && <LocationProbe />}
    </MemoryRouter>
  );
  return handlers;
};

const openPanel = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
  return screen.getByRole("dialog", { name: "Notifications" });
};

const queryPanel = () => screen.queryByRole("dialog", { name: "Notifications" });

describe('NotificationDropdown', () => {
  describe('links', () => {
    it('opens absolute HTTP(S) links externally instead of routing them as app paths', () => {
      const link = 'https://github.com/example-org/example-repo/pull/9';
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      const notifications = [{ ...makeNotifications(1)[0], link }];

      renderDropdown({ notifications });
      openPanel();
      fireEvent.click(screen.getByText('Notification 0'));

      expect(open).toHaveBeenCalledWith(link, '_blank', 'noopener,noreferrer');
      expect(queryPanel()).toBeNull();
      open.mockRestore();
    });

    it('keeps internal links in the app router', () => {
      const notifications = [{ ...makeNotifications(1)[0], link: '/cos/tasks' }];

      renderDropdown({ notifications, observeLocation: true });
      openPanel();
      fireEvent.click(screen.getByText('Notification 0'));

      expect(screen.getByTestId('location-probe')).toHaveTextContent('/cos/tasks');
      expect(queryPanel()).toBeNull();
    });

    it('appends the current route as returnTo when clicking a POST reminder notification', () => {
      const notifications = [{
        ...makeNotifications(1)[0],
        type: 'daily_post_reminder',
        title: "Today's POST is still open",
        link: '/post/launcher?start=one&from=reminder',
      }];

      renderDropdown({ notifications, observeLocation: true, initialEntries: ['/cos/tasks?tab=active'] });
      openPanel();
      fireEvent.click(screen.getByText("Today's POST is still open"));

      expect(screen.getByTestId('location-probe'))
        .toHaveTextContent('/post/launcher?start=one&from=reminder&returnTo=%2Fcos%2Ftasks%3Ftab%3Dactive');
      expect(queryPanel()).toBeNull();
    });
  });

  describe('placement', () => {
    // The bell sits mid-screen in the sidebar footer. An absolutely-positioned
    // panel ran off the right edge of a phone; placement now comes from the
    // shared viewport-clamping hook, which owns the measure/flip/clamp plumbing.
    it('portals a height-constrained panel out of the trigger subtree', () => {
      renderDropdown();
      const trigger = screen.getByRole('button', { name: /^Notifications/ });
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(160, 300, 44, 44));
      const panel = openPanel();

      expect(panel.parentElement).toBe(document.body);
      expect(panel.className).toContain('fixed');
      expect(panel.style.left).not.toBe('');
      expect(panel.style.top).not.toBe('');
      expect(panel.style.width).not.toBe('');
      expect(panel.style.maxHeight).toBe('284px');
    });

    it('carries no trigger-anchored positioning classes that would fight the hook', () => {
      renderDropdown();
      const classes = openPanel().className.split(/\s+/);

      // Placement is inline style from the hook. Any leftover `absolute` or inset
      // utility would silently override it at whatever breakpoint it applies to.
      const anchored = classes.filter((c) => /^(sm:|md:|lg:)?(absolute|inset|left|right|top|bottom)(-|$)/.test(c));
      expect(anchored).toEqual([]);
    });

    it('supports position="below" for topbar placements', () => {
      renderDropdown({ position: 'below' });
      const panel = openPanel();

      expect(panel.parentElement).toBe(document.body);
      expect(panel.className).toContain('fixed');
      expect(panel.style.left).not.toBe('');
      expect(panel.style.top).not.toBe('');
      expect(panel.style.width).not.toBe('');
    });
  });

  describe('accessibility semantics', () => {
    it('uses a labeled list with separate controls for each notification action', () => {
      renderDropdown();
      openPanel();

      expect(screen.getByRole('list', { name: 'Notifications list' })).toBeTruthy();
      expect(screen.queryByRole('menuitem')).toBeNull();
      expect(screen.getByRole('button', { name: /^Unread: Notification 0/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Mark notification as read: Notification 0' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Remove notification: Notification 0' })).toBeTruthy();
    });


    it('exposes dialog semantics, a heading label, and trigger wiring', () => {
      renderDropdown();
      const trigger = screen.getByRole('button', { name: /^Notifications/ });
      expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
      const panel = openPanel();
      expect(panel.getAttribute('aria-modal')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
      const levels = screen.getAllByRole('heading').map((h) => [h.tagName, h.textContent]);
      expect(levels).toContainEqual(['H2', 'Notifications']);
      expect(levels).toContainEqual(['H2', 'New notifications']);
    });

    it('announces unread state, description, time and non-color priority', ({ onTestFinished }) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00Z'));
      onTestFinished(() => clock.mockRestore());
      renderDropdown({ notifications: [{ ...makeNotifications(1)[0], priority: 'critical' }] });
      openPanel();
      const btn = screen.getByRole('button', { name: /^Unread: Notification 0/ });
      expect(btn.textContent).toContain('Critical');
      expect(btn).toHaveAccessibleName('Unread: Notification 0 Critical Description 0 11mo ago');
      expect(btn.textContent).toContain('Description 0');
      expect(btn.getAttribute('aria-label')).toBeNull();
    });

    it('lets an overlay above close first on Escape', () => {
      const onOverlayEsc = vi.fn();
      function Overlay() {
        useEscLayer(true, onOverlayEsc);
        return null;
      }
      renderDropdown();
      openPanel();
      render(<Overlay />);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onOverlayEsc).toHaveBeenCalledTimes(1);
      expect(queryPanel()).not.toBeNull();
    });

    it('keeps interactive controls as siblings rather than nesting buttons', () => {
      renderDropdown();
      openPanel();

      expect(document.querySelector('button button')).toBeNull();
    });
  });

  it('enters the visible panel and cycles keyboard focus within its actions', async () => {
    const user = userEvent.setup();
    renderDropdown();
    const bell = screen.getByRole('button', { name: /^Notifications/ });
    bell.focus();
    await user.keyboard('{Enter}');
    const first = screen.getByRole('button', { name: 'Mark all notifications as read' });
    const last = screen.getByRole('button', { name: 'Mark notification as read: Notification 2' });
    expect(first).toHaveFocus();

    await user.tab({ shift: true });
    expect(last).toHaveFocus();
    await user.tab();
    expect(first).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Close notifications' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(queryPanel()).toBeNull();
    expect(bell).toHaveFocus();
  });

  it('keeps an empty panel keyboard accessible on repeated opens', async () => {
    const user = userEvent.setup();
    renderDropdown({ notifications: [] });
    for (let i = 0; i < 2; i += 1) {
      openPanel();
      const close = screen.getByRole('button', { name: 'Close notifications' });
      expect(close).toHaveFocus();
      await user.tab();
      expect(screen.getByRole('link', { name: 'Open Actions' })).toHaveFocus();
      await user.tab({ shift: true });
      expect(close).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(queryPanel()).toBeNull();
      expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
    }
  });

  it('retains desktop panel focus when updates remove the focused action', async () => {
    const user = userEvent.setup();
    function LiveDropdown() {
      const [notifications, setNotifications] = useState(makeNotifications(2));
      return (
        <NotificationDropdown
          notifications={notifications}
          onMarkAllAsRead={() => setNotifications(items => items.map(n => ({ ...n, read: true })))}
          onRemove={id => setNotifications(items => items.filter(n => n.id !== id))}
        />
      );
    }
    render(<MemoryRouter>
      {/* Apply the desktop hiding rule: happy-dom does not load Tailwind's CSS. */}
      <style>{'.sm\\:hidden { display: none; }'}</style>
      <LiveDropdown />
    </MemoryRouter>);
    openPanel();
    const close = screen.getByRole('button', { name: 'Close notifications' });
    expect(getComputedStyle(close).display).not.toBe('none');

    await user.click(screen.getByRole('button', { name: 'Remove notification: Notification 0' }));
    expect(close).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Mark all notifications as read' }));
    expect(close).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Open Actions' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
  });

  describe('dismissal', () => {
    it('closes on Escape', () => {
      renderDropdown();
      openPanel();

      fireEvent.keyDown(document, { key: 'Escape' });

      expect(queryPanel()).toBeNull();
      expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
    });

    it('closes on an outside click but not on a click inside the portaled panel', () => {
      renderDropdown();
      const panel = openPanel();

      // Regression guard: the panel is not a DOM descendant of the trigger, so a
      // trigger-only containment check would read this as an outside click.
      fireEvent.mouseDown(panel);
      expect(queryPanel()).not.toBeNull();

      fireEvent.mouseDown(document.body);
      expect(queryPanel()).toBeNull();
    });

    it('offers a close control and restores focus to the bell', () => {
      renderDropdown();
      openPanel();

      const close = screen.getByRole('button', { name: 'Close notifications' });

      fireEvent.click(close);
      expect(queryPanel()).toBeNull();
      expect(screen.getByRole('button', { name: /^Notifications/ })).toHaveFocus();
    });
  });

  describe('touch targets', () => {
    // These are the controls the panel exists to reach. Sized to their bare icon
    // they are ~28px, well under the 44px minimum, and were the specific things
    // the off-screen panel put out of reach.
    it.each([
      ['Mark all notifications as read'],
      ['Close notifications']
    ])('gives the %s control a 44px tap target on touch', (label) => {
      renderDropdown();
      openPanel();

      const button = screen.getByRole('button', { name: label });
      expect(button.className).toContain('min-w-[44px]');
      expect(button.className).toContain('min-h-[44px]');
    });

    it('gives each dismiss button a real tap target that is visible without hover', () => {
      renderDropdown();
      openPanel();

      const remove = screen.getByRole('button', { name: 'Remove notification: Notification 0' });
      expect(remove.className).toContain('min-w-[44px]');
      expect(remove.className).toContain('min-h-[44px]');
      expect(remove.className).toContain('shrink-0');
      // Compact sizing and reveal require both hover and a fine primary pointer.
      expect(remove.className).toContain('notification-action');
      expect(remove.className).toContain('group-focus-within:opacity-100');
      expect(remove.className).not.toMatch(/(^|\s)sm:opacity-/);

      const markRead = screen.getByRole('button', { name: 'Mark notification as read: Notification 0' });
      expect(markRead.className).toContain('min-h-[44px]');
      expect(markRead.className).toContain('notification-mark-read');

      const styles = readFileSync('src/index.css', 'utf8');
      expect(styles).toMatch(/@media \(hover: hover\) and \(pointer: fine\) and \(min-width: 640px\)/);
      expect(styles).toContain('.group:hover .notification-action');
      expect(styles).toContain('.group:focus-within .notification-action');
    });

    it('gives the bell trigger a 44px touch target on mobile and compact size on desktop', () => {
      renderDropdown();
      const trigger = screen.getByRole('button', { name: /^Notifications/ });
      expect(trigger.className).toContain('min-w-[44px]');
      expect(trigger.className).toContain('min-h-[44px]');
      expect(trigger.className).toContain('lg:min-w-0');
      expect(trigger.className).toContain('lg:min-h-0');
    });
  });

  describe('overflow beyond the collapsed limit', () => {
    it('reveals older notifications by keyboard and returns focus to Close', async () => {
      const user = userEvent.setup();
      renderDropdown({ notifications: makeNotifications(24) });
      const bell = screen.getByRole('button', { name: /^Notifications/ });
      bell.focus();
      await user.keyboard('{Enter}');

      expect(screen.getByText('Notification 9')).toBeTruthy();
      expect(screen.queryByText('Notification 10')).toBeNull();

      await user.tab({ shift: true });
      expect(screen.getByRole('button', { name: 'Show 14 more notifications' })).toHaveFocus();
      await user.keyboard('{Enter}');

      expect(screen.getByText('Notification 23')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Show \d+ more/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Close notifications' })).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(queryPanel()).toBeNull();
      expect(bell).toHaveFocus();
    });

    it('singularizes the overflow control for a single hidden notification', () => {
      renderDropdown({ notifications: makeNotifications(11) });
      openPanel();

      expect(screen.getByRole('button', { name: 'Show 1 more notification' })).toBeTruthy();
    });

    it('collapses back to the first page once the panel is dismissed', () => {
      renderDropdown({ notifications: makeNotifications(24) });
      openPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show 14 more notifications' }));

      fireEvent.click(screen.getByRole('button', { name: 'Close notifications' }));
      openPanel();

      expect(screen.queryByText('Notification 10')).toBeNull();
      expect(screen.getByRole('button', { name: 'Show 14 more notifications' })).toBeTruthy();
    });

    it('shows no overflow control when everything already fits', () => {
      renderDropdown({ notifications: makeNotifications(10) });
      openPanel();

      expect(screen.queryByRole('button', { name: /Show \d+ more/ })).toBeNull();
    });
  });

  it('dismisses a single notification without triggering its click-through', () => {
    const { onRemove, onMarkAsRead } = renderDropdown();
    openPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Remove notification: Notification 0' }));

    expect(onRemove).toHaveBeenCalledWith('n0');
    expect(onMarkAsRead).not.toHaveBeenCalled();
  });

  it('hides read history without deleting it and shows a short empty state', () => {
    const { onRemove } = renderDropdown({ notifications: makeNotifications(12).map(item => ({ ...item, read: true })) });
    openPanel();

    expect(screen.getByText('No action items')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Notifications list' })).not.toBeInTheDocument();
    expect(screen.queryByText(/more notifications|Notification history/)).not.toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
  });
});
