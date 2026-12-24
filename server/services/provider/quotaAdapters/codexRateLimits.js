/**
 * Pure parsing and mapping of Codex `rate_limits` telemetry (rollout-JSONL events or app-server payloads) into the common quota card shape.
 */
import { readCodexRoutingOverride } from '../../../lib/codexUserConfig.js';
import { telemetryIso } from './quotaCardWindows.js';

function humanizeWindowMinutes(minutes) {
  if (!Number.isFinite(minutes)) return 'window';
  if (minutes % 10080 === 0) return minutes === 10080 ? 'week' : `${minutes / 10080} weeks`;
  if (minutes % 1440 === 0) return minutes === 1440 ? 'day' : `${minutes / 1440} days`;
  if (minutes % 60 === 0) return `${minutes / 60}h window`;
  return `${minutes}m window`;
}

/**
 * Pure: pick the most informative `rate_limits` payload out of rollout-JSONL
 * content, scanning lines from the end. Returns `{ rateLimits, timestamp }` or
 * null.
 *
 * Most informative, NOT most recent: Codex emits a `rate_limits` event per
 * limit bucket, and the credits bucket reports `primary: null, secondary:
 * null` — no meters at all. Taking the newest line unconditionally let one of
 * those wipe out a perfectly good "100% used, resets <date>" reading from a
 * session minutes earlier, so an exhausted quota rendered as "No rate-limit
 * data reported" instead of a full meter. So: prefer the newest payload that
 * actually carries a usable (unexpired) window, and fall back to the newest
 * window-less payload only when the text holds nothing better.
 *
 * Exported for tests.
 */
export function parseCodexRateLimits(jsonlText, { now = Date.now() } = {}) {
  const lines = String(jsonlText || '').split('\n');
  let fallback = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"rate_limits"')) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // tail-read can clip the oldest line in the chunk mid-JSON
    }
    const rateLimits = parsed?.payload?.rate_limits ?? parsed?.rate_limits;
    if (!rateLimits || typeof rateLimits !== 'object') continue;
    const entry = { rateLimits, timestamp: parsed.timestamp || null };
    if (codexUsableWindows(rateLimits, now).length) return entry;
    fallback ??= entry;
  }
  return fallback;
}

/**
 * A window whose reset has already passed has rolled over — its used_percent
 * describes a spent allowance, not the current one. This matters now that a
 * reading can come from an older session: otherwise a week-old "100% used"
 * meter would keep rendering long after the quota came back. One definition,
 * because `codexNoWindowsMessage` explains the drop this decides.
 */
const codexWindowExpired = (window, now) =>
  Number.isFinite(window?.resets_at) && window.resets_at * 1000 <= now;

function codexLimitEntry(scopeKey, window, now) {
  if (!window || typeof window.used_percent !== 'number') return null;
  if (codexWindowExpired(window, now)) return null;
  const windowLabel = humanizeWindowMinutes(window.window_minutes);
  const percentUsed = Math.round(window.used_percent);
  return {
    key: scopeKey,
    label: `Current ${windowLabel}`,
    scope: scopeKey,
    model: null,
    percentUsed,
    percentRemaining: Math.max(0, 100 - percentUsed),
    resetsAt: Number.isFinite(window.resets_at) ? new Date(window.resets_at * 1000).toISOString() : null,
    timezone: null,
    // How long this window's allowance lasts — stated exactly by the telemetry,
    // so its age limit is known without inferring from the scope word (a plan whose
    // primary window is 7h must not be read as the 5h `session` default). See
    // `lib/quota/quotaWindows.js`; omitted when the payload doesn't state it, which
    // falls back to that classifier.
    ...(Number.isFinite(window.window_minutes) ? { periodHours: window.window_minutes / 60 } : {})
  };
}

/** Pure: the usable (present, numeric, unexpired) meters in a payload. */
function codexUsableWindows(rateLimits, now) {
  return [
    codexLimitEntry('session', rateLimits?.primary, now),
    codexLimitEntry('week', rateLimits?.secondary, now)
  ].filter(Boolean);
}

/**
 * Pure: say WHY a payload produced no meters, so the card explains itself
 * instead of falling through to the client's bare "No rate-limit data
 * reported" — which reads as "we couldn't tell" when the telemetry actually
 * did say something (a spent credit balance, a limit that has since reset).
 */
function codexNoWindowsMessage(rateLimits, now) {
  const bucket = rateLimits?.limit_id ? ` for the "${rateLimits.limit_id}" limit` : '';
  if (rateLimits?.rate_limit_reached_type) {
    return `Codex reports its ${rateLimits.rate_limit_reached_type} rate limit reached${bucket}, with no window telemetry to meter.`;
  }
  // The windows were real and metered — they have simply rolled over since.
  if ([rateLimits?.primary, rateLimits?.secondary].some((w) => codexWindowExpired(w, now))) {
    return `Every rate-limit window Codex last reported${bucket} has since reset — run Codex once for a current reading.`;
  }
  const credits = rateLimits?.credits;
  const balance = credits && !credits.unlimited && credits.has_credits === false
    ? ` — credit balance ${credits.balance ?? 0}`
    : '';
  return `Codex reported no rate-limit windows${bucket} in its latest telemetry${balance}.`;
}

/**
 * Pure: map a codex `rate_limits` payload + event timestamp to the common
 * quota shape. Exported for tests.
 */
/**
 * The caveat every Codex quota card carries when the install's own
 * `~/.codex/config.toml` re-points model routing: these meters describe the
 * signed-in ChatGPT account, and PortOS's Codex runs may not be going there.
 * Names no base URL — that value is machine-local and belongs only in the UI
 * that reads it directly.
 */
export const CODEX_ROUTING_CAVEAT = 'Your ~/.codex/config.toml overrides Codex model routing, so PortOS runs may not be counted here.';

export function mapCodexQuota(rateLimits, timestamp, {
  now = Date.now(),
  // Injected so the mapper stays deterministic in a test: read from the
  // install's own config by default, never probed twice per card.
  routingOverridden = readCodexRoutingOverride()?.overridden === true,
} = {}) {
  const limits = codexUsableWindows(rateLimits, now);
  const expired = !rateLimits?.rate_limit_reached_type
    && [rateLimits?.primary, rateLimits?.secondary].some((window) => codexWindowExpired(window, now));
  const reachedScope = { weekly: 'week', week: 'week', session: 'session' }[String(rateLimits?.rate_limit_reached_type || '').toLowerCase()];
  return {
    family: 'codex',
    label: 'Codex',
    supported: true,
    plan: rateLimits?.plan_type || 'unknown',
    limits,
    activity: [],
    approximate: true,
    ...(routingOverridden ? { routingOverridden: true } : {}),
    // Wording is "telemetry", not "session activity": the reading can come from
    // an older session than the newest one when that session reported no window.
    note: [
      timestamp
        ? `As of the last Codex rate-limit telemetry (${timestamp}). Local telemetry only.`
        : 'As of the last Codex rate-limit telemetry. Local telemetry only.',
      // Advisory only — a routing override never suppresses the meters, it just
      // stops them being presented as if they described PortOS's own work.
      routingOverridden ? CODEX_ROUTING_CAVEAT : null,
    ].filter(Boolean).join(' '),
    ...(limits.length ? {} : { error: codexNoWindowsMessage(rateLimits, now),
      ...(rateLimits?.rate_limit_reached_type ? { quotaStatus: 'limit_reached', ...(reachedScope ? { quotaScope: reachedScope } : {}) } : expired ? { quotaStatus: 'expired' } : {}) }),
    // The TELEMETRY's own timestamp, not the clock we read it at: Codex emits
    // `rate_limits` only while a turn runs, so this reading can be days old and
    // `fetchedAt` is the card contract every consumer ranks by (see the card
    // shape above). Stamping "now" here let a stale log tail outrank both a
    // peer's current reading and this machine's own live account reading.
    fetchedAt: telemetryIso(timestamp) || new Date().toISOString()
  };
}

