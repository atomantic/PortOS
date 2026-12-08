import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { NotificationBell, NotificationBellProvider } from './NotificationBell.jsx';

const mocks = vi.hoisted(() => ({
  actionQueue: {
    data: { items: [{ id: 'a1', required: true, title: 'Required action', source: 'cos' }], partial: false },
    loading: false,
    error: null,
    refetch: vi.fn(),
  },
}));

vi.mock('./useEngagementReminderToast', () => ({
  useEngagementReminderToast: vi.fn(),
}));
vi.mock('./useNotifications', () => ({
  useNotifications: () => ({
    notifications: [{
      id: 'n1',
      type: 'agent_warning',
      title: 'Lazy notification',
      description: 'Loaded on open',
      priority: 'medium',
      read: false,
      timestamp: '2026-01-01T00:00:00Z',
    }],
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    removeNotification: vi.fn(),
  }),
}));
vi.mock('../hooks/useActionQueue', () => ({
  useActionQueue: () => mocks.actionQueue,
}));

describe('NotificationBell', () => {
  beforeEach(() => {
    mocks.actionQueue = {
      data: { items: [{ id: 'a1', required: true, title: 'Required action', source: 'cos' }], partial: false },
      loading: false,
      error: null,
      refetch: vi.fn(),
    };
  });

  it('renders the badge inside the icon wrapper before opening and lazy-loads the dropdown panel on click', async () => {
    render(
      <MemoryRouter>
        <NotificationBellProvider>
          <NotificationBell position="below" />
        </NotificationBellProvider>
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: 'Notifications (1 required action)' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).toBeNull();

    const badge = trigger.querySelector('span > span');
    expect(badge).toHaveTextContent('1');
    expect(badge.parentElement.className).toContain('relative');
    expect(badge.parentElement.className).toContain('inline-flex');
    expect(badge.className).toContain('-top-1.5');
    expect(badge.className).toContain('-right-1.5');

    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText('Lazy notification')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).toBeNull();
  });

  it('caps the visual badge at 99+ while keeping the exact count in the accessible label', () => {
    mocks.actionQueue = {
      data: {
        items: Array.from({ length: 120 }, (_, i) => ({ id: `a${i}`, required: true, title: `Action ${i}`, source: 'cos' })),
        partial: false,
      },
      loading: false,
      error: null,
      refetch: vi.fn(),
    };

    render(
      <MemoryRouter>
        <NotificationBellProvider>
          <NotificationBell position="below" />
        </NotificationBellProvider>
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: 'Notifications (120 required actions)' });
    const badge = trigger.querySelector('span > span');
    expect(badge).toHaveTextContent('99+');
  });
});
