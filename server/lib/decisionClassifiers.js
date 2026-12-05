/**
 * Decision-classifier engine registry, the per-machine engine recommendation and the shared status reduction behind Models › Decision Classifiers.
 *
 * Pure data and pure functions with no imports, so settings validation, the status route and the Software inventory can all read the same engine ids
 * and the same `{ supported, ready, setupState, issue }` reduction without pulling a runtime service into their closure.
 *
 * The feature gates automated integrations only. Installing an engine, scoring by hand and training a head are explicit actions and are never gated on it.
 */

/** The single instance feature that gates automated decision-classifier integrations. */
export const DECISION_CLASSIFIERS_FEATURE_ID = 'decision-classifiers';

/** The page that owns the feature toggle and every engine's Install / Repair control. */
export const DECISION_CLASSIFIERS_PATH = '/models/decision-classifiers';

// Jev holds about 9 GB resident: below these floors it crowds out the machine's other local models.
const JEV_MIN_APPLE_MEMORY_GB = 32;
const JEV_MIN_CUDA_VRAM_GB = 12;

export const DECISION_CLASSIFIER_ENGINES = Object.freeze([
  Object.freeze({
    id: 'jev',
    name: 'Jev',
    model: 'OpenJEV Qwen3.5 4B NLI',
    role: 'accurate',
    summary: 'Long or consequential decisions, with trained project heads.',
    footprint: 'About 9 GB to download and about 9 GB resident while loaded.',
    contextLimit: '32,000-character premise',
    platform: 'Any platform with Python 3.11 or newer; fast on Apple Silicon or an NVIDIA GPU.',
    managePath: `${DECISION_CLASSIFIERS_PATH}/jev`,
  }),
  Object.freeze({
    id: 'laya-mlx',
    name: 'Laya-MLX',
    model: 'Laya-MLX multilingual',
    role: 'fast',
    summary: 'Measured beside Jev on every shipped decision; answers only a decision whose checked-in evaluation it passes (none today) and an explicit fast request to the decide call.',
    footprint: 'About 650 MB to download and about 700 MB while scoring.',
    contextLimit: '1,024 tokens shared by the text, the question and the options',
    platform: 'Apple Silicon with macOS 14 or newer and native Python 3.11 or newer.',
    managePath: `${DECISION_CLASSIFIERS_PATH}/laya-mlx`,
  }),
]);

export const DECISION_CLASSIFIER_ENGINE_IDS = Object.freeze(DECISION_CLASSIFIER_ENGINES.map((engine) => engine.id));

const positiveNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const LAYA_NEEDS_APPLE_SILICON = 'Requires Apple Silicon.';
const row = (id, supported, recommended, reason) => Object.freeze({ id, supported, recommended, reason });

const recommendation = ({ primary, companion = null, reason, jev, laya }) => Object.freeze({
  primary,
  companion,
  reason,
  engines: Object.freeze([row('jev', ...jev), row('laya-mlx', ...laya)]),
});

/**
 * Which engine this machine should install, from `detectSystemCapabilities()` output.
 *
 * Laya-MLX is never recommended off Apple Silicon, where it cannot run. An unknown memory size or an unverified CUDA probe is treated as
 * not meeting a floor: a recommendation that turns out too large costs a 9 GB download.
 * @returns {{ primary: string|null, companion: string|null, reason: string, engines: Array<{ id: string, supported: boolean, recommended: boolean, reason: string }> }}
 */
export function recommendDecisionClassifiers(capabilities) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const memory = positiveNumber(caps.totalMemoryGb);
  const memoryLabel = memory === null ? 'an unknown amount of' : `${Math.round(memory)} GB of`;

  if (caps.platform === 'darwin' && caps.appleSilicon === true) {
    if (memory !== null && memory >= JEV_MIN_APPLE_MEMORY_GB) {
      return recommendation({
        primary: 'jev',
        companion: 'laya-mlx',
        reason: `With ${memoryLabel} unified memory this Mac runs Jev, which answers the shipped decisions, and Laya-MLX, which is measured beside it.`,
        jev: [true, true, `Its 9 GB resident model fits beside other local models in ${memoryLabel} unified memory.`],
        laya: [true, true, 'Measured beside Jev, so its agreement shows which decisions it could take over; it answers only explicit fast requests today.'],
      });
    }
    return recommendation({
      primary: 'laya-mlx',
      reason: `With ${memoryLabel} unified memory this Mac should run Laya-MLX; Jev would hold about 9 GB of it. Laya-MLX alone answers no shipped decision yet, so those stay on the chat provider here and Laya-MLX is measured against it.`,
      jev: [true, false, `Supported, but not recommended: about 9 GB resident out of ${memoryLabel} unified memory.`],
      laya: [true, true, 'Under 1 GB while scoring, so it leaves this Mac’s memory for other models. It answers explicit fast requests to the decide call and is measured on everything else.'],
    });
  }

  const vram = caps.cuda?.status === 'available' ? positiveNumber(caps.cuda.maxVramGb) : null;
  if ((caps.platform === 'win32' || caps.platform === 'linux') && vram !== null && vram >= JEV_MIN_CUDA_VRAM_GB) {
    return recommendation({
      primary: 'jev',
      reason: `An NVIDIA GPU with ${Math.round(vram)} GB of VRAM runs Jev; Laya-MLX needs Apple Silicon.`,
      jev: [true, true, `Its 4B model fits in ${Math.round(vram)} GB of VRAM.`],
      laya: [false, false, LAYA_NEEDS_APPLE_SILICON],
    });
  }

  return recommendation({
    primary: null,
    reason: 'No local engine fits this machine, so decisions stay on the chat provider.',
    jev: [true, false, `Supported, but not recommended without Apple Silicon and ${JEV_MIN_APPLE_MEMORY_GB} GB of memory or an NVIDIA GPU with ${JEV_MIN_CUDA_VRAM_GB} GB of VRAM.`],
    laya: [false, false, LAYA_NEEDS_APPLE_SILICON],
  });
}

const issue = (code, message, action = null) => ({ code, message, action });
const textOr = (value, fallback) => (typeof value === 'string' && value.trim() ? value : fallback);

/**
 * Reduce `getJevStatus()` to the shared engine status. An isolated server (a CoS worktree that may not touch the install's sidecars) reads
 * `setupState: 'unavailable'`, which is distinct from not installed: nothing was checked.
 */
export function reduceJevStatus(status) {
  if (status?.available === false) {
    return { supported: true, ready: false, setupState: 'unavailable', issue: issue('jev-unavailable', textOr(status.reason, 'Jev status is not available on this server.')) };
  }
  const ready = status?.ready === true;
  const setupState = ready ? 'ready' : status?.setupState === 'incomplete' ? 'incomplete' : 'not-installed';
  const found = setupState === 'incomplete' ? status.runtimeIssue || status.lastInstallFailure : null;
  return {
    supported: true,
    ready,
    setupState,
    issue: found
      ? issue(textOr(found.code, 'jev-setup-incomplete'), textOr(found.message, 'Jev setup is incomplete.'), textOr(found.action, null))
      : setupState === 'incomplete' ? issue('jev-setup-incomplete', 'Jev setup is incomplete.', 'Repair Jev to finish it.') : null,
  };
}

const LAYA_INSTALL_STAGE = /^laya-install-(python|runtime|model|verify)-failed$/;

/**
 * Reduce `getLayaStatus()` to the shared engine status. `installError` is a code, never a path or an exception message.
 * An isolated server reads `setupState: 'unavailable'` exactly as Jev does: its worker refuses every score there.
 */
export function reduceLayaStatus(status) {
  if (status?.supported !== true) {
    return { supported: false, ready: false, setupState: 'unsupported', issue: issue('laya-unsupported', 'Laya-MLX requires Apple Silicon and macOS 14 or newer.') };
  }
  if (status.available === false) {
    return { supported: true, ready: false, setupState: 'unavailable', issue: issue('laya-unavailable', textOr(status.reason, 'Laya-MLX status is not available on this server.')) };
  }
  const ready = status.ready === true;
  if (status.installing === true) return { supported: true, ready, setupState: 'installing', issue: null };
  const stage = typeof status.installError === 'string' ? status.installError.match(LAYA_INSTALL_STAGE)?.[1] : null;
  if (status.installError) {
    return {
      supported: true,
      ready,
      setupState: ready ? 'ready' : 'incomplete',
      issue: issue(textOr(status.installError, 'laya-install-failed'), `The last Laya-MLX install failed${stage ? ` at the ${stage} stage` : ''}.`, 'Repair Laya-MLX to retry.'),
    };
  }
  return { supported: true, ready, setupState: ready ? 'ready' : 'not-installed', issue: null };
}

/** What the availability read reports for one engine. Only a `ready` engine is ever asked to score. */
export const DECISION_ENGINE_STATES = Object.freeze(['ready', 'not-installed', 'needs-repair', 'installing', 'unsupported']);

/**
 * One engine's availability state, from its reduced status.
 *
 * `unsupported` covers a platform the engine cannot run on and a server that may not use the install's engines. An engine
 * mid-install is `installing` even while its previous files still pass the readiness check: it refuses scores until the
 * install ends. A status that could not be read is `needs-repair`, never `not-installed`: something is there and it is broken.
 */
export function decisionEngineState(status) {
  if (status?.supported === false || status?.setupState === 'unavailable') return 'unsupported';
  if (status?.setupState === 'installing') return 'installing';
  if (status?.ready === true) return 'ready';
  return status?.setupState === 'not-installed' ? 'not-installed' : 'needs-repair';
}
