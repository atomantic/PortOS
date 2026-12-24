import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

const MAX_OUTPUT_LINES = 500;
const MAX_EVENT_LOGS = 20;
const OUTPUT_FLUSH_MS = 100;
const EMPTY_LOGS = [];
const NOOP_UNSUBSCRIBE = () => {};

/**
 * Page-scoped external pub/sub store for high-frequency Chief of Staff live
 * agent stdout buffers and daemon event logs.
 *
 * Isolating these streams from root React state lets individual AgentCard,
 * GreebleRelayBank, EventLog, and TerminalCoSPanel log views subscribe via
 * `useSyncExternalStore` without reconciling the ChiefOfStaff page shell or
 * unrelated sibling tabs/panels on every 100ms flush.
 */
export function createCosLiveStore({ maxOutputLines = MAX_OUTPUT_LINES } = {}) {
  const outputs = new Map();
  const pendingOutputs = new Map();
  const agentListeners = new Map();
  const presenceListeners = new Map();
  const eventLogListeners = new Set();
  let eventLogs = EMPTY_LOGS;
  let outputFlushTimer = null;

  const notifyListeners = (listeners) => {
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const notifyAgent = (id) => notifyListeners(agentListeners.get(id));
  const notifyPresence = (id) => notifyListeners(presenceListeners.get(id));
  const notifyEventLogs = () => notifyListeners(eventLogListeners);

  const cancelOutputFlush = () => {
    if (outputFlushTimer !== null) {
      clearTimeout(outputFlushTimer);
      outputFlushTimer = null;
    }
  };

  const discardPendingOutput = (id) => {
    if (pendingOutputs.delete(id) && pendingOutputs.size === 0) {
      cancelOutputFlush();
    }
  };

  const flushOutputs = () => {
    outputFlushTimer = null;
    if (pendingOutputs.size === 0) return;
    const batch = [...pendingOutputs];
    pendingOutputs.clear();
    for (const [id, lines] of batch) {
      const prev = outputs.get(id);
      const hadLines = (prev?.length ?? 0) > 0;
      const next = (prev || []).concat(lines).slice(-maxOutputLines);
      outputs.set(id, next);
      notifyAgent(id);
      if (!hadLines && next.length > 0) {
        notifyPresence(id);
      }
    }
  };

  const subscribeMap = (registry, id, listener) => {
    if (!id) return NOOP_UNSUBSCRIBE;
    let listeners = registry.get(id);
    if (!listeners) {
      listeners = new Set();
      registry.set(id, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) registry.delete(id);
    };
  };

  return {
    initAgentOutput(id) {
      if (!id) return;
      discardPendingOutput(id);
      const hadLines = (outputs.get(id)?.length ?? 0) > 0;
      outputs.set(id, []);
      notifyAgent(id);
      if (hadLines) notifyPresence(id);
    },

    queueAgentOutput(agentId, line, timestamp = Date.now()) {
      if (!agentId || !line) return;
      let queue = pendingOutputs.get(agentId);
      if (!queue) {
        queue = [];
        pendingOutputs.set(agentId, queue);
      }
      queue.push({ line, timestamp });
      if (outputFlushTimer === null) {
        outputFlushTimer = setTimeout(flushOutputs, OUTPUT_FLUSH_MS);
      }
    },

    evictAgentOutput(id) {
      if (!id) return;
      discardPendingOutput(id);
      if (!outputs.has(id)) return;
      const hadLines = (outputs.get(id)?.length ?? 0) > 0;
      outputs.delete(id);
      notifyAgent(id);
      if (hadLines) notifyPresence(id);
    },

    cancelPendingOutputs() {
      cancelOutputFlush();
      pendingOutputs.clear();
    },

    appendEventLog(entry) {
      eventLogs = [...eventLogs, entry].slice(-MAX_EVENT_LOGS);
      notifyEventLogs();
    },

    getAgentOutput(id) {
      return id ? outputs.get(id) : undefined;
    },

    hasAgentBuffer(id) {
      return Boolean(id && outputs.has(id));
    },

    hasAgentOutput(id) {
      return Boolean(id && (outputs.get(id)?.length ?? 0) > 0);
    },

    getEventLogs() {
      return eventLogs;
    },

    subscribeAgentOutput(id, listener) {
      return subscribeMap(agentListeners, id, listener);
    },

    subscribeAgentPresence(id, listener) {
      return subscribeMap(presenceListeners, id, listener);
    },

    subscribeEventLogs(listener) {
      eventLogListeners.add(listener);
      return () => {
        eventLogListeners.delete(listener);
      };
    },

    destroy() {
      cancelOutputFlush();
      pendingOutputs.clear();
      outputs.clear();
      agentListeners.clear();
      presenceListeners.clear();
      eventLogListeners.clear();
      eventLogs = EMPTY_LOGS;
    },
  };
}

const CosLiveStoreContext = createContext(null);

export function CosLiveStoreProvider({ store, children }) {
  return (
    <CosLiveStoreContext.Provider value={store}>
      {children}
    </CosLiveStoreContext.Provider>
  );
}

export function useCosLiveStore() {
  return useContext(CosLiveStoreContext);
}

/**
 * Subscribe to a single agent's live stdout buffer.
 * When an explicit `fallback` prop is supplied (`fallback !== undefined`),
 * skips store subscription and returns `fallback` directly.
 */
export function useAgentLiveOutput(agentId, fallback) {
  const store = useContext(CosLiveStoreContext);
  const useFallback = fallback !== undefined;

  const subscribe = useCallback((listener) => {
    if (useFallback || !store || !agentId) return NOOP_UNSUBSCRIBE;
    return store.subscribeAgentOutput(agentId, listener);
  }, [useFallback, store, agentId]);

  const getSnapshot = useCallback(() => {
    if (useFallback) return fallback;
    if (!store || !agentId) return undefined;
    return store.getAgentOutput(agentId);
  }, [useFallback, fallback, store, agentId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Boolean presence selector for a single agent: updates only when the agent
 * transitions between no output (0 lines) and active output (>=1 line).
 */
export function useAgentHasLiveOutput(agentId, fallback) {
  const store = useContext(CosLiveStoreContext);
  const useFallback = fallback !== undefined;

  const subscribe = useCallback((listener) => {
    if (useFallback || !store || !agentId) return NOOP_UNSUBSCRIBE;
    return store.subscribeAgentPresence(agentId, listener);
  }, [useFallback, store, agentId]);

  const getSnapshot = useCallback(() => {
    if (useFallback) return Boolean(fallback?.length);
    if (!store || !agentId) return false;
    return store.hasAgentOutput(agentId);
  }, [useFallback, fallback, store, agentId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Presence bitstring selector for a list of running agent IDs (`'0'`/`'1'` per
 * index). Updates only when any watched agent transitions between no output and
 * active output, never on subsequent stdout lines.
 */
export function useAgentsLiveOutputPresence(agentIds, fallbackLiveOutputs) {
  const store = useContext(CosLiveStoreContext);
  const useFallback = fallbackLiveOutputs !== undefined;

  const subscribe = useCallback((listener) => {
    if (useFallback || !store || !agentIds?.length) return NOOP_UNSUBSCRIBE;
    const unsubscribes = agentIds.map(id => store.subscribeAgentPresence(id, listener));
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [useFallback, store, agentIds]);

  const getSnapshot = useCallback(() => {
    if (!agentIds?.length) return '';
    if (useFallback) {
      return agentIds.map(id => (fallbackLiveOutputs?.[id]?.length > 0 ? '1' : '0')).join('');
    }
    if (!store) return '0'.repeat(agentIds.length);
    return agentIds.map(id => (store.hasAgentOutput(id) ? '1' : '0')).join('');
  }, [useFallback, fallbackLiveOutputs, store, agentIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribe to the Chief of Staff daemon event log stream.
 * When an explicit `fallback` prop is supplied (`fallback !== undefined`),
 * skips store subscription and returns `fallback` directly.
 */
export function useCosEventLogs(fallback) {
  const store = useContext(CosLiveStoreContext);
  const useFallback = fallback !== undefined;

  const subscribe = useCallback((listener) => {
    if (useFallback || !store) return NOOP_UNSUBSCRIBE;
    return store.subscribeEventLogs(listener);
  }, [useFallback, store]);

  const getSnapshot = useCallback(() => {
    if (useFallback) return fallback;
    if (!store) return EMPTY_LOGS;
    return store.getEventLogs();
  }, [useFallback, fallback, store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
