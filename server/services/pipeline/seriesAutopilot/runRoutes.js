/**
 * Series Autopilot: the routes one run really uses.
 *
 * The Options panel promises that a run whose provider is gone or turned off uses the default, so a nightly run
 * survives a provider the user switched off. That is decided once, at the start: such a route is dropped (its role
 * then inherits, see session.js#roleLlm) and `providerNote` names it on the run. A provider lost later stops the run
 * at that step (stageRunner's RUN_PROVIDER_UNAVAILABLE).
 */

import { resolvePickedProvider } from '../../provider/pickedProvider.js';

const NO_ROUTE = { providerOverride: undefined, modelOverride: undefined, effortOverride: undefined };

/**
 * @param {object} options resolved run options
 * @returns {Promise<{ options: object, picked: object, providerNote: string|null }>} `picked` holds the routes as
 *   chosen, which is what a resume starts from
 */
export async function resolveRunRoutes(options) {
  const { providerOverride, modelOverride, effortOverride, judgeLlm, stageLlm } = options;
  const unavailable = new Set();
  // A route without a provider of its own has a model for the provider it inherits, so it goes when that one does.
  const usable = async (route, inheritedIsGone = false) => {
    const id = route?.providerOverride;
    if (id ? await resolvePickedProvider(id) : !inheritedIsGone) return route;
    if (id) unavailable.add(`"${id}"`);
    return NO_ROUTE;
  };
  const run = await usable({ providerOverride, modelOverride, effortOverride });
  const judge = await usable(judgeLlm, run === NO_ROUTE);
  const stages = {};
  for (const [step, roles] of Object.entries(stageLlm || {})) {
    stages[step] = {};
    for (const [role, route] of Object.entries(roles || {})) {
      stages[step][role] = await usable(route, (role === 'judge' ? judge : run) === NO_ROUTE);
    }
  }
  const names = [...unavailable];
  return {
    options: { ...options, ...run, ...(judgeLlm ? { judgeLlm: judge } : {}), ...(stageLlm ? { stageLlm: stages } : {}) },
    picked: { providerOverride, modelOverride, effortOverride, judgeLlm, stageLlm },
    providerNote: names.length
      ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} missing or turned off, so this run went on as if ${names.length > 1 ? 'they were' : 'it was'} not picked.`
      : null,
  };
}
