import { createContext, useContext, useMemo } from 'react';
import { useEngagementReminderToast } from './useEngagementReminderToast';
import { useNotifications } from './useNotifications';
import NotificationDropdown from './NotificationDropdown';

const NotificationContext = createContext(null);

// Desktop and mobile use the same feed. Updating it only renders the bells.
export function NotificationBellProvider({ children }) {
  useEngagementReminderToast();
  const { notifications, markAsRead, markAllAsRead, removeNotification } = useNotifications();
  const value = useMemo(() => ({
    notifications, markAsRead, markAllAsRead, removeNotification,
  }), [notifications, markAsRead, markAllAsRead, removeNotification]);
  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
}

export function NotificationBell({ position }) {
  const { notifications, markAsRead, markAllAsRead, removeNotification } = useContext(NotificationContext);
  return (
    <NotificationDropdown
      position={position}
      notifications={notifications}
      onMarkAsRead={markAsRead}
      onMarkAllAsRead={markAllAsRead}
      onRemove={removeNotification}
    />
  );
}
