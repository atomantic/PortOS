/**
 * Live progress derivation for a Persistent Mind turn (#7409).
 *
 * The Mind page used to render one indefinite three-dot indicator for every
 * non-idle state, so "healthy but slow local inference", "the turn wedged and
 * the watchdog has not noticed yet", and "the provider hit a quota and the mind
 * auto-paused" all looked identical. Everything needed to tell them apart is
 * already reported — `GET /mind/runtime` carries turn freshness measured
 * against the SERVER clock plus the usage-limit probe schedule, and the public
 * state carries the pause fields — so this module only has to read them.
 *
 * Two rules the callers depend on:
 *   - Turn freshness is taken from the runtime snapshot ONLY when its `turnId`
 *     matches the claimed turn. A snapshot from the previous turn would
 *     otherwise date a fresh turn and read as stalled.
 *   - A missing measurement renders nothing rather than zero. "Not reported"
 *     and "zero elapsed" are different answers; collapsing them would show a
 *     just-started turn as having no heartbeat.
 *
 * Privacy: every string here is derived from status enums and durations. No
 * provider reasoning, prompt text, or trajectory payload crosses into it — the
 * hidden chain-of-thought boundary stays exactly where `persistentMindVisibility`
 * put it.
 */

import { formatDurationMs } from './formatters.js';

/** Turn stages the trajectory can pin, newest event wins. */
const STAGE_LABELS = {
  'mind.wake': 'Preparing context',
  'mind.model.request': 'Waiting on the model',
  'mind.model.result': 'Reading the model response',
  'mind.capability.request': 'Running a granted action',
  'mind.capability.result': 'Reading the action result',
  'mind.thought': 'Continuing after a working note',
  'mind.working-note': 'Continuing after a working note',
  'mind.model.call': 'Processing the model result',
  'mind.memory.candidate': 'Proposing a memory',
  'mind.memory.created': 'Saving a memory',
};

// Only the statuses that answer "is the local runtime actually processing?".
// `provider-managed` and `unconfigured` map to nothing on purpose: there is no
// local residency to report, and inventing a clause would imply otherwise.
const RESIDENCY_LABELS = {
  loaded: 'model loaded',
  'not-loaded': 'loading model',
  unknown: 'local runtime unreachable',
};

const trimmed = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/**
 * The runtime snapshot for THIS turn, or null when it describes another one.
 * A turn with no id (state still loading) never matches.
 */
export function mindTurnRuntimeSnapshot(state, runtime) {
  const turnId = trimmed(state?.activeTurnId);
  const inference = runtime?.inference;
  if (!turnId || !inference?.active || trimmed(inference.turnId) !== turnId) return null;
  return inference;
}

/** Newest trajectory stage for the claimed turn, or null when none is pinned. */
export function mindTurnStage(state, events) {
  const turnId = trimmed(state?.activeTurnId);
  if (!turnId || !Array.isArray(events)) return null;
  let best = null;
  for (const event of events) {
    if (event?.turnId !== turnId || (!STAGE_LABELS[event.kind] && event.kind !== 'mind.model.progress')) continue;
    // `sequence` is the trajectory's own monotonic order; a bare array position
    // would be wrong after a merge that backfilled an older page.
    if (best === null || (event.sequence ?? -1) >= (best.sequence ?? -1)) best = event;
  }
  if (best?.kind === 'mind.model.progress') return mindModelProgressLabel(best.data);
  return best ? STAGE_LABELS[best.kind] : null;
}

const MODEL_PURPOSE = {
  summary: 'Updating context summary',
  journal: 'Updating the decision journal',
  turn: 'Waiting for model output',
  'tool-round': 'Continuing with action results',
};

export function mindModelProgressLabel(data) {
  if (data?.stage === 'shell') return 'Provider terminal is open';
  if (data?.stage === 'reasoning') return 'Model is reasoning';
  if (data?.stage === 'output') return 'Provider output is arriving';
  if (data?.stage !== 'starting') return null;
  return Object.hasOwn(MODEL_PURPOSE, data.purpose) ? MODEL_PURPOSE[data.purpose] : 'Calling the model';
}

/**
 * The live TUI shell of the active turn's current model call, or null once that
 * call has a receipt (the provider session is gone) or no call opened one.
 */
export function activeMindShellSessionId(events, activeTurnId) {
  const turnId = trimmed(activeTurnId);
  if (!turnId || !Array.isArray(events)) return null;
  let shell = null;
  for (const event of events) {
    if (event?.turnId !== turnId) continue;
    if (event.kind === 'mind.model.progress' && event.data?.stage === 'shell' && trimmed(event.data.shellSessionId)
      && (shell === null || (event.sequence ?? -1) >= (shell.sequence ?? -1))) shell = event;
  }
  const sessionId = shell ? trimmed(shell.data.shellSessionId) : null;
  if (!sessionId) return null;
  const settled = events.some((event) => event?.kind === 'mind.model.call' && event.data?.runId === sessionId);
  return settled ? null : sessionId;
}

/**
 * The one phrasing of a blocked/stalled turn, so the header pill and the chat
 * indicator cannot drift apart on wording.
 *
 * @param {object} progress — a `describeMindTurnProgress` result
 * @param {(iso: string) => string} formatRetry — renders `retryAt` as a relative span
 */
export function mindTurnHeadline(progress, formatRetry) {
  if (progress.phase === 'stalled') return 'Stalled, checking…';
  if (progress.phase !== 'blocked') return null;
  const reason = progress.reason || 'Blocked';
  return progress.retryAt ? `${reason} · retry ${formatRetry(progress.retryAt)}` : reason;
}

/**
 * Describe what the mind is doing right now.
 *
 * @param {object} args
 * @param {object|null} args.state — public persistent-mind state
 * @param {object|null} args.runtime — `GET /mind/runtime` snapshot
 * @param {Array|null} args.events — visible trajectory events
 * @param {number} args.snapshotAgeMs — local time since the runtime sample arrived
 * @returns {{phase: 'thinking'|'stalled'|'blocked'|'idle', busy: boolean,
 *   stage: string|null, elapsedMs: number|null, retryAt: string|null,
 *   reason: string|null, detail: string|null}}
 */
export function describeMindTurnProgress({ state, runtime, events, snapshotAgeMs = 0 } = {}) {
  const inference = mindTurnRuntimeSnapshot(state, runtime);
  const elapsedMs = Number.isFinite(inference?.elapsedMs) ? inference.elapsedMs + snapshotAgeMs : null;
  const heartbeatAgeMs = Number.isFinite(inference?.heartbeatAgeMs) ? inference.heartbeatAgeMs : null;
  const thinking = state?.status === 'thinking' && Boolean(trimmed(state?.activeTurnId));
  // A degraded/interrupted wake is as opaque as a quota pause: both stop making
  // progress and both retry on their own, so both get the retry time inline.
  const blocked = state?.usageLimited === true
    || state?.contextBudgetBlocked === true
    || ['degraded', 'interrupted'].includes(state?.status);
  const stalled = thinking && inference?.heartbeatStale === true;
  const phase = blocked ? 'blocked' : stalled ? 'stalled' : thinking ? 'thinking' : 'idle';
  const busy = phase === 'thinking' || phase === 'stalled';

  const parts = [];
  if (busy) {
    if (elapsedMs !== null) parts.push(formatDurationMs(elapsedMs));
    if (heartbeatAgeMs !== null) {
      parts.push(stalled
        ? `no heartbeat for ${formatDurationMs(heartbeatAgeMs)}`
        : `heartbeat ${formatDurationMs(heartbeatAgeMs)} ago`);
    }
    const residency = RESIDENCY_LABELS[inference?.residency?.status];
    if (residency) parts.push(residency);
  }

  return {
    phase,
    busy,
    stage: busy ? mindTurnStage(state, events) : null,
    elapsedMs: busy ? elapsedMs : null,
    // Each block reads its OWN retry axis. A usage-limit autopause clears
    // `nextEligibleWakeAt` (no backoff gate, no failureCount climb), so its
    // schedule lives only in the readiness probe; a degraded wake sets the
    // backoff gate and has no probe. Reading the probe for both would let a
    // leftover quota schedule stand in for a degraded wake's real retry.
    retryAt: phase !== 'blocked' ? null
      : state?.usageLimited === true
        ? trimmed(runtime?.usageLimitRetryAt)
        // Context-budget autopauses clear nextEligibleWakeAt and do not probe;
        // never invent a retry time that would imply the mind will recover alone.
        : state?.contextBudgetBlocked === true
          ? null
          : trimmed(state?.nextEligibleWakeAt),
    reason: phase === 'blocked' ? trimmed(state?.pauseReason) : null,
    detail: parts.length > 0 ? parts.join(' · ') : null,
  };
}

/**
 * Advance a base `describeMindTurnProgress` snapshot by a local elapsed delta
 * in O(1) time without rescanning trajectory events.
 *
 * @param {object|null|undefined} progress — base progress from `describeMindTurnProgress`
 * @param {number} snapshotAgeMs — local milliseconds elapsed since the runtime sample arrived
 */
export function applyTurnProgressAge(progress, snapshotAgeMs = 0) {
  if (!progress?.busy || !Number.isFinite(progress.elapsedMs)) return progress;
  const age = Number.isFinite(snapshotAgeMs) && snapshotAgeMs > 0 ? snapshotAgeMs : 0;
  if (age === 0) return progress;
  const nextElapsedMs = progress.elapsedMs + age;
  const prevLabel = formatDurationMs(progress.elapsedMs);
  const nextLabel = formatDurationMs(nextElapsedMs);
  let detail = progress.detail;
  if (typeof detail === 'string') {
    if (detail === prevLabel) detail = nextLabel;
    else if (detail.startsWith(`${prevLabel} · `)) detail = `${nextLabel}${detail.slice(prevLabel.length)}`;
  } else {
    detail = nextLabel;
  }
  return { ...progress, elapsedMs: nextElapsedMs, detail };
}

const TERMINAL_TURN_KINDS = new Set(['mind.turn.completed', 'mind.failed', 'mind.paused']);

const nonNegativeFinite = (value) => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
);

/**
 * How long a Persistent Mind turn operated in milliseconds, or null when no
 * reliable measurement exists.
 *
 * Priority:
 *  1. Active turn: live server-clock elapsed time from `progress.elapsedMs`
 *     (never subtracted against the browser clock).
 *  2. Terminal event's server-measured `data.elapsedMs`, when present; a
 *     terminal event flagged `data.elapsedUnknown` is unknown (null).
 *  3. Server-clock span from start (`mind.wake` / `mind.model.request`) to
 *     terminal event (`mind.turn.completed` / `mind.failed` / `mind.paused`),
 *     covering historical turns written before `data.elapsedMs` existed.
 *  4. Fallback sum of measured `mind.model.call` receipts when a settled
 *     turn has no start/end span in the visible window.
 */
export function mindTurnActivityRuntimeMs(activity, { progress = null, settledEvent = null } = {}) {
  if (progress?.busy === true) return nonNegativeFinite(progress.elapsedMs);
  const entries = Array.isArray(activity) ? activity : [];
  const terminal = entries.findLast((entry) => TERMINAL_TURN_KINDS.has(entry?.kind))
    || (TERMINAL_TURN_KINDS.has(settledEvent?.kind) ? settledEvent : null);
  // A turn orphaned by a restart has no trustworthy end: the terminal event
  // time is the recovery time, so any span from it would include downtime.
  if (terminal?.data?.elapsedUnknown === true) return null;
  const recorded = nonNegativeFinite(terminal?.data?.elapsedMs);
  if (recorded !== null) return recorded;

  const start = entries.find((entry) => entry?.kind === 'mind.wake')
    || entries.find((entry) => entry?.kind === 'mind.model.request');
  if (start && terminal) {
    const startMs = Date.parse(start.at);
    const endMs = Date.parse(terminal.at);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return endMs - startMs;
    }
  }

  const measuredCalls = entries
    .filter((entry) => entry?.kind === 'mind.model.call')
    .map((entry) => nonNegativeFinite(entry.data?.elapsedMs))
    .filter((ms) => ms !== null);
  return measuredCalls.length > 0
    ? measuredCalls.reduce((total, ms) => total + ms, 0)
    : null;
}

/**
 * Format a turn's runtime for the Turn activity header, or null when unmeasured.
 * Uses `formatDurationMs` for whole seconds and up (matching live progress
 * detail and CoS agent runtimes) and exact ms for sub-second settled turns so
 * a 450ms turn never reads as "0s".
 */
export function formatMindTurnRuntime(ms, { active = false } = {}) {
  const valid = nonNegativeFinite(ms);
  if (valid === null) return null;
  if (!active && valid > 0 && valid < 1000) return `${Math.round(valid)}ms`;
  return formatDurationMs(valid);
}
