/**
 * Generic toast dispatch + socket-subscribed notification list.
 *
 * Use when: You need the unread notifications and what changes in them.
 */

import { subscribeSocketEvent } from '../hooks/useSocketEvent';
import { useState, useEffect, useCallback, useRef } from 'react';
import { onSocketReconnect } from '../services/socket';
import { useSocketSubscription } from '../hooks/useSocketSubscription';
import useMounted from '../hooks/useMounted';
import { getNotificationCount, getNotificationSnapshot, markNotificationRead, markAllNotificationsRead, deleteNotification, clearNotifications } from '../services/apiAppShell.js';

export function useNotifications() {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const mountedRef = useMounted();
  const countGeneration = useRef(0);
  const listGeneration = useRef(0);
  const pendingPatches = useRef(null);
  const updateNotifications = useCallback((apply) => {
    pendingPatches.current?.push(apply);
    setNotifications(apply);
  }, []);

  // The total covers the full store, not just the loaded page. A socket total
  // or newer request supersedes any count request already in flight.
  const refreshCount = useCallback(async () => {
    const generation = ++countGeneration.current;
    await getNotificationCount({ silent: true }).then(({ count }) => {
      if (generation === countGeneration.current) setUnreadCount(count);
    }).catch(err => {
      console.error(`❌ Failed to load notification count: ${err.message}`);
    });
  }, []);

  // The one list loader, shared by mount, reconnect and the public refresh:
  // a response that lands after unmount or behind a newer load is dropped,
  // and a failure logs instead of surfacing as an unhandled rejection (#12042).
  const loadNotifications = useCallback(async (initial = false) => {
    const generation = ++listGeneration.current;
    const countRequest = ++countGeneration.current;
    const patches = [];
    pendingPatches.current = patches;
    const fresh = () => mountedRef.current && generation === listGeneration.current;
    if (initial) setLoading(true);
    try {
      const { notifications: rows, count } = await getNotificationSnapshot({ limit: 200, unreadOnly: true, coalesce: initial, silent: true });
      if (fresh()) {
        setNotifications(patches.reduce((result, apply) => apply(result), rows));
        if (countRequest === countGeneration.current) setUnreadCount(count);
      }
    } catch (err) {
      if (fresh()) console.error(`❌ Failed to load notifications: ${err.message}`);
    } finally {
      if (fresh()) {
        pendingPatches.current = null;
        setLoading(false);
      }
    }
  }, [mountedRef]);

  const refresh = useCallback(() => loadNotifications(), [loadNotifications]);

  useEffect(() => {
    loadNotifications(true);
    const unsubscribeReconnect = onSocketReconnect(refresh);
    return () => {
      unsubscribeReconnect();
      listGeneration.current++;
      countGeneration.current++;
      pendingPatches.current = null;
    };
  }, [loadNotifications, refresh]);

  // Room membership must be re-established on every connect, including the first.
  useSocketSubscription('notifications');

  // Subscribe to socket data events
  useEffect(() => {
    const handleAdded = (notification) => {
      updateNotifications(prev => [notification, ...prev.filter(n => n.id !== notification.id)]);
    };

    const handleRemoved = ({ id }) => {
      updateNotifications(prev => prev.filter(n => n.id !== id));
    };

    const handleUpdated = (notification) => {
      updateNotifications(prev => {
        if (prev.some(n => n.id === notification.id)) return prev.map(n => n.id === notification.id ? notification : n);
        // The list was read without it: a standing alert the user had read has news.
        return notification.read ? prev : [...prev, notification].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      });
    };

    const handleCount = (count) => {
      countGeneration.current++;
      setUnreadCount(count);
      // "Mark all as read" in another window sends the total only.
      if (count === 0) updateNotifications(prev => prev.map(n => ({ ...n, read: true })));
    };

    const handleCleared = () => {
      updateNotifications(() => []);
    };

    const stopNotificationsAdded = subscribeSocketEvent('notifications:added', handleAdded);
    const stopNotificationsRemoved = subscribeSocketEvent('notifications:removed', handleRemoved);
    const stopNotificationsUpdated = subscribeSocketEvent('notifications:updated', handleUpdated);
    const stopNotificationsCount = subscribeSocketEvent('notifications:count', handleCount);
    const stopNotificationsCleared = subscribeSocketEvent('notifications:cleared', handleCleared);

    return () => {
      stopNotificationsAdded();
      stopNotificationsRemoved();
      stopNotificationsUpdated();
      stopNotificationsCount();
      stopNotificationsCleared();
    };
  }, [updateNotifications]);

  const markAsRead = useCallback(async (id) => {
    await markNotificationRead(id);
    updateNotifications(prev =>
      prev.map(n => n.id === id ? { ...n, read: true } : n)
    );
    await refreshCount();
  }, [refreshCount, updateNotifications]);

  const markAllAsRead = useCallback(async () => {
    await markAllNotificationsRead();
    updateNotifications(prev => prev.map(n => ({ ...n, read: true })));
    await refreshCount();
  }, [refreshCount, updateNotifications]);

  const removeNotification = useCallback(async (id) => {
    await deleteNotification(id);
    updateNotifications(prev => prev.filter(n => n.id !== id));
    await refreshCount();
  }, [refreshCount, updateNotifications]);

  const clearAll = useCallback(async () => {
    await clearNotifications();
    updateNotifications(() => []);
    await refreshCount();
  }, [refreshCount, updateNotifications]);

  return {
    notifications,
    unreadCount,
    loading,
    markAsRead,
    markAllAsRead,
    removeNotification,
    clearAll,
    refresh
  };
}
