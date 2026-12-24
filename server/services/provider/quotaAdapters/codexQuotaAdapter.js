/**
 * Codex quota adapter: tails local rollout logs and optionally queries the live account through the app-server, serving the fresher reading.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { WAIT } from '../../../lib/staleWhileRevalidate.js';
import { compareNewerWins } from '../../../lib/lwwTimestamp.js';
import { createSingleFlight } from '../../../lib/singleFlight.js';
import { readFileTail } from '../../../lib/fileUtils.js';
import { codexHomeDir, readCodexRoutingOverride } from '../../../lib/codexUserConfig.js';
import { parseCodexRateLimits, mapCodexQuota, CODEX_ROUTING_CAVEAT } from './codexRateLimits.js';
import { unexpiredLimits } from './quotaCardWindows.js';

const CODEX_SCAN_FILE_LIMIT = 15;
const CODEX_TAIL_BYTES = 256 * 1024;
// Longest window Codex meters (7 days) plus a day of slack for the timezone
// its day-directory names are written in. A session older than this cannot
// hold a window that has not already reset.
const CODEX_MAX_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * Newest-first rollout logs under <codexHome>/sessions, as
 * `{ path, dayStartMs }`. Codex lays sessions out as
 * `sessions/YYYY/MM/DD/rollout-<ISO-timestamp>-<uuid>.jsonl`, so directory and
 * file names both sort chronologically — walk them in descending lexicographic
 * order and stop as soon as the scan limit is hit (typically 1-2 leaf dirs
 * touched, zero stat calls). `dayStartMs` comes from the directory names, so
 * a caller can age a file out without stat'ing it.
 */
async function listCodexRolloutFiles(codexHome) {
  const sessionsDir = join(codexHome, 'sessions');
  const newestFirstDirs = async (dir) =>
    (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();

  const files = [];
  for (const year of await newestFirstDirs(sessionsDir)) {
    for (const month of await newestFirstDirs(join(sessionsDir, year))) {
      for (const day of await newestFirstDirs(join(sessionsDir, year, month))) {
        const dayDir = join(sessionsDir, year, month, day);
        // Local midnight of the directory's date — the earliest instant any
        // session inside it can have started. NaN for a non-date dir name,
        // which compares false against every cutoff and so is never aged out.
        const dayStartMs = new Date(`${year}-${month}-${day}T00:00:00`).getTime();
        const names = (await readdir(dayDir).catch(() => []))
          .filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'))
          .sort()
          .reverse();
        for (const name of names) {
          files.push({ path: join(dayDir, name), dayStartMs });
          if (files.length >= CODEX_SCAN_FILE_LIMIT) return files;
        }
      }
    }
  }
  return files;
}

/**
 * The last live account reading, retained so a passive page load can serve it.
 *
 * NOT a TTL cache: `codexAppServer` already caches readiness for 15s, and a
 * reading's usefulness here is decided by its own `fetchedAt` against the
 * rollout log's, never by how long this module has held it. So the pair is
 * exactly "retain the last reading" plus "coalesce concurrent live reads" —
 * a single-flight and a variable, which is what the code does.
 */
let retainedLiveCodexCard = null;
const codexLiveFlight = createSingleFlight();

/** Test-only: forget the retained live Codex account reading. */
export function __resetCodexLiveQuotaCache() {
  retainedLiveCodexCard = null;
}

/**
 * Query the signed-in ChatGPT account's quota through the Codex app-server.
 * Starts no turn and spends no tokens. Throws when the account can't answer.
 */
async function readLiveCodexQuota() {
  const { getCodexAccountReadiness } = await import('../../codexAppServer.js');
  const readiness = await getCodexAccountReadiness({ fresh: true });
  if (readiness?.rateLimits == null) throw new Error('Codex reported no account rate limits');
  const window = (value) => value && ({
    used_percent: value.usedPercent,
    window_minutes: value.windowDurationMins,
    resets_at: value.resetsAt ? Date.parse(value.resetsAt) / 1000 : null,
  });
  const quota = mapCodexQuota({
    primary: window(readiness.rateLimits.primary),
    secondary: window(readiness.rateLimits.secondary),
    plan_type: readiness.account?.planType,
  }, null);
  const checkedAt = Number.isFinite(readiness.checkedAt) ? readiness.checkedAt : Date.now();
  retainedLiveCodexCard = {
    ...quota,
    approximate: false,
    fetchedAt: new Date(checkedAt).toISOString(),
    note: ['Live Codex account quota.', readCodexRoutingOverride()?.overridden === true ? CODEX_ROUTING_CAVEAT : null].filter(Boolean).join(' '),
  };
  return retainedLiveCodexCard;
}


/**
 * Passive reads stay local; a fresh request queries the account without
 * starting a turn.
 *
 * The two sources disagree by design: the app-server knows the account's
 * current state, while the rollout logs only know what the last Codex TURN was
 * told — which may be days stale. Serving the log tail unconditionally on
 * passive reads is what made the card snap back to an old percentage as soon as
 * the user navigated away from an explicit Refresh.
 *
 * METERS decide, not clocks. A card carrying no meters is the absence of a
 * reading, not a newer one: `fetchCodexQuota` stamps its own clock on a
 * synthetic "no session logs" card and on window-less telemetry, so ranking the
 * two cards by `fetchedAt` alone let an empty card retire a live account
 * reading — an install that runs Codex only through PortOS (no rollout logs at
 * all) lost its quota meters on the very next poll. Only when both sides
 * actually have meters is the timestamp the question.
 */
export async function fetchCurrentCodexQuota({ wait = WAIT.CACHED } = {}) {
  if (wait === WAIT.FRESH) {
    const live = await codexLiveFlight.run('codex:account', readLiveCodexQuota).catch(() => null);
    if (live) return live;
    const quota = await fetchCodexQuota();
    return { ...quota, refreshUnavailable: true, note: `Live Codex quota refresh unavailable; showing local telemetry. ${quota.note || ''}`.trim() };
  }
  const now = Date.now();
  const quota = await fetchCodexQuota({ now });
  // Pruned at serve time and never written back: the retained card stays the
  // canonical reading, so a later read prunes further rather than compounding.
  const liveLimits = unexpiredLimits(retainedLiveCodexCard, now);
  if (!liveLimits.length) return quota;
  const live = { ...retainedLiveCodexCard, limits: liveLimits };
  if (!quota.limits.length) return live;
  return compareNewerWins(quota.fetchedAt, live.fetchedAt) ? quota : live;
}

/** Exported for tests (which point `codexHome` at a fixture tree). */
export async function fetchCodexQuota({ codexHome = codexHomeDir(), now = Date.now() } = {}) {
  const routingOverridden = readCodexRoutingOverride()?.overridden === true;
  const files = await listCodexRolloutFiles(codexHome);
  // Newest-usable-wins across files, exactly as parseCodexRateLimits applies it
  // within one: keep the newest window-less reading as a fallback, but keep
  // looking for one that carries a meter.
  let fallback = null;
  for (const { path: file, dayStartMs } of files) {
    // Nothing older than the longest window can still hold an unexpired meter,
    // so once a fallback is in hand those files can only repeat it — stop
    // rather than tail-read every remaining session. Without this an install
    // whose last Codex run has aged out re-reads the full CODEX_SCAN_FILE_LIMIT
    // on every poll, and this adapter (unlike the others) has no cache.
    if (fallback && dayStartMs < now - CODEX_MAX_WINDOW_MS) break;
    const tail = await readFileTail(file, CODEX_TAIL_BYTES);
    if (!tail) continue;
    const found = parseCodexRateLimits(tail, { now });
    if (!found) continue;
    const quota = mapCodexQuota(found.rateLimits, found.timestamp, { now, routingOverridden });
    if (quota.limits.length) return quota;
    fallback ??= quota;
  }
  if (fallback) return fallback;
  return {
    family: 'codex',
    label: 'Codex',
    supported: true,
    plan: 'unknown',
    limits: [],
    activity: [],
    approximate: true,
    fetchedAt: new Date().toISOString(),
    error: files.length
      ? 'No rate-limit telemetry found in recent Codex session logs.'
      : 'No Codex session logs found — run Codex once to populate usage telemetry.'
  };
}
