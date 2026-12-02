/**
 * Moltworld WebSocket feed.
 *
 * Use when: Moltworld surfaces only.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { moltworldWsStatus, moltworldWsConnect, moltworldWsDisconnect } from '../../../services/apiAccounts.js';
import { useSocketSubscription } from '../../../hooks/useSocketSubscription';

const MAX_FEED_ITEMS = 200;
let idCounter = 0;

/**
 * Hook for Moltworld real-time WebSocket events.
 *
 * Subscribes to moltworld:* Socket.IO events and maintains:
 * - connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
 * - feedItems: ring buffer of last 200 events (newest first)
 * - presence: latest agent presence snapshot — `null` until the first
 *   presence/nearby event arrives (not-yet-known), then a (possibly empty)
 *   array. An empty array is a *confirmed-empty* snapshot that must clear the
 *   panel, distinct from the not-yet-known `null` sentinel.
 * - connect(accountId) / disconnect(): control the server-side WS relay
 */
export default function useMoltworldWs() {
  const [connectionStatus, setConnectionStatus] = useState('disconnected');
  const [feedItems, setFeedItems] = useState([]);
  const [presence, setPresence] = useState(null);
  const feedRef = useRef([]);

  const addFeedItem = useCallback((eventType, data) => {
    const item = {
      id: ++idCounter,
      eventType,
      agentName: data.agentName || data.name || data.agentId || '',
      content: data.message || data.thought || data.thinking || data.action || '',
      timestamp: data.timestamp || Date.now(),
      raw: data
    };
    feedRef.current = [item, ...feedRef.current].slice(0, MAX_FEED_ITEMS);
    setFeedItems([...feedRef.current]);
  }, []);

  // Moltworld events ride on the agents subscriber room; the hook re-subscribes on reconnect.
  useSocketSubscription('agents');

  useEffect(() => {
    const handleStatus = (data) => {
      setConnectionStatus(data.status || 'disconnected');
      addFeedItem('status', { ...data, agentName: 'System', content: `Connection: ${data.status}` });
    };
    const handleEvent = (data) => {
      addFeedItem(data.type || data.event || 'event', data);
    };
    const handlePresence = (data) => {
      // No `?? []` fallback: a payload missing both keys (`{}`) is malformed /
      // absent, NOT a confirmed-empty snapshot, and must preserve prior state.
      // Validate shape, not length: an empty array IS a legitimate "nobody
      // nearby" snapshot that must clear a previously-populated panel —
      // gating on `.length > 0` drops it and leaves phantoms.
      const agents = data.agents ?? data.nearby;
      if (Array.isArray(agents)) setPresence(agents);
      addFeedItem('presence', { ...data, content: `${Array.isArray(agents) ? agents.length : 0} agents nearby` });
    };
    const handleThinking = (data) => {
      addFeedItem('thinking', data);
    };
    const handleAction = (data) => {
      addFeedItem('action', data);
    };
    const handleInteraction = (data) => {
      addFeedItem('interaction', data);
    };
    const handleNearby = (data) => {
      const agents = data.agents ?? data.nearby;
      if (Array.isArray(agents)) setPresence(agents);
      addFeedItem('nearby', { ...data, content: `${Array.isArray(agents) ? agents.length : 0} agents` });
    };

    const stopMoltworldStatus = subscribeSocketEvent('moltworld:status', handleStatus);
    const stopMoltworldEvent = subscribeSocketEvent('moltworld:event', handleEvent);
    const stopMoltworldPresence = subscribeSocketEvent('moltworld:presence', handlePresence);
    const stopMoltworldThinking = subscribeSocketEvent('moltworld:thinking', handleThinking);
    const stopMoltworldAction = subscribeSocketEvent('moltworld:action', handleAction);
    const stopMoltworldInteraction = subscribeSocketEvent('moltworld:interaction', handleInteraction);
    const stopMoltworldNearby = subscribeSocketEvent('moltworld:nearby', handleNearby);

    // Fetch initial WS status
    const abortCtrl = new AbortController();
    moltworldWsStatus({ signal: abortCtrl.signal, silent: true }).then(data => {
      if (data?.status) setConnectionStatus(data.status);
    }).catch(() => {});

    return () => {
      abortCtrl.abort();
      stopMoltworldStatus();
      stopMoltworldEvent();
      stopMoltworldPresence();
      stopMoltworldThinking();
      stopMoltworldAction();
      stopMoltworldInteraction();
      stopMoltworldNearby();
    };
  }, [addFeedItem]);

  const connect = useCallback(async (accountId) => {
    setConnectionStatus('connecting');
    const result = await moltworldWsConnect(accountId).catch(() => null);
    if (result?.status) setConnectionStatus(result.status);
  }, []);

  const disconnect = useCallback(async () => {
    await moltworldWsDisconnect().catch(() => null);
    setConnectionStatus('disconnected');
  }, []);

  return {
    connectionStatus,
    feedItems,
    presence,
    connect,
    disconnect
  };
}
