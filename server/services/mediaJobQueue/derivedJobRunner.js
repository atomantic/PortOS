/** Run derived media jobs with one cancellation handle and one terminal event per job. */

export function createDerivedJobRunner({ label, events, run, started }) {
  const active = new Map();

  function cancel(jobId) {
    const entry = active.get(jobId);
    if (!entry?.cancelable) return false;
    entry.controller.abort();
    return true;
  }

  async function start(jobId, params) {
    if (active.has(jobId)) return null;
    const controller = new AbortController();
    const { signal } = controller;
    const entry = { controller, cancelable: true };
    active.set(jobId, entry);
    const emit = (type, payload) => events.emit(type, { ...payload, generationId: jobId });
    let result;
    let failure;
    try {
      emit('started', started?.(jobId, params));
      result = await run({
        jobId, params, signal,
        emitProgress: payload => emit('progress', payload),
        // A worker can close cancellation when an admitted write must finish.
        beginPublication: () => {
          signal.throwIfAborted();
          entry.cancelable = false;
        },
      });
    } catch (err) {
      failure = signal.aborted ? 'Canceled while running' : (err?.message || `${label} failed`);
      if (signal.aborted) console.log(`🛑 ${label} canceled [${jobId.slice(0, 8)}]: ${failure}`);
      else console.error(`❌ ${label} failed [${jobId.slice(0, 8)}]: ${failure}`);
    } finally {
      active.delete(jobId);
    }
    // The dispatcher consumes failed events for both errors and canceled runs.
    if (failure) {
      emit('failed', { error: failure });
      return null;
    }
    emit('completed', result);
    return result;
  }

  return { start, cancel, isActive: jobId => active.has(jobId) };
}
