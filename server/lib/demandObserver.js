/**
 * Demand-driven observer state machine shared by socket-backed status and
 * readiness observers. Zero service imports keep leaf callers decoupled.
 *
 * Owns subscriber-counted polling, unref'd timer scheduling, in-flight probe
 * deduplication, mutation revision fencing, post-stop() generation suppression,
 * volatile-key signature stripping, and connected-socket broadcasts.
 */

export const DEFAULT_VOLATILE_KEYS = Object.freeze([
  'timestamp',
  'checkedAt',
  'responseTime',
  'latencyMs',
  'uptime',
  'uptimeFormatted',
]);

/** Build a JSON signature function that omits volatile clock/latency keys. */
export function createJsonSignature(volatileKeys = DEFAULT_VOLATILE_KEYS) {
  const excluded = volatileKeys?.length ? new Set(volatileKeys) : null;
  return (value) => JSON.stringify(
    value,
    excluded ? (key, item) => (excluded.has(key) ? undefined : item) : undefined,
  );
}

/** Emit an event with payload to every currently connected subscriber socket. */
export function broadcastToSet(subscribers, event, payload = {}) {
  for (const socket of subscribers) {
    if (!socket?.connected) continue;
    socket.emit(event, payload);
  }
}

/**
 * Create a demand-driven observer that runs only while subscribers are active.
 *
 * @param {object} options
 * @param {number} [options.intervalMs=20000] Polling interval while subscribed.
 * @param {(ctx: { fresh: boolean }) => Promise<*>} options.probe Read-only probe.
 * @param {(value: *) => string} [options.signature] Canonical change signature.
 * @param {(err: Error) => string} [options.errorSignature] Signature for probe errors.
 * @param {(change: object) => void} [options.onChange] Invoked when signature changes.
 * @param {(sample: { value?: *, error?: Error }) => void} [options.onSample] Invoked for every committed sample.
 * @param {() => void} [options.onStop] Invoked when the last subscriber leaves or stop() runs.
 * @param {(err: Error) => void} [options.onError] Invoked if background observation fails unexpectedly.
 * @param {Set<*>} [options.subscribers] Optional externally owned subscriber Set.
 * @param {boolean} [options.emitInitial=false] Emit onChange for the initial baseline sample too.
 * @param {boolean} [options.cache=false] Serve recent samples within intervalMs for non-fresh reads.
 * @param {boolean} [options.cacheWithoutSubscribers=false] Allow cached reads even with 0 subscribers.
 * @param {() => number} [options.getRevision] Optional external monotonic revision counter.
 */
export function createDemandObserver({
  intervalMs = 20_000,
  probe,
  signature = createJsonSignature(),
  errorSignature = () => 'probe-unavailable',
  onChange,
  onSample,
  onStop,
  onError,
  subscribers = new Set(),
  emitInitial = false,
  cache = false,
  cacheWithoutSubscribers = false,
  getRevision,
}) {
  let pending = null;
  let pendingFresh = false;
  let directReadWaiters = 0;
  let sample = null;
  let sampled = false;
  let sampledAt = 0;
  let revision = 0;
  let generation = 0;
  let timer = null;
  let lastSignature;
  let lastValue;

  const currentRevision = () => `${revision}:${getRevision ? getRevision() : 0}`;

  const clearTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const schedule = () => {
    if (!subscribers.size || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      observe({ fresh: true });
    }, intervalMs);
    timer.unref?.();
  };

  const runRead = ({ fresh = false, direct = true } = {}) => {
    if (pending) {
      // A forced reconcile must not inherit a cache-backed probe already in flight.
      if (fresh && !pendingFresh) {
        pendingFresh = true;
        revision += 1;
      }
      if (!direct) return pending;
      directReadWaiters += 1;
      return pending.finally(() => { directReadWaiters -= 1; });
    }

    const cacheAllowed = cache && (cacheWithoutSubscribers || subscribers.size > 0);
    if (!fresh && cacheAllowed && sampled && Date.now() - sampledAt < intervalMs) {
      // A first subscriber served from a sample read before it joined still needs polling.
      schedule();
      return sample.ok ? Promise.resolve(sample.value) : Promise.reject(sample.error);
    }

    pendingFresh = fresh;
    if (direct) directReadWaiters += 1;

    const run = Promise.resolve().then(async () => {
      let outcome;
      let attemptGeneration;
      let retry;
      do {
        const startedRevision = currentRevision();
        attemptGeneration = generation;
        outcome = await Promise.resolve()
          .then(() => probe({ fresh: pendingFresh }))
          .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

        const revisionChanged = startedRevision !== currentRevision();
        const generationChanged = attemptGeneration !== generation;
        // Retry a superseded probe while a subscriber or HTTP waiter needs the fresh state;
        // if the last subscriber left without an active waiter, let the stale probe drain.
        retry = (revisionChanged && (subscribers.size > 0 || directReadWaiters > 0))
          || (generationChanged && subscribers.size > 0);
      } while (retry);

      // Post-stop() generation suppression: a probe settling after the last
      // subscriber left must not repopulate cached state or trigger notifications.
      if (attemptGeneration === generation) {
        const nextSignature = outcome.ok ? signature(outcome.value) : errorSignature(outcome.error);
        const previousSignature = lastSignature;
        const previousValue = lastValue;
        sample = outcome;
        sampled = true;
        sampledAt = Date.now();
        onSample?.(outcome.ok ? { value: outcome.value } : { error: outcome.error });
        if (nextSignature !== previousSignature) {
          lastSignature = nextSignature;
          lastValue = outcome.ok ? outcome.value : undefined;
          if (emitInitial || previousSignature !== undefined) {
            onChange?.({
              value: outcome.ok ? outcome.value : undefined,
              error: outcome.ok ? undefined : outcome.error,
              signature: nextSignature,
              previousValue,
              previousSignature,
              subscribers,
            });
          }
        }
      }

      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    }).finally(() => {
      pending = null;
      pendingFresh = false;
      schedule();
    });

    pending = run;
    return direct
      ? run.finally(() => { directReadWaiters -= 1; })
      : run;
  };

  function observe({ fresh = true } = {}) {
    if (!subscribers.size) return;
    runRead({ fresh, direct: false }).catch((err) => {
      // Expected probe rejections are recorded in signature state; only
      // notify onError if a caller explicitly handles observer errors.
      onError?.(err);
    });
  }

  function read(opts) {
    return runRead({ ...opts, direct: true });
  }

  function invalidate() {
    revision += 1;
    sampled = false;
    sampledAt = 0;
    if (pending) pendingFresh = true;
    clearTimer();
    if (subscribers.size) observe({ fresh: true });
  }

  function stop() {
    generation += 1;
    clearTimer();
    sample = null;
    sampled = false;
    sampledAt = 0;
    lastSignature = undefined;
    lastValue = undefined;
    onStop?.();
  }

  function subscribe(socket, { fresh = false } = {}) {
    const first = !subscribers.size;
    subscribers.add(socket);
    if (!fresh || first) observe({ fresh });
    return first;
  }

  function unsubscribe(socket) {
    if (!subscribers.delete(socket) || subscribers.size) return false;
    stop();
    return true;
  }

  function reset() {
    subscribers.clear();
    stop();
  }

  return {
    subscribers,
    read,
    observe,
    invalidate,
    stop,
    reset,
    subscribe,
    unsubscribe,
    isPending: () => pending !== null,
  };
}
