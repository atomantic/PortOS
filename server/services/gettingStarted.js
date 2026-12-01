/** Read machine-local setup observations and reconcile their shipped presentation revisions. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { SETUP_RECIPES, describeRecipes } from '../lib/setupRecipes.js';
import { getBootCommit } from './installState.js';
import { getSettingsWithStatus } from './settings.js';
import { getShellSetupStatus } from './capabilitiesSnapshot.js';
import { getRecommendedLocalSetupStatus } from './recommendedLocalSetup.js';
import * as observe from './setupRecipeObservations.js';

// A slow status path reports check_unavailable rather than holding the page.
const OBSERVATION_TIMEOUT_MS = 15000;
const bounded = (read) => () => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(null), OBSERVATION_TIMEOUT_MS);
  timer.unref?.();
  Promise.resolve().then(read).then(resolve, reject).finally(() => clearTimeout(timer));
});
const OBSERVERS = {
  'voice-call': observe.observeVoiceCall, 'voice-avatar': observe.observeVoiceAvatar, 'voice-realtime': observe.observeVoiceRealtime,
  'image-gen': observe.observeImageGen, 'video-gen': observe.observeVideoGen,
  'local-embeddings': observe.observeEmbeddings, 'persistent-mind': observe.observePersistentMind,
  'recovery-plan': observe.observeRecovery, federation: observe.observeFederation,
  calendar: observe.observeCalendar, messages: observe.observeMessages, mortalloom: observe.observeMortalLoom,
};

async function readOptional(name) {
  try {
    return JSON.parse(await readFile(join(PATHS.data, name), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function getGettingStarted({ dashboard = false } = {}, deps = {}) {
  const { settings, corrupt } = await (deps.readSettings || getSettingsWithStatus)();
  if (corrupt) throw new Error('Could not read setup preferences');
  const onboarding = settings.onboarding;
  // Only proactive recipes are presented on the dashboard; the rest wait in Setup.
  const pending = recipe => recipe.proactive && onboarding?.recipes?.[recipe.id]?.decision !== 'not_interested'
    && (onboarding?.recipes?.[recipe.id]?.presentedRevision || 0) < recipe.revision;
  if (dashboard && onboarding?.welcomeRevision !== 0 && !SETUP_RECIPES.some(pending)) {
    return { welcome: false, recipes: [] };
  }
  const read = deps.readOptional || readOptional;
  const [update, hint] = dashboard
    ? await Promise.all([read('update.json'), read('setup-guide-build.json').catch(() => null)]) : [];
  if (dashboard && (update?.updateInProgress || update?.lastUpdateResult?.success === false)) return { welcome: false, recipes: [] };
  const detectors = { ...OBSERVERS, ...deps.observers, provider: deps.readCore || getShellSetupStatus, 'local-coding': deps.readLocal || getRecommendedLocalSetupStatus };
  const facts = Object.fromEntries(await Promise.all(SETUP_RECIPES.map(async recipe => [
    recipe.id, detectors[recipe.id] && (!dashboard || pending(recipe)) ? await bounded(detectors[recipe.id])().catch(() => null) : null,
  ])));
  // New installations have an explicit zero in their seed. Absent on older
  // installs, including an old updater that has no knowledge of build hints.
  const currentHint = hint?.commit && hint.commit === (deps.bootCommit || getBootCommit)();
  const welcome = dashboard && onboarding?.welcomeRevision === 0 && !update?.lastUpdateResult && !currentHint;
  const recipes = describeRecipes(facts, onboarding);
  return { welcome, recipes: dashboard ? recipes.filter(recipe => pending(recipe) && ['configured', 'not_set_up', 'partly_set_up'].includes(recipe.state)) : recipes,
    ...(dashboard ? {} : { local: facts['local-coding'] }) };
}
