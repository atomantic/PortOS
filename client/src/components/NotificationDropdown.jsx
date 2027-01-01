// Shows notification history with notifications, read and remove callbacks, and initialOpen.

import { useState, useRef, useEffect, useLayoutEffect, useId } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from '../lib/router/index.js';
import { Bell, X, CheckCheck, Trash2, ListTodo, AlertTriangle, Code, HelpCircle, BellRing, Film, Sparkles, AlarmClock, CalendarClock, Inbox, Monitor, Target, Share2, GitPullRequest } from './icons';
import { timeAgo } from '../lib/formatters';
import { useActionQueue } from '../hooks/useActionQueue';
import ActionQueuePreview from './ActionQueuePreview';
import { getNotificationBellMeta } from '../lib/actionQueueMeta';
import { isHttpUrl } from '../lib/urlNormalize';
import { appendPostReturnPath } from '../lib/returnPath.js';
import { useEscLayer } from '../hooks/useEscLayer.js';
import useFocusTrap from '../hooks/useFocusTrap.js';
import useClickOutside from '../hooks/useClickOutside.js';
import usePopoverPosition, { VIEWPORT_PADDING } from '../hooks/usePopoverPosition.js';

const NOTIFICATION_TYPE_CONFIG = {
  task_approval: {
    icon: ListTodo,
    color: 'text-yellow-400',
    bgColor: 'bg-yellow-500/20'
  },
  permission_request: {
    icon: HelpCircle,
    color: 'text-port-warning',
    bgColor: 'bg-port-warning/20'
  },
  browser_help_request: {
    icon: Monitor,
    color: 'text-port-warning',
    bgColor: 'bg-port-warning/20'
  },
  code_review: {
    icon: Code,
    color: 'text-blue-400',
    bgColor: 'bg-blue-500/20'
  },
  health_issue: {
    icon: AlertTriangle,
    color: 'text-red-400',
    bgColor: 'bg-red-500/20'
  },
  plan_question: {
    icon: HelpCircle,
    color: 'text-emerald-400',
    bgColor: 'bg-emerald-500/20'
  },
  agent_warning: {
    icon: AlertTriangle,
    color: 'text-yellow-400',
    bgColor: 'bg-yellow-500/20'
  },
  daily_post_reminder: {
    icon: BellRing,
    color: 'text-cyan-400',
    bgColor: 'bg-cyan-500/20'
  },
  creative_commission: {
    icon: Sparkles,
    color: 'text-port-accent',
    bgColor: 'bg-port-accent/20'
  },
  music_video_attention: {
    icon: Film,
    color: 'text-orange-400',
    bgColor: 'bg-orange-500/20'
  },
  action_due: {
    icon: AlarmClock,
    color: 'text-port-accent',
    bgColor: 'bg-port-accent/20'
  },
  scheduled_send: {
    icon: CalendarClock,
    color: 'text-port-warning',
    bgColor: 'bg-port-warning/20'
  },
  capture_review: {
    icon: Inbox,
    color: 'text-port-accent',
    bgColor: 'bg-port-accent/20'
  },
  goal_check_in: {
    icon: Target,
    color: 'text-port-accent',
    bgColor: 'bg-port-accent/20'
  },
  share_blocked: {
    icon: Share2,
    color: 'text-orange-400',
    bgColor: 'bg-orange-500/20'
  },
  github_audit: {
    icon: GitPullRequest,
    color: 'text-gray-300',
    bgColor: 'bg-gray-500/20'
  },
  media_delete_failed: {
    icon: Trash2,
    color: 'text-red-400',
    bgColor: 'bg-red-500/20'
  }
};

const COLLAPSED_LIMIT = 10;
const PANEL_WIDTH = 320;

const PRIORITY_COLORS = {
  low: 'border-gray-500/30',
  medium: 'border-yellow-500/30',
  high: 'border-orange-500/50',
  critical: 'border-red-500/50'
};

const PRIORITY_LABELS = {
  high: { text: "High priority", cls: "bg-orange-500/20 text-orange-300" },
  critical: { text: "Critical", cls: "bg-red-500/20 text-red-300" }
};

export default function NotificationDropdown({
  notifications,
  onMarkAsRead,
  onMarkAllAsRead,
  onRemove,
  position = 'above', // 'above' prefers opening upward, 'below' downward
  initialOpen = false,
}) {
  const actionQueue = useActionQueue();
  const { count, actionCountLabel, showBadge, badgeText } = getNotificationBellMeta(actionQueue);
  const unread = notifications.filter(notification => !notification.read);
  const [isOpen, setIsOpen] = useState(initialOpen);
  const [showAll, setShowAll] = useState(false);
  const containerRef = useRef(null);
  const closeRef = useRef(null);
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const titleId = useId();
  const panelId = useId();

  // Cap the portaled panel to the space next to either bell so the history
  // can scroll without moving the header or expansion control.
  const { triggerRef, popoverRef, style: panelStyle } = usePopoverPosition({
    open: isOpen,
    width: PANEL_WIDTH,
    minWidth: 260,
    position,
    constrainHeight: true,
    contentDeps: [showAll, unread.length, actionQueue.data, actionQueue.error]
  });

  // When lazy-mounted already open from NotificationBell, place focus on the
  // trigger button before useFocusTrap activates so Esc/close returns focus here.
  useLayoutEffect(() => {
    if (initialOpen) triggerRef.current?.focus();
  }, [initialOpen, triggerRef]);

  // Wait until positioning makes the portal visible before moving focus into it.
  useFocusTrap(isOpen && !!panelStyle, popoverRef);

  // Read/remove and expansion can unmount the focused action. Keep the
  // next Tab inside the panel by moving to its persistent dismiss control.
  useEffect(() => {
    if (isOpen && panelStyle && document.activeElement === document.body) {
      closeRef.current?.focus();
    }
  }, [isOpen, panelStyle, notifications, showAll, actionQueue.data]);

  // Both refs: the panel lives outside the trigger's subtree once portaled, so a
  // trigger-only containment check would read clicks on the panel as outside.
  useClickOutside([containerRef, popoverRef], isOpen, () => setIsOpen(false));

  // On the shared Esc stack so it dismisses before the mobile nav drawer holding it.
  useEscLayer(isOpen, () => setIsOpen(false));

  // Collapse back to the first page each time the panel is dismissed
  useEffect(() => {
    if (!isOpen) setShowAll(false);
  }, [isOpen]);

  const handleNotificationClick = (notification) => {
    onMarkAsRead(notification.id);
    if (notification.link) {
      if (isHttpUrl(notification.link)) {
        window.open(notification.link, '_blank', 'noopener,noreferrer');
      } else {
        navigate(appendPostReturnPath(notification.link, `${pathname}${search}`));
      }
      setIsOpen(false);
    }
  };

  const visible = showAll ? unread : unread.slice(0, COLLAPSED_LIMIT);
  const hiddenCount = unread.length - visible.length;

  return (
    <div className="relative" ref={containerRef}>
      {/* Bell button with badge */}
      <button
        ref={triggerRef}
        onClick={() => {
          // Pointer activation does not focus buttons in every browser.
          triggerRef.current?.focus();
          setIsOpen(!isOpen);
        }}
        className="relative inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 lg:p-1.5 p-1.5 rounded-lg text-gray-500 hover:text-white transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent"
        title="Notifications"
        aria-label={`Notifications (${actionCountLabel})`}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-controls={isOpen ? panelId : undefined}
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

      {isOpen && createPortal(
        <div
          ref={popoverRef}
          id={panelId}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="fixed flex flex-col bg-port-card port-opaque-surface border border-port-border rounded-lg shadow-xl z-[100] overflow-hidden"
          style={{
            left: panelStyle?.left ?? `${VIEWPORT_PADDING}px`,
            top: panelStyle?.top ?? `${VIEWPORT_PADDING}px`,
            width: panelStyle?.width ?? `${PANEL_WIDTH}px`,
            maxHeight: panelStyle?.maxHeight,
            visibility: panelStyle ? 'visible' : 'hidden'
          }}
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between px-4 py-3 border-b border-port-border">
            <h2 id={titleId} className="font-medium text-white">Notifications</h2>
            <div className="flex items-center gap-2">
              {unread.length > 0 && (
                <button
                  type="button"
                  onClick={onMarkAllAsRead}
                  className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded hover:bg-port-border transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent pointer-fine:sm:min-w-0 pointer-fine:sm:min-h-0 sm:p-1.5"
                  title="Mark all as read"
                  aria-label="Mark all notifications as read"
                >
                  <CheckCheck className="w-4 h-4 text-gray-400" aria-hidden="true" />
                </button>
              )}
              {/* Keep a dismiss target available even when the notification list is empty. */}
              <button
                type="button"
                ref={closeRef}
                onClick={() => setIsOpen(false)}
                className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded hover:bg-port-border transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent pointer-fine:sm:min-w-0 pointer-fine:sm:min-h-0 sm:p-1.5"
                title="Close"
                aria-label="Close notifications"
              >
                <X className="w-4 h-4 text-gray-400" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Notification list */}
          <div className="min-h-0 overflow-y-auto">
            <ActionQueuePreview compact queue={actionQueue} surface="review" onSelect={() => setIsOpen(false)} />
            {visible.length > 0 && (
              <>
                <h2 className="border-t border-port-border px-4 py-2 text-sm text-port-text-muted">New notifications</h2>
                <ul aria-label="Notifications list">
                  {visible.map(notification => {
                    const config = NOTIFICATION_TYPE_CONFIG[notification.type] || NOTIFICATION_TYPE_CONFIG.task_approval;
                    const Icon = config.icon;

                    return (
                      <li
                        key={notification.id}
                        className={`
                        group flex items-start gap-2 px-4 py-3 border-b border-port-border last:border-b-0
                        hover:bg-port-border/50 transition-colors
                        bg-port-border/30
                        border-l-2 ${PRIORITY_COLORS[notification.priority] || PRIORITY_COLORS.medium}
                      `}
                      >
                        <button
                          type="button"
                          onClick={() => handleNotificationClick(notification)}
                          className="flex min-w-0 flex-1 items-start gap-3 rounded text-left focus:outline-hidden focus:ring-2 focus:ring-port-accent"
                        >
                          <span className={`p-1.5 rounded ${config.bgColor}`} aria-hidden="true">
                            <Icon className={`w-4 h-4 ${config.color}`} />
                          </span>
                          <span className="flex-1 min-w-0">
                            <span className="block text-sm font-medium break-words text-white">
                              <span className="sr-only">Unread: </span>
                              {notification.title}
                              {PRIORITY_LABELS[notification.priority] && ' '}
                              {PRIORITY_LABELS[notification.priority] && (
                                <span className={`ml-2 align-middle rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${PRIORITY_LABELS[notification.priority].cls}`}>
                                  {PRIORITY_LABELS[notification.priority].text}
                                </span>
                              )}
                            </span>
                            {notification.description && (
                              <span className="block text-xs text-gray-500 mt-0.5 line-clamp-2">
                                {notification.description}
                              </span>
                            )}
                            <span className="block text-[10px] text-gray-600 mt-1">
                              {timeAgo(notification.timestamp)}
                            </span>
                          </span>
                        </button>
                        <span className="flex shrink-0 flex-col items-end gap-1">
                          <button
                            type="button"
                            onClick={() => onRemove(notification.id)}
                            className="inline-flex shrink-0 items-center justify-center min-w-[44px] min-h-[44px] -my-2 rounded hover:bg-port-border transition-colors group-focus-within:opacity-100 focus:outline-hidden focus:ring-2 focus:ring-port-accent notification-action"
                            aria-label={`Remove notification: ${notification.title}`}
                          >
                            <X className="w-4 h-4 text-gray-500 sm:w-3 sm:h-3" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onMarkAsRead(notification.id)}
                            className="min-h-[44px] text-[10px] text-port-accent hover:underline -my-2 notification-mark-read"
                            aria-label={`Mark notification as read: ${notification.title}`}
                          >
                            Mark read
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>

          {hiddenCount > 0 && (
            <div className="shrink-0 border-t border-port-border text-center">
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="w-full px-4 py-3 text-xs text-port-accent hover:bg-port-border/50 transition-colors focus:outline-hidden focus:ring-2 focus:ring-port-accent sm:py-2"
              >
                Show {hiddenCount} more notification{hiddenCount === 1 ? '' : 's'}
              </button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
