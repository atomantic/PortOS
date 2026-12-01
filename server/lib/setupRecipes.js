/** Curated Getting started recipes and their read-only readiness rules. */

/** @typedef {'unavailable'|'not_set_up'|'partly_set_up'|'configured'|'check_unavailable'} SetupState */

function localCoding(status) {
  if (!status?.capabilities?.platform || !status.capabilities.totalMemoryGb || !status.runtime || !status.configured) return 'check_unavailable';
  if (!['darwin', 'linux', 'win32'].includes(status.capabilities.platform)) return 'unavailable';
  if (status.checkUnavailable) return 'check_unavailable';
  if (status.configured.localConfigured) {
    if (status.verification?.harnessReady === false) return 'partly_set_up';
    if (status.verification?.runtime === status.runtime.kind && (!status.runtime.installed ||
      (status.runtime.running && !status.verification.verified))) return 'partly_set_up';
    return 'configured';
  }
  return status.runtime.installed || status.runtime.modelPresent ? 'partly_set_up' : 'not_set_up';
}

function provider(facts) {
  const row = facts?.capabilities?.find(item => item.id === 'providers');
  if (typeof row?.setupComplete !== 'boolean' || row.checkUnavailable) return 'check_unavailable';
  return row.setupComplete ? 'configured' : 'not_set_up';
}

/** @type {ReadonlyArray<{id:string, revision:number, title:string, group:string, route:string, requirements:string, actions:string[], detect:Function}>} */
export const SETUP_RECIPES = Object.freeze([
  { id: 'provider', revision: 1, title: 'Connect an AI provider', group: 'Core', route: '/capabilities', requirements: 'A runnable subscription CLI, API connection or local provider', actions: ['Configure provider'], detect: provider },
  { id: 'local-coding', revision: 1, title: 'Run AI locally', group: 'Local coding', route: '/ai/presets', requirements: 'A supported local runtime and coding preset', actions: ['Install prerequisites', 'Download', 'Start', 'Add preset', 'Verify preset'], detect: localCoding },
]);

export const recipeIds = SETUP_RECIPES.map(recipe => recipe.id);

export function describeRecipes({ local, core, onboarding }) {
  return SETUP_RECIPES.map(({ detect, ...recipe }) => {
    const state = detect(recipe.id === 'provider' ? core : local);
    const preference = onboarding?.recipes?.[recipe.id] || {};
    const unresolved = state === 'not_set_up' || state === 'partly_set_up';
    return { ...recipe, state, decision: preference.decision ?? null,
      suggest: unresolved && preference.decision !== 'not_interested' && (preference.presentedRevision || 0) < recipe.revision };
  });
}
