/**
 * Resume a Persistent Mind wake held on a stopped local runtime once that exact runtime serves the configured model.
 *
 * Readiness is re-checked by listing models only — never a turn, a generation, a runtime start, an install or another
 * route. A matching runtime-ready event re-checks at once; otherwise a bounded backoff timer does. Recovery then
 * revalidates the hold under the state lock (same provider, model, role and grants, still paused under the wait reason,
 * supervisor and global autonomy running) and schedules the existing pending wake once, which still passes every normal
 * admission check. A changed route, a revoked or disabled profile, or a missing model ends the hold with a visible
 * reason instead, leaving the explicit resume to the user.
 */
import { createHash } from 'node:crypto';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { canonicalStringify } from '../../lib/objects.js';
import { normalizePersistentMindMaintainer } from '../../lib/persistent/persistentMindMaintainer.js';
import { normalizePersistentMindProfile } from '../../lib/persistent/persistentMindProfile.js';
import { normalizePersistentMindState } from '../../lib/persistent/persistentMind.js';
import { activeLocalRuntimeWait, localRuntimeProbeDelayMs } from '../../lib/persistent/persistentMindLocalRuntimeWait.js';
import { isDaemonRunning, loadState } from '../cos/cosState.js';
import { emitLog } from '../cos/cosEvents.js';
import { schedule, cancel } from '../eventScheduler.js';
import { persistentMindCapabilityGrantFingerprint } from './persistentMindCallGuard.js';
import { resolvePersistentMindProfile } from './persistentMindProfile.js';

export const PERSISTENT_MIND_LOCAL_RUNTIME_PROBE_EVENT_ID = 'cos-persistent-mind-local-runtime-probe';

/**
 * Fingerprint of the config a held wake was refused under: the home route, the maintainer role and the capability
 * grants. Cadence is left out, so changing the wake interval while waiting does not end the hold.
 */
export function persistentMindLocalRuntimeWaitFingerprint(config) {
  const { enabled, providerId, model, effort, allowSandboxedProviderTools, thinkingInterface } = normalizePersistentMindProfile(config?.persistentMindProfile);
  return createHash('sha256').update(canonicalStringify({
    route: { enabled, providerId, model, effort, allowSandboxedProviderTools, thinkingInterface },
    maintainer: normalizePersistentMindMaintainer(config?.persistentMindMaintainer),
    grants: persistentMindCapabilityGrantFingerprint(config?.persistentMindCapabilities),
  }) ?? '').digest('hex');
}

const sameWait = (a, b) => Boolean(a && b) && a.fingerprint === b.fingerprint && a.since === b.since;
const autonomyRunning = (root) => !root?.paused && getDomainMode(root?.config, 'cos') === 'execute';
const probeCatalog = async (args) => (await import('./persistentMindMaintainerInference.js')).probeLocalMaintainerCatalog(args);

export function createLocalRuntimeRecovery({
  isStopping, mutateMindState, armWatchdog, scheduleNextWake, emitMindStatus,
  resolveProfile = resolvePersistentMindProfile, probe = probeCatalog,
}) {
  let attempt = 0;
  let inFlight = null;
  let rerun = false;

  function resetLocalRuntimeProbe() {
    cancel(PERSISTENT_MIND_LOCAL_RUNTIME_PROBE_EVENT_ID);
    attempt = 0;
  }

  function scheduleLocalRuntimeProbe(nextAttempt = 0) {
    if (isStopping() || !isDaemonRunning()) return;
    attempt = Math.max(0, Number.isFinite(nextAttempt) ? Math.floor(nextAttempt) : 0);
    cancel(PERSISTENT_MIND_LOCAL_RUNTIME_PROBE_EVENT_ID);
    schedule({
      id: PERSISTENT_MIND_LOCAL_RUNTIME_PROBE_EVENT_ID,
      type: 'once',
      delayMs: Math.max(1, localRuntimeProbeDelayMs(attempt)),
      handler: async () => {
        try {
          await checkPersistentMindLocalRuntimeRecovery();
        } catch (error) {
          console.error(`❌ Persistent mind local runtime probe failed: ${error.message}`);
          scheduleLocalRuntimeProbe(attempt + 1);
        }
      },
      metadata: { description: 'Persistent CoS mind local runtime readiness probe', attempt },
    });
  }

  // The hold stays paused; only its reason changes, so the user decides whether to resume on the new terms.
  async function endWait(wait, reason) {
    const result = await mutateMindState((current) => (sameWait(activeLocalRuntimeWait(current), wait)
      ? { mind: { ...current, pauseReason: reason, lastError: reason, localRuntimeWait: null }, value: true }
      : { mind: current, value: false }));
    resetLocalRuntimeProbe();
    if (result.value) {
      emitMindStatus(result.state);
      console.log(`⏸️ Persistent mind local runtime wait ended: ${reason}`);
    }
    return { recovered: false, ended: result.value === true, reason };
  }

  async function checkOnce() {
    const root = await loadState();
    const wait = activeLocalRuntimeWait(normalizePersistentMindState(root.persistentMind));
    if (!wait) {
      resetLocalRuntimeProbe();
      return { recovered: false, ignored: true };
    }
    const mind = normalizePersistentMindState(root.persistentMind);
    if (isStopping() || !isDaemonRunning() || !mind.enabled || !mind.started) {
      return { recovered: false, reason: 'supervisor-inactive' };
    }
    if (!autonomyRunning(root)) {
      scheduleLocalRuntimeProbe(attempt + 1);
      return { recovered: false, waiting: true, reason: 'autonomy-paused' };
    }
    if (persistentMindLocalRuntimeWaitFingerprint(root.config) !== wait.fingerprint) {
      return endWait(wait, 'The Persistent Mind route, maintainer role or grants changed while it waited for the local runtime; resume it to continue on the new settings.');
    }
    const profile = await resolveProfile(root.config?.persistentMindProfile);
    if (!profile?.ok) {
      return endWait(wait, `The local runtime wait ended because the pinned route is refused: ${String(profile?.error || 'unavailable').slice(0, 300)}`);
    }
    if (profile.provider?.id !== wait.providerId || profile.model !== wait.model) {
      return endWait(wait, 'The Persistent Mind route changed while it waited for the local runtime; resume it to continue on the new route.');
    }
    const checked = await probe({ provider: profile.provider, model: profile.model });
    if (checked?.status === 'unavailable' && checked.runtime?.kind === wait.runtimeKind) {
      scheduleLocalRuntimeProbe(attempt + 1);
      return { recovered: false, waiting: true, reason: 'still-unavailable' };
    }
    if (checked?.status === 'missing-model') {
      return endWait(wait, `${wait.runtimeLabel || 'The local runtime'} is running without the configured model; select an installed model, then resume Persistent Mind.`);
    }
    if (checked?.status !== 'ready' || checked.runtime?.kind !== wait.runtimeKind) {
      return endWait(wait, 'The Persistent Mind route no longer uses the local runtime it waited for; resume it to continue on the new route.');
    }

    const result = await mutateMindState((current, currentRoot) => {
      const held = activeLocalRuntimeWait(current);
      if (!sameWait(held, wait) || current.activeTurn || !current.enabled || !current.started
          || isStopping() || !isDaemonRunning() || !autonomyRunning(currentRoot)
          || persistentMindLocalRuntimeWaitFingerprint(currentRoot.config) !== wait.fingerprint) {
        return { mind: current, value: false };
      }
      // The held wake is already queued (`parkActiveTurn` requeued it); nothing new is created here.
      return {
        mind: { ...current, status: 'waiting', pauseReason: null, lastError: null, nextEligibleWakeAt: null, localRuntimeWait: null },
        value: true,
      };
    });
    if (!result.value) {
      // A change under the lock: the next check ends or ignores the hold, or waits out a global pause.
      if (activeLocalRuntimeWait(result.state)) scheduleLocalRuntimeProbe(attempt + 1);
      else resetLocalRuntimeProbe();
      return { recovered: false, reason: 'state-changed' };
    }
    resetLocalRuntimeProbe();
    armWatchdog();
    await scheduleNextWake();
    emitMindStatus(result.state);
    emitLog('info', `Persistent mind resumed its held wake after ${wait.runtimeLabel || wait.runtimeKind} started`, { runtime: wait.runtimeKind });
    return { recovered: true };
  }

  /**
   * Single-flight: concurrent triggers share one check. A trigger that lands while a check is already past its catalog
   * read runs one more pass, so a runtime that came up mid-check is never missed.
   */
  function checkPersistentMindLocalRuntimeRecovery() {
    if (inFlight) {
      rerun = true;
      return inFlight;
    }
    inFlight = (async () => {
      let result;
      do {
        rerun = false;
        result = await checkOnce();
      } while (rerun && result.waiting);
      return result;
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  /** Runtime-ready listener: only the runtime the hold names triggers an immediate re-check. */
  async function handleLocalRuntimeReady({ kind } = {}) {
    try {
      const wait = activeLocalRuntimeWait(normalizePersistentMindState((await loadState()).persistentMind));
      if (!wait || wait.runtimeKind !== kind) return;
      await checkPersistentMindLocalRuntimeRecovery();
    } catch (error) {
      console.error(`❌ Persistent mind local runtime recovery failed: ${error.message}`);
    }
  }

  return { resetLocalRuntimeProbe, scheduleLocalRuntimeProbe, checkPersistentMindLocalRuntimeRecovery, handleLocalRuntimeReady };
}
