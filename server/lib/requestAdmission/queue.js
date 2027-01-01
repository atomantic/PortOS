/** In-memory async request admission with priority, bounded slots, and a provider-owned eligibility decision. */

export function createRequestAdmissionQueue({ concurrency, inspect, now = () => Date.now(), fairnessMs = 15_000 }) {
  const pending = [];
  const active = new Set();
  let timer;
  let draining = false;

  function drain() {
    if (draining) return;
    draining = true;
    clearTimeout(timer);
    try {
      const at = now();
      let wakeAt = Infinity;
      const rank = job => job.meta.interactive || at - job.enqueuedAt >= fairnessMs ? 0 : 1;
      for (const job of [...pending].sort((a, b) => rank(a) - rank(b))) {
        const verdict = inspect(job.meta, at, active);
        if (verdict?.error) {
          pending.splice(pending.indexOf(job), 1);
          job.reject(verdict.error);
        } else if (verdict?.retryAt > at) {
          wakeAt = Math.min(wakeAt, verdict.retryAt);
        } else if (!verdict?.blocked && active.size < concurrency) {
          pending.splice(pending.indexOf(job), 1);
          active.add(job.meta);
          const release = () => { active.delete(job.meta); drain(); };
          // Start synchronously once admitted; release on either outcome.
          let running;
          try { running = job.run(); }
          catch (error) { running = Promise.reject(error); }
          Promise.resolve(running).then(
            value => { release(); job.resolve(value); },
            error => { release(); job.reject(error); },
          );
        }
      }
      if (Number.isFinite(wakeAt)) {
        timer = setTimeout(drain, Math.max(1, wakeAt - now()));
        timer.unref?.();
      }
    } finally {
      draining = false;
    }
  }

  return {
    run(meta, run) {
      return new Promise((resolve, reject) => {
        pending.push({ meta: { ...meta }, run, resolve, reject, enqueuedAt: now() });
        drain();
      });
    },
    nudge: drain,
    counts: () => ({ active: active.size, queued: pending.length }),
  };
}
