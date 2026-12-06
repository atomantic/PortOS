import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';
import { NotificationBell, NotificationBellProvider } from './NotificationBell.jsx';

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
  useActionQueue: () => ({
    data: { items: [{ id: 'a1', required: true, title: 'Required action', source: 'cos' }], partial: false },
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

describe('NotificationBell', () => {
  it('renders the badge before opening and lazy-loads the dropdown panel on click', async () => {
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

    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Notifications' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText('Lazy notification')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).toBeNull();
  });
});
