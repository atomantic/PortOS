/**
 * The address checks for a page the user opens in PortOS Browser, shared by a new tab and the live view's address field.
 */
import { assertPublicHttpUrl, isBlockedIngestHost } from '../safeUrlFetch.js';

// Settle window the pinned navigate holds open after the first document response
// so a client-side redirect (meta-refresh / location.replace) that fires just
// after load is captured and IP-verified too, not just the initial nav + HTTP
// redirect chain. Small so an interactive "open this URL" stays responsive.
const NAVIGATE_SETTLE_MS = 1000;

/**
 * Run `navigate(url, pin)` behind the checks that `navigateSchema` cannot do. Validate the address with it first.
 */
export async function navigateWithChecks(url, navigate) {
  // Layer 2 — DNS-resolve pre-check: reject a hostname whose A record points at a
  // blocked (loopback / link-local / cloud-metadata) address BEFORE opening it.
  // Throws a clean 400 (UNSAFE_URL) via the shared safeUrlFetch gate; an
  // IP-literal target skips the lookup (isSafeIngestUrl already classified it).
  await assertPublicHttpUrl(url);
  // Layer 3 — connect-time pin: Chrome resolves DNS itself, so a rebinding answer
  // (or a server-side redirect) could still steer it to a blocked address after
  // the pre-check. `navigate` verifies, against Chrome's OWN reported
  // remoteIPAddress, that the initial nav, EVERY HTTP redirect hop, and any
  // client-side navigation during the settle window connected to an allowed
  // address — failing closed (throws) otherwise.
  return navigate(url, { verifyRemoteIp: (ip) => !isBlockedIngestHost(ip), settleMs: NAVIGATE_SETTLE_MS });
}
