// Provides the notification bell and unread state with position and provider children.

import { Suspense, createContext, useContext, useMemo, useRef, useState } from 'react';
import { Bell } from './icons';
import { useActionQueue } from '../hooks/useActionQueue';
import { getNotificationBellMeta } from '../lib/actionQueueMeta';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useEngagementReminderToast } from './useEngagementReminderToast';
import { useNotifications } from './useNotifications';

// Keep NotificationDropdown (panel portal, ActionQueuePreview, popover
// positioning, focus trap, and per-type notification icons) out of the
// cold-load bundle until the user opens the bell. `entryClosure.test.js`
// guards this boundary.
const LazyNotificationDropdown = lazyWithReload(() => import('./NotificationDropdown'));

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

export function NotificationBell({ position = 'above' }) {
  const { notifications, markAsRead, markAllAsRead, removeNotification } = useContext(NotificationContext);
  const actionQueue = useActionQueue();
  const [activated, setActivated] = useState(false);
  const triggerRef = useRef(null);
  const { count, actionCountLabel, showBadge, badgeText } = getNotificationBellMeta(actionQueue);

  const trigger = (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          triggerRef.current?.focus();
          setActivated(true);
        }}
        className="relative inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 lg:p-1.5 p-1.5 rounded-lg text-gray-500 hover:text-white transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent"
        title="Notifications"
        aria-label={`Notifications (${actionCountLabel})`}
        aria-expanded={false}
        aria-haspopup="dialog"
      >
        <span className="relative inline-flex">
          <Bell size={18} className={count > 0 ? 'text-yellow-400' : 'text-gray-500'} aria-hidden="true" />
          {showBadge && (
            <span className="absolute -top-1.5 -right-1.5 min-w-[15px] h-[15px] flex items-center justify-center text-[9px] leading-none font-bold rounded-full bg-port-warning text-port-on-warning px-0.5 whitespace-nowrap" aria-hidden="true">
              {badgeText}
            </span>
          )}
        </span>
      </button>
    </div>
  );

  if (!activated) return trigger;

  return (
    <Suspense fallback={trigger}>
      <LazyNotificationDropdown
        position={position}
        notifications={notifications}
        onMarkAsRead={markAsRead}
        onMarkAllAsRead={markAllAsRead}
        onRemove={removeNotification}
        initialOpen
      />
    </Suspense>
  );
}
