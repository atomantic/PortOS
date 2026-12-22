/**
 * Decision-classifier engine registry, the per-machine engine recommendation and the shared status reduction behind Models › Decision Classifiers.
 *
 * Pure data and pure functions with only leaf path constants, so settings validation, the status route and the Software inventory can all read the same engine ids
 * and the same `{ supported, ready, setupState, issue }` reduction without pulling a runtime service into their closure.
 *
 * The feature gates automated integrations only. Installing an engine, scoring by hand and training a head are explicit actions and are never gated on it.
 */

import { DECISION_CLASSIFIERS_PATH } from './decisionClassifiers/paths.js';
import { LOCAL_MODEL_ENGINES } from './ui/copyGlossary.js';

/** The single instance feature that gates automated decision-classifier integrations. */
export const DECISION_CLASSIFIERS_FEATURE_ID = 'decision-classifiers';

/** The page that owns the feature toggle and every engine's Install / Repair control. */
export { DECISION_CLASSIFIERS_PATH };

// Jev holds about 9 GB resident: below these floors it crowds out the machine's other local models.
const JEV_MIN_APPLE_MEMORY_GB = 32;
const JEV_MIN_CUDA_VRAM_GB = 12;

export const DECISION_CLASSIFIER_ENGINES = Object.freeze([
  Object.freeze({
    id: 'jev',
    name: LOCAL_MODEL_ENGINES.jev.name,
    model: LOCAL_MODEL_ENGINES.jev.modelLabel,
    role: 'accurate',
    summary: LOCAL_MODEL_ENGINES.jev.summary,
    footprint: 'About 9 GB to download and about 9 GB resident while loaded.',
    contextLimit: '32,000-character premise',
    platform: 'Any platform with Python 3.11 or newer; fast on Apple Silicon or an NVIDIA GPU.',
    managePath: `${DECISION_CLASSIFIERS_PATH}/jev`,
  }),
  Object.freeze({
    id: 'laya-mlx',
    name: LOCAL_MODEL_ENGINES['laya-mlx'].name,
    model: LOCAL_MODEL_ENGINES['laya-mlx'].modelLabel,
    role: 'fast',
    summary: LOCAL_MODEL_ENGINES['laya-mlx'].summary,
    footprint: 'About 650 MB to download and about 700 MB while scoring.',
    contextLimit: '1,024 tokens shared by the text, the question and the options',
    platform: 'Apple Silicon with macOS 14 or newer and native Python 3.11 or newer.',
    managePath: `${DECISION_CLASSIFIERS_PATH}/laya-mlx`,
  }),
  // No profile of its own: it answers only a decision with an adopted head, and is tried first there under either
  // profile (`decisionEngineOrder`). `role: 'trained'` keeps it out of `DECISION_PROFILES`.
  Object.freeze({
    id: 'embedding-head',
    name: LOCAL_MODEL_ENGINES['embedding-head'].name,
    model: LOCAL_MODEL_ENGINES['embedding-head'].modelLabel,
    role: 'trained',
    summary: LOCAL_MODEL_ENGINES['embedding-head'].summary,
    footprint: 'No download: it uses the embeddings model already configured, and each head is a few hundred KB.',
    contextLimit: '5,000-character premise',
    platform: 'Any platform with a local embeddings provider (Ollama or LM Studio on this machine).',
    managePath: `${DECISION_CLASSIFIERS_PATH}/embedding-head`,
  }),
]);

export const DECISION_CLASSIFIER_ENGINE_IDS = Object.freeze(DECISION_CLASSIFIER_ENGINES.map((engine) => engine.id));

const positiveNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const LAYA_NEEDS_APPLE_SILICON = 'Requires Apple Silicon.';
const JEV_NOT_RECOMMENDED = `Supported, but not recommended without Apple Silicon and ${JEV_MIN_APPLE_MEMORY_GB} GB of memory or an NVIDIA GPU with ${JEV_MIN_CUDA_VRAM_GB} GB of VRAM.`;
const row = (id, supported, recommended, reason) => Object.freeze({ id, supported, recommended, reason });

/** The embedding head's row: whether it can run here and what it answers. It installs nothing of its own. */
function embeddingHeadRow({ localProvider, adoptedHeads }, recommended) {
  if (!localProvider) return row('embedding-head', false, false, 'Needs an embeddings provider on this machine: decision premises never leave it.');
  if (adoptedHeads > 0) {
    return row('embedding-head', true, recommended, `Available: answers first for the ${adoptedHeads === 1 ? 'decision' : `${adoptedHeads} decisions`} with an adopted head.`);
  }
  return row('embedding-head', true, false, 'Available once a head trained on this install’s corpus for a decision is adopted.');
}

const readEmbeddingHead = (value) => ({
  localProvider: value?.localProvider === true,
  adoptedHeads: Number.isInteger(value?.adoptedHeads) && value.adoptedHeads > 0 ? value.adoptedHeads : 0,
});

const recommendationOf = ({ primary, companion = null, reason, jev, laya, embeddingHead }) => Object.freeze({
  primary,
  companion,
  reason,
  engines: Object.freeze([row('jev', ...jev), row('laya-mlx', ...laya), embeddingHeadRow(embeddingHead, primary === 'embedding-head')]),
});

/**
 * Which engine this machine should install, from `detectSystemCapabilities()` output, and `embeddingHead`: whether the
 * install's embeddings provider is on this machine and how many current heads are adopted (`reduceEmbeddingHeadStatus`).
 *
 * Laya-MLX is never recommended off Apple Silicon, where it cannot run. An unknown memory size or an unverified CUDA probe is treated as
 * not meeting a floor: a recommendation that turns out too large costs a 9 GB download. The embedding head is primary only where
 * neither model engine is recommended, the embeddings provider is local and at least one head is adopted; elsewhere its row says
 * it is available once a head is adopted.
 * @returns {{ primary: string|null, companion: string|null, reason: string, engines: Array<{ id: string, supported: boolean, recommended: boolean, reason: string }> }}
 */
export function recommendDecisionClassifiers(capabilities, { embeddingHead: embeddingHeadInput = null } = {}) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const memory = positiveNumber(caps.totalMemoryGb);
  const memoryLabel = memory === null ? 'an unknown amount of' : `${Math.round(memory)} GB of`;
  const embeddingHead = readEmbeddingHead(embeddingHeadInput);
  const recommendation = (fields) => recommendationOf({ ...fields, embeddingHead });

  if (caps.platform === 'darwin' && caps.appleSilicon === true) {
    if (memory !== null && memory >= JEV_MIN_APPLE_MEMORY_GB) {
      return recommendation({
        primary: 'jev',
        companion: 'laya-mlx',
        reason: `With ${memoryLabel} unified memory this Mac runs ${LOCAL_MODEL_ENGINES.jev.name}, which answers the shipped decisions, and ${LOCAL_MODEL_ENGINES['laya-mlx'].name}, which is measured beside it.`,
        jev: [true, true, `Its 9 GB resident model fits beside other local models in ${memoryLabel} unified memory.`],
        laya: [true, true, `Measured beside ${LOCAL_MODEL_ENGINES.jev.name}, so its agreement shows which decisions it could take over; it answers only explicit fast requests today.`],
      });
    }
    return recommendation({
      primary: 'laya-mlx',
      reason: `With ${memoryLabel} unified memory this Mac should run ${LOCAL_MODEL_ENGINES['laya-mlx'].name}; ${LOCAL_MODEL_ENGINES.jev.name} would hold about 9 GB of it. ${LOCAL_MODEL_ENGINES['laya-mlx'].name} alone answers no shipped decision yet, so those stay on the chat provider here and ${LOCAL_MODEL_ENGINES['laya-mlx'].name} is measured against it.`,
      jev: [true, false, `Supported, but not recommended: about 9 GB resident out of ${memoryLabel} unified memory.`],
      laya: [true, true, 'Under 1 GB while scoring, so it leaves this Mac’s memory for other models. It answers explicit fast requests to the decide call and is measured on everything else.'],
    });
  }

  const vram = caps.cuda?.status === 'available' ? positiveNumber(caps.cuda.maxVramGb) : null;
  if ((caps.platform === 'win32' || caps.platform === 'linux') && vram !== null && vram >= JEV_MIN_CUDA_VRAM_GB) {
    return recommendation({
      primary: 'jev',
      reason: `An NVIDIA GPU with ${Math.round(vram)} GB of VRAM runs ${LOCAL_MODEL_ENGINES.jev.name}; ${LOCAL_MODEL_ENGINES['laya-mlx'].name} needs Apple Silicon.`,
      jev: [true, true, `Its 4B model fits in ${Math.round(vram)} GB of VRAM.`],
      laya: [false, false, LAYA_NEEDS_APPLE_SILICON],
    });
  }

  if (embeddingHead.localProvider && embeddingHead.adoptedHeads > 0) {
    return recommendation({
      primary: 'embedding-head',
      reason: 'No model engine fits this machine, so the decisions with an adopted embedding head are answered by it, on the embeddings model this install already runs; every other decision stays on the chat provider.',
      jev: [true, false, JEV_NOT_RECOMMENDED],
      laya: [false, false, LAYA_NEEDS_APPLE_SILICON],
    });
  }
  return recommendation({
    primary: null,
    reason: 'No local engine fits this machine, so decisions stay on the chat provider.',
    jev: [true, false, JEV_NOT_RECOMMENDED],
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
    return { supported: true, ready: false, setupState: 'unavailable', issue: issue('jev-unavailable', textOr(status.reason, `${LOCAL_MODEL_ENGINES.jev.name} status is not available on this server.`)) };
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
  if (!ready && status.incomplete === true) {
    return { supported: true, ready, setupState: 'incomplete',
      issue: issue('laya-install-incomplete', 'The existing Laya-MLX installation is incomplete or out of date.', 'Repair Laya-MLX to restore it.') };
  }
  return { supported: true, ready, setupState: ready ? 'ready' : 'not-installed', issue: null };
}

/** Codes for why the embedding head cannot answer, as `services/decisionEmbeddings.js` resolves the provider. */
const EMBEDDINGS_ISSUES = {
  'embedding-head-no-provider': ['No embeddings provider is configured.', 'Choose Ollama or LM Studio on this machine and an embeddings model on Models › Embeddings.'],
  'embedding-head-no-model': ['No embeddings model is chosen.', 'Choose an embeddings model on Models › Embeddings: a head is tied to the model it was trained on.'],
  'embedding-head-provider-not-local': ['The embeddings provider is not on this machine, and decision premises never leave it.', 'Point Ollama or LM Studio at this machine to use embedding heads.'],
};

/**
 * Reduce the embedding head's status read (`getEmbeddingHeadStatus`) to the shared engine status, plus `localProvider` and
 * `adoptedHeads` for the recommendation.
 *
 * A provider that is not on this machine makes the engine unsupported: it is never called for a premise. With a local provider
 * the engine is ready once one current head is adopted; adopted heads that are all stale (another embeddings model, or the
 * decision's options changed) need retraining, which reads as a repair.
 */
export function reduceEmbeddingHeadStatus(status) {
  const code = status?.embeddings?.ok === true ? null : status?.embeddings?.code || 'embedding-head-no-provider';
  const adoptedHeads = Number.isInteger(status?.adopted) && status.adopted > 0 ? status.adopted : 0;
  const staleHeads = Number.isInteger(status?.stale) && status.stale > 0 ? status.stale : 0;
  const shared = { localProvider: code === null || code === 'embedding-head-no-model', adoptedHeads: code === null ? adoptedHeads : 0 };
  if (code) {
    const [message, action] = EMBEDDINGS_ISSUES[code] || EMBEDDINGS_ISSUES['embedding-head-no-provider'];
    const supported = code !== 'embedding-head-provider-not-local';
    return { supported, ready: false, setupState: supported ? 'not-installed' : 'unsupported', issue: issue(code, message, action), ...shared };
  }
  if (adoptedHeads > 0) return { supported: true, ready: true, setupState: 'ready', issue: null, ...shared };
  if (staleHeads > 0) {
    return {
      supported: true, ready: false, setupState: 'incomplete',
      issue: issue('embedding-head-stale', 'Every adopted head was trained on another embeddings model or option list.', 'Retrain the heads on the Embedding head view.'),
      ...shared,
    };
  }
  return { supported: true, ready: false, setupState: 'not-installed', issue: null, ...shared };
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
