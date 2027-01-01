/**
 * Reconcile recorded runs with measured usage from provider transcripts.
 *
 * A run matches by workspace and time window. A nested CLI may leave a
 * transcript without a separate PortOS run, so its own provider gets the
 * measured tokens. An uncorrelated run retains its captured-output estimate.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { estimateTokens, estimateTokensFromChars } from '../../lib/contextBudget.js';
import { isFreeModelId, resolveModelRates } from '../../lib/modelPricing.js';
import { TOKEN_TIER_FIELDS } from '../../lib/usageFields.js';
import { UNKNOWN_MODEL } from '../../lib/provider/transcriptUsage/core.js';
import { familyForProvider } from '../../lib/provider/providerFamilies.js';
import { commandBasename } from '../../lib/provider/providerModels.js';
import { summarizeOpenCodeEvents } from '../../lib/opencodeStream.js';
import { getRecentCodexUsageClaims, recordRunUsage } from './usage.js';
import { grokFastRepairId, grokTurnRepairId } from '../grokUsageRepair.js';
import { longUsageFrom, speedUsageFrom } from './usageBuckets.js';
import { admitCompletion, mergeUsageClaims, pruneUsageClaims, WINDOW_SLACK_MS, withCompletionClaims } from './usageClaims.js';
import { readMeasuredUsage } from './readMeasuredUsage.js';

export { readMeasuredUsage, mergeUsageClaims, WINDOW_SLACK_MS };
export { __resetUsageClaims, CLAIM_RETENTION_MS, snapshotUsageClaims } from './usageClaims.js';
export { __resetUsageIndexCache, cwdMatches, listSubdirs } from './readers/files.js';
export { agyEstimatedBuckets, listAgyConversations } from './readers/agy.js';

const CLAUDE_ID = /claude/i;
const CODEX_ID = /codex/i;
const GROK_ID = /grok/i;
// `agy` is a three-letter binary name, so it needs word boundaries or it would
// match inside an unrelated id; `antigravity` is the long form of the same CLI.
const AGY_ID = /(^|[^a-z0-9])agy([^a-z0-9]|$)|antigravity/i;
const KIMI_ID = /kimi/i;

/**
 * Which model id to record for a measured bucket.
 *
 * PortOS's own id is preferable when the two AGREE, because it carries the
 * provider's shape (a Bedrock prefix, a `[1m]` suffix) that the transcript
 * strips but the pricing table resolves. It must NOT win when they disagree:
 * a run launched as `claude-opus-5` that actually fell back to a local
 * `qwen3.6:35b` would otherwise be priced at Opus rates instead of $0.
 *
 * "Agree" is tested by resolving both through the rate table — that treats
 * `global.anthropic.claude-opus-5[1m]` and `claude-opus-5` as the same model
 * (both resolve to `claude-opus-5`) while catching a genuine substitution.
 * A model-less bucket (`UNKNOWN_MODEL`) resolves to null so the caller prices it
 * at the provider default — EXCEPT when it is the run's only bucket, where the
 * recorded model is used instead. That case is a deliberate choice, not an
 * oversight: with one bucket and no name in the transcript, PortOS's launch-time
 * model is real evidence of what ran, while the provider default is a guess that
 * is often a different model entirely (a Bedrock Opus run defaults to Sonnet
 * rates — $3/$15 instead of $5/$25, understating the very cost this feature
 * exists to measure). With SEVERAL buckets the unnamed one can't be pinned to
 * the recorded model (some other bucket already holds it), so it stays null.
 */
function attributedModel(recordedModel, transcriptModel, singleModel) {
  const fromTranscript = transcriptModel === UNKNOWN_MODEL ? null : transcriptModel;
  if (!singleModel || !recordedModel) return fromTranscript;
  if (!fromTranscript) return recordedModel;
  if (recordedModel === fromTranscript) return recordedModel;
  // A local model can never be an alias of a hosted one — always trust the
  // transcript there, or free inference gets billed at the launch model's rate.
  if (isFreeModelId(fromTranscript) !== isFreeModelId(recordedModel)) return fromTranscript;
  const recordedRate = resolveModelRates(null, recordedModel).rateModel;
  const transcriptRate = resolveModelRates(null, fromTranscript).rateModel;
  // A null rateModel means "nothing in the table recognized this id", and two
  // unrecognized ids are NOT thereby the same model — treating null === null as
  // agreement would keep the launch-time id for a genuine substitution between
  // two unknown models. Require a resolved family to claim they match.
  const sameFamily = recordedRate != null && recordedRate === transcriptRate;
  return sameFamily ? recordedModel : fromTranscript;
}


/**
 * Which transcript family a provider writes, or null for providers that write
 * none (ollama, LM Studio, any API provider). Keyed off the provider id and
 * command, mirroring `providerModels.js`'s predicates — but kept local so this
 * service stays reachable from the completion hook without pulling in the
 * provider graph.
 *
 * The ids match `lib/provider/providerFamilies.js`'s family ids on purpose: a sibling
 * session found in a run's workspace is mapped back to an enabled provider
 * through `familyForProvider`, so the two vocabularies have to agree — with
 * one exception, documented at `resolveFamilyProvider`: `kimi` has no
 * subscription plan for `familyForProvider` to know about, so it is resolved
 * there through a small local matcher instead.
 *
 * `cursor` is deliberately absent — #6045 gated both `cursor` and `kimi` on
 * "only if a durable cwd-keyed session store is found", and Cursor CLI
 * 2026.09.10 has none: `~/.cursor/chats/<hash>/<chatId>/meta.json` is
 * cwd-keyed but carries only `{ cwd, createdAtMs, updatedAtMs,
 * hasConversation }` — no per-turn token counts or message text anywhere;
 * `~/.cursor/ai-tracking/*.db` tracks AI-vs-human code-line attribution for
 * commit scoring, not token usage. A nested `--review-with cursor` pass still
 * falls back to the chars/4 estimate. Re-check on a Cursor CLI upgrade that
 * adds transcript persistence.
 *
 * `kimi` IS present — Kimi Code CLI 0.42.0 writes real per-call billed usage
 * to `~/.kimi-code/sessions/.../agents/<id>/wire.jsonl` (`usage.record`
 * lines); see the Kimi section of `providerTranscriptUsage.js` for the full
 * shape and how it was confirmed.
 * @param {{ providerId?: string|null, command?: string|null }} run
 * @returns {'claude'|'codex'|'grok'|'agy'|'kimi'|null}
 */
export function transcriptFamily({ providerId = null, command = null } = {}) {
  const haystack = `${providerId || ''} ${command || ''}`;
  // Order matters: a `claude-code` provider id contains neither codex nor grok,
  // but check codex first so a hypothetical `codex-claude` wrapper resolves to
  // the CLI that actually writes the rollout.
  if (CODEX_ID.test(haystack)) return 'codex';
  if (GROK_ID.test(haystack)) return 'grok';
  if (AGY_ID.test(haystack)) return 'agy';
  if (KIMI_ID.test(haystack)) return 'kimi';
  if (CLAUDE_ID.test(haystack)) return 'claude';
  return null;
}

/** Every family whose CLI writes a readable session store. */
export const TRANSCRIPT_FAMILIES = ['claude', 'codex', 'grok', 'agy', 'kimi'];

// OpenCode writes no transcript store — but its `--format json` event stream
// (captured stdout) already carries the provider's own output-token counts
// (`lib/opencodeStream.summarizeOpenCodeEvents`). An opencode run is therefore
// reconciled from its stream, not from a session file: matched the same way
// `transcriptFamily` matches (id or command), kept separate from it so the
// sibling scan (which keys off TRANSCRIPT_FAMILIES) never tries to open a
// nonexistent store for it.
const OPENCODE_ID = /opencode/i;

/**
 * Whether this run drove the OpenCode harness (Zen CLI/TUI wrappers included).
 * @param {{ providerId?: string|null, command?: string|null }} run
 * @returns {boolean}
 */
export function isOpencodeRun({ providerId = null, command = null } = {}) {
  return OPENCODE_ID.test(`${providerId || ''} ${command || ''}`);
}

/** `reconcileRunUsage` returns one record or several — normalize to a list. */
const asRecordList = (records) => (Array.isArray(records) ? records : [records]);

/**
 * Turn a `readMeasuredUsage` result into the per-model usage records
 * `recordRunUsage` persists. `recordedModel` is what PortOS launched (or, for a
 * sibling family, that provider's configured default) — used to name a bucket
 * the transcript itself left unnamed.
 *
 * Returns an ARRAY when the transcript named models (one record per model, so
 * each is priced at its own rate) and a single record when it named none —
 * the shape `reconcileRunUsage` has always handed back, kept as-is so a caller
 * destructuring one form keeps working.
 *
 * `role` marks each record `parent` (the run's own provider) or `sibling` (a
 * nested CLI's session found in the same workspace and window). The historical
 * backfill needs that split — a parent record REPLACES an earlier estimate,
 * while a sibling record is a pure addition to a different provider's bucket —
 * and provider ids alone can't express it. `recordRunUsage` reads only the
 * count fields, so the marker never reaches the usage ledger.
 */
export function recordsFromMeasured(providerId, recordedModel, measured, role) {
  // A family that mixed a measured session with an estimated one reports
  // `mixed` on every record it produced: the two shapes fold into the same
  // per-model buckets, so no record can honestly claim to be purely measured.
  const source = measured.source || 'measured';
  // An `estimate` record is estimated in full, so only a `mixed` one names a part.
  const estimatedPart = (bucket) => (source === 'mixed' && bucket.estimated ? { estimated: bucket.estimated } : {});
  const repairIds = [
    ...(measured.longTurns || []).map((turn) => grokTurnRepairId(turn.sessionId, turn.key)),
    ...(measured.fastTurns || []).map((turn) => grokFastRepairId(turn.sessionId, turn.key)),
    ...(measured.speedRepairIds || []),
  ];
  const perModel = Object.entries(measured.byModel || {});
  const records = perModel.length > 0
    ? perModel.map(([model, bucket]) => ({
      providerId,
      role,
      model: attributedModel(recordedModel ?? null, model, perModel.length === 1),
      messages: bucket.messages || 0,
      tokensIn: bucket.tokensIn,
      tokensOut: bucket.tokensOut,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      ...longUsageFrom(bucket),
      ...speedUsageFrom(bucket),
      source,
      ...estimatedPart(bucket)
    }))
    : [{
      providerId,
      role,
      // Prefer the model PortOS recorded (it carries the provider's own id shape,
      // e.g. a Bedrock-prefixed id the pricing table resolves); fall back to the
      // transcript's when PortOS captured none.
      model: recordedModel ?? measured.model ?? null,
      messages: measured.messages || 1,
      tokensIn: measured.tokensIn,
      tokensOut: measured.tokensOut,
      cacheReadTokens: measured.cacheReadTokens,
      cacheWriteTokens: measured.cacheWriteTokens,
      ...longUsageFrom(measured),
      ...speedUsageFrom(measured),
      source,
      ...estimatedPart(measured)
    }];
  // One id list on the first record. recordRunUsage persists it in the same
  // save as the counts, and the array shape the tests lock stays unchanged
  // when this transcript had no long-context turn.
  if (repairIds.length) records[0].repairIds = repairIds;
  return records;
}

// `lib/provider/providerFamilies.js` deliberately excludes `kimi` from PROVIDER_FAMILIES
// (see that file's docblock) because Kimi Code has no subscription plan and no
// `/usage` panel for `providerUsage.js` to scrape — `familyForProvider` can
// therefore never return `'kimi'`. This is a TRANSCRIPT family, not a
// subscription-quota one, so it is matched here directly instead: mirrors the
// `commandBasename`/id-regex shape `providerFamilies.js` uses for every other
// family, without adding a `kimi` entry to the quota-scraping FAMILY_FETCHERS
// registry that array drives.
const matchesKimiProvider = (provider) => (
  commandBasename(provider?.command) === 'kimi' || KIMI_ID.test(provider?.id || '')
);

/**
 * The enabled provider a sibling family's sessions should be billed to, or null
 * when this install has none configured for that family.
 *
 * Null is the right answer for "no match" — inventing an `unknown grok` bucket
 * would put spend on the cost report that no configured provider can explain.
 * A `cli` record is preferred over a `tui` one (both drive the same binary, and
 * a nested reviewer is always launched headless); `api` records are excluded
 * outright because an API provider writes no local session file. Among several,
 * the one whose configured model the transcript actually names wins, so an
 * install with a light and a heavy grok provider attributes to the right one.
 *
 * @param {Array<object>} providers the install's provider records (`listProviders()`)
 * @param {string} family a `TRANSCRIPT_FAMILIES` id
 * @param {object} measured the `readMeasuredUsage` result, for its model names
 */
export function resolveFamilyProvider(providers, family, measured = null) {
  const matchesFamily = family === 'kimi'
    ? matchesKimiProvider
    : (provider) => familyForProvider(provider) === family;
  const candidates = (providers || []).filter((provider) => (
    provider?.enabled !== false && matchesFamily(provider)
  ));
  const byType = (type) => candidates.filter((provider) => provider.type === type);
  const pool = byType('cli').length ? byType('cli') : byType('tui');
  if (pool.length === 0) return null;
  const named = new Set([measured?.model, ...Object.keys(measured?.byModel || {})]
    .filter((model) => model && model !== UNKNOWN_MODEL));
  return pool.find((provider) => named.has(provider.defaultModel)) ?? pool[0];
}

/**
 * True for a bounded API completion or an ephemeral subscription text turn
 * (`selfContainedUsage`). Neither writes a native session or launches nested
 * agents, so no transcript
 * is read or claimed for it: not its own provider family's (an API record may
 * be called `grok-api`) and no nested one. The stamp does not depend on the
 * provider having reported counts; a run that got none keeps its estimate and
 * still must not claim another run's session.
 */
export const isSelfContainedRun = (run) => run?.selfContainedUsage === true;

/**
 * The token counts a run's provider reported in its own response, as ledger
 * fields, or `null`. A bounded API completion stamps them on its run record
 * as `reportedUsage`; they replace the chars estimate for that run, so it is
 * counted once, as measured. Read from the record rather than passed alongside
 * it, so a later backfill of the same run sees the same numbers.
 */
export function reportedRunUsage(run) {
  const reported = run?.reportedUsage;
  if (!reported || typeof reported !== 'object' || Array.isArray(reported)) return null;
  const fields = {};
  // `TOKEN_TIER_FIELDS` excludes `messages`: one record is one message, so a stamp cannot claim otherwise.
  for (const key of TOKEN_TIER_FIELDS) {
    const value = reported[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fields[key] = value;
  }
  return Object.keys(fields).length ? { ...fields, source: 'measured' } : null;
}

/**
 * Measured counts for a completed run, or the caller's estimate when no
 * transcript can be attributed. Always resolves — a transcript read must never
 * fail the run it describes — and always returns a usable record, so a run with
 * no transcript still contributes its estimate rather than recording nothing.
 *
 * **The scan is not limited to the run's own provider family.** A CoS task that
 * ships a PR with `--review-with grok,antigravity` bash-launches those CLIs as
 * CHILDREN of the parent agent — slashdo's review loop never becomes a PortOS
 * run of its own, so nothing else would ever record that spend, and the parent's
 * chars/4 estimate cannot see it either. Every family's session store is
 * therefore searched in the run's workspace and window, and each session is
 * attributed to ITS OWN provider (#5831). The per-message claim ledger stays
 * the exclusivity mechanism, so a nested session is billed exactly once no
 * matter how many overlapping runs can see it.
 *
 * @param {object} run PortOS run metadata (`providerId`, `model`,
 *   `workspacePath`, `startTime`, `endTime`)
 * @param {{ tokensIn: number, tokensOut: number }} estimate fallback counts
 * Returns a single record, or an ARRAY of them when the transcript names more
 * than one model (a mid-run `/model` switch or a fallback), or when a sibling
 * family's session was found — `recordRunUsage` accepts either, and splitting is
 * what keeps each model and each provider priced on its own row.
 *
 * @param {{ home?: string, providers?: Array<object>|null }} [opts] `providers`
 *   enables the sibling scan; omitting it reconciles the parent family only
 *   (which is what a caller with no access to the provider list should do).
 * @param {string} [opts.estimateSource] provenance for the parent fallback
 *   record when no transcript matched (`estimate` by default). An OpenCode run
 *   whose stream carried measured output tokens passes `mixed` — its output is
 *   the provider's own count, its input still a chars estimate.
 * @returns {Promise<object|Array<object>>}
 */
export async function reconcileRunUsage(run, estimate, { home = homedir(), providers = null, estimateSource = null, onCodexClaims = null } = {}) {
  const workspacePath = run?.workspacePath;
  const startTime = run?.startTime;
  const endTime = run?.endTime;

  // Best-effort: an unreadable home dir, a permissions error, or a CLI format
  // change must degrade to the estimate, never throw into the completion hook.
  const readFamily = (family) => readMeasuredUsage({ workspacePath, startTime, endTime, family, home, onCodexClaims })
    .catch((err) => {
      // The interactive scan reports an incomplete inventory once and surfaces it
      // in the usage UI; a run falling back to its estimate is the handled outcome.
      if (err.code === 'CODEX_SOURCES_INCOMPLETE') console.log(`⏭️ Usage reconcile kept the estimate for ${run?.providerId} (${family}): ${err.message}`);
      else console.error(`❌ Usage reconcile failed for ${run?.providerId} (${family}): ${err.message}`);
      return null;
    });

  const family = transcriptFamily({ providerId: run?.providerId, command: run?.command });
  const selfContained = isSelfContainedRun(run);
  const reported = reportedRunUsage(run);
  const measured = family && !selfContained ? await readFamily(family) : null;
  const parent = measured
    ? recordsFromMeasured(run?.providerId ?? null, run?.model ?? null, measured, 'parent')
    : {
      providerId: run?.providerId ?? null,
      role: 'parent',
      model: run?.model ?? null,
      messages: 1,
      tokensIn: Math.max(0, estimate?.tokensIn || 0),
      tokensOut: Math.max(0, estimate?.tokensOut || 0),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      source: estimateSource ?? 'estimate',
      // A `mixed` fallback has measured output; its input is still the estimate.
      // Provider-reported counts replace the estimate, so no part of them is estimated.
      ...(estimateSource === 'mixed' && !reported ? { estimated: { tokensIn: Math.max(0, estimate?.tokensIn || 0) } } : {}),
      ...(reported || {}),
      ...(run?.nativeUsageUnpersisted === true ? { nativeUsageUnpersisted: true } : {}),
    };

  const siblings = [];
  for (const sibling of !selfContained && Array.isArray(providers) && providers.length ? TRANSCRIPT_FAMILIES : []) {
    if (sibling === family) continue;
    // Resolve BEFORE reading. No enabled provider for this family means the
    // session is skipped rather than opened as an `unknown` bucket the cost
    // report can't explain — and skipping it before the read matters: a read
    // CLAIMS the messages it folded, so reading first and discarding after
    // would strand those keys and stop a later, correctly-configured run from
    // ever billing them.
    if (!resolveFamilyProvider(providers, sibling)) continue;
    const siblingUsage = await readFamily(sibling);
    if (!siblingUsage) continue;
    // Re-resolve now that the transcript's model names can break a tie between
    // several configured providers of the same family.
    const provider = resolveFamilyProvider(providers, sibling, siblingUsage);
    if (!provider) continue;
    siblings.push(...asRecordList(recordsFromMeasured(provider.id, provider.defaultModel ?? null, siblingUsage, 'sibling')));
    console.log(`💸 Nested ${sibling} session billed to ${provider.id} for run ${run?.id || 'unknown'}`);
  }

  // The parent's shape is preserved when nothing nested was found, so a caller
  // that destructures a single record keeps working on every existing path.
  return siblings.length ? [...asRecordList(parent), ...siblings] : parent;
}

/**
 * The run-completion usage path, shared by the AI Toolkit hook
 * (`services/bootstrap.js`) and CoS agent runs
 * (`services/agent/agentRunTracking.js`) so both record the same shape from the same
 * logic. Estimates tokens the legacy way, upgrades to the provider's measured
 * counts when a transcript can be found, and persists the result.
 *
 * Fire-and-forget by design — the callers invoke it from a completion hook, so
 * it owns its own error handling and never rejects into them. Runs with no
 * `providerId` are skipped rather than attributed to an `unknown` bucket.
 *
 * @param {object} metadata PortOS run metadata
 * @param {string} output captured stdout
 * @param {{ home?: string }} [opts] `home` overrides the transcript root (tests)
 * @returns {Promise<void>}
 */
export async function recordCompletedRunUsage(metadata, output, opts) {
  // The synchronous estimate prefix in the body runs before its inner catch
  // chain, so own the whole call here (#12978).
  try {
    // Only completions that can claim the same transcripts wait for each other.
    // Otherwise a later Codex delta could depend on an uncommitted high-water
    // mark and make rolling back the earlier failed write impossible.
    // A self-contained run reads and claims no transcript, so it neither waits
    // behind other completions in its workspace nor makes them wait.
    if (isSelfContainedRun(metadata)) await recordCompletedRunUsageUnguarded(metadata, output, opts);
    else await admitCompletion(metadata, opts, () => recordCompletedRunUsageUnguarded(metadata, output, opts));
  } catch (err) {
    maintenance.markCurrentUnsettled();
    console.error(`❌ Failed to record usage: ${err.message}`);
  }
}

async function recordCompletedRunUsageUnguarded(metadata, output, { home = homedir(), providers = null } = {}) {
  if (!metadata?.providerId) return;

  // OpenCode runs have no transcript store, but their captured stdout IS the
  // provider's own event stream: when it carries output-token counts, bill
  // those instead of the chars estimate. The `null` sentinel is preserved —
  // a stream with no usage frames falls back to the estimate rather than
  // recording a measured zero. Input stays a chars estimate either way, so a
  // stream-upgraded run is `mixed`, never `measured`.
  let estimateSource = null;
  let measuredOutputTokens = null;
  if (isOpencodeRun({ providerId: metadata.providerId, command: metadata.command })) {
    const summary = summarizeOpenCodeEvents(output);
    if (typeof summary?.outputTokens === 'number') {
      measuredOutputTokens = summary.outputTokens;
      estimateSource = 'mixed';
    }
  }
  const estimate = {
    tokensOut: measuredOutputTokens ?? estimateTokens(output),
    tokensIn: estimateTokensFromChars(metadata.promptLength)
  };
  // The provider list enables the sibling-family scan (a nested `--review-with`
  // grok/agy pass leaves a session but no PortOS run). Imported lazily and
  // defensively: this module is also loaded inside the backfill worker thread,
  // where the toolkit singleton is never initialized — that path is handed its
  // providers through `workerData` instead, and must not drag the provider
  // graph in at import time.
  // A self-contained run (see `isSelfContainedRun`) needs neither the provider
  // list nor the Codex claim ledger: `reconcileRunUsage` reads no transcript
  // for it. Its sibling pass is settled by definition, which also keeps the
  // backfill from scanning for it later.
  const selfContained = isSelfContainedRun(metadata);
  const resolved = selfContained ? null : providers ?? await import('../provider/providers.js')
    .then((module) => module.listProviders())
    .catch(() => null);
  // Same condition `reconcileRunUsage` scans siblings under.
  const siblingsScanned = selfContained || (Array.isArray(resolved) && resolved.length > 0);
  // Restore only nearby completions from the existing ledger. Exact observed
  // counters, unlike replaying a window through its later commit timestamp,
  // cannot consume transcript growth that arrived while accounting awaited.
  const since = Date.parse(metadata.startTime) - 2 * WINDOW_SLACK_MS;
  const codexClaims = [];
  // One catch for the whole chain: whatever fails — reading a transcript or
  // persisting the record — usage accounting must not surface as a run failure.
  await withCompletionClaims(async () => {
    if (!selfContained && Number.isFinite(since)) {
      mergeUsageClaims({ codexHighWater: await getRecentCodexUsageClaims(since) });
    }
    const records = await reconcileRunUsage(metadata, estimate, {
      home, providers: resolved, estimateSource,
      onCodexClaims: (claims) => codexClaims.push(...claims)
    });
    await recordRunUsage(records, { reconciledRunId: metadata?.id ?? null, siblings: siblingsScanned, codexHighWater: codexClaims });
  })
    .then(async () => {
      if (!metadata?.id) return;
      const metadataPath = join(PATHS.runs, metadata.id, 'metadata.json');
      // Non-strict exception: missing/unreadable metadata skips the marker
      // write; the usage ledger remains authoritative for the accounting.
      const persisted = await readJSONFile(metadataPath, null);
      if (!persisted) return;
      const now = new Date().toISOString();
      persisted.usageReconciled = true;
      persisted.usageReconciledAt = now;
      if (siblingsScanned) {
        persisted.usageSiblingsReconciled = true;
        persisted.usageSiblingsReconciledAt = now;
      }
      await atomicWrite(metadataPath, persisted);
    })
    .catch((err) => {
      maintenance.markCurrentUnsettled();
      console.error(`❌ Failed to record usage: ${err.message}`);
    });
  pruneUsageClaims();
}
