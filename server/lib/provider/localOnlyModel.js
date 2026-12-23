/** Whether a call to one model stays on this machine, and the run options for one long call to such a model. */
import { isLocalInstanceEndpoint } from '../localEndpoint.js';
import { SPLASH_ORIGIN } from '../splashRuntime.js';

// A key on a loopback address can mean a proxy to a hosted API. These two are public placeholders of shipped presets.
const hasPlaceholderKey = ({ id, apiKey, endpoint, splashBacked }) => (id === 'splash'
  ? splashBacked === true && endpoint === `${SPLASH_ORIGIN}/v1` && apiKey === 'splash'
  : id === 'lmstudio' && apiKey === 'lm-studio');

// Ollama serves its hosted models through the local daemon and marks them in the name.
const HOSTED_OLLAMA_MODEL = /[:-]cloud$/i;

/** True only for an API provider on this machine that needs no credential and passes nothing on to a hosted service. */
export const isLocalOnlyModel = (provider, model) => Boolean(model) && !HOSTED_OLLAMA_MODEL.test(model)
  && provider?.type === 'api' && isLocalInstanceEndpoint(provider.endpoint)
  && (!provider.apiKey || hasPlaceholderKey(provider)) && !provider.apiKeyEnvVar
  && !provider.gatewayBacked && !provider.orcarouterBacked && !Object.keys(provider.envVars || {}).length;

/** Local weights can be slow: 15 minutes without a word, or two hours in all, ends the call. No other provider steps in. */
export const LOCAL_ONLY_RUN = Object.freeze({
  toolFree: true, allowFallback: false, timeout: 15 * 60_000, absoluteTimeoutMs: 2 * 60 * 60_000, allowExtendedAbsoluteTimeout: true,
});
