/**
 * Notifications Service
 *
 * Manages user task notifications for items requiring attention:
 * - CoS task approvals
 * - Code reviews
 * - Health issues
 */

import { join } from 'node:path';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { notificationEvents } from './socket/notificationEvents.js';
import { ensureDir, PATHS, readJSONFile, atomicWrite } from '../lib/fileUtils.js';
import { createMutex } from '../lib/asyncMutex.js';

const withLock = createMutex();

const DATA_DIR = PATHS.data;
const NOTIFICATIONS_FILE = join(DATA_DIR, 'notifications.json');

// Re-exported for backwards compatibility; leaf emitter lives in notificationEvents.js.
export { notificationEvents };

// In-memory cache
let notificationsCache = null;
let cacheGeneration = 0;

import { NOTIFICATION_TYPES } from '../lib/notificationTypes.js';
export { NOTIFICATION_TYPES };

// Priority levels
export const PRIORITY_LEVELS = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical'
};

const loadActionAdapter = () => import('./reviewActionAdapters.js');

/**
 * Ensure data directory exists
 */
async function ensureDirectory() {
  await ensureDir(DATA_DIR, { mode: 0o700 });
}

/**
 * Load notifications from file
 */
async function loadNotifications() {
  if (notificationsCache) return notificationsCache;

  const generation = cacheGeneration;
  await ensureDirectory();

  // STRICT (#4115): this feeds `getUnreadCount()`, the bell badge served by
  // GET /api/notifications/count — a fake 0 there is a lie, not a default. It is
  // also the base of every read-modify-write (`saveNotifications`), so a
  // swallowed unreadable read would let the next markAsRead truncate the file.
  // `ensureDirectory()` above can already reject, so callers tolerate a throw.
  const data = await readJSONFile(NOTIFICATIONS_FILE, { version: 1, notifications: [] }, { strict: true });
  if (generation !== cacheGeneration) return loadNotifications();
  notificationsCache = data;
  return data;
}

/**
 * Save notifications to file
 */
async function saveNotifications(data) {
  await ensureDirectory();
  await atomicWrite(NOTIFICATIONS_FILE, data, { mode: 0o600, dirMode: 0o700 });
  cacheGeneration += 1;
  notificationsCache = data;
}

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseFixedDigits(str, start, length) {
  let value = 0;
  for (let i = start; i < start + length; i++) {
    const digit = str.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return -1;
    value = value * 10 + digit;
  }
  return value;
}

function isCanonicalUtcIso(timestamp) {
  if (
    typeof timestamp !== 'string'
    || timestamp.length !== 24
    || timestamp.charCodeAt(4) !== 45
    || timestamp.charCodeAt(7) !== 45
    || timestamp.charCodeAt(10) !== 84
    || timestamp.charCodeAt(13) !== 58
    || timestamp.charCodeAt(16) !== 58
    || timestamp.charCodeAt(19) !== 46
    || timestamp.charCodeAt(23) !== 90
  ) {
    return false;
  }

  const year = parseFixedDigits(timestamp, 0, 4);
  const month = parseFixedDigits(timestamp, 5, 2);
  const day = parseFixedDigits(timestamp, 8, 2);
  const hour = parseFixedDigits(timestamp, 11, 2);
  const minute = parseFixedDigits(timestamp, 14, 2);
  const second = parseFixedDigits(timestamp, 17, 2);
  const ms = parseFixedDigits(timestamp, 20, 3);

  if (
    year < 0
    || month < 1 || month > 12
    || day < 1
    || hour < 0 || hour > 23
    || minute < 0 || minute > 59
    || second < 0 || second > 59
    || ms < 0
  ) {
    return false;
  }

  const maxDay = month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
    ? 29
    : DAYS_IN_MONTH[month];

  return day <= maxDay;
}

function compareCanonicalTimestampsDesc(a, b) {
  if (b.timestamp > a.timestamp) return 1;
  if (b.timestamp < a.timestamp) return -1;
  return 0;
}

function compareDecoratedTimestampsDesc(a, b) {
  const diff = b.ts - a.ts;
  return Number.isNaN(diff) ? 0 : diff;
}

function collectNotifications(records, options = {}, includeUnreadCount = false) {
  const { includeHidden, type, unreadOnly, limit } = options;
  const matched = [];
  let unreadCount = 0;
  let allCanonicalIso = true;

  for (const record of records) {
    const isHidden = record.historyHidden === true;

    if (includeUnreadCount && !isHidden && !record.read) {
      unreadCount++;
    }

    if (!includeHidden && isHidden) continue;
    if (type && record.type !== type) continue;
    if (unreadOnly && record.read) continue;

    if (allCanonicalIso && !isCanonicalUtcIso(record.timestamp)) {
      allCanonicalIso = false;
    }
    matched.push(record);
  }

  // Sort by timestamp descending (newest first)
  let notifications;
  if (allCanonicalIso) {
    matched.sort(compareCanonicalTimestampsDesc);
    const limited = limit ? matched.slice(0, limit) : matched;
    notifications = limited.map(notificationView);
  } else {
    const decorated = matched.map(record => ({
      record,
      ts: new Date(record.timestamp).getTime()
    }));
    decorated.sort(compareDecoratedTimestampsDesc);
    const limited = limit ? decorated.slice(0, limit) : decorated;
    notifications = limited.map(entry => notificationView(entry.record));
  }

  return includeUnreadCount ? { notifications, count: unreadCount } : notifications;
}

/**
 * Get all notifications
 */
function selectNotifications(records, options) {
  return collectNotifications(records, options, false);
}

const notificationView = (record) => {
  if (record.type !== NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL) return record;
  const { prompt: _privateProposalPrompt, ...metadata } = record.metadata || {};
  return { ...record, metadata };
};

export async function getPendingRenderProposalRecord(id) {
  const { notifications } = await loadNotifications();
  return notifications.find(item => item.type === NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL
    && item.metadata?.proposalId === id && item.actionCompleted !== true);
}

export async function getNotifications(options = {}) {
  const data = await loadNotifications();
  return selectNotifications(data.notifications, options);
}

function countUnread(records) {
  let count = 0;
  for (const record of records) {
    if (!record.read && record.historyHidden !== true) count++;
  }
  return count;
}

export async function getNotificationSnapshot(options = {}) {
  const { notifications } = await loadNotifications();
  return collectNotifications(notifications, options, true);
}

/**
 * Get unread notification count
 */
export async function getUnreadCount() {
  const data = await loadNotifications();
  return countUnread(data.notifications);
}

/**
 * Get notification counts by type
 */
export async function getCountsByType() {
  const data = await loadNotifications();
  const counts = {
    total: 0,
    unread: 0,
    byType: {}
  };

  for (const n of data.notifications) {
    if (n.historyHidden === true) continue;
    counts.total++;
    if (!n.read) counts.unread++;
    counts.byType[n.type] = (counts.byType[n.type] || 0) + 1;
  }

  return counts;
}

/**
 * Add a new notification
 */
export async function addNotification(notification) {
  return writeNotification(notification);
}

/** Replace a standing alert within its notification type in one store write. */
export async function replaceByMetadata(field, value, notification, matchesLegacy = () => false) {
  return writeNotification(notification, n => n.type === notification.type
    && (n.metadata?.[field] === value || matchesLegacy(n)));
}

/** Record one result per stable source identity without reopening a completed alert. */
export function addNotificationOnce(field, value, notification) {
  if (!value) throw new Error('A notification identity is required');
  return writeNotification(notification, undefined, n => n.type === notification.type && n.metadata?.[field] === value);
}

async function writeNotification(notification, replaces = () => false, matchesExisting = () => false) {
  return withLock(async () => {
    const { adaptNotification } = await loadActionAdapter();
    const data = await loadNotifications();

    const existing = data.notifications.find(matchesExisting);
    if (existing) return notificationView(existing);

    const newNotification = {
      id: uuidv4(),
      type: notification.type,
      title: notification.title,
      // Some legacy producers call this field `message`. Preserve it at the
      // store boundary so the action adapter can retain the user's remedy.
      description: notification.description || notification.message || '',
      priority: notification.priority || PRIORITY_LEVELS.MEDIUM,
      timestamp: new Date().toISOString(),
      link: notification.link || null,
      read: false,
      metadata: notification.metadata || {}
    };
    const action = adaptNotification(newNotification);
    if (action) newNotification.metadata = { ...newNotification.metadata, actionId: action.id };

    // Retry and deduplication callers should see new events only after the durable write.
    const removed = data.notifications.filter(replaces);
    const removedIds = new Set(removed.map(n => n.id));
    let records = [...data.notifications.filter(n => !removedIds.has(n.id)), newNotification];
    // Bound event history without dropping an unresolved source obligation.
    if (records.length > 500) {
      const recentIds = new Set(records.filter(n => !n.historyHidden).slice(-500).map(n => n.id));
      records = records.flatMap(n => {
        if (recentIds.has(n.id)) return [n];
        return adaptNotification(n) ? [{ ...n, historyHidden: true }] : [];
      });
    }

    await saveNotifications({ ...data, notifications: records });

    console.log(`🔔 Notification added: ${newNotification.type} (${newNotification.id})`);
    for (const id of removedIds) notificationEvents.emit('removed', { id });
    notificationEvents.emit('added', notificationView(newNotification));
    notificationEvents.emit('count-changed', await getUnreadCount());

    return notificationView(newNotification);
  });
}

/**
 * Remove a notification by ID
 */
export async function removeNotification(id) {
  return withLock(async () => {
    const { adaptNotification } = await loadActionAdapter();
    const data = await loadNotifications();
    const index = data.notifications.findIndex(n => n.id === id);

    if (index === -1) {
      return { success: false, error: 'Notification not found' };
    }

    const removed = data.notifications[index];
    if (adaptNotification(removed)) removed.historyHidden = true;
    else data.notifications.splice(index, 1);
    await saveNotifications(data);

    console.log(`🔔 Notification removed: ${id}`);
    notificationEvents.emit('removed', { id });
    notificationEvents.emit('count-changed', await getUnreadCount());

    return { success: true, notification: notificationView(removed) };
  });
}

/**
 * Remove notifications by metadata field
 * Useful for removing notifications when the underlying item is handled
 */
export async function removeByMetadata(field, value, filter = () => true) {
  return withLock(async () => {
    const data = await loadNotifications();
    // Capture the ids being removed so live clients can prune their local list.
    // Emitting only 'count-changed' updates the unread badge but leaves the
    // removed items rendered in the notification center until a reload — the
    // socket bridge fans 'removed' (not 'count-changed') to the client list.
    const removedIds = new Set(data.notifications.filter(n => n.metadata?.[field] === value && filter(n)).map(n => n.id));

    if (removedIds.size > 0) {
      // A failed purge must leave the persisted matches visible to a retry.
      await saveNotifications({ ...data, notifications: data.notifications.filter(n => !removedIds.has(n.id)) });
      console.log(`🔔 Removed ${removedIds.size} notifications with ${field}=${value}`);
      for (const id of removedIds) notificationEvents.emit('removed', { id });
      notificationEvents.emit('count-changed', await getUnreadCount());
    }

    return { success: true, removed: removedIds.size };
  });
}

/** Complete matching source obligations while keeping their event history. */
export async function completeNotificationActions(matches) {
  return withLock(async () => {
    const data = await loadNotifications();
    const completed = [];
    const records = data.notifications.map(notification => {
      if (notification.actionCompleted === true || !matches(notification)) return notification;
      const next = { ...notification, read: true, actionCompleted: true };
      completed.push(next);
      return next;
    });
    if (completed.length > 0) {
      await saveNotifications({ ...data, notifications: records });
      for (const notification of completed) notificationEvents.emit('updated', notificationView(notification));
      notificationEvents.emit('count-changed', await getUnreadCount());
    }
    return completed.map(notificationView);
  });
}

/** Update a standing alert in place. Its new text shows as unread unless the change is `silent`. */
export async function updateNotificationDetails(id, { silent = false, ...details }) {
  return withLock(async () => {
    const data = await loadNotifications();
    const index = data.notifications.findIndex(n => n.id === id && n.historyHidden !== true);
    if (index === -1) return;
    const current = data.notifications[index];
    if (Object.entries(details).every(([field, value]) => current[field] === value)) return;
    const notification = { ...current, ...details, read: silent ? current.read : false };
    const notifications = data.notifications.with(index, notification);
    await saveNotifications({ ...data, notifications });
    notificationEvents.emit('updated', notificationView(notification));
    notificationEvents.emit('count-changed', await getUnreadCount());
  });
}

/**
 * Mark a notification as read
 */
export async function markAsRead(id) {
  return withLock(async () => {
    const data = await loadNotifications();
    const notification = data.notifications.find(n => n.id === id);

    if (!notification) {
      return { success: false, error: 'Notification not found' };
    }

    if (!notification.read) {
      notification.read = true;
      await saveNotifications(data);

      notificationEvents.emit('updated', notificationView(notification));
      notificationEvents.emit('count-changed', await getUnreadCount());
    }

    return { success: true, notification: notificationView(notification) };
  });
}

/**
 * Mark all notifications as read
 */
export async function markAllAsRead() {
  return withLock(async () => {
    const data = await loadNotifications();
    let updated = 0;

    for (const notification of data.notifications) {
      if (!notification.read && !notification.historyHidden) {
        notification.read = true;
        updated++;
      }
    }

    if (updated > 0) {
      await saveNotifications(data);
      notificationEvents.emit('count-changed', 0);
    }

    return { success: true, updated };
  });
}

/**
 * Clear all notifications
 */
export async function clearAll() {
  return withLock(async () => {
    const { adaptNotification } = await loadActionAdapter();
    const data = await loadNotifications();
    const count = data.notifications.filter(n => !n.historyHidden).length;

    data.notifications = data.notifications.filter(n => {
      if (!adaptNotification(n)) return false;
      n.historyHidden = true;
      return true;
    });
    await saveNotifications(data);

    notificationEvents.emit('cleared');
    notificationEvents.emit('count-changed', 0);

    return { success: true, cleared: count };
  });
}

/**
 * Check if a notification already exists (prevent duplicates).
 * When metadataField/metadataValue are omitted, matches by type alone.
 */
export async function exists(type, metadataField, metadataValue) {
  const data = await loadNotifications();
  if (!metadataField) {
    return data.notifications.some(n => n.type === type);
  }
  return data.notifications.some(
    n => n.type === type && n.metadata?.[metadataField] === metadataValue
  );
}

/**
 * Invalidate cache (call after external changes)
 */
export function invalidateCache() {
  cacheGeneration += 1;
  notificationsCache = null;
}
