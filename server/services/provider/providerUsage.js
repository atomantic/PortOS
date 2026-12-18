/**
 * Provider subscription-quota adapters for /devtools/usage — one card per
 * enabled provider *family* (claude, codex, agy, grok), each answering "how
 * much usage do I have left." Every adapter returns the common shape:
 *
 *   { family, label, supported, plan?, limits[], activity[], metrics?[],
 *     approximate, fetchedAt, note?, error?, burnable? }
 *
 * `supported: false` means the provider has no queryable usage surface at all
 * (the UI renders a muted "not available" note, never an error). A supported
 * adapter that fails transiently returns `error` instead of throwing so one
 * broken CLI can't 500 the whole endpoint. `error` also carries the reason a
 * reading that DID succeed has nothing to meter (a spent credit balance, a
 * degraded panel) — in both cases it is the sentence to show in place of
 * meters, so consumers must not word it as a failure.
 *
 * `fetchedAt` is WHEN THE READING WAS TAKEN, never when it was served — an
 * adapter reading a log of past events stamps that log's own timestamp, not its
 * clock. Every consumer ranks cards by it: the federated merge takes the
 * freshest reading per limit key (`lib/fleetQuotas.js`), the shared store keeps
 * the newest card per family (`services/provider/providerQuotaShare.js`), and the UI
 * ages what it shows. A card that overstates its freshness wins all three.
 *
 * `metrics[]` is for a backend whose quota cannot be queried at all: it renders
 * as labelled stat tiles instead of a meter, so an adapter never has to invent
 * a percentage to have something to show. `burnable: false` marks a card the
 * quota-burn candidate feed must skip — a limit with no measurable headroom is
 * not capacity to spend down.
 *
 * AI Provider Usage Policy: these fetches run only on user request from the
 * usage page — never at server boot — and none of them consume tokens (the
 * Claude `/usage` print-mode call is 0-token; the Codex adapter only reads
 * local session logs or reads account quota via app-server; Grok queries
 * `grok usage --json` (falling back to the interactive TUI `/usage` panel on
 * older/non-daemon builds); Antigravity drives an interactive `/usage` slash
 * command that renders synchronously, with no LLM turn).
 *
 * Caching: the claude adapter carries its own 60s cache + single-flight inside
 * claudeCodeUsage.js; the codex adapter is a bounded local-file tail read (1-2
 * leaf dirs on a typical layout) plus a retained copy of the last LIVE account
 * reading, served whenever it is the fresher of the two; the Antigravity/Grok
 * adapters carry a 5-min cache + single-flight here (`cachedScrape`) because
 * each TUI scrape costs ~10-15s (spawn + sign-in + render), too slow to repeat
 * per page poll.
 */
import { getAllProviders } from './providers.js';
import { hasLocalRuntimeMarker } from '../../lib/aiToolkit/internal/localRuntimeMarkers.js';
import { getClaudeCodeUsage } from '../claudeCodeUsage.js';
import { PROVIDER_FAMILIES, familyForProvider } from '../../lib/provider/providerFamilies.js';
import { PENDING, WAIT } from '../../lib/staleWhileRevalidate.js';
import { getSettings } from '../settings.js';
import { getImageGenQuota, IMAGE_GEN_FAMILY, isQuotaTrackedImageMode } from '../imageGenQuota.js';
import { mergeFleetQuotaCards } from '../../lib/fleetQuotas.js';
import { getFleetQuotaEntries } from '../peer/peerUsage.js';
import { readLocalQuotaCards, recordLocalQuotaCards } from './providerQuotaShare.js';
import { getApiBilledInstanceIds } from '../usage/usageFleetBilling.js';
import { enabledCloudImageModes } from '../imageGen/modes.js';
import { pruneExpiredWindows, stampReadAt } from './quotaAdapters/quotaCardWindows.js';
import { parseCodexRateLimits, mapCodexQuota } from './quotaAdapters/codexRateLimits.js';
import { fetchCodexQuota, fetchCurrentCodexQuota, __resetCodexLiveQuotaCache } from './quotaAdapters/codexQuotaAdapter.js';
import { agyRefreshToIso, parseAgyUsage } from './quotaAdapters/agyQuotaAdapter.js';
import { parseGrokUsageJson, parseGrokUsage, tryGrokCliUsage } from './quotaAdapters/grokQuotaAdapter.js';
import { makeTuiUsageFetcher, pendingCard, __resetUsageScrapeCache } from './quotaAdapters/tuiQuotaScraper.js';

// Public/test surface lives in the adapter modules; re-exported so importers keep one entry point.
export { parseCodexRateLimits, mapCodexQuota, fetchCodexQuota, __resetCodexLiveQuotaCache, agyRefreshToIso, parseAgyUsage, parseGrokUsageJson, parseGrokUsage, __resetUsageScrapeCache };

// --- Claude: wrap the existing /usage CLI parser ---------------------------

const CLAUDE_BASE = { family: 'claude', label: 'Claude Code', plan: null, activity: [], approximate: true };

async function fetchClaudeQuota({ wait = WAIT.CACHED } = {}) {
  const data = await getClaudeCodeUsage({ wait });
  // Cold cache and the caller can poll — the CLI run has been started, so the
  // next read gets a real card.
  if (data === PENDING) return pendingCard({ ...CLAUDE_BASE, fetchedAt: new Date().toISOString() }, 'Claude Code');
  return {
    family: 'claude',
    label: 'Claude Code',
    supported: true,
    plan: data.plan,
    limits: data.limits,
    activity: data.activity,
    approximate: data.approximate,
    // Activity is an approximation for the machine that took this reading;
    // the peer merge can replace this note with its own combined caption.
    note: data.approximate ? 'Activity is approximate and observed on this instance.' : null,
    fetchedAt: data.fetchedAt
  };
}

// --- Family registry --------------------------------------------------------

/**
 * The quota reader for each family, keyed by the family id that
 * `lib/provider/providerFamilies.js` defines. Identity (which provider is on which plan)
 * lives in that pure lib so cost attribution and route validation can ask
 * without importing this module's PTY-scraping graph; only the readers — which
 * genuinely spawn subprocesses — live here.
 */
const FAMILY_FETCHERS = {
  claude: fetchClaudeQuota,
  codex: fetchCurrentCodexQuota,
  agy: makeTuiUsageFetcher({ id: 'agy', binary: 'agy', slashCommand: '/usage', label: 'Antigravity', parse: parseAgyUsage, name: 'Antigravity CLI', readyMarker: /Weekly Limit(?:\s+Remaining)?|Five Hour Limit(?:\s+Remaining)?|Models & Quota/i }),
  grok: makeTuiUsageFetcher({ id: 'grok', binary: 'grok', slashCommand: '/usage show', label: 'Grok', parse: parseGrokUsage, name: 'Grok Build CLI', readyMarker: /(Weekly|Monthly) limit/i, tryCli: tryGrokCliUsage })
};

const FAMILIES = PROVIDER_FAMILIES.map((family) => ({ ...family, fetch: FAMILY_FETCHERS[family.id] }));

/**
 * Distinct quota families among the enabled providers, in registry order.
 * Local-runtime wrappers are excluded regardless of which CLI binary they
 * launch — a local model has no subscription quota, so e.g. an enabled
 * `claude-ollama` must not surface a Claude Code card (nor a codex/agy/grok
 * wrapper its family's card).
 *
 * Membership comes from `familyForProvider` rather than a second copy of the
 * matcher + local-runtime exclusion list. That predicate is ALREADY what cost
 * attribution and the Subscriptions page's enabled state use, and this function
 * is what the savings card uses — one definition is what makes "the two can
 * never disagree" structural instead of a promise two predicates have to keep.
 * (It also settles a provider config that matched two families: it now belongs
 * to the first, here as everywhere else, rather than lighting up both.)
 */
export function resolveEnabledFamilies(providers) {
  const enabledIds = new Set(
    (providers || [])
      .filter((p) => p?.enabled)
      .map((p) => familyForProvider(p))
      .filter(Boolean)
  );
  return FAMILIES.filter((family) => enabledIds.has(family.id));
}

const fetchFamilyQuota = (family, { wait, providers }) =>
  Promise.resolve(family.fetch({ wait, providers })).catch((err) => ({
    family: family.id,
    label: family.label,
    supported: true,
    limits: [],
    activity: [],
    approximate: false,
    fetchedAt: new Date().toISOString(),
    error: err?.message || String(err)
  }));

/**
 * Quota status for every enabled provider family. Never rejects — per-family
 * failures surface as `error` entries. Each family fetch receives the enabled
 * providers that matched it, so TUI-scrape adapters drive the actual configured
 * provider (command + envVars), not a hardcoded binary.
 *
 * `wait` (see lib/staleWhileRevalidate.js) decides what a slow reading costs the
 * caller. The default `'cached'` serves what is cached and blocks only on a cold
 * one; `'never'` answers a cold cache with a `pending: true` card, for pages
 * that render "still reading" and poll; `'fresh'` bypasses the caches entirely
 * and waits — an explicit Refresh, or a burn cycle about to spend real quota.
 *
 * `family` narrows the read to one card. Each family's reading is an
 * independent multi-second scrape, so the usage page's per-card Refresh asks
 * for exactly the one the user clicked instead of respawning every provider's
 * TUI. A family id that isn't enabled resolves to an empty list — the caller
 * reads that as "this card is gone", not as an error.
 *
 * The reading this machine takes is only ever part of the answer: a
 * subscription is one account across every federated instance. Each card is
 * therefore unified with what peers published for the same family before it is
 * returned — see `lib/fleetQuotas.js` for the two merge rules.
 */
async function readPeerQuotaEntries({ includeEmpty = false } = {}) {
  const excludedInstanceIds = await getApiBilledInstanceIds({ requireReadable: true }).catch((err) => {
    console.error(`❌ Could not read quota billing selection: ${err?.message || err}`);
    return null;
  });
  if (!excludedInstanceIds) return { entries: null, excludedInstanceIds: null };
  const entries = await getFleetQuotaEntries({ excludeInstanceIds: excludedInstanceIds, ...(includeEmpty ? { includeEmpty: true } : {}) }).catch((err) => {
    console.error(`❌ Could not read federated quota readings: ${err?.message || err}`);
    return null;
  });
  return { entries, excludedInstanceIds };
}

function instancePeerQuotas({ entries, excludedInstanceIds }, family) {
  return {
    providers: (entries || []).flatMap((peer) => peer.quotas.filter((card) => !family || card.family === family).map((card) => ({
      ...stampReadAt(pruneExpiredWindows(card, Date.now()), Date.now()), supported: card.supported !== false,
      origin: { self: false, instanceId: peer.instanceId, name: peer.name, capturedAt: peer.capturedAt },
    }))),
    unreportedInstances: (entries || []).filter((peer) => peer.usageExpected !== false && !peer.quotaReported).map((peer) => peer.name || peer.instanceId),
    federationUnavailable: entries === null,
    excludedInstanceIds,
  };
}

export async function getProviderQuotas({ wait = WAIT.CACHED, family = null, period, scope, cacheOnly = false } = {}) {
  // Billing changes only need the already-published peer readings. Do not
  // start a local CLI scrape or rewrite the shared quota store for that read.
  if (scope === 'peers') return instancePeerQuotas(await readPeerQuotaEntries({ includeEmpty: true }), family);
  const { cards, families, complete, imageQuotaComplete } = cacheOnly
    ? await readSavedProviderQuotas(family)
    : await readProviderQuotas({ wait, family, period });
  // Publish this machine's reading to the fleet and fold in every peer's. The
  // two are independent — the peer read excludes our own slot — so they
  // overlap. Recording is awaited rather than fired off so a caller that
  // immediately re-reads (the page's per-card Refresh) sees its own reading.
  const [, peerEntries] = await Promise.all([
    cacheOnly ? null : recordLocalQuotaCards(cards, { families, complete }).catch((err) => {
      console.error(`❌ Could not record local quota readings: ${err?.message || err}`);
    }),
    readPeerQuotaEntries({ includeEmpty: scope === 'instances' }),
  ]);
  if (scope === 'instances') {
    const peers = instancePeerQuotas(peerEntries, family);
    return {
      ...peers,
      providers: [
        ...cards.map((card) => ({ ...card, origin: { self: true, name: 'This instance' } })),
        ...peers.providers,
      ],
      imageQuotaComplete,
    };
  }
  return mergeFleetQuotaCards(cards, peerEntries.entries || []);
}

// Saved observations never dispatch adapters, even when cold or expired.
async function readSavedProviderQuotas(family) {
  const { quotas } = await readLocalQuotaCards();
  const now = Date.now();
  return {
    cards: quotas.filter((card) => !family || card.family === family)
      .map((card) => stampReadAt(pruneExpiredWindows(card, now), now)),
    imageQuotaComplete: null,
  };
}

/** The local readings, before any federated merge. */
async function readProviderQuotas({ wait, family, period }) {
  const result = await getAllProviders();
  const providers = Array.isArray(result) ? result : (result?.providers || []);
  const enabled = providers.filter((p) => p?.enabled && !hasLocalRuntimeMarker(p));
  const families = resolveEnabledFamilies(providers).filter((f) => !family || f.id === family);
  const familyCards = await Promise.all(families.map((f) =>
    fetchFamilyQuota(f, { wait, providers: enabled.filter((p) => familyForProvider(p) === f.id) })));
  // Image gen last: it is a derived/observed card, not a provider-family
  // scrape, and it reads as a footnote to the model-quota cards above it. Not
  // raced with the family scrapes — this is two small local file reads against
  // their multi-second TUI PTY spawns, so concurrency would buy no wall-clock.
  // One expiry pass over every card, here rather than inside an adapter or the
  // fleet merge: "this window has already reset" is a property of any reading,
  // and a rule applied only on the federated path would have a single-machine
  // install rendering a spent meter its federated twin drops.
  const now = Date.now();
  const prune = (cards) => cards.map((card) => stampReadAt(pruneExpiredWindows(card, now), now));
  if (family && family !== IMAGE_GEN_FAMILY) return { cards: prune(familyCards), families: null, complete: null, imageQuotaComplete: null };
  const image = await fetchImageGenQuota({ period });
  const cards = prune(image.card ? [...familyCards, image.card] : familyCards);
  if (family) return { cards, families: null, complete: null, imageQuotaComplete: image.complete };
  const ids = familyCards.map((card) => card.family);
  if (image.card || !image.complete) ids.push(IMAGE_GEN_FAMILY);
  const complete = image.complete && cards.filter((card) => card.family !== IMAGE_GEN_FAMILY)
    .every((card) => !card.pending && !card.error && (card.supported === false || card.limits?.length || card.activity?.length || card.metrics?.length));
  return { cards, families: ids, complete: Boolean(complete), imageQuotaComplete: image.complete };
}

/**
 * The image-gen card is keyed off the imageGen SETTINGS, not the provider
 * registry — a cloud image backend is enabled per-mode in Media Gen Settings,
 * independently of whether that CLI is also an enabled agent provider. That is
 * why it isn't a FAMILIES entry: `resolveEnabledFamilies` gates on
 * `matches(providerConfig)` and there is no provider config to match.
 *
 * Never rejects — a broken read must not 500 the whole usage page, and no card
 * is a better answer than a card asserting a quota state we failed to read.
 */
const fetchImageGenQuota = async ({ period } = {}) => {
  // A settings read that FAILS is not "no cloud backend enabled" — without it
  // we can't tell which backends to report, and silently dropping the card is
  // indistinguishable from the user running local-only. Say so in the log.
  const settings = await getSettings().catch((err) => {
    console.error(`❌ Image-gen quota card: could not read settings (${err?.message || err}) — card omitted`);
    return null;
  });
  // Only quota-window backends — a fal.ai-only install has no quota to show.
  if (!settings) return { card: null, complete: false };
  const enabledModes = enabledCloudImageModes(settings).filter(isQuotaTrackedImageMode);
  if (!enabledModes.length) return { card: null, complete: true };
  return getImageGenQuota({ enabledModes, ...(period ? { period } : {}) }).then((card) => ({ card, complete: !card?.error })).catch((err) => {
    console.error(`❌ Image-gen quota card failed: ${err?.message || err}`);
    return { card: null, complete: false };
  });
};
