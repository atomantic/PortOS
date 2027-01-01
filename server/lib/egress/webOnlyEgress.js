/**
 * The egress guard of a web-only AI run (#28183): one `publicEgressProxy` per run, chained to the user's own proxy.
 *
 * Claude Code's page reader fetches from this machine and its deny rules match
 * host names only, so a public name pointing at a private address needs a check
 * where the connection is made. See `claudeWebOnlyArgs` for the evidence that
 * the page reader honors the proxy variables.
 */

import { startPublicEgressProxy } from './publicEgressProxy.js';
import { upstreamProxyFromEnv } from './upstreamProxy.js';

const MODEL_ENDPOINT_KEY = /^ANTHROPIC_(?:[A-Z]+_)*BASE_URL$/;
// The CLI's own API and sign-in hosts. Behind an upstream proxy this machine
// often cannot resolve public names at all, so these two go upstream by name.
const VENDOR_HOSTS = ['api.anthropic.com:443', 'platform.claude.com:443'];

/** The model endpoints a user configured in place of the vendor's, as URLs. */
function modelEndpoints(layers) {
  const env = Object.assign({}, ...layers.toReversed());
  return Object.entries(env)
    .filter(([key, value]) => MODEL_ENDPOINT_KEY.test(key) && URL.canParse(value))
    .map(([, value]) => new URL(value))
    .filter((url) => /^https?:$/.test(url.protocol));
}

/**
 * Start the guard for one run. It rejects when the proxy cannot start or the
 * user's proxy setting is unusable, and the run must then not start.
 *
 * @param {Array<object|null|undefined>} layers - environments that can configure the run, highest precedence first
 * @returns {Promise<{ url: string, close: () => Promise<void>, endpointHosts: string[] }>} `endpointHosts`: hosts
 *   the address check lets through because they serve the model. The page reader must be denied them by name.
 */
export async function startWebOnlyEgress(layers) {
  const upstream = upstreamProxyFromEnv(...layers);
  const endpoints = modelEndpoints(layers);
  const proxy = await startPublicEgressProxy({
    upstream,
    trustedHosts: [
      ...endpoints.map((url) => `${url.hostname}:${url.port || (url.protocol === 'http:' ? 80 : 443)}`),
      ...(upstream ? VENDOR_HOSTS : []),
    ],
    // The run's own clock ends a stuck connection. A model reply can be silent for minutes.
    idleMs: 0,
  });
  return { ...proxy, endpointHosts: [...new Set(endpoints.map((url) => url.hostname))] };
}
