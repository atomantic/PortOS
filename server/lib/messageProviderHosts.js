/**
 * The first-party web hosts of each browser mail provider: a page script runs only on a tab at one of them.
 *
 * Microsoft redirects `outlook.office.com` and `teams.microsoft.com` to its `cloud.microsoft`
 * domain, and personal accounts settle on the `live.com` hosts, so the start URL's origin is not enough.
 */
import { matchesHttpsOriginHost } from './cdpOriginMatch.js';

const PROVIDER_HOSTS = Object.freeze({
  outlook: Object.freeze(['outlook.office.com', 'outlook.cloud.microsoft', 'outlook.office365.com', 'outlook.live.com']),
  teams: Object.freeze(['teams.microsoft.com', 'teams.cloud.microsoft', 'teams.live.com']),
  gmail: Object.freeze(['mail.google.com'])
});

/** True when `url` is an HTTPS page on one of the provider's hosts, under `pathPrefix` when given. */
export const isProviderUrl = (provider, url, options) => matchesHttpsOriginHost(url, PROVIDER_HOSTS[provider], options);
