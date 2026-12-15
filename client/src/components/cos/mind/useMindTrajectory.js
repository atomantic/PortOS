import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { useVisibilityEvent } from '../../../hooks/useVisibilityEvent.js';
import useMounted from '../../../hooks/useMounted';
import { getPersistentMind } from '../../../services/apiAgents.js';

const PAGE_LIMIT = 200;
const MAX_BACKFILL_PAGES = 5;
const MAX_VISIBLE_EVENTS = PAGE_LIMIT * MAX_BACKFILL_PAGES;
// Stable empties: these feed child props and effect dependencies, so a fresh
// literal on every render would re-fire work that has nothing new to do.
const NO_EVENTS = Object.freeze([]);
const NO_PRESETS = Object.freeze([]);
const NO_TURN_EXECUTIONS = Object.freeze([]);

const mergeEvents = (previous, incoming) => {
  const byId = new Map(previous.map((event) => [event.eventId, event]));
  for (const event of incoming) byId.set(event.eventId, event);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence).slice(-MAX_VISIBLE_EVENTS);
};

const cursorSequence = (cursor) => cursor === null ? null : Number(cursor.split(':', 1)[0]);

const trackScrollPosition = (messageList, stickToBottomRef) => {
  stickToBottomRef.current = !messageList
    || messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
};

const chosenNameFromEvent = ({ kind, data }) => {
  const prefix = 'Chosen display name: ';
  return kind === 'mind.capability.result' && data?.success === true
    && ['mind.choose-name', 'mind_choose_name'].includes(data.tool)
    && typeof data.displayText === 'string' && data.displayText.startsWith(prefix)
    ? data.displayText.slice(prefix.length) : null;
};

export default function useMindTrajectory({ socket, loadRuntime, loadVisibility }) {
  const [events, setEvents] = useState(null);
  const [mind, setMind] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [gap, setGap] = useState(false);
  const [loading, setLoading] = useState(true);
  const [contextRefreshKey, setContextRefreshKey] = useState(0);
  const cursorRef = useRef(null);
  const liveHistoryEventsRef = useRef(null);
  const mindStateRef = useRef(null);
  const deferredLoadRef = useRef(null);
  const profileRevisionRef = useRef(0);
  const missedVisibilityRef = useRef(false);
  const mountedRef = useMounted();
  const messageListRef = useRef(null);
  const stickToBottomRef = useRef(true);

  const loadHistory = useCallback(async ({ reset = false } = {}) => {
    if (!mountedRef.current) return;
    if (liveHistoryEventsRef.current) {
      deferredLoadRef.current = { reset: reset || deferredLoadRef.current?.reset === true };
      return;
    }
    const liveEvents = [];
    liveHistoryEventsRef.current = liveEvents;
    trackScrollPosition(messageListRef.current, stickToBottomRef);
    if (reset) stickToBottomRef.current = true;
    if (reset) setLoading(true);
    let cursor = reset ? null : cursorRef.current;
    let page = 0;
    let accumulated = [];
    let sawGap = false;
    let needsMore = false;
    try {
      do {
        const stateBefore = mindStateRef.current;
        const profileRevision = profileRevisionRef.current;
        const response = await getPersistentMind({ cursor, limit: PAGE_LIMIT }, { silent: true });
        if (!mountedRef.current) return;
        accumulated = mergeEvents(accumulated, response.events || []);
        sawGap ||= response.gap === true;
        cursor = response.gap === true ? response.cursor : response.cursor || cursor;
        if (mindStateRef.current === stateBefore) mindStateRef.current = response.state;
        // A GET started before a profile save cannot re-enable lifecycle controls.
        const profileIsCurrent = profileRevision === profileRevisionRef.current;
        setMind((current) => ({
          limits: response.limits,
          identity: response.identity,
          state: mindStateRef.current,
          profile: profileIsCurrent ? response.profile : current?.profile,
          capabilities: response.capabilities,
          imageCapability: profileIsCurrent ? response.imageCapability : current?.imageCapability,
          autonomyMode: response.autonomyMode,
          thinkingRequests: response.thinkingRequests,
          thinkingPresets: response.thinkingPresets?.presets || NO_PRESETS,
          turnExecutions: response.turnExecutions || NO_TURN_EXECUTIONS,
        }));
        page += 1;
        needsMore = response.hasMore === true && !sawGap;
        if (!needsMore) break;
      } while (page < MAX_BACKFILL_PAGES);
      // The GET may have captured its tail before some of these live events.
      // Advance only across known predecessors; the next backfill still starts
      // at the last confirmed cursor if a live link is missing.
      const afterSnapshot = mergeEvents(NO_EVENTS, liveEvents).filter((event) => event.sequence > (cursorSequence(cursor) ?? -1));
      for (const event of afterSnapshot) {
        if (event.data?.previousSequence !== cursorSequence(cursor)) {
          deferredLoadRef.current ??= {};
          break;
        }
        cursor = `${event.sequence}:${event.eventId}`;
      }
      cursorRef.current = cursor;
      const incoming = mergeEvents(accumulated, afterSnapshot);
      setEvents((previous) => reset || sawGap || previous === null ? incoming : mergeEvents(previous, incoming));
      const chosenName = afterSnapshot.map(chosenNameFromEvent).findLast(Boolean);
      if (chosenName) setMind((current) => ({ ...current, identity: { ...current.identity, name: chosenName } }));
      setGap(sawGap);
      setLoadError(null);
      if (needsMore) deferredLoadRef.current ??= {};
    } catch (error) {
      if (mountedRef.current) setLoadError(error?.message || 'Could not load the persistent mind');
    } finally {
      if (mountedRef.current) setLoading(false);
      liveHistoryEventsRef.current = null;
      const deferredLoad = deferredLoadRef.current;
      deferredLoadRef.current = null;
      if (mountedRef.current && deferredLoad) void loadHistory(deferredLoad);
    }
  }, [mountedRef]);

  const refresh = useCallback(() => {
    void loadHistory();
    void loadRuntime();
  }, [loadHistory, loadRuntime]);

  const lastVisibilityRef = useRef(document.visibilityState);
  useVisibilityEvent((state) => {
    const changed = lastVisibilityRef.current !== state;
    lastVisibilityRef.current = state;
    if (!changed || state !== 'visible') return;
    refresh();
    if (missedVisibilityRef.current) {
      missedVisibilityRef.current = false;
      void loadVisibility();
    }
  });

  useEffect(() => {
    const refreshVisibility = () => {
      if (document.visibilityState === 'hidden') missedVisibilityRef.current = true;
      else void loadVisibility();
    };
    const reconnect = () => {
      if (document.visibilityState !== 'hidden') refresh();
      refreshVisibility();
    };
    const onConfigChanged = (config) => {
      if (document.visibilityState !== 'hidden' && typeof config?.persistentMindMaintainer?.enabled === 'boolean') void loadHistory();
    };
    const onMindEvent = (event) => {
      if (document.visibilityState === 'hidden' || !event?.eventId || !Number.isSafeInteger(event.sequence)) return;
      const liveEvents = liveHistoryEventsRef.current;
      const previousSequence = cursorSequence(cursorRef.current);
      if (event.sequence <= (previousSequence ?? -1)) return;
      if (liveEvents) {
        liveEvents.push(event);
      } else if (event.data?.previousSequence === previousSequence) {
        cursorRef.current = `${event.sequence}:${event.eventId}`;
      } else {
        void loadHistory();
        liveHistoryEventsRef.current?.push(event);
      }
      trackScrollPosition(messageListRef.current, stickToBottomRef);
      setEvents((previous) => mergeEvents(previous || NO_EVENTS, [event]));
      const chosenName = chosenNameFromEvent(event);
      if (chosenName) {
        setMind((current) => current && { ...current, identity: { ...current.identity, name: chosenName } });
      }
    };
    const onMindStatus = (state) => {
      if (document.visibilityState === 'hidden' || typeof state?.status !== 'string') return;
      const previous = mindStateRef.current;
      mindStateRef.current = state;
      setMind((current) => current && { ...current, state });
      const turnChanged = (previous?.activeTurnId ?? null) !== (state.activeTurnId ?? null);
      const routeChanged = previous?.activeRoute?.providerId !== state.activeRoute?.providerId
        || previous?.activeRoute?.model !== state.activeRoute?.model;
      if (turnChanged || routeChanged || Boolean(previous?.usageLimited) !== Boolean(state.usageLimited)) void loadRuntime();
      // The receipts and thinking-request catalog are server projections.
      // Reconcile them once when a turn settles, after its events have landed.
      if (turnChanged && previous?.activeTurnId) void loadHistory();
    };
    const stopConnect = subscribeSocketEvent('connect', reconnect, socket);
    const stopConfigChanged = subscribeSocketEvent('cos:config:changed', onConfigChanged, socket);
    const stopMindEvent = subscribeSocketEvent('cos:mind:event', onMindEvent, socket);
    const stopMindStatus = subscribeSocketEvent('cos:mind:status', onMindStatus, socket);
    const stopMindVisibility = subscribeSocketEvent('cos:mind:visibility', refreshVisibility, socket);
    reconnect();
    return () => {
      stopConnect();
      stopConfigChanged();
      stopMindEvent();
      stopMindStatus();
      stopMindVisibility();
    };
  }, [refresh, loadHistory, loadRuntime, loadVisibility, socket]);

  useEffect(() => {
    if (!stickToBottomRef.current || !messageListRef.current) return;
    messageListRef.current.scrollTop = messageListRef.current.scrollHeight;
  }, [events]);

  const appendLocalInput = ({ id, content, inputKind, targetEventId = null, images = [] }) => {
    const eventId = `mind-${inputKind}:${id}`;
    setEvents((previous) => {
      if (previous?.some((event) => event.eventId === eventId)) return previous;
      const sequence = Math.max(-1, ...(previous || NO_EVENTS).map((item) => item.sequence || -1)) + 1;
      return mergeEvents(previous || NO_EVENTS, [{
        eventId,
        kind: inputKind === 'message' ? 'mind.message.accepted' : 'mind.annotation.accepted',
        mindId: 'cos-persistent-mind',
        turnId: null,
        sequence,
        at: new Date().toISOString(),
        data: {
          displayText: content,
          ...(inputKind === 'message' ? { messageId: id, ...(images.length > 0 ? { images } : {}) } : { annotationId: id, targetEventId }),
        },
      }]);
    });
  };

  const handleMindspaceCleaned = async (result) => {
    if (result.state) mindStateRef.current = result.state;
    cursorRef.current = null;
    setEvents([]);
    setMind((current) => current ? { ...current, state: result.state || current.state } : current);
    setContextRefreshKey((current) => current + 1);
    await loadHistory({ reset: true });
    void loadRuntime();
  };

  const thinkingPresets = mind?.thinkingPresets || NO_PRESETS;
  const turnExecutions = mind?.turnExecutions || NO_TURN_EXECUTIONS;

  const updateCapabilities = (capabilities) => setMind((current) => current ? { ...current, capabilities } : current);
  const cancelThinkingRequest = () => setMind((current) => current ? { ...current, thinkingRequests: { ...current.thinkingRequests, pending: null } } : current);
  const saveThinkingPresets = (presets) => setMind((current) => current ? { ...current, thinkingPresets: presets } : current);
  const saveProfile = (profile) => {
    profileRevisionRef.current += 1;
    setMind((current) => current ? { ...current, profile } : current);
    void loadHistory();
  };

  return {
    mind, events, loading, loadError, gap, loadHistory, appendLocalInput,
    messageListRef, stickToBottomRef, contextRefreshKey, handleMindspaceCleaned,
    thinkingPresets, turnExecutions, updateCapabilities, cancelThinkingRequest,
    saveThinkingPresets, saveProfile,
  };
}
