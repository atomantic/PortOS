/**
 * SSRF / key-exfiltration guard for provider `endpoint` URLs.
 *
 * Provider `endpoint` is a free-form URL the user types. Model-refresh and
 * API-run paths attach the provider's `Authorization: Bearer <apiKey>` (a
 * paid/quota-billed LLM key) and `fetch` that host. A hostile or mistyped
 * endpoint could therefore receive the user's paid API key and prompts, or be
 * pointed at a cloud metadata service (169.254.169.254) to exfiltrate instance
 * credentials — classic SSRF.
 *
 * URL syntax, `http:`/`https:` protocol checks, and cloud-metadata blocking
 * ALWAYS apply — even when no API key is attached — so keyless probes cannot
 * be pointed at IMDS or non-HTTP schemes. The host allowlist is scoped to
 * **secret-bearing** requests only, so keyless local/LAN/custom LLMs continue
 * working without `allowCustomEndpoint`. When a key IS attached we require the
 * destination to be one of:
 *   - loopback (localhost / 127.0.0.0/8 / ::1)
 *   - a private / link-local / CGNAT (Tailscale) range — the user's own LAN,
 *     where self-hosted LLM servers legitimately live on this Tailscale-only,
 *     single-user product
 *   - a known paid-LLM provider host (the built-in allowlist)
 *   - an arbitrary host the user has *explicitly* opted into via the provider's
 *     `allowCustomEndpoint` flag
 *
 * Cloud-metadata endpoints are ALWAYS blocked, even with `allowCustomEndpoint`
 * — a bearer token has no business going there and it's the canonical SSRF
 * credential-theft target.
 *
 * Pure, and lives at the toolkit's own root — a peer of
 * `errorDetection.js` — rather than under `internal/`, so PortOS's own
 * `server/services/*` (six modules, at #5619) can import it directly
 * without pulling the full toolkit barrel's much larger graph (routes,
 * providers, runner) just for this one guard (#5625).
 *
 * NOTE: checks are performed on the URL's literal host. We do not resolve DNS,
 * so a user-supplied hostname that resolves to a private/metadata IP is treated
 * as the user's own choice (they typed it) rather than defended against — this
 * matches PortOS's single-user private-network trust model. The metadata and
 * private-range literals below still block the direct-IP SSRF vector.
 */

import { embeddedIPv4Candidates } from '../ipv6EmbeddedV4.js';
import { customOpenAiOrigin } from '../serviceDefinitions.js';
// Cloud-metadata hosts that must NEVER receive a bearer token (IMDS credential
// theft is the classic SSRF payoff). Blocked regardless of opt-in.
const METADATA_HOSTS = new Set([
  '169.254.169.254', // AWS / Azure / GCP / OpenStack / DigitalOcean IMDS (IPv4)
  '100.100.100.200', // Alibaba Cloud metadata
  'fd00:ec2::254', // AWS IMDS (IPv6)
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
]);

// Known paid / quota-billed LLM provider hosts — safe to receive their own key.
const ALLOWED_PROVIDER_HOSTS = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.groq.com',
  'api.mistral.ai',
  'api.deepseek.com',
  'api.x.ai',
  'api.together.xyz',
  'api.together.ai',
  'openrouter.ai',
  'api.openrouter.ai',
  'api.perplexity.ai',
  'api.cohere.ai',
  'api.cohere.com',
  'api.fireworks.ai',
  'api.cerebras.ai',
  'api.orcarouter.ai',
  'integrate.api.nvidia.com', // NVIDIA NIM
  'api.nodecode.ai', // Nodecode
  'api.atlara.ai', // Atlara
]);

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Decode an embedded IPv4 tail — either dotted-decimal (`169.254.169.254`) or
 * the two-hextet hex form (`a9fe:a9fe`) emitted by WHATWG URL — into a
 * dotted-decimal IPv4 string, or `null` if the tail is not a 32-bit IPv4 form.
 * Single-hextet (`::1`) and unspecified (`::`) forms return `null`.
 */
function parseEmbeddedV4Tail(tail) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

/**
 * Collapse an IPv4-mapped IPv6 address (`::ffff:...`) down to its dotted-decimal
 * v4 literal for the secret-host allowlist (`isLocalHost`). Deprecated
 * IPv4-compatible (`::...`) addresses are intentionally NOT unwrapped here
 * because modern stacks do not guarantee local IPv4 routing for them.
 */
function unwrapMappedV4(host) {
  const m = /^::ffff:(.+)$/.exec(host.toLowerCase());
  return (m && parseEmbeddedV4Tail(m[1])) || host;
}

/**
 * Check whether an IPv6 literal carries an embedded cloud-metadata IPv4 address
 * (IPv4-mapped, deprecated IPv4-compatible, SIIT, NAT64 well-known/local-use
 * across RFC 6052 /48, /56, /64, and /96 layouts, or 6to4) for conservative
 * cloud-metadata deny checks — otherwise an embedded-v4 metadata address would
 * bypass the "metadata always blocked" invariant. (Bare decimal/hex/octal IPv4
 * like `0xa9fea9fe` is already canonicalized to dotted-decimal by `new URL()`,
 * so it needs no handling here.)
 */
function hasEmbeddedMetadataHost(host) {
  return embeddedIPv4Candidates(host).some((ip) => METADATA_HOSTS.has(ip));
}

function isLoopbackOrPrivateV4(host) {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, Number(m[3]), Number(m[4])].some((n) => n > 255) || a > 255) return false;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 0) return true; // 0.0.0.0 — treated as local
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (metadata IP blocked earlier)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  return false;
}

function isLoopbackOrPrivateV6(host) {
  const h = host.toLowerCase();
  if (h === '::1') return true; // loopback
  if (h === '::') return true; // unspecified — local
  if (/^fc[0-9a-f]{2}:/.test(h) || /^fd[0-9a-f]{2}:/.test(h)) return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true; // fe80::/10 link-local
  return false;
}

function isLocalHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = unwrapMappedV4(host);
  return isLoopbackOrPrivateV4(v4) || isLoopbackOrPrivateV6(host);
}

/**
 * Decide whether it's safe to contact `endpoint` (and, when `hasSecret` is
 * true, attach a secret / API key). Pure — returns `{ allowed, reason }` and
 * never throws.
 *
 * URL parsing, `http:`/`https:` protocol checks, and cloud-metadata blocking
 * ALWAYS run regardless of `hasSecret`. The host allowlist is only enforced
 * when `hasSecret` is true so keyless local/LAN/custom LLMs continue working.
 *
 * @param {string} endpoint - the provider endpoint URL
 * @param {object} [opts]
 * @param {boolean} [opts.allowCustomEndpoint] - user explicitly opted this
 *   provider into sending secrets to an arbitrary (non-local, non-allowlisted)
 *   host.
 * @param {boolean} [opts.hasSecret=true] - whether a secret/API key will be
 *   attached to the outbound request.
 */
export function evaluateSecretEndpoint(endpoint, { allowCustomEndpoint = false, hasSecret = true } = {}) {
  if (!endpoint || typeof endpoint !== 'string') {
    return { allowed: false, reason: 'missing endpoint URL' };
  }

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { allowed: false, reason: `invalid endpoint URL: ${endpoint}` };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { allowed: false, reason: `unsupported protocol: ${url.protocol}` };
  }

  // WHATWG URL keeps brackets on IPv6 literals (`[::1]`) and preserves trailing
  // FQDN dots (`metadata.google.internal.`); strip both so the host checks
  // below see the canonical bare address.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  // Metadata hosts are blocked unconditionally — even with opt-in or without a secret.
  if (METADATA_HOSTS.has(host) || hasEmbeddedMetadataHost(host)) {
    return { allowed: false, reason: `cloud-metadata endpoint blocked: ${host}` };
  }

  if (!hasSecret) return { allowed: true, reason: null };

  if (isLocalHost(host)) return { allowed: true, reason: null };
  if (ALLOWED_PROVIDER_HOSTS.has(host)) return { allowed: true, reason: null };
  if (allowCustomEndpoint) return { allowed: true, reason: null };

  return {
    allowed: false,
    reason:
      `refusing to send API key to non-allowlisted host "${host}". ` +
      'Enable "allow custom endpoint" on this provider to opt in.',
  };
}

/**
 * Throwing convenience wrapper for call sites that already return/propagate an
 * Error. Always enforces URL/protocol and cloud-metadata checks; additionally
 * enforces the secret-host allowlist when a secret is attached (`hasSecret`).
 */
export function assertSecretEndpoint(endpoint, { hasSecret = false, allowCustomEndpoint = false } = {}) {
  const secretAttached = Boolean(hasSecret);
  const { allowed, reason } = evaluateSecretEndpoint(endpoint, {
    allowCustomEndpoint,
    hasSecret: secretAttached,
  });
  if (!allowed) {
    // 400, not the caller's 502 default: nothing upstream failed — the endpoint
    // is misconfigured and the user has to change it (or opt in via
    // `allowCustomEndpoint`). Reported as BAD_GATEWAY it reads as "the vendor is
    // down, retry", so the user retries instead of fixing it — and any status
    // >= 500 also makes errorHandler log a full stack for a plain config error.
    const prefix = secretAttached ? 'Blocked outbound API-key request' : 'Blocked outbound endpoint request';
    const blocked = new Error(`${prefix}: ${reason}`);
    blocked.status = 400;
    throw blocked;
  }
}

/** Consent is specific to a user-configured generic endpoint. It never adds a
 * host to the registry, never allows non-HTTPS or metadata endpoints. */
export function trustedCustomEndpointOrigin(endpoint) {
  const origin = customOpenAiOrigin(endpoint);
  return origin && evaluateSecretEndpoint(endpoint, { allowCustomEndpoint: true }).allowed ? origin : null;
}

export const hasTrustedCustomEndpoint = (instance, endpoint) => Boolean(
  instance?.definitionId === 'openai-compatible' && instance.trustedEndpointOrigin
    && instance.trustedEndpointOrigin === trustedCustomEndpointOrigin(endpoint)
);

/** A stored generic-service grant cannot follow a changed record endpoint. */
export const providerAllowsCustomEndpoint = (provider, endpoint = provider?.endpoint) =>
  provider?.allowCustomEndpoint === true && (!provider.customEndpointOrigin || provider.customEndpointOrigin === trustedCustomEndpointOrigin(endpoint));
