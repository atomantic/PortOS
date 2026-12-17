/**
 * Generic TUI `/usage` scraper: provider selection, the shared 5-minute stale-while-revalidate scrape cache and the cold-cache pending card.
 */
import { notifyProviderQuotaUpdated } from '../providerQuotaEvents.js';
import { isProcessProvider } from '../../../lib/provider/providerTypes.js';
import { commandBasename } from '../../../lib/provider/providerModels.js';
import { systemTimeZone } from '../../claudeCodeUsage.js';
import { scrapeTuiUsage } from '../../../lib/tuiUsageScrape.js';
import { applyCredentialBootstrap, needsProcessGroup } from '../../../lib/credentialBootstrap.js';
import { createStaleWhileRevalidate, PENDING, WAIT } from '../../../lib/staleWhileRevalidate.js';

// --- Antigravity + Grok: scrape the interactive TUI `/usage` panel ----------
//
// Neither CLI exposes quota in non-interactive `--print` mode (there, `/usage`
// is treated as an LLM prompt — wrong data, and it burns tokens). Their only
// usage surface is an interactive slash command, so we drive the real TUI in a
// sandbox PTY (see lib/tuiUsageScrape.js) and parse the rendered screen. The
// slash command renders synchronously (no LLM turn) → 0-token, user-triggered.

// A TUI scrape costs ~10-15s (spawn + sign-in + render) — far too slow to repeat
// on every page poll, and far too slow to BLOCK one on. Stale-while-revalidate:
// a cached reading goes out immediately and the refresh lands behind the
// response, so only a genuinely cold cache (or an explicit `wait: 'fresh'`) ever
// waits. Each card stamps its own `fetchedAt` inside the producer, so a served
// stale reading still reports its real age. See lib/staleWhileRevalidate.js for
// the failure-backoff and PENDING contracts.
//
// A scrape that produced NO limits is a degraded panel, not a real reading — it
// gets the short TTL so the next view self-heals, while still being cached
// (leaving it uncached turns each poll into a fresh PTY spawn).
const scrapeCache = createStaleWhileRevalidate({
  ttlMs: 5 * 60 * 1000,
  onSettled: notifyProviderQuotaUpdated,
  isComplete: (card) => Boolean(card?.limits?.length),
});

/** Test-only: clear the TUI-scrape TTL cache so a suite isn't order-dependent. */
export function __resetUsageScrapeCache() {
  scrapeCache.clear();
}

export function normalizePlanName(plan) {
  const trimmed = typeof plan === 'string' ? plan.trim() : '';
  return trimmed && trimmed.toLowerCase() !== 'unknown' ? trimmed : null;
}

/**
 * Pick the enabled provider to actually drive for a TUI scrape: a `tui` or `cli`
 * process provider, never an `api` provider. The `/usage` panel is a property of
 * the local CLI/TUI, not the OpenAI-compatible API endpoint — an install that
 * enables only the API provider (e.g. the built-in `grok` API, matched by id)
 * has no scrapeable surface and no `command` to spawn, so return null and let
 * the fetcher report it unsupported rather than launching an unrelated binary.
 *
 * A `tui`-type provider is preferred over a `cli`-type one (and within a type,
 * the one whose command basename is `binary`): a TUI provider is configured for
 * interactive use, so its `args` are safe to forward, whereas a CLI provider's
 * args are one-shot/headless flags that would break the interactive `/usage`.
 */
function pickScrapeProvider(providers, binary) {
  const cliTui = (providers || []).filter(isProcessProvider);
  const byBinary = (list) => list.find((p) => commandBasename(p.command) === binary) || list[0];
  const tui = cliTui.filter((p) => p.type === 'tui');
  const cli = cliTui.filter((p) => p.type === 'cli');
  return byBinary(tui) || byBinary(cli) || null;
}

/**
 * Build a family `fetch` fn that scrapes a TUI `/usage` panel and maps it to the
 * common quota shape (cached; `refresh` bypasses). It drives the matched
 * provider's configured `command` (falling back to `binary`) and `envVars`, so
 * an absolute-path or env-authenticated provider scrapes with the same
 * invocation a normal run uses. `parse` returns `{ limits }`; an empty result
 * becomes a `supported`-but-`error` card so the UI shows a soft warning rather
 * than a blank card. `name` is the human product name spliced into the copy.
 */
export function makeTuiUsageFetcher({ id, binary, slashCommand, label, parse, name, readyMarker, tryCli }) {
  return async ({ wait = WAIT.CACHED, providers = [] } = {}) => {
    const base = { family: id, label, plan: null, activity: [], approximate: true, fetchedAt: new Date().toISOString() };
    const provider = pickScrapeProvider(providers, binary);
    // No CLI/TUI provider (e.g. only the API provider is enabled) → unsupported.
    // Returned OUTSIDE cachedScrape so it is NOT cached: enabling the CLI later
    // must take effect on the next load, not be masked by a 5-min stale "off".
    if (!provider) {
      return Promise.resolve({ ...base, supported: false, limits: [], note: `${name} usage is read from the local CLI/TUI — enable the ${name} to see quota (the API provider has no queryable usage surface).` });
    }
    const command = provider.command || binary;
    // Args are forwarded ONLY for a `tui`-type provider — those are interactive
    // args (a wrapper script path, `--project <id>`, etc.). A `cli`-type
    // provider's args are one-shot/headless flags (`-p`, `exec -`, `--print`,
    // `--prompt-file`) that would break the interactive TUI `/usage` needs.
    const args = provider.type === 'tui' && Array.isArray(provider.args) ? provider.args : [];
    // The TUI renders reset times in its own timezone; a server under PM2 runs
    // in UTC, so pass the machine's real zone (as claudeCodeUsage.js does) or
    // Grok's zoneless "Next reset" is off for non-UTC installs.
    const tz = systemTimeZone();
    const env = { ...(provider.envVars || {}), ...(tz ? { TZ: tz } : {}) };
    // Key the cache by the resolved invocation, not just the family id — so a
    // provider edit (different account via envVars, tui↔cli switch, arg change)
    // doesn't serve the previous account's quota from a stale entry.
    const cacheKey = `${id}:${command}:${provider.type}:${JSON.stringify(env)}:${JSON.stringify(args)}`;
    const card = await scrapeCache.read(cacheKey, async () => {
      let effectiveSlashCommand = slashCommand;
      if (tryCli) {
        const cliResult = await tryCli({ provider, command, env, tz, base });
        if (cliResult?.card) return cliResult.card;
        if (cliResult?.fallbackSlashCommand) effectiveSlashCommand = cliResult.fallbackSlashCommand;
      }
      // The scrape spawns the provider like any other site: wrapped by its
      // credential bootstrap when configured (credentialBootstrap.js), or the
      // TUI comes up unauthenticated and never renders a usage panel.
      const spawned = applyCredentialBootstrap(provider, command, args);
      const text = await scrapeTuiUsage({
        command: spawned.command, args: spawned.args, slashCommand: effectiveSlashCommand, env, readyMarker,
        // The scrape kills the PTY on every exit path; with a wrapper in front
        // that has to reach the harness behind it, not just the wrapper (#7496).
        processGroup: needsProcessGroup(spawned.wrapped),
      });
      // The panel's reset is relative (agy) or zone-less (grok) — both resolve
      // against the read's own clock and the zone the child rendered in.
      const { limits, plan } = parse(text, { now: Date.now(), timezone: tz });
      const namedPlan = normalizePlanName(plan);
      return limits.length
        ? { ...base, supported: true, limits, ...(namedPlan ? { plan: namedPlan } : {}), note: `Scraped from the ${name} /usage panel — local, approximate.`, fetchedAt: new Date().toISOString() }
        : { ...base, supported: true, limits: [], error: `No quota data found in the ${name} /usage panel.`, fetchedAt: new Date().toISOString() };
    }, { wait });
    return card === PENDING ? pendingCard(base, name) : card;
  };
}

/**
 * A cold-cache placeholder: the reading has STARTED but there is none yet.
 *
 * Distinct from both an error card and an empty one — `pending` is what lets a
 * consumer say "still reading" and come back, rather than rendering a provider
 * that looks broken or out of quota. It carries no limits, so every gate that
 * needs a number fails closed on it (see `evaluateFamily`). One definition, used
 * by every family: a field added here must reach the claude card too.
 */
export const pendingCard = (base, name) => ({
  ...base, supported: true, limits: [], pending: true,
  note: `Reading the ${name} /usage panel…`,
});
