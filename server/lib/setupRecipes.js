/** Curated Getting started recipes and their read-only readiness rules. */

/** @typedef {'unavailable'|'not_set_up'|'partly_set_up'|'configured'|'check_unavailable'|'ready_to_try'} SetupState */
/** A detector returns a state, or `{ state, detail?, coverage? }` when the card needs to say why. */

function localCoding(status) {
  if (!status?.capabilities?.platform || !status.capabilities.totalMemoryGb || !status.runtime || !status.configured) return 'check_unavailable';
  if (!['darwin', 'linux', 'win32'].includes(status.capabilities.platform)) return 'unavailable';
  if (status.checkUnavailable) return 'check_unavailable';
  if (status.configured.localConfigured) {
    if (status.verification?.harnessReady === false) return 'partly_set_up';
    if (status.verification?.running && !status.verification.verified) return 'partly_set_up';
    if (!status.verification?.runtimeInstalled) return 'partly_set_up';
    return 'configured';
  }
  return status.runtime.installed || status.runtime.modelPresent ? 'partly_set_up' : 'not_set_up';
}

function provider(facts) {
  const row = facts?.capabilities?.find(item => item.id === 'providers');
  if (typeof row?.setupComplete !== 'boolean' || row.checkUnavailable) return 'check_unavailable';
  return row.setupComplete ? 'configured' : 'not_set_up';
}

const partly = detail => ({ state: 'partly_set_up', detail });

// `enabled` alone is not ready: the selected engines must have usable assets
// and the chosen voice LLM must answer.
function voiceCall(status) {
  if (typeof status?.enabled !== 'boolean' || !status.services || !status.binaries || !status.models) return 'check_unavailable';
  const browserStt = status.sttEngine === 'web-speech';
  const sttReady = browserStt || Boolean(status.binaries.whisper && status.models.sttModel);
  const ttsReady = status.ttsEngine !== 'piper' || status.services.piper?.ok === true;
  const missing = [!sttReady && 'speech recognition', !ttsReady && 'the Piper voice'].filter(Boolean);
  if (!status.enabled) {
    return sttReady && ttsReady && !browserStt ? partly('Voice is installed but turned off') : 'not_set_up';
  }
  if (missing.length) return partly(`Needs ${missing.join(' and ')}`);
  if (status.services.llm?.ok !== true) return partly('The voice LLM provider is not answering');
  return { state: 'configured', detail: browserStt ? 'Browser speech recognition may send audio to your browser\'s maker' : null };
}

function voiceAvatar(status) {
  if (typeof status?.supported !== 'boolean') return 'check_unavailable';
  if (!status.supported) return { state: 'unavailable', detail: 'Needs an Apple Silicon Mac on macOS 26 or later' };
  if (status.phase === 'installing') return partly('Installing');
  if (status.installed && status.updateAvailable) return partly('Repair: an updated avatar runtime is available');
  if (status.installed) return { state: 'configured', detail: status.phase === 'running' ? 'Running' : 'Stopped until a call needs it' };
  return status.phase === 'failed' ? partly('The last install did not finish') : 'not_set_up';
}

function voiceRealtime(status) {
  if (typeof status?.installed !== 'boolean' || !status.install) return 'check_unavailable';
  if (!status.installed && !status.install.supported) return { state: 'unavailable', detail: status.install.reason };
  if (status.install.busy) return partly('Installing');
  if (status.installed) return status.enabled ? 'configured' : partly('Installed, realtime calls are off');
  return status.enabled ? partly('Realtime calls are on but Sophon is not installed') : 'not_set_up';
}

const hostedMedia = ({ mode, external }) => (external?.configured || external === undefined
  ? { state: 'configured', detail: `Uses ${mode}; checked when you render` }
  : mode === 'external' ? 'not_set_up' : partly(`${mode} is selected but not enabled`));

function imageGen(facts) {
  if (!facts?.mode) return 'check_unavailable';
  if (facts.mode !== 'local') return hostedMedia(facts);
  const { runtime, cache } = facts;
  if (!runtime?.readiness || runtime.readiness === 'unknown') return { state: 'check_unavailable', detail: runtime?.reason };
  const model = runtime.model?.name || runtime.modelId;
  if (runtime.readiness === 'unavailable') {
    if (runtime.remedy?.kind === 'choose-model') return { state: 'unavailable', detail: runtime.reason };
    // An older runtime is Repair even when the weights already exist.
    return /update|too old/i.test(`${runtime.remedy?.label} ${runtime.reason}`)
      ? partly(`Repair: ${runtime.reason}`) : { state: 'not_set_up', detail: `${model} · ${runtime.reason}` };
  }
  if (cache?.cached === false) return partly(`${model} weights are not downloaded`);
  if (typeof cache?.cached !== 'boolean') return { state: 'check_unavailable', detail: `Could not verify the ${model} weights` };
  if (cache.integrity && cache.integrity.status !== 'ok') return partly(`Repair: ${model} weights failed the integrity check`);
  return { state: 'configured', detail: `${model} on ${runtime.runtimeLabel || 'the local runtime'}` };
}

function videoGen(facts) {
  if (!facts?.mode) return 'check_unavailable';
  if (facts.mode !== 'local') return hostedMedia(facts);
  if (!facts.model) return { state: 'unavailable', detail: 'No local video model fits this machine' };
  const { model, runtime, cache } = facts;
  const compatibility = model.hardwareCompatibility?.state;
  if (compatibility === 'unavailable') return { state: 'unavailable', detail: model.hardwareCompatibility.reasons?.join(' · ') || `${model.name} does not fit this machine` };
  if (compatibility === 'unknown' || !runtime) return { state: 'check_unavailable', detail: 'Could not verify this machine supports the selected model' };
  if (runtime.upgradeAvailable || (runtime.binaryPresent && !runtime.installed)) return partly(`Repair: ${runtime.label} needs an update or repair`);
  if (!runtime.installed) return cache?.cached ? partly(`${runtime.label} is not installed`) : { state: 'not_set_up', detail: `${model.name} on ${runtime.label}` };
  if (cache?.cached === false) return partly(`${model.name} weights are ${cache.status === 'partial' ? 'partly downloaded' : 'not downloaded'}`);
  if (typeof cache?.cached !== 'boolean') return { state: 'check_unavailable', detail: `Could not verify the ${model.name} weights` };
  if (cache?.status === 'bad') return partly(`Repair: ${model.name} weights failed the integrity check`);
  return { state: 'configured', detail: `${model.name} on ${runtime.label}` };
}

// Zero notes is not a broken Brain and capture works without embeddings.
const tryIt = () => 'ready_to_try';

function embeddings(source) {
  if (!source?.source) return 'check_unavailable';
  if (source.disabled || (source.source === 'legacy' && !source.endpoint)) return { state: 'not_set_up', detail: 'Capture and keyword search work without it' };
  return { state: 'configured', detail: `${source.provider}${source.model ? ` · ${source.model}` : ''}` };
}

function persistentMind(status) {
  if (typeof status?.applicable !== 'boolean') return 'check_unavailable';
  if (status.mindConfigured) return 'configured';
  if (!status.applicable) return { state: 'ready_to_try', detail: 'Choose an existing provider; a local install is optional' };
  return status.pending > 0 ? partly(`${status.pending} step${status.pending === 1 ? '' : 's'} left`) : 'not_set_up';
}

// PortOS snapshots are verified by a successful run; external coverage is
// only what the operator recorded, never inferred.
function recovery(facts) {
  if (!facts || typeof facts.scheduled !== 'boolean') return 'check_unavailable';
  const portos = !facts.scheduled ? 'off' : facts.status === 'failed' ? 'failed'
    : facts.lastSuccessfulRun ? 'verified' : 'scheduled';
  const external = ['time-machine', 'other'].includes(facts.external?.kind) ? 'asserted' : null;
  const coverage = { portos, external, externalKind: facts.external?.kind ?? null, lastSuccessfulRun: facts.lastSuccessfulRun, excludeCount: facts.excludeCount, platform: facts.platform };
  if (facts.external?.kind === 'none' && portos === 'off') return { state: 'not_set_up', detail: 'No backup recorded', coverage };
  if (portos === 'failed') return { state: 'partly_set_up', detail: 'The last PortOS snapshot failed', coverage };
  if (portos === 'verified' || external) return { state: 'configured', coverage };
  return { state: portos === 'scheduled' ? 'partly_set_up' : 'not_set_up', detail: portos === 'scheduled' ? 'Scheduled, no successful snapshot yet' : null, coverage };
}

const counted = (noun) => (facts) => {
  if (typeof facts?.[noun] !== 'number') return 'check_unavailable';
  return facts[noun] ? { state: 'configured', detail: `${facts[noun]} ${facts[noun] === 1 ? noun.replace(/s$/, '') : noun}` } : 'not_set_up';
};

function mortalLoom(facts) {
  if (typeof facts?.enabled !== 'boolean') return 'check_unavailable';
  if (facts.enabled) return facts.found ? 'configured' : partly('The store file was not found');
  return 'not_set_up';
}

const openGuide = () => ({ state: 'ready_to_try', detail: 'Open the guide to see what is available on this instance' });

const recipe = (fields) => ({ revision: 1, actions: [], ...fields });

// `proactive` recipes take part in dashboard welcome/update presentation.
// The rest appear only in the permanent Setup guide; `explore` ones only after
// the operator picks a related interest or searches.
/** @type {ReadonlyArray<{id:string, revision:number, title:string, group:string, route:string, requirements:string, actions:string[], detect:Function, proactive?:boolean, explore?:string, keywords?:string, guideLabel?:string}>} */
export const SETUP_RECIPES = Object.freeze([
  recipe({ id: 'provider', proactive: true, title: 'Connect an AI provider', group: 'Core', route: '/capabilities', requirements: 'A runnable subscription CLI, API connection or local provider', actions: ['Configure provider'], detect: provider }),
  recipe({ id: 'local-coding', proactive: true, title: 'Run AI locally', group: 'Local coding', route: '/ai/presets', requirements: 'A supported local runtime and coding preset', actions: ['Install prerequisites', 'Download', 'Start', 'Add preset', 'Verify preset'], detect: localCoding }),
  recipe({ id: 'voice-call', title: 'Voice Call', group: 'Voice', route: '/settings/voice', requirements: 'A voice brain, speech recognition and a voice', actions: ['Choose brain', 'Choose voice', 'Install Piper', 'Test voice'], detect: voiceCall, keywords: 'speech piper whisper tts stt microphone' }),
  recipe({ id: 'voice-avatar', title: 'Animated avatar', group: 'Voice', route: '/voice/call', requirements: 'AvatarForcing on an Apple Silicon Mac; optional', detect: voiceAvatar, keywords: 'avatarforcing portrait face video feed' }),
  recipe({ id: 'voice-realtime', title: 'Realtime speech', group: 'Voice', route: '/voice/call', requirements: 'Sophon on an Apple Silicon Mac with enough memory; optional', detect: voiceRealtime, keywords: 'sophon speech-to-speech duplex' }),
  recipe({ id: 'image-gen', title: 'Local image generation', group: 'Creative', route: '/media/image?settings=1', requirements: 'A compatible local model and runtime, or a configured provider', detect: imageGen, guideLabel: 'Open image setup', keywords: 'flux mflux diffusers picture art' }),
  recipe({ id: 'video-gen', title: 'Local video generation', group: 'Creative', route: '/media/video?settings=1', requirements: 'A compatible local video model, runtime and weights, or a configured provider', detect: videoGen, guideLabel: 'Open video setup', keywords: 'ltx wan mlx clip film' }),
  recipe({ id: 'brain', title: 'Brain capture and search', group: 'Knowledge', route: '/brain/inbox', requirements: 'Built in', detect: tryIt, keywords: 'notes inbox memory capture' }),
  recipe({ id: 'notes', title: 'Notes', group: 'Knowledge', route: '/brain/notes', requirements: 'Built in', detect: tryIt, keywords: 'obsidian vault markdown' }),
  recipe({ id: 'decision-classifiers', title: 'Set up local decisions', group: 'Knowledge', route: '/models/decision-classifiers', requirements: 'Compare Jev, Laya-MLX and embedding heads before downloading anything', detect: openGuide, guideLabel: 'Open classifier guide', keywords: 'jev laya mlx classifiers embedding heads shadow' }),
  recipe({ id: 'local-embeddings', title: 'Local embeddings', group: 'Knowledge', route: '/models/embeddings', requirements: 'An embedding provider for semantic search; optional', detect: embeddings, guideLabel: 'Open embeddings setup', keywords: 'semantic search vector' }),
  recipe({ id: 'persistent-mind', title: 'Persistent Mind', group: 'Knowledge', route: '/cos/mind?view=context', requirements: 'A provider and model for Mind; optional local Splash or Ollama setup', detect: persistentMind, guideLabel: 'Choose a Mind role', keywords: 'splash ollama inkling mind memory playbook' }),
  recipe({ id: 'scheduled-automation', title: 'Set up scheduled work', group: 'Operations', route: '/cos/schedule', requirements: 'Choose an existing task and review its scope, model, and cadence', detect: openGuide, guideLabel: 'Open task schedule', keywords: 'automations cron cadence system tasks scheduled' }),
  recipe({ id: 'recovery-plan', title: 'Recovery plan', group: 'Operations', route: '/settings/backup', requirements: 'PortOS snapshots or a recorded external backup', detect: recovery, keywords: 'backup restore time machine snapshot' }),
  recipe({ id: 'federation', title: 'Connect another PortOS', group: 'Operations', route: '/instances', requirements: 'Another PortOS you own on your private network; optional', detect: counted('peers'), keywords: 'peer federation tailnet sync instances' }),
  recipe({ id: 'post', title: 'POST', group: 'Explore', explore: 'health', route: '/post/launcher', requirements: 'Built in', detect: tryIt, keywords: 'cognitive drills test' }),
  recipe({ id: 'calendar', title: 'Calendar', group: 'Explore', explore: 'planning', route: '/calendar/config', requirements: 'A calendar account; nothing syncs until you choose', detect: counted('accounts'), keywords: 'google outlook agenda schedule' }),
  recipe({ id: 'messages', title: 'Messages', group: 'Explore', explore: 'communication', route: '/messages/config', requirements: 'A message account; nothing is sent or imported until you choose', detect: counted('accounts'), keywords: 'email inbox imessage signal' }),
  recipe({ id: 'github-cos', title: 'GitHub and Chief of Staff', group: 'Explore', explore: 'development', route: '/devtools/github/accounts', requirements: 'Built in; GitHub is optional', detect: tryIt, keywords: 'agents tasks issues repository' }),
  recipe({ id: 'mortalloom', title: 'MortalLoom', group: 'Explore', explore: 'health', route: '/settings/mortalloom', requirements: 'The MortalLoom app store; read-only until configured', detect: mortalLoom, keywords: 'health longevity icloud' }),
].map(Object.freeze));

export const recipeIds = SETUP_RECIPES.map(recipe => recipe.id);

export function describeRecipes(facts, onboarding) {
  return SETUP_RECIPES.map(({ detect, ...recipe }) => {
    const verdict = detect(facts[recipe.id]);
    const { state, detail = null, coverage } = typeof verdict === 'string' ? { state: verdict } : verdict;
    const preference = onboarding?.recipes?.[recipe.id] || {};
    const unresolved = state === 'not_set_up' || state === 'partly_set_up';
    return { ...recipe, state, detail, ...(coverage ? { coverage } : {}), decision: preference.decision ?? null,
      suggest: Boolean(recipe.proactive) && unresolved && preference.decision !== 'not_interested' && (preference.presentedRevision || 0) < recipe.revision };
  });
}
