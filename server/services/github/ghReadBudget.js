/** GitHub primary-budget observations and temporary concurrency penalties for managed reads. */
import { createRequestAdmissionQueue } from '../../lib/requestAdmission/queue.js';

const MAX_READS = 4;
const BUDGET_BUCKETS = new Set(['core', 'graphql', 'search', 'code_search']);
const MAX_RESET_MS = 65 * 60_000;
const MAX_SCOPES = 64;

export function createGhReadBudget({ quotaFor, quotaError, now = () => Date.now(), concurrency = MAX_READS } = {}) {
  const scopes = new Map();
  const scopeFor = (key) => {
    const state = scopes.get(key) || { buckets: new Map(), limit: MAX_READS, successes: 0 };
    scopes.delete(key);
    scopes.set(key, state);
    if (scopes.size > MAX_SCOPES) scopes.delete(scopes.keys().next().value);
    return state;
  };

  const queue = createRequestAdmissionQueue({ concurrency, now, inspect(meta, at, active) {
    const until = quotaFor(meta, at);
    if (until > at) return { error: quotaError(until) };
    const scope = scopes.get(meta.key);
    if (!scope) return null;
    const bucket = scope.buckets.get(meta.budgetResource);
    if (bucket && bucket.resetAt > at) {
      const reserve = meta.interactive ? 0 : Math.min(10, Math.max(1, Math.floor(bucket.limit * 0.1)));
      if (bucket.remaining <= reserve) return { error: quotaError(bucket.resetAt) };
      if (!meta.interactive && bucket.remaining < Math.max(reserve + 1, Math.floor(bucket.limit * 0.1))
        && bucket.nextRead > at) return { retryAt: bucket.nextRead };
    }
    if (scope.limit < MAX_READS && [...active].filter(read => read.key === meta.key).length >= scope.limit) {
      return { blocked: true };
    }
    return null;
  } });

  function observe(key, name, { remaining, resetAt, limit }, at = now()) {
    if (!BUDGET_BUCKETS.has(name) || !Number.isSafeInteger(limit) || limit < 1
      || !Number.isSafeInteger(remaining) || remaining < 0 || remaining > limit
      || !Number.isFinite(resetAt) || resetAt <= at || resetAt > at + MAX_RESET_MS) return;
    const buckets = scopeFor(key).buckets;
    const old = buckets.get(name);
    if (old && old.resetAt > resetAt) return;
    // Out-of-order responses cannot mint capacity in an already-observed window.
    const available = old?.resetAt === resetAt ? Math.min(old.remaining, remaining) : remaining;
    buckets.set(name, { remaining: available, limit, resetAt, nextRead: old?.resetAt === resetAt ? old.nextRead : 0 });
    queue.nudge();
  }

  function run(meta, job) {
    return queue.run(meta, () => {
      const bucket = scopes.get(meta.key)?.buckets.get(meta.budgetResource);
      const at = now();
      if (bucket && bucket.resetAt > at) {
        // A managed CLI command can issue multiple API requests; this is a
        // conservative local debit between authoritative GitHub observations.
        bucket.remaining -= 1;
        bucket.nextRead = at + Math.min(3000, Math.ceil((bucket.resetAt - at) / Math.max(1, bucket.remaining)));
      }
      return job();
    });
  }

  function penalize(key) {
    const scope = scopeFor(key);
    scope.limit = Math.max(1, Math.floor(scope.limit / 2));
    scope.successes = 0;
  }

  function succeeded(key) {
    const scope = scopes.get(key);
    if (!scope || scope.limit >= MAX_READS) return;
    if (++scope.successes === 4) {
      scope.limit += 1;
      scope.successes = 0;
    }
  }

  function snapshot() {
    const at = now();
    let waitingForReset = 0;
    const budgets = new Map();
    for (const scope of scopes.values()) {
      for (const [resource, bucket] of scope.buckets) {
        if (bucket.resetAt <= at) continue;
        if (bucket.remaining <= Math.min(10, Math.max(1, Math.floor(bucket.limit * 0.1)))) waitingForReset++;
        const previous = budgets.get(resource);
        if (!previous || bucket.remaining / bucket.limit < previous.remaining / previous.limit) {
          budgets.set(resource, { resource, remaining: bucket.remaining, limit: bucket.limit,
            resetAt: new Date(bucket.resetAt).toISOString() });
        }
      }
    }
    return { ...queue.counts(), waitingForReset, budgets: [...budgets.values()] };
  }

  return { run, observe, succeeded, penalize, snapshot, clear: () => scopes.clear() };
}
