/** Capture, relaunch and restore managed llama-server configurations for tuning sweeps and alias changes. */

import { PORTS } from '../lib/ports.js';
import { getNavPageForPath, RUNTIMES_PAGE_BREADCRUMB } from '../lib/navManifest.js';
import { LOCAL_RUNTIME_MANAGE_URLS } from '../lib/localProviderRuntime.js';
import { tuningSpecsFor } from '../lib/localModelTuning.js';
import {
  llamaLaunchState, readLlamaServerLaunch, startLlamaServerUnlocked, stopLlamaServerUnlocked,
  relaunchWithConfig, waitForPortRelease, readLlamaServerStatusRetrying,
} from './llamaServerLifecycle.js';

// llama.cpp exposes just its --alias to providers. Only rename managed
// launches, retaining their weights and the baseline for later assessments.
export async function relaunchLlamaServerWithAliasUnlocked(alias) {
  const wanted = String(alias ?? '').trim();
  if (!wanted) return { applied: false, reason: 'No model id was given to serve under.', config: null };

  const { managed, config, readFailed } = await readLlamaServerLaunch();
  if (readFailed) {
    return {
      applied: false,
      retryable: true,
      reason: 'PortOS could not read PM2 to find out what llama-server is running. Try again in a moment.',
      config: null,
    };
  }
  if (!managed || !config?.model) {
    const page = getNavPageForPath(LOCAL_RUNTIME_MANAGE_URLS.llama)?.breadcrumb;
    return {
      applied: false,
      reason: `llama-server is not running under PortOS, so its launch line is not PortOS's to change. ${page ? `Start it from ${page}` : 'Start it'}, or add \`--alias ${wanted}\` to your own launch line.`,
      config: null,
    };
  }
  if (config.alias === wanted) return { applied: null, reason: null, config };

  const baseline = llamaLaunchState.preTuningConfig;
  console.log(`🦙 llama-server: relaunching to answer as ${wanted} (was ${config.alias || 'unset'})`);
  const outcome = await relaunchWithConfig({ ...config, alias: wanted }, config);
  // A later untuned assessment must honor a successful rename.
  llamaLaunchState.preTuningConfig = outcome.ok && baseline ? { ...baseline, alias: wanted } : baseline;
  if (outcome.rejected) {
    return { applied: false, reason: `llama-server rejected the relaunch: ${outcome.rejected}`, config: outcome.config };
  }
  if (!outcome.ok) {
    return {
      applied: false,
      reason: 'llama-server relaunched but never answered on its port — the previous model id is back.',
      config: outcome.config,
    };
  }
  return { applied: true, reason: null, config: outcome.config };
}

// These launcher settings have real defaults and no unset state. A sweep
// must not silently change the context window, offload or number of slots.
const LAUNCHER_OWNED_KNOBS = new Set(['ctxSize', 'nGpuLayers', 'parallel']);

// Derived from the catalog rather than listed again here, so a knob added to
// llama.cpp's spec list is reset by default instead of quietly persisting into
// the next variant of a sweep. The value each knob resets TO is the one
// `startLlamaServer` reads as "leave the flag off the launch line".
const CLEARED_TUNING = Object.freeze(Object.fromEntries(
  tuningSpecsFor('llama')
    .filter((spec) => spec.config && !LAUNCHER_OWNED_KNOBS.has(spec.id))
    .map((spec) => [spec.id, spec.type === 'boolean' ? false : null])
));

// `undefined`, `null`, and a false toggle all render the same launch line — the
// flag is simply absent — so they must compare equal, or every untuned run on an
// untuned server would look like a change and pay for a restart.
const asLaunched = (value) => (value === undefined || value === null || value === false ? null : value);

/**
 * The launch configuration currently in effect, or `null` when llama-server is
 * not running or is somebody else's (nothing to put back, and nothing PortOS may
 * touch). An unreadable PM2 is NOT one of those: see below.
 *
 * Paired with `restoreLlamaServerConfig`: a tuning sweep relaunches the daemon
 * once per variant and would otherwise leave the last variant's flags in place
 * with the user's own flags cleared — and the running process is the only record
 * of what they chose.
 */
export async function captureLlamaServerConfig() {
  const status = await readLlamaServerStatusRetrying();
  // `managed !== false`, not `managed`: capturing is a READ, and the only thing
  // a capture can cost is `restoreLlamaServerConfig` later refusing to act on
  // it — which does its own ownership check against a fresh status. Capturing
  // nothing because PM2 blipped is the expensive answer: the sweep then clears
  // the user's own launch flags with no record of what they were.
  return status.running && status.managed !== false && status.config?.model ? status.config : null;
}

/**
 * Put a captured launch configuration back, exactly as it was.
 *
 * A no-op for `null` (nothing was captured) and for a configuration already in
 * effect, so a sweep that never actually changed anything costs no restart.
 *
 * A daemon that is DOWN is the case a restore matters most, not one to decline:
 * a sweep is expected to produce launch lines that do not work, and when the
 * failing one's own fallback could not get the previous configuration up either,
 * llama-server is stopped and the install's `llama` provider is dead until
 * somebody notices. The captured configuration is a known-good launch line and
 * nothing holds the port (`startLlamaServer` refuses if anything does), so it is
 * started rather than refused. Only a RUNNING server PortOS does not own is off
 * limits — either because it belongs to somebody else (`managed: false`) or
 * because PM2 could not be read to find out (`managed: null`, reported as its
 * own retryable refusal rather than as somebody else's process).
 */
export async function restoreLlamaServerConfigUnlocked(config) {
  if (!config?.model) return { restored: false, reason: 'nothing was captured' };
  const status = await readLlamaServerStatusRetrying();
  // Split from the refusal below, not folded into it: a server PortOS cannot
  // READ is not a server somebody else started. Both still refuse — PortOS must
  // not stop a process it cannot prove it owns — but only one of them is worth
  // trying again, and only one of them is true.
  if (status.running && status.managed === null) {
    return {
      restored: false,
      retryable: true,
      reason: 'PortOS could not read PM2, so it cannot tell whether this llama-server is its own to restart',
    };
  }
  if (status.running && status.managed === false) {
    return { restored: false, reason: 'llama-server is now running outside PortOS, so its launch line is not PortOS\'s to change' };
  }

  if (status.running) {
    const differs = Object.keys(CLEARED_TUNING).some((id) => asLaunched(status.config?.[id]) !== asLaunched(config[id]));
    if (!differs) return { restored: true, reason: null };
    await stopLlamaServerUnlocked();
  }
  await waitForPortRelease(config.port ?? PORTS.LLAMA_SERVER);

  console.log('🦙 llama-server: restoring the launch configuration the sweep started from');
  const started = await startLlamaServerUnlocked(config).catch((err) => {
    console.error(`❌ llama-server: could not restore the launch configuration: ${err.message}`);
    return null;
  });
  return {
    restored: Boolean(started),
    reason: started ? null : 'llama-server would not start with the captured configuration, and is now stopped',
  };
}

/**
 * Ordinary tuning patches the running configuration. An empty patch restores
 * the user's original flags. Only a sweep that has captured the launch for
 * later restoration may request a reset, which clears omitted sweepable knobs
 * so variants cannot inherit flags from the preceding trial.
 *
 * A null applied result means no tuning was needed. A refusal still permits
 * the caller to measure what is serving and mark the trial as unapplied.
 */
export async function relaunchLlamaServerWithTuningUnlocked(tuning = {}, { reset = false } = {}) {
  const empty = Object.values(tuning).every((v) => v === null || v === undefined);
  const clearing = empty && !reset && Boolean(llamaLaunchState.preTuningConfig);
  // Nothing PortOS applied is outstanding, so an empty tuning asks for nothing —
  // and answering before touching PM2 keeps an ordinary untuned measurement free
  // of a status round trip.
  if (!reset && empty && !clearing) {
    return { applied: null, reason: null, config: llamaLaunchState.currentConfig };
  }

  const status = await readLlamaServerStatusRetrying();
  // Check ownership before clearing the baseline. A failed PM2 read
  // cannot prove a previously tuned daemon stopped.
  if (status.managed === null) {
    return {
      applied: false,
      retryable: true,
      reason: 'PortOS could not read PM2, so it cannot tell whether it owns this llama-server. Try again in a moment.',
      config: status.config || null,
    };
  }
  if (!status.running) {
    // Whatever carried the tuning is gone; the next start is untuned by
    // construction, so there is nothing left to undo.
    llamaLaunchState.preTuningConfig = null;
    if (clearing) return { applied: null, reason: null, config: null };
    return { applied: false, reason: 'llama-server is not running, so PortOS has no model path to relaunch with', config: null };
  }
  if (!status.managed || !status.config?.model) {
    return {
      applied: false,
      // Worded for the direction it was asked in. A clearing run requested NO
      // tuning, and its row already reads "backend defaults" — telling that user
      // their tuning could not be applied contradicts what they are looking at.
      reason: clearing
        ? 'llama-server was started outside PortOS, so PortOS cannot relaunch it without the tuning it is carrying'
        : `llama-server was started outside PortOS — start it from ${RUNTIMES_PAGE_BREADCRUMB} to let PortOS apply tuning`,
      config: status.config || null,
    };
  }

  const previous = status.config;
  // Captured before `stopLlamaServer` clears it, and put back explicitly on
  // every exit below — the stop is part of this relaunch, not the user ending
  // the tuning session.
  const baseline = llamaLaunchState.preTuningConfig;
  const next = clearing ? baseline : { ...previous, ...(reset ? CLEARED_TUNING : {}), ...tuning };
  // A clear restores the whole baseline. Otherwise include requested
  // launcher-owned knobs too, since they are absent from CLEARED_TUNING.
  const compared = clearing
    ? new Set([...Object.keys(baseline), ...Object.keys(previous)])
    : new Set([...Object.keys(CLEARED_TUNING), ...Object.keys(tuning || {})]);
  const changed = [...compared].some((id) => asLaunched(next[id]) !== asLaunched(previous[id]));
  if (!changed) {
    // The daemon already serves the pre-tuning line, so the tuning is gone.
    if (clearing) llamaLaunchState.preTuningConfig = null;
    return { applied: clearing ? null : true, reason: null, config: previous };
  }

  const knobs = Object.entries(tuning).filter(([, v]) => v !== null && v !== undefined);
  console.log(clearing
    ? '🦙 llama-server: relaunching without the tuning PortOS applied'
    : `🦙 llama-server: relaunching to apply tuning (${knobs.length ? knobs.map(([k, v]) => `${k}=${v}`).join(', ') : 'backend defaults'})`);
  const outcome = await relaunchWithConfig(next, previous);
  if (!outcome.ok) {
    llamaLaunchState.preTuningConfig = baseline;
    const reason = outcome.rejected
      ? `llama-server rejected ${clearing ? 'its pre-tuning launch line' : 'that tuning'}: ${outcome.rejected}`
      : 'llama-server relaunched but never answered on its port';
    return { applied: false, reason, config: outcome.config };
  }
  // The daemon now serves `next`. Clearing leaves it untuned, so there is
  // nothing left to undo; a first tuning records the line it displaced, and a
  // second must NOT overwrite that with the line the first one left.
  llamaLaunchState.preTuningConfig = clearing ? null : (baseline || previous);
  // `null`, not `true`, for a clear: there was no tuning to apply, and the
  // reading that follows describes backend defaults truthfully.
  return { applied: clearing ? null : true, reason: null, config: outcome.config };
}
