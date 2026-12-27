/** Whether a call to one model stays on this machine, and the run options for calls to such a model. */
import { isLocalInstanceEndpoint } from '../localEndpoint.js';
import { isCompositeProviderId } from './providerRef.js';
import { SPLASH_ORIGIN } from '../splashRuntime.js';

// A key on a loopback address can mean a proxy to a hosted API, so only public placeholders pass: those of two shipped
// presets, by id, and those of a "Custom combination", by the runtime marker the server sets when it composes the record.
// A saved preset's markers can be edited, so they never stand in for its id. Read the record itself, never a spread copy:
// a composed key is non-enumerable.
const COMBINATION_KEYS = Object.freeze({ lmstudioBacked: 'lm-studio', sglangBacked: 'sglang', ollamaBacked: 'ollama' });

const isShippedSplash = ({ apiKey, endpoint, splashBacked }) => splashBacked === true && apiKey === 'splash'
  && endpoint === `${SPLASH_ORIGIN}/v1`;

// The Splash instances PortOS runs itself hold another placeholder, each on the port its service is named for.
const isManagedSplash = ({ apiKey, endpoint, serviceId, splashBacked }) => splashBacked === true && apiKey === 'local-only'
  && endpoint === `http://127.0.0.1:${/^splash-(\d+)$/.exec(serviceId)?.[1]}/v1`;

const hasPlaceholderKey = (provider) => {
  if (!isCompositeProviderId(provider.id)) {
    return provider.id === 'splash' ? isShippedSplash(provider) : provider.id === 'lmstudio' && provider.apiKey === 'lm-studio';
  }
  return isShippedSplash(provider) || isManagedSplash(provider)
    || Object.entries(COMBINATION_KEYS).some(([marker, key]) => provider[marker] === true && provider.apiKey === key);
};

// Ollama serves its hosted models through the local daemon and marks them in the name.
const HOSTED_OLLAMA_MODEL = /[:-]cloud$/i;

// An API provider on this machine that needs no credential and passes nothing on to a hosted service.
const isLocalOnlyProvider = (provider) => provider?.type === 'api' && isLocalInstanceEndpoint(provider.endpoint)
  && (!provider.apiKey || hasPlaceholderKey(provider)) && !provider.apiKeyEnvVar
  && !provider.gatewayBacked && !provider.orcarouterBacked && !Object.keys(provider.envVars || {}).length;

/** True only for a named model of such a provider that the provider does not itself run on a hosted service. */
export const isLocalOnlyModel = (provider, model) => Boolean(model) && !HOSTED_OLLAMA_MODEL.test(model) && isLocalOnlyProvider(provider);

/**
 * Prompt runner options that keep private text on this machine when its run starts here: if the model fails, only
 * another local model of the same provider may answer. A run that starts on a hosted model gets none and keeps its fallback.
 * With no model named, the provider picks one from its own list, so that run counts as local too.
 */
export const keepLocalRunLocal = (provider, model) => (isLocalOnlyProvider(provider) && !HOSTED_OLLAMA_MODEL.test(model || '')
  ? { allowFallback: false, allowModelCorrection: true } : {});

/** Local weights can be slow: 15 minutes without a word, or two hours in all, ends the call. No other provider steps in. */
export const LOCAL_ONLY_RUN = Object.freeze({
  toolFree: true, allowFallback: false, timeout: 15 * 60_000, absoluteTimeoutMs: 2 * 60 * 60_000, allowExtendedAbsoluteTimeout: true,
});
