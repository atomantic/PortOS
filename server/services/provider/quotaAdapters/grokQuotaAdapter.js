/**
 * Grok quota adapter: parses `grok usage --json` (Grok Build 2.x) and the legacy `/usage show` TUI panel text into quota limits.
 */
import { bufferedSpawn, prepareCliSpawn } from '../../../lib/bufferedSpawn.js';
import { buildCliChildEnv } from '../../../lib/cliChildEnv.js';
import { applyCredentialBootstrap, needsProcessGroup } from '../../../lib/credentialBootstrap.js';
import { parseHumanReset } from '../../../lib/quota/quotaReset.js';
import { telemetryIso } from './quotaCardWindows.js';
import { normalizePlanName } from './tuiQuotaScraper.js';

// Grok's `/usage show` panel reports usage as `<Window> limit: N%` (percent
// USED). Its binary strings expose both `Weekly limit` and `Monthly limit`, so
// different plans surface different windows — parse whichever appear.
// `periodHours` is stated rather than left to `quotaWindows.js` to infer from
// the scope word: this table already knows the answer exactly, and quota-burn
// ranks the target/limiting windows off it (see lib/quotaWindows.js).
const GROK_WINDOWS = {
  weekly: { label: 'Weekly', scope: 'week', periodHours: 7 * 24 },
  monthly: { label: 'Monthly', scope: 'month', periodHours: 30 * 24 },
};

const GROK_CLI_USAGE_TIMEOUT_MS = 15_000;

const GROK_STATUS_RESULTS = {
  managedByTeam: { error: 'Usage limits are managed by your team.' },
  selfMetered: { error: 'Usage limits are managed by your team.' },
  noBillingData: { error: 'No billing data available for this Grok account.' },
  apiKey: { supported: false, note: 'Grok Build CLI is authenticated with an API key — no subscription quota to report.' },
  modelEndpoint: { supported: false, note: 'Grok Build CLI is using a custom model endpoint — no subscription quota to report.' },
};

/**
 * Parse the structured JSON emitted by `grok usage --json` (Grok Build 2.x+).
 * Returns null when `text` is not a recognized JSON payload so the caller can
 * fall back to plain-text parsing or TUI scraping. Pure. Exported for tests.
 *
 * @returns {{ status: string, plan: string|null, limits: Array, supported?: boolean, note?: string, error?: string } | null}
 */
export function parseGrokUsageJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{')) return null;
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || typeof data.status !== 'string') return null;

  const plan = normalizePlanName(data.plan);
  const partialFailure = typeof data.partialFailure === 'string' && data.partialFailure.trim()
    ? data.partialFailure.trim()
    : null;

  if (data.status === 'ok') {
    const period = typeof data.period === 'string' ? data.period.toLowerCase() : '';
    const windowSpec = GROK_WINDOWS[period];
    if (!windowSpec || typeof data.usedPercent !== 'number' || !Number.isFinite(data.usedPercent)) {
      return { status: 'ok', plan, limits: [], error: partialFailure || 'No quota data found in Grok Build CLI usage output.' };
    }
    const percentUsed = Math.min(100, Math.max(0, Math.round(data.usedPercent)));
    return {
      status: 'ok',
      plan,
      limits: [{
        key: period,
        label: windowSpec.label,
        scope: windowSpec.scope,
        periodHours: windowSpec.periodHours,
        model: null,
        percentUsed,
        percentRemaining: 100 - percentUsed,
        resetsAt: telemetryIso(data.resetsAt),
        timezone: null,
      }],
    };
  }

  const mapped = GROK_STATUS_RESULTS[data.status];
  if (mapped) return { status: data.status, plan, limits: [], ...mapped };
  return { status: data.status, plan, limits: [], error: partialFailure || `Grok Build CLI reported usage status "${data.status}".` };
}

/**
 * Query Grok 2.x's non-interactive `grok usage --json` subcommand (0-token,
 * no PTY). Returns `{ card }` when the CLI gave a definitive answer,
 * `{ fallbackSlashCommand }` when the CLI directs us to the TUI `/usage` panel,
 * or `null` to fall back to the legacy `/usage show` TUI scrape (Grok 1.x).
 */
export async function tryGrokCliUsage({ provider, command, env, tz, base }) {
  const spawned = applyCredentialBootstrap(provider, command, ['usage', '--json']);
  const childEnv = buildCliChildEnv({ before: env });
  const launch = prepareCliSpawn(spawned.command, spawned.args, childEnv);
  const result = await bufferedSpawn(launch.command, launch.args, {
    env: childEnv,
    timeoutMs: GROK_CLI_USAGE_TIMEOUT_MS,
    processGroup: needsProcessGroup(spawned.wrapped),
  });

  if (result.error?.code === 'ENOENT') {
    throw new Error(`Failed to run Grok Build CLI '${command}': ${result.error.message}`);
  }

  if (result.success) {
    const parsed = parseGrokUsageJson(result.stdout);
    if (parsed) {
      const fetchedAt = new Date().toISOString();
      const planPatch = parsed.plan ? { plan: parsed.plan } : {};
      if (parsed.supported === false) {
        return { card: { ...base, ...planPatch, supported: false, approximate: false, limits: [], note: parsed.note, fetchedAt } };
      }
      if (parsed.limits.length) {
        return {
          card: {
            ...base,
            ...planPatch,
            supported: true,
            approximate: false,
            limits: parsed.limits,
            note: 'Live Grok Build CLI plan usage.',
            fetchedAt,
          },
        };
      }
      return { card: { ...base, ...planPatch, supported: true, approximate: false, limits: [], error: parsed.error, fetchedAt } };
    }
    const textParsed = parseGrokUsage(result.stdout, { now: Date.now(), timezone: tz });
    if (textParsed.limits.length) {
      const namedPlan = normalizePlanName(textParsed.plan);
      return {
        card: {
          ...base,
          ...(namedPlan ? { plan: namedPlan } : {}),
          supported: true,
          approximate: false,
          limits: textParsed.limits,
          note: 'Live Grok Build CLI plan usage.',
          fetchedAt: new Date().toISOString(),
        },
      };
    }
  }

  const stderr = String(result.stderr || '');
  if (/not signed in/i.test(stderr)) {
    return {
      card: {
        ...base,
        supported: true,
        limits: [],
        error: 'Not signed in to Grok Build CLI — run `grok login` to see quota.',
        fetchedAt: new Date().toISOString(),
      },
    };
  }
  if (/(?:run|use)\s+\/usage\b/i.test(stderr)) {
    return { fallbackSlashCommand: '/usage' };
  }
  return null;
}

/**
 * Parse the Grok Build `/usage show` panel text. Emits one row per usage window
 * present (`Weekly limit: N%` and/or `Monthly limit: N%`, percent USED) plus a
 * shared `Next reset: <date>`. Exported for tests. Pure given `now`.
 *
 * The panel's reset is a local-time date with no year and no zone (`August 10,
 * 06:07`); it is normalized to ISO here, at the adapter, so the Usage page can
 * localize it. `timezone` is the zone the TUI rendered in — the fetcher forces
 * the machine's zone on the child, so it passes the same one back in.
 *
 * @returns {{ limits: Array, plan: string|null }}
 */
export function parseGrokUsage(text, { now = Date.now(), timezone } = {}) {
  const str = String(text || '');
  // Append-only terminal stream: a repaint leaves an older copy of a line ahead
  // of the newer one, so keep the LAST value seen per window (freshest frame) —
  // same repaint hazard as parseAgyUsage.
  const byWindow = new Map();
  // Grok 1.0 names the subscription in the window header:
  // `Weekly limit (SuperGrok)`. Last named frame wins on a repaint.
  // Anything else in those parens — a note, a timestamp, a repaint fragment —
  // is not a plan name, so only identifier-like tokens are accepted:
  // alphanumeric start, then alphanumeric plus separators (dots, commas, underscores,
  // plus, hyphen), with interior spaces allowed only before uppercase letters/digits
  // (vendor names like "Claude Max 20x"). This rejects arbitrary English prose like
  // "as of Tuesday" while keeping recognized tiers on the Usage card. The 60-char
  // cap is unchanged from the single-token form: a scraped fragment that happens to
  // be shaped like a tier is still not one. A missing plan reads as unknown; a wrong
  // one reads as fact.
  const PLAN_NAME =
    /^(?=.*[A-Za-z])(?=.{1,60}$)[A-Za-z0-9](?:[A-Za-z0-9.,_+-]*(?:[ ][A-Z0-9][A-Za-z0-9.,_+-]*)*)?$/;
  let plan = null;

  const matches = [...str.matchAll(/(weekly|monthly)\s+limit(?:\s*\(([^)]+)\))?:?/gi)];
  for (let idx = 0; idx < matches.length; idx++) {
    const m = matches[idx];
    const window = m[1].toLowerCase();
    const named = m[2]?.trim();
    if (named && PLAN_NAME.test(named)) plan = named;
    if (!GROK_WINDOWS[window]) continue;

    const startPos = m.index + m[0].length;
    const endPos = idx + 1 < matches.length ? matches[idx + 1].index : str.length;
    const segment = str.slice(startPos, endPos);
    const segmentLines = segment.split('\n');

    let percentUsed = null;
    for (let l = 0; l < Math.min(segmentLines.length, 5); l++) {
      const pct = segmentLines[l].match(/([\d.]+)\s*%/);
      if (pct) {
        percentUsed = Math.min(100, Math.max(0, Math.round(parseFloat(pct[1]))));
        break;
      }
    }

    if (percentUsed !== null && !Number.isNaN(percentUsed)) {
      byWindow.set(window, percentUsed);
    }
  }

  if (!byWindow.size) return { limits: [], plan };

  const resets = [...str.matchAll(/(?:next reset|resets):\s*([A-Za-z0-9 ,:]+?)(?:\s{2,}|│|$|\n)/gi)];
  const resetsAt = resets.length ? parseHumanReset(resets[resets.length - 1][1], { now, timezone }) : null;

  const limits = [...byWindow].map(([window, percentUsed]) => ({
    key: window,
    label: GROK_WINDOWS[window].label,
    scope: GROK_WINDOWS[window].scope,
    periodHours: GROK_WINDOWS[window].periodHours,
    model: null,
    percentUsed,
    percentRemaining: 100 - percentUsed,
    resetsAt,
    timezone: null,
  }));
  return { limits, plan };
}
