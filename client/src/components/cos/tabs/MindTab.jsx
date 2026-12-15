import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { useTimeTick } from '../../../hooks/useTimeTick.js';
import { useVisibilityEvent } from '../../../hooks/useVisibilityEvent.js';
import useMounted from '../../../hooks/useMounted';
import useProviderModels from '../../../hooks/useProviderModels';
import { useSocket } from '../../../hooks/useSocket';
import { uuidv4 } from '../../../lib/uuid.js';
import {
  getPersistentMind,
  getPersistentMindRuntime,
  getPersistentMindVisibility,
  sendPersistentMindMessage,
  addPersistentMindAnnotation,
  uploadPersistentMindAttachment,
  deletePersistentMindAttachment,
  wakePersistentMind,
  startPersistentMind,
  pausePersistentMind,
  resumePersistentMind,
  stopPersistentMind,
  acknowledgePersistentMindEvent,
  promotePersistentMindEvent,
} from '../../../services/apiAgents.js';
import { readFileAsBase64, validateImageFile } from '../../../lib/fileUpload';
import { findMindThinkingPreset } from '../../../lib/mindThinkingPresets.js';
import { describeMindTurnProgress } from '../../../lib/mindTurnProgress.js';
import MindHeader, { MindNotices } from './MindHeader.jsx';
import MindConversationPanel from './MindConversationPanel.jsx';
import MindStateSidebar from './MindStateSidebar.jsx';
import MindWorkspaceDrawers from './MindWorkspaceDrawers.jsx';
import { eventText, MAX_MESSAGE_IMAGES } from './MindPanelParts.jsx';

const PAGE_LIMIT = 200;
const MAX_BACKFILL_PAGES = 5;
const MAX_VISIBLE_EVENTS = PAGE_LIMIT * MAX_BACKFILL_PAGES;
const MAX_MESSAGE_IMAGE_BYTES = 10 * 1024 * 1024;
// Stable empties: these feed child props and effect dependencies, so a fresh
// literal on every render would re-fire work that has nothing new to do.
const NO_EVENTS = Object.freeze([]);
const NO_PRESETS = Object.freeze([]);
const NO_TURN_EXECUTIONS = Object.freeze([]);
const MIND_PANELS = new Set(['context', 'inputs', 'journal', 'memories', 'maintenance', 'tools', 'models', 'settings']);
// Bookkeeping the conversation does not need. `mind.summary` is the rollup that
// compacts older trajectory into context — it recaps the mind's own history, so
// rendering it as a bubble makes every wake open with a wall of recap. It stays
// reachable through the Activity toggle and the event detail panel.
const ACTIVITY_KINDS = new Set(['mind.summary', 'mind.model.result', 'mind.turn.completed', 'mind.model.request', 'mind.wake', 'mind.maintainer.reservation']);
const TURN_ACTIVITY_KINDS = new Set([
  'mind.wake', 'mind.model.request', 'mind.model.progress', 'mind.model.call',
  'mind.working-note', 'mind.thought', 'mind.capability.request', 'mind.capability.result',
  'mind.memory.created', 'mind.memory.failed', 'mind.model.result', 'mind.turn.completed', 'mind.failed',
]);

const imageCapability = (mind) => {
  const capability = mind?.imageCapability;
  const status = ['supported', 'unsupported', 'unknown'].includes(capability?.status)
    ? capability.status
    : 'unknown';
  return { status, guidance: typeof capability?.guidance === 'string' ? capability.guidance : null };
};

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

const mintId = (prefix) => `${prefix}-${uuidv4()}`;

const buildConversationItems = (events, showActivity) => {
  const activityByTurn = new Map();
  const items = [];
  for (const event of events) {
    if (event.turnId && TURN_ACTIVITY_KINDS.has(event.kind)) {
      if (!activityByTurn.has(event.turnId)) {
        const item = { event, activity: [], settledEvent: null };
        activityByTurn.set(event.turnId, item);
        items.push(item);
      }
      activityByTurn.get(event.turnId).activity.push(event);
    } else {
      if (event.turnId && event.kind === 'mind.paused' && activityByTurn.has(event.turnId)) {
        activityByTurn.get(event.turnId).settledEvent = event;
      }
      if (showActivity || !ACTIVITY_KINDS.has(event.kind)) {
        items.push({ event });
      }
    }
  }
  return items;
};

export default function MindTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedEventId = searchParams.get('event');
  const legacyView = searchParams.get('view');
  const requestedPanel = searchParams.get('panel') || (legacyView === 'setup' ? 'settings' : legacyView);
  const activePanel = MIND_PANELS.has(requestedPanel) ? requestedPanel : null;
  // Composer selection, preset editor, and inspected session all live in the
  // URL: an armed alternate model is shareable and survives a reload, and
  // clearing it after a send is one navigation rather than hidden state that
  // could drift from what the next message will actually use.
  const selectedPresetId = searchParams.get('preset') || null;
  const editingPresetId = searchParams.get('presetEdit');
  const selectedTurnId = searchParams.get('turn') || null;
  const socket = useSocket();
  const [events, setEvents] = useState(null);
  const [mind, setMind] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [gap, setGap] = useState(false);
  const [loading, setLoading] = useState(true);
  const [messageText, setMessageText] = useState('');
  const [messageImages, setMessageImages] = useState([]);
  const [messageImagesUploading, setMessageImagesUploading] = useState(false);
  const [messageImageError, setMessageImageError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [annotationText, setAnnotationText] = useState('');
  const [annotationSubmitting, setAnnotationSubmitting] = useState(false);
  const [annotationError, setAnnotationError] = useState(null);
  const [lifecyclePending, setLifecyclePending] = useState(null);
  const [eventActionPending, setEventActionPending] = useState(null);
  const [lifecycleError, setLifecycleError] = useState(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [capabilitiesSaving, setCapabilitiesSaving] = useState(false);
  const [presetsSaving, setPresetsSaving] = useState(false);
  const [contextRefreshKey, setContextRefreshKey] = useState(0);
  const [visitedPanels, setVisitedPanels] = useState(() => new Set(activePanel ? [activePanel] : []));
  const [showActivity, setShowActivity] = useState(false);
  const [runtimeSample, setRuntimeSample] = useState(null);
  const runtime = runtimeSample?.value ?? null;
  const [runtimeError, setRuntimeError] = useState(null);
  const [runtimeLoading, setRuntimeLoading] = useState(true);
  const [visibility, setVisibility] = useState(null);
  const [visibilityError, setVisibilityError] = useState(null);
  const [visibilityLoading, setVisibilityLoading] = useState(true);
  // FaceTime Audio call state — broadcast from callSession.js regardless of
  // which tab (if any) is the call host, so this chip shows/hides even when
  // the audio itself is carried by /voice/call-host in another tab.
  const [callState, setCallState] = useState(null);
  const [hangingUp, setHangingUp] = useState(false);
  // Read-only catalog: it classifies a route as machine-local or
  // account-backed before the user commits. Never a provider probe.
  const { providers } = useProviderModels({ allowDefault: true, silent: true });
  const cursorRef = useRef(null);
  const liveHistoryEventsRef = useRef(null);
  const mindStateRef = useRef(null);
  const deferredLoadRef = useRef(null);
  const profileRevisionRef = useRef(0);
  const runtimePendingRef = useRef(false);
  const deferredRuntimeRef = useRef(false);
  const runtimeLoadedRef = useRef(false);
  const visibilityPendingRef = useRef(false);
  const deferredVisibilityRef = useRef(false);
  const deferredVisibilityRefreshRef = useRef(false);
  const visibilityLoadedRef = useRef(false);
  const missedVisibilityRef = useRef(false);
  const runtimeMountedRef = useMounted();
  const submittingRef = useRef(false);
  const annotationSubmittingRef = useRef(false);
  const messageImagesUploadingRef = useRef(false);
  const removingMessageImageIdsRef = useRef(new Set());
  const messageDraftIdRef = useRef(null);
  const messageDraftImagesRef = useRef(null);
  // `undefined` = the in-flight draft has not frozen a route yet; `null` = it
  // deliberately froze "no preset". A plain null would conflate the two and let
  // a retry silently re-resolve a selection the user had since changed.
  const messageDraftPresetRef = useRef(undefined);
  const annotationDraftIdRef = useRef(null);
  const messageListRef = useRef(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (!activePanel) return;
    setVisitedPanels((current) => {
      if (current.has(activePanel)) return current;
      const next = new Set(current);
      next.add(activePanel);
      return next;
    });
  }, [activePanel]);

  const loadHistory = useCallback(async ({ reset = false } = {}) => {
    if (!runtimeMountedRef.current) return;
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
        if (!runtimeMountedRef.current) return;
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
      if (runtimeMountedRef.current) setLoadError(error?.message || 'Could not load the persistent mind');
    } finally {
      if (runtimeMountedRef.current) setLoading(false);
      liveHistoryEventsRef.current = null;
      const deferredLoad = deferredLoadRef.current;
      deferredLoadRef.current = null;
      if (runtimeMountedRef.current && deferredLoad) void loadHistory(deferredLoad);
    }
  }, [runtimeMountedRef]);

  const loadRuntime = useCallback(async () => {
    if (!runtimeMountedRef.current) return;
    if (runtimePendingRef.current) {
      deferredRuntimeRef.current = true;
      return;
    }
    runtimePendingRef.current = true;
    if (!runtimeLoadedRef.current) setRuntimeLoading(true);
    try {
      const response = await getPersistentMindRuntime({ silent: true });
      if (!runtimeMountedRef.current) return;
      setRuntimeSample({ value: response, receivedAt: Date.now() });
      runtimeLoadedRef.current = true;
      setRuntimeError(null);
    } catch (error) {
      if (runtimeMountedRef.current) {
        setRuntimeError(error?.message || 'Could not refresh runtime telemetry');
      }
    } finally {
      if (runtimeMountedRef.current) setRuntimeLoading(false);
      runtimePendingRef.current = false;
      if (runtimeMountedRef.current && deferredRuntimeRef.current) {
        deferredRuntimeRef.current = false;
        void loadRuntime();
      }
    }
  }, [runtimeMountedRef]);

  const loadVisibility = useCallback(async ({ refresh = false } = {}) => {
    if (!runtimeMountedRef.current) return;
    if (visibilityPendingRef.current) {
      deferredVisibilityRef.current = true;
      deferredVisibilityRefreshRef.current ||= refresh;
      return;
    }
    visibilityPendingRef.current = true;
    if (refresh || !visibilityLoadedRef.current) setVisibilityLoading(true);
    try {
      const response = await getPersistentMindVisibility({ refresh, silent: true });
      if (!runtimeMountedRef.current) return;
      setVisibility(response);
      visibilityLoadedRef.current = true;
      setVisibilityError(null);
    } catch (error) {
      if (runtimeMountedRef.current) {
        setVisibilityError(error?.message || 'Could not refresh environment visibility');
      }
    } finally {
      if (runtimeMountedRef.current) setVisibilityLoading(false);
      visibilityPendingRef.current = false;
      if (runtimeMountedRef.current && deferredVisibilityRef.current) {
        deferredVisibilityRef.current = false;
        const deferredRefresh = deferredVisibilityRefreshRef.current;
        deferredVisibilityRefreshRef.current = false;
        void loadVisibility({ refresh: deferredRefresh });
      }
    }
  }, [runtimeMountedRef]);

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
    const onCallState = (snapshot) => setCallState(snapshot?.error ? null : snapshot);
    const stopCallState = subscribeSocketEvent('voice:call:state', onCallState, socket);
    return () => stopCallState();
  }, [socket]);

  // No ack — the chip's own next `voice:call:state` broadcast (active: false)
  // is the actual confirmation, same as the call-host page's own hangup.
  const hangUpCall = useCallback(() => {
    setHangingUp(true);
    socket.emit('voice:call:hangup');
  }, [socket]);

  useEffect(() => {
    if (!callState?.active) setHangingUp(false);
  }, [callState?.active]);

  useEffect(() => {
    if (!stickToBottomRef.current || !messageListRef.current) return;
    messageListRef.current.scrollTop = messageListRef.current.scrollHeight;
  }, [events]);

  useEffect(() => {
    annotationDraftIdRef.current = null;
    setAnnotationText('');
    setAnnotationError(null);
  }, [selectedEventId]);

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

  const submitMessage = async (event) => {
    event.preventDefault();
    const trimmed = messageText.trim();
    if (submittingRef.current || submitting || messageImagesUploadingRef.current || messageImagesUploading) return;
    if ((!trimmed && messageImages.length === 0) || !Number.isInteger(mind?.limits?.message) || messageText.length > mind.limits.message) return;
    // A selection whose preset has since disappeared is refused here rather
    // than sent without it: falling through to the home profile would answer on
    // exactly the model the user was deliberately stepping away from.
    if (selectedPresetId && !selectedPreset) {
      setSubmitError('That thinking preset is no longer saved. Choose another or return to the default profile.');
      return;
    }
    const id = messageDraftIdRef.current || mintId('message');
    messageDraftIdRef.current = id;
    const images = messageDraftImagesRef.current || messageImages;
    messageDraftImagesRef.current = images;
    // The route is frozen with the draft, so a duplicate click or a transport
    // retry re-submits the id AND the route the user approved — the server's
    // fingerprint covers both, so a changed selection would otherwise read as a
    // different, separately-billable request under a reused id.
    if (messageDraftPresetRef.current === undefined) {
      messageDraftPresetRef.current = selectedPreset
        ? {
          id: selectedPreset.id,
          label: selectedPreset.label,
          providerId: selectedPreset.providerId,
          model: selectedPreset.model,
          effort: selectedPreset.effort || '',
        }
        : null;
    }
    const thinkingPreset = messageDraftPresetRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await sendPersistentMindMessage({
        id,
        text: trimmed,
        ...(images.length > 0 ? { images: images.map((image) => image.attachmentId) } : {}),
        ...(thinkingPreset ? { thinkingPresetId: thinkingPreset.id, thinkingPreset } : {}),
      }, { silent: true });
      stickToBottomRef.current = true;
      appendLocalInput({ id, content: trimmed, inputKind: 'message', images });
      setMessageText('');
      setMessageImages([]);
      messageDraftIdRef.current = null;
      messageDraftImagesRef.current = null;
      messageDraftPresetRef.current = undefined;
      // One message, one authorization: the composer returns to the default
      // route so the next message and every scheduled wake use the home profile.
      if (thinkingPreset) clearPresetSelection();
      await loadHistory();
      stickToBottomRef.current = true;
    } catch (error) {
      setSubmitError(error?.message || 'The input was not accepted');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const submitAnnotation = async (event) => {
    event.preventDefault();
    const trimmed = annotationText.trim();
    if (annotationSubmittingRef.current || annotationSubmitting) return;
    if (!selectedEventId || !trimmed || !Number.isInteger(mind?.limits?.annotation) || annotationText.length > mind.limits.annotation) return;
    const id = annotationDraftIdRef.current || mintId('annotation');
    annotationDraftIdRef.current = id;
    annotationSubmittingRef.current = true;
    setAnnotationSubmitting(true);
    setAnnotationError(null);
    try {
      await addPersistentMindAnnotation({ id, text: trimmed, targetEventId: selectedEventId }, { silent: true });
      appendLocalInput({ id, content: trimmed, inputKind: 'annotation', targetEventId: selectedEventId });
      setAnnotationText('');
      annotationDraftIdRef.current = null;
      await loadHistory();
    } catch (error) {
      setAnnotationError(error?.message || 'The annotation was not accepted');
    } finally {
      annotationSubmittingRef.current = false;
      setAnnotationSubmitting(false);
    }
  };

  const resetMessageDraft = () => {
    messageDraftIdRef.current = null;
    messageDraftImagesRef.current = null;
    messageDraftPresetRef.current = undefined;
  };

  const changeMessageText = (next) => {
    if (submitError) {
      resetMessageDraft();
      setSubmitError(null);
    }
    setMessageText(next);
  };

  const changeMessageImages = (update) => {
    if (submitError) {
      resetMessageDraft();
      setSubmitError(null);
    }
    setMessageImages(update);
  };

  const uploadMessageImages = async (files) => {
    if (!runtimeMountedRef.current || messageImagesUploadingRef.current || messageImagesUploading || submittingRef.current) return;
    const selected = Array.from(files || []);
    const room = MAX_MESSAGE_IMAGES - messageImages.length;
    if (room <= 0 || selected.length === 0) return;
    const uploads = selected.slice(0, room);
    messageImagesUploadingRef.current = true;
    setMessageImagesUploading(true);
    setMessageImageError(selected.length > room ? `Only ${room} more image${room === 1 ? '' : 's'} can be attached.` : null);
    const accepted = [];
    try {
      for (const file of uploads) {
        const validationError = validateImageFile(file, MAX_MESSAGE_IMAGE_BYTES);
        if (validationError) {
          setMessageImageError(validationError);
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          if (!runtimeMountedRef.current) return;
          const attachment = await uploadPersistentMindAttachment({ filename: file.name, data }, { silent: true });
          if (!runtimeMountedRef.current) return;
          if (attachment?.attachmentId) accepted.push(attachment);
        } catch (error) {
          if (!runtimeMountedRef.current) return;
          setMessageImageError(error?.message || `Could not upload ${file.name}`);
        }
      }
      if (accepted.length > 0) changeMessageImages((current) => [...current, ...accepted].slice(0, MAX_MESSAGE_IMAGES));
    } finally {
      messageImagesUploadingRef.current = false;
      if (runtimeMountedRef.current) setMessageImagesUploading(false);
    }
  };

  const removeMessageImage = async (image) => {
    const { attachmentId, originalName } = image;
    const removingIds = removingMessageImageIdsRef.current;
    if (removingIds.has(attachmentId)) return;
    removingIds.add(attachmentId);
    try {
      await deletePersistentMindAttachment(attachmentId, { silent: true });
      if (!runtimeMountedRef.current) return;
      changeMessageImages((current) => current.filter((candidate) => candidate.attachmentId !== attachmentId));
      setMessageImageError(null);
    } catch (error) {
      if (runtimeMountedRef.current) setMessageImageError(error?.message || `Could not remove ${originalName}`);
    } finally {
      removingIds.delete(attachmentId);
    }
  };

  const handleMessageKeyDown = (event) => {
    if (event.key !== 'Enter' || event.altKey || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    void submitMessage(event);
  };

  const changeAnnotationText = (next) => {
    if (annotationError) {
      annotationDraftIdRef.current = null;
      setAnnotationError(null);
    }
    setAnnotationText(next);
  };

  const runLifecycle = async (action) => {
    if (lifecyclePending) return;
    setLifecyclePending(action);
    setLifecycleError(null);
    try {
      if (action === 'wake') await wakePersistentMind({ silent: true });
      if (action === 'start') await startPersistentMind({ silent: true });
      if (action === 'pause') await pausePersistentMind('Paused from Mind page', { silent: true });
      if (action === 'resume') await resumePersistentMind({ silent: true });
      if (action === 'stop') await stopPersistentMind({ silent: true });
      await loadHistory();
    } catch (error) {
      setLifecycleError(error?.message || `Could not ${action} the persistent mind`);
    } finally {
      setLifecyclePending(null);
    }
  };

  const acknowledge = async (event) => {
    if (eventActionPending) return;
    setEventActionPending(event.eventId);
    setLifecycleError(null);
    try {
      await acknowledgePersistentMindEvent(event.eventId, `ack-${event.eventId}`, { silent: true });
      await loadHistory();
    } catch (error) {
      setLifecycleError(error?.message || 'Could not acknowledge the action');
    } finally {
      setEventActionPending(null);
    }
  };

  const promote = async (event) => {
    const content = eventText(event);
    if (!content || eventActionPending) return;
    setEventActionPending(event.eventId);
    setLifecycleError(null);
    try {
      await promotePersistentMindEvent(event.eventId, {
        id: `promotion-${event.eventId}`, approved: true, content, summary: content.slice(0, 500), type: 'learning', category: 'other',
      }, { silent: true });
      await loadHistory();
    } catch (error) {
      setLifecycleError(error?.message || 'Could not promote the action');
    } finally {
      setEventActionPending(null);
    }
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

  const state = mind?.state;
  const activeTurnId = state?.activeTurnId;
  // Start from the server's elapsed measurement and add only time measured
  // locally since receipt, so clock differences between machines do not matter.
  const now = useTimeTick(1000, { enabled: Boolean(activeTurnId) });
  const snapshotAgeMs = runtimeSample ? Math.max(0, now - runtimeSample.receivedAt) : 0;
  const turnProgress = describeMindTurnProgress({ state, runtime, events, snapshotAgeMs });
  const selectedEvent = events?.find((event) => event.eventId === selectedEventId) || null;
  const isPaused = state?.status === 'paused';
  const profileReady = mind?.profile?.ready === true;
  const grantedCapabilityCount = Object.entries(mind?.capabilities || {})
    .filter(([key, value]) => key !== 'schemaVersion' && value === true).length;
  const { status: imageCapabilityStatus, guidance: imageCapabilityGuidance } = imageCapability(mind);
  const imageAttachmentsUnavailable = imageCapabilityStatus === 'unsupported';
  const setupSaving = profileSaving || capabilitiesSaving || presetsSaving;
  const conversationItems = useMemo(() => buildConversationItems(events || NO_EVENTS, showActivity), [events, showActivity]);
  const thinkingPresets = mind?.thinkingPresets || NO_PRESETS;
  const turnExecutions = mind?.turnExecutions || NO_TURN_EXECUTIONS;
  const selectedPreset = findMindThinkingPreset(thinkingPresets, selectedPresetId);
  // Panel-scoped selections (the open preset editor, the inspected session) are
  // dropped whenever the panel they render in goes away; the composer's armed
  // preset is NOT — it belongs to the message being written, not to a panel.
  const clearPanelSelections = (params) => {
    params.delete('presetEdit');
    params.delete('turn');
  };
  const openPanel = (panel, view) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('panel', panel);
    if (panel === 'context' && view) next.set('contextView', view);
    next.delete('view');
    next.delete('event');
    clearPanelSelections(next);
    return next;
  });
  const closePanel = () => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.delete('panel');
    next.delete('contextView');
    next.delete('view');
    clearPanelSelections(next);
    return next;
  });
  const selectEvent = (eventId) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('event', eventId);
    next.delete('panel');
    next.delete('contextView');
    next.delete('view');
    clearPanelSelections(next);
    return next;
  });
  const setMindParam = (key, value) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    if (value === null) next.delete(key);
    else next.set(key, value);
    return next;
  });
  const clearPresetSelection = () => setMindParam('preset', null);
  // Changing the armed route retires the in-flight draft id: the server's retry
  // fingerprint covers the selection, so reusing one id across two routes is a
  // different request wearing the same idempotency key.
  const selectPreset = (presetId) => {
    if (submittingRef.current || submitting) return;
    resetMessageDraft();
    setSubmitError(null);
    setMindParam('preset', presetId || null);
  };
  const inspectSession = (turnId) => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.set('panel', 'models');
    next.delete('view');
    next.delete('event');
    next.delete('presetEdit');
    if (turnId === null) next.delete('turn');
    else next.set('turn', turnId);
    return next;
  });
  const closeSelectedEvent = () => setSearchParams((current) => {
    const next = new URLSearchParams(current);
    next.delete('event');
    return next;
  });

  const prepareRepair = (workspace) => {
    changeMessageText(`${messageText ? `${messageText}\n\n` : ''}Investigate workspace diagnostics for ${workspace.appName} (app ID: ${workspace.appId}). Use a CoS agent task to diagnose and resolve the reported setup issues: ${(workspace.preflight?.warnings || []).map((warning) => warning.message).join(' ')} Do not require the failing checks before queueing the repair itself. Preserve local changes and verify the required checks after repair.`);
    closePanel();
    document.getElementById('mind-input-text')?.focus();
  };
  const updateCapabilities = (capabilities) => setMind((current) => current ? { ...current, capabilities } : current);
  const saveThinkingRequests = (capabilities) => setMind((current) => current ? { ...current, capabilities } : current);
  const cancelThinkingRequest = () => setMind((current) => current ? { ...current, thinkingRequests: { ...current.thinkingRequests, pending: null } } : current);
  const saveThinkingPresets = (presets) => setMind((current) => current ? { ...current, thinkingPresets: presets } : current);
  const saveProfile = (profile) => {
    profileRevisionRef.current += 1;
    setMind((current) => current ? { ...current, profile } : current);
    void loadHistory();
  };

  return (
    <section aria-labelledby="mind-heading" className="mx-auto flex h-full min-h-0 w-full max-w-[100rem] flex-col pb-4 cos-wide:pb-0">
      <div className="grid min-h-0 flex-1 items-stretch gap-3 cos-wide:grid-cols-[minmax(0,1fr)_19rem] cos-wide:grid-rows-[auto_minmax(0,1fr)]">
        <MindHeader
          state={state}
          isPaused={isPaused}
          mind={mind}
          turnProgress={turnProgress}
          runtime={runtime}
          profileReady={profileReady}
          lifecyclePending={lifecyclePending}
          loading={loading}
          setupSaving={setupSaving}
          runLifecycle={runLifecycle}
          openPanel={openPanel}
          runtimeLoading={runtimeLoading}
          visibilityLoading={visibilityLoading}
          loadHistory={loadHistory}
          loadRuntime={loadRuntime}
          loadVisibility={loadVisibility}
          loadError={loadError}
        />
        <div className="flex min-w-0 flex-col gap-3 cos-wide:col-start-1 cos-wide:row-start-1 cos-wide:row-span-2 cos-wide:min-h-0">
          <MindNotices
            callState={callState}
            hangUpCall={hangUpCall}
            hangingUp={hangingUp}
            gap={gap}
            loadError={loadError}
            showLoadError={activePanel !== 'tools'}
            loading={loading}
            loadHistory={loadHistory}
            lifecycleError={lifecycleError}
          />
          <MindConversationPanel
            limits={mind?.limits}
            turnProgress={turnProgress}
            activeTurnId={state?.activeTurnId}
            showActivity={showActivity}
            setShowActivity={setShowActivity}
            messageListRef={messageListRef}
            loading={loading}
            events={events}
            conversationItems={conversationItems}
            loadError={loadError}
            selectedEventId={selectedEventId}
            selectEvent={selectEvent}
            submitMessage={submitMessage}
            submitError={submitError}
            messageImageError={messageImageError}
            imageAttachmentsUnavailable={imageAttachmentsUnavailable}
            imageCapabilityGuidance={imageCapabilityGuidance}
            messageImages={messageImages}
            removeMessageImage={removeMessageImage}
            submitting={submitting}
            messageImagesUploading={messageImagesUploading}
            thinkingPresets={thinkingPresets}
            providers={providers}
            selectedPresetId={selectedPresetId}
            selectPreset={selectPreset}
            openPanel={openPanel}
            isPaused={isPaused}
            uploadMessageImages={uploadMessageImages}
            messageText={messageText}
            changeMessageText={changeMessageText}
            handleMessageKeyDown={handleMessageKeyDown}
            selectedPreset={selectedPreset}
          />
        </div>
        <MindStateSidebar
          turnProgress={turnProgress}
          state={state}
          isPaused={isPaused}
          openPanel={openPanel}
          mind={mind}
          providers={providers}
          thinkingPresets={thinkingPresets}
          turnExecutions={turnExecutions}
          selectedPresetId={selectedPresetId}
          selectPreset={selectPreset}
          runLifecycle={runLifecycle}
          lifecyclePending={lifecyclePending}
          inspectSession={inspectSession}
          runtime={runtime}
          grantedCapabilityCount={grantedCapabilityCount}
          visibility={visibility}
          runtimeError={runtimeError}
          visibilityError={visibilityError}
        />
      </div>
      <MindWorkspaceDrawers
        activePanel={activePanel}
        contextView={searchParams.get('contextView')}
        closePanel={closePanel}
        visitedPanels={visitedPanels}
        openPanel={openPanel}
        runtime={runtime}
        runtimeError={runtimeError}
        runtimeLoading={runtimeLoading}
        visibility={visibility}
        visibilityError={visibilityError}
        visibilityLoading={visibilityLoading}
        loadVisibility={loadVisibility}
        prepareRepair={prepareRepair}
        contextRefreshKey={contextRefreshKey}
        loadError={loadError}
        loadHistory={loadHistory}
        mind={mind}
        handleMindspaceCleaned={handleMindspaceCleaned}
        updateCapabilities={updateCapabilities}
        setCapabilitiesSaving={setCapabilitiesSaving}
        thinkingPresets={thinkingPresets}
        editingPresetId={editingPresetId}
        setMindParam={setMindParam}
        setPresetsSaving={setPresetsSaving}
        saveThinkingRequests={saveThinkingRequests}
        cancelThinkingRequest={cancelThinkingRequest}
        saveThinkingPresets={saveThinkingPresets}
        turnExecutions={turnExecutions}
        providers={providers}
        selectedTurnId={selectedTurnId}
        setProfileSaving={setProfileSaving}
        saveProfile={saveProfile}
        state={state}
        setupSaving={setupSaving}
        profileReady={profileReady}
        lifecyclePending={lifecyclePending}
        loading={loading}
        runLifecycle={runLifecycle}
        selectedEventId={selectedEventId}
        closeSelectedEvent={closeSelectedEvent}
        selectedEvent={selectedEvent}
        eventActionPending={eventActionPending}
        acknowledge={acknowledge}
        promote={promote}
        submitAnnotation={submitAnnotation}
        annotationText={annotationText}
        changeAnnotationText={changeAnnotationText}
        annotationError={annotationError}
        annotationSubmitting={annotationSubmitting}
      />
    </section>
  );
}
