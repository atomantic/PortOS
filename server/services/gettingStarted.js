/** Read machine-local setup observations and reconcile their shipped presentation revisions. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { SETUP_RECIPES, describeRecipes } from '../lib/setupRecipes.js';
import { getBootCommit } from './installState.js';
import { getSettingsWithStatus } from './settings.js';
import { getShellSetupStatus } from './capabilitiesSnapshot.js';
import { getRecommendedLocalSetupStatus } from './recommendedLocalSetup.js';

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
  const pending = recipe => onboarding?.recipes?.[recipe.id]?.decision !== 'not_interested'
    && (onboarding?.recipes?.[recipe.id]?.presentedRevision || 0) < recipe.revision;
  if (dashboard && onboarding?.welcomeRevision !== 0 && !SETUP_RECIPES.some(pending)) {
    return { welcome: false, recipes: [] };
  }
  const read = deps.readOptional || readOptional;
  const [update, hint] = dashboard
    ? await Promise.all([read('update.json'), read('setup-guide-build.json').catch(() => null)]) : [];
  if (dashboard && (update?.updateInProgress || update?.lastUpdateResult?.success === false)) return { welcome: false, recipes: [] };
  const detectors = { provider: deps.readCore || getShellSetupStatus, 'local-coding': deps.readLocal || getRecommendedLocalSetupStatus };
  const facts = Object.fromEntries(await Promise.all(SETUP_RECIPES.map(async recipe => [
    recipe.id, !dashboard || pending(recipe) ? await detectors[recipe.id]().catch(() => null) : null,
  ])));
  // New installations have an explicit zero in their seed. Absent on older
  // installs, including an old updater that has no knowledge of build hints.
  const currentHint = hint?.commit && hint.commit === (deps.bootCommit || getBootCommit)();
  const welcome = dashboard && onboarding?.welcomeRevision === 0 && !update?.lastUpdateResult && !currentHint;
  const recipes = describeRecipes(facts, onboarding);
  return { welcome, recipes: dashboard ? recipes.filter(recipe => pending(recipe) && ['configured', 'not_set_up', 'partly_set_up'].includes(recipe.state)) : recipes,
    ...(dashboard ? {} : { local: facts['local-coding'] }) };
}
