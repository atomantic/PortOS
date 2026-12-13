import { walkTree } from '../../lib/walkTree.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { assertCodexInventoryComplete, codexSessionClaimKey, codexSpeedRepairId, indexLegacyCodexKeys, readCodexAccountingSources, resolveCodexBoundary } from '../codexUsageSources.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
/**
 * Replace PortOS's estimated per-run token counts with the CLI's own measured
 * counts, read from the transcripts the coding CLIs already write to disk.
 *
 * PortOS estimates output from captured stdout (a repainted ANSI screen for TUI
 * providers) and input from `promptLength` — the initial task description only,
 * which omits the per-turn context replay and prompt-cache traffic that dominate
 * real API cost. The result understated cost by orders of magnitude (#3124).
 * Claude Code and Codex both write real per-message counts locally, so the fix
 * is to read them: no provider call, no tokens spent, no network.
 *
 * Correlation has no shared identifier to work with — PortOS never captured the
 * CLI's own session id — so a run is matched to a transcript by
 * (a) working directory and (b) timestamp overlap with `[startTime, endTime]`:
 *
 *   Claude Code — the project directory name IS the slugified cwd, so the
 *     candidate set is exact; each session file is then windowed by timestamp.
 *   Codex — rollouts are filed by date, so we scan the run's date directories
 *     and keep sessions whose `session_meta.cwd` matches.
 *   Grok — sessions live under `encodeURIComponent(cwd)`, so that lookup is
 *     exact too; turns are windowed by the event stream's own timestamps.
 *   Antigravity — `history.jsonl` maps a workspace to a conversation id, and
 *     the brain transcript it names carries per-step timestamps.
 *
 * The scan is NOT limited to the run's own provider family. A CoS task that
 * ships a PR with `--review-with grok,antigravity` bash-launches those CLIs as
 * children of the parent agent: they leave a session on disk but never become a
 * PortOS run, so nothing else would ever account for that spend and the parent's
 * chars/4 estimate cannot see it. Every family's store is therefore searched in
 * the run's workspace and window, and each session is billed to ITS OWN
 * configured provider (#5831) — never folded into the parent's row.
 *
 * When nothing matches (a provider that writes no transcript, an unreadable
 * home directory, an ambiguous window) the caller falls back to the existing
 * estimate — `reconcileRunUsage` reports which happened via `source`, so the
 * report can mark measured rows apart from estimated ones. Reading a transcript
 * is best-effort by design: a failure here must never fail the run it describes.
 */

import { homedir } from 'os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'path';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'fs/promises';
import { createInterface } from 'node:readline';
import { atomicWrite, PATHS, readJSONFile, tryReadFile } from '../../lib/fileUtils.js';
import { estimateTokens, estimateTokensFromChars } from '../../lib/contextBudget.js';
import { isFreeModelId, resolveModelRates } from '../../lib/modelPricing.js';
import {
  LONG_USAGE_FIELDS,
  mergeCodexBoundary,
  SPEED_LEDGER_FIELDS,
  TOKEN_FIELDS,
  TOKEN_TIER_FIELDS,
} from '../../lib/usageFields.js';
import {
  UNKNOWN_MODEL,
  claudeProjectSlug,
  decodeGrokSessionDir,
  parseAgyTranscriptLines,
  parseClaudeTranscriptLines,
  parseCodexRollout,
  parseAgyHistory,
  parseGrokChatHistory,
  readGrokTurnsFromFile,
  billGrokTurns,
  parseKimiSessionIndex,
  parseKimiWireLog,
  totalTranscriptTokens
} from '../../lib/provider/providerTranscriptUsage.js';
import { familyForProvider } from '../../lib/provider/providerFamilies.js';
import { commandBasename } from '../../lib/provider/providerModels.js';
import { summarizeOpenCodeEvents } from '../../lib/opencodeStream.js';
import { getRecentCodexUsageClaims, recordRunUsage } from './usage.js';
import { grokFastRepairId, grokTurnRepairId } from '../grokUsageRepair.js';

// Widen the correlation window past the recorded run bounds: the CLI writes its
// first line slightly before PortOS stamps startTime, and flushes its last
// after the process exits. A minute of slack captures both.
//
// The slack does NOT make attribution exclusive: PortOS runs are NOT serialized
// per cwd (the runner allows several concurrent), and measured against this
// install's run history there are 39 genuinely overlapping same-cwd run pairs —
// 144 once this slack is applied. Two overlapping runs would each fold the whole
// overlap and double-bill it, so exclusivity is enforced separately by the
// per-message claim below, not by the window.
export const WINDOW_SLACK_MS = 60_000;

// How long a claim outlives the window that made it. A later run can only
// re-count a message whose timestamp falls inside ITS window, so a claim is
// needed only while some run still to be reconciled can start before the
// message. Every run path is bounded far below this (the CoS max-runtime
// ceiling, the toolkit's API run cap), and the ledger never sees in-flight
// runs, so a fixed bound stands in for "oldest pending run start". A live run
// that outlives it can re-bill a pruned neighbour's overlap — the same exposure
// a server restart, which empties the ledger, already accepts. The historical
// backfill, which reaches runs of any age, does not rely on these claims for
// old windows: it re-claims what settled runs billed from their run records.
export const CLAIM_RETENTION_MS = 48 * 60 * 60 * 1000;

// Messages already billed to a run: transcript key -> message key -> stamp.
// A transcript message must be counted exactly ONCE across every run that can
// see it: without this, two concurrent runs in the same cwd (or one run whose
// window overlaps a neighbour's through WINDOW_SLACK_MS) each fold the same
// tokens and the cost report doubles. The stamp is an UPPER bound on the
// message's own timestamp (the claiming run's window end), which is what makes
// `pruneUsageClaims` safe: a message older than every possible future window
// can never be counted again. Module-instance-local by design — the live
// completion path (this module, in the main thread) and the historical
// backfill worker (a SEPARATE module instance in a worker thread) each get
// their own copy, so `snapshotUsageClaims`/`mergeUsageClaims` hand claims
// across that boundary; see `usageBackfill.js`. A restart loses the ledger,
// but a run that already completed is never reconciled again.
const claimedMessages = new Map();
const completionClaims = new AsyncLocalStorage();
const pendingCompletions = new Set();

function admitCompletion(metadata, opts, work) {
  const home = opts?.home ?? homedir();
  const workspace = metadata?.workspacePath ?? null;
  // cwdMatches includes child directories: a parent-workspace completion can
  // consume the same Codex cumulative stream as a child-workspace completion.
  const predecessors = [...pendingCompletions].filter(entry => entry.home === home
    && (cwdMatches(entry.workspace, workspace) || cwdMatches(workspace, entry.workspace)));
  const done = Promise.allSettled(predecessors.map(entry => entry.done)).then(work);
  const entry = { home, workspace, done };
  pendingCompletions.add(entry);
  return done.finally(() => pendingCompletions.delete(entry));
}

const isClaimed = (fileKey, messageKey) => claimedMessages.get(fileKey)?.has(messageKey) === true;

const addClaim = (fileKey, messageKey, stampMs) => {
  let messages = claimedMessages.get(fileKey);
  if (!messages) {
    messages = new Map();
    claimedMessages.set(fileKey, messages);
  }
  messages.set(messageKey, Math.max(messages.get(messageKey) ?? stampMs, stampMs));
};

const removeClaim = (fileKey, messageKey) => {
  const messages = claimedMessages.get(fileKey);
  if (!messages) return;
  messages.delete(messageKey);
  if (messages.size === 0) claimedMessages.delete(fileKey);
};

// The ABSOLUTE cumulative position of each Codex rollout that has already been
// billed, keyed by versioned logical session identity (legacy paths are adopted). Codex reports cumulative totals, so a rollout that
// grows between two runs would otherwise re-include the earlier run's tokens.
// Stored in absolute rollout units (not "tokens we billed") so the delta is a
// plain subtraction: a windowed parse already nets out the earlier snapshot, so
// mixing the two would double-subtract. Absolute totals are also immune to
// several snapshots sharing one epoch millisecond.
const codexHighWater = new Map();
// Legacy keys enter only through mergeUsageClaims; reads write canonical keys.
let codexLegacyIndex = indexLegacyCodexKeys([]);

/** Test-only: forget every claim so suites start from a clean ledger. */
export function __resetUsageClaims() {
  claimedMessages.clear();
  codexHighWater.clear();
  codexLegacyIndex = indexLegacyCodexKeys([]);
}

/**
 * Snapshot the current ledger so it can be handed to a worker thread — which
 * gets its own empty copy of this module's state — and merged back once the
 * worker finishes. Without this, the historical-usage backfill worker
 * (`usageBackfillWorker.js`) and the live completion path (this module, run
 * in the main thread) never see each other's claims, so a transcript message
 * whose window overlaps a live run and a backfilled historical run could be
 * billed by both.
 */
export function snapshotUsageClaims() {
  const claimed = [];
  for (const [fileKey, messages] of claimedMessages) {
    for (const [messageKey, stampMs] of messages) claimed.push([fileKey, messageKey, stampMs]);
  }
  return {
    claimedMessages: claimed,
    codexHighWater: [...codexHighWater.entries()]
  };
}

/** Merge claims made elsewhere (a worker thread's ledger) into this one. */
export function mergeUsageClaims({ claimedMessages: claimed = [], codexHighWater: highWater = [] } = {}) {
  for (const [fileKey, messageKey, stampMs] of claimed) addClaim(fileKey, messageKey, stampMs);
  for (const [path, value] of highWater) {
    const existing = codexHighWater.get(path);
    codexHighWater.set(path, existing ? mergeCodexBoundary(existing, value) : value);
    indexLegacyCodexKeys([[path]], codexLegacyIndex);
  }
}

/**
 * Drop every claim no run still to be reconciled can re-count (see
 * CLAIM_RETENTION_MS), so the ledger is bounded by recent activity rather than
 * by the life of the process. The Codex high-water marks are NOT pruned: they
 * are one entry per rollout file, not per message, and a rollout that resumes
 * after its mark was dropped would re-bill its whole cumulative total.
 *
 * @param {number} [nowMs]
 */
function pruneUsageClaims(nowMs = Date.now()) {
  const cutoff = nowMs - CLAIM_RETENTION_MS - WINDOW_SLACK_MS;
  for (const [fileKey, messages] of claimedMessages) {
    for (const [messageKey, stampMs] of messages) {
      if (stampMs < cutoff) messages.delete(messageKey);
    }
    if (messages.size === 0) claimedMessages.delete(fileKey);
  }
}

// A run is attributed only to transcripts whose cwd matches. A CoS agent works
// in a git worktree under the install's data dir, so the worktree path — not the
// install root — is what the CLI records; matching is therefore exact on the
// recorded `workspacePath`, with a prefix allowance for a CLI invoked in a
// subdirectory of the workspace (`server/`, `client/`).
export const cwdMatches = (transcriptCwd, workspacePath) => {
  if (!transcriptCwd || !workspacePath) return false;
  if (transcriptCwd === workspacePath) return true;
  return transcriptCwd.startsWith(`${workspacePath}/`);
};

/**
 * Does a session that ran `[startMs, endMs]` overlap the run window `[from, to]`?
 * Used only where a store has no per-message timestamps (grok's chat_history),
 * so the session is placed by its own summary. A session with no readable start
 * cannot be placed at all and is NOT billed — the same rule `inWindow` applies
 * to a timestamp-less message, for the same reason: attributing it would hand
 * the same tokens to every run that ever reads the file.
 */
const windowOverlaps = (startMs, endMs, from, to) => {
  if (!Number.isFinite(startMs)) return false;
  const end = Number.isFinite(endMs) ? Math.max(endMs, startMs) : startMs;
  if (from != null && end < from) return false;
  if (to != null && startMs > to) return false;
  return true;
};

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

/** List a directory, returning [] when it doesn't exist or can't be read. */
const listDir = async (dir) => readdir(dir).catch(() => []);

/**
 * Subdirectory names only, returning [] when `dir` doesn't exist or can't be
 * read. Grok drops a flat `prompt_history.jsonl` file directly inside a
 * cwd-keyed folder, as a SIBLING of the per-session-id directories — a plain
 * `listDir` there hands that filename to callers expecting a session id, which
 * then fails `ENOTDIR` trying to read `<file>/summary.json` (#6218).
 */
export const listSubdirs = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
};

/**
 * Token buckets for a `parseAgyTranscript` result. When the transcript carries
 * measured token counts (`input_tokens`, `output_tokens`), those counts are
 * preserved with source `measured`. Otherwise figures fall back to chars/4
 * estimates with source `estimate`.
 */
export const agyEstimatedBuckets = (parsed) => ({
  messages: parsed.messages,
  tokensIn: parsed.measured ? parsed.tokensIn : estimateTokensFromChars(parsed.charsIn),
  tokensOut: parsed.measured ? parsed.tokensOut : estimateTokensFromChars(parsed.charsOut),
  cacheReadTokens: parsed.measured ? parsed.cacheReadTokens : estimateTokensFromChars(parsed.contextChars),
  cacheWriteTokens: 0,
  source: parsed.measured ? 'measured' : 'estimate',
});

function addBuckets(target, source) {
  for (const field of TOKEN_FIELDS) target[field] = (target[field] || 0) + (source[field] || 0);
  // Copied only when the source has some, so a Codex high-water object that
  // spreads addBuckets does not grow long-context or speed keys it never had.
  for (const field of [...LONG_USAGE_FIELDS, ...SPEED_LEDGER_FIELDS]) {
    if (source?.[field]) target[field] = (target[field] || 0) + source[field];
  }
  return target;
}

function subsetFrom(bucket, fields) {
  const extra = {};
  for (const field of fields) {
    if (bucket?.[field]) extra[field] = bucket[field];
  }
  return extra;
}

function longUsageFrom(bucket) {
  return subsetFrom(bucket, LONG_USAGE_FIELDS);
}

function speedUsageFrom(bucket) {
  return subsetFrom(bucket, SPEED_LEDGER_FIELDS);
}

function hasSpeed(bucket) {
  return SPEED_LEDGER_FIELDS.some((field) => (bucket?.[field] || 0) > 0);
}

function subtractBuckets(absolute, billed) {
  return Object.fromEntries(TOKEN_FIELDS.map(field => [field, Math.max(0, (absolute[field] || 0) - (billed?.[field] || 0))]));
}

function maxBuckets(billed, absolute) {
  return Object.fromEntries(TOKEN_FIELDS.map(field => [field, Math.max(billed?.[field] || 0, absolute[field] || 0)]));
}

/**
 * A transcript last written before the run window cannot hold a line inside it
 * (the same rule `codexUsageSources.js` applies with `modifiedSince`), so the
 * caller skips it without opening it. Null `from` keeps the full read, and a
 * stat failure is "not stale" so the read itself reports a missing file.
 * Also reports `size` so an empty file stays skipped as before.
 */
async function transcriptStat(path, from) {
  const info = await stat(path).catch(() => null);
  if (!info) return { stale: false, empty: false };
  return {
    stale: Number.isFinite(from) && info.mtimeMs < from,
    empty: info.size === 0
  };
}

// Streams a transcript through `parseLines`, so its prompt and tool text is
// never held in the heap. Each key is claimed the moment it is counted, because
// the stream awaits between lines and a claim deferred to the end would let a
// concurrent run read the same message unclaimed (the race `reserveFrom` closes
// for the whole-file readers). Overlapping readers of one file may split its
// keys between them unless the caller serializes them; each is billed once.
// `parsed` is null when unreadable mid-stream;
// `release` hands the claims back when nothing is billed.
async function parseClaimed(path, parseLines, { from, to, claim, releaseClaim, excludeFor }) {
  const counted = [];
  const release = () => { for (const key of counted) releaseClaim(path, key); };
  const parsed = await parseLines(readLines(path), {
    from,
    to,
    exclude: excludeFor(path),
    onCount: (key) => { claim(path, key); counted.push(key); }
  }).catch(() => null);
  return { parsed, release };
}

async function readClaudeSessions({ home, workspacePath, from, to, fold, claim, releaseClaim, excludeFor }) {
  // The project directory name is the slugified cwd — an exact lookup, with
  // no directory scan and no chance of picking up another repo's sessions.
  const projectDir = join(home, '.claude', 'projects', claudeProjectSlug(workspacePath));
  // Recursive: Claude Code writes each subagent's turns to
  // `<session>/subagents/agent-*.jsonl`, not into the parent transcript, and
  // those sidechains carry most of a delegating run's output tokens.
  // Keep transcript discovery inside the project tree.
  const entries = await walkTree(projectDir).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
  const stats = await transcriptStats(paths, from);
  for (const [index, path] of paths.entries()) {
    const { stale, empty } = stats[index];
    if (stale || empty) continue;
    const { parsed, release } = await parseClaimed(path, parseClaudeTranscriptLines, { from, to, claim, releaseClaim, excludeFor });
    if (!parsed) {
      release();
      continue;
    }
    fold(parsed);
  }
}

async function readGrokSessions({ home, workspacePath, from, to, fold, reserveFrom, excludeFor, claim }) {
  // `~/.grok/sessions/<encodeURIComponent(cwd)>/<session-id>/`. Decoding the
  // folder name is an exact cwd lookup with no summary read, so an unrelated
  // repo's sessions are never opened.
  const sessionsRoot = join(home, '.grok', 'sessions');
  for (const dirName of await listDir(sessionsRoot)) {
    if (!cwdMatches(decodeGrokSessionDir(dirName), workspacePath)) continue;
    const cwdDir = join(sessionsRoot, dirName);
    const sessionDirs = (await listSubdirs(cwdDir)).map((sessionId) => join(cwdDir, sessionId));
    const updatesPaths = sessionDirs.map((dir) => join(dir, 'updates.jsonl'));
    const stats = await transcriptStats(updatesPaths, from);
    for (const [index, sessionDir] of sessionDirs.entries()) {
      const updatesPath = updatesPaths[index];
      // A session whose log was last written before the window cannot have
      // billed anything inside it; summary.json/chat_history.jsonl are the same session.
      if (stats[index].stale) continue;
      const read = await readGrokTurnsFromFile(updatesPath);
      // Sentinel, not truthiness: `turns > 0` means the session DID record
      // billed turns, so it is measured even when this run's window share is
      // zero. Falling through to the chars/4 estimate there would bill the
      // same session twice, once per shape.
      const parsed = read
        ? billGrokTurns(read.turns, read.sessionId, { from, to, exclude: excludeFor(updatesPath) })
        : null;
      if (parsed?.turns) {
        reserveFrom(updatesPath, parsed);
        fold(parsed, 'measured');
        continue;
      }

      // No `turn_completed` at all — a run killed or interrupted mid-turn.
      // chat_history.jsonl carries no timestamps, so the session is placed by
      // summary.json and billed whole or not at all; the session-level claim
      // is what stops two overlapping runs from each taking it.
      // Read-only transcript input: no write-back to the summary file.
      const summary = await readJSONFile(join(sessionDir, 'summary.json'), null);
      if (!summary) continue;
      const startedMs = Date.parse(summary.created_at || '');
      const endedMs = Date.parse(summary.last_active_at || summary.updated_at || summary.created_at || '');
      if (!windowOverlaps(startedMs, endedMs, from, to)) continue;
      const chatPath = join(sessionDir, 'chat_history.jsonl');
      if ((await transcriptStat(chatPath, from)).stale) continue;
      const chatText = await tryReadFile(chatPath);
      if (!chatText) continue;
      if (isClaimed(chatPath, 'session')) continue;
      const chat = parseGrokChatHistory(chatText);
      const estimated = {
        messages: chat.messages,
        tokensIn: estimateTokensFromChars(chat.charsIn),
        tokensOut: estimateTokensFromChars(chat.charsOut),
        cacheReadTokens: 0,
        cacheWriteTokens: 0
      };
      if (totalTranscriptTokens(estimated) === 0) continue;
      // The session can run past this window, so stamp it by its own end too.
      claim(chatPath, 'session', Number.isFinite(endedMs) ? endedMs : null);
      const named = chat.model || summary.current_model_id || null;
      const modelKey = named ?? UNKNOWN_MODEL;
      fold({ ...estimated, models: named ? [named] : [], byModel: { [modelKey]: { ...estimated } } }, 'estimate');
    }
  }
}

// Append-only index files (agy history, kimi session index) grow for the life
// of the install and are re-read on every run completion; parse once per
// (mtimeMs, size). Callers receive the cached array and must not mutate it.
const indexParseCache = new Map();
const INDEX_CACHE_MAX = 16;

async function parseIndexMemoized(path, parse) {
  const info = await stat(path).catch(() => null);
  if (!info) return [];
  const cached = indexParseCache.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.parsed;
  const text = await tryReadFile(path);
  const parsed = text ? parse(text) : [];
  indexParseCache.delete(path);
  indexParseCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, parsed });
  if (indexParseCache.size > INDEX_CACHE_MAX) indexParseCache.delete(indexParseCache.keys().next().value);
  return parsed;
}

export function __resetUsageIndexCache() { indexParseCache.clear(); }

const STAT_CONCURRENCY = 32;

// Sequential lstat of every historical transcript dominates reconcile latency;
// stat in bounded batches instead. Result order matches `paths`.
async function transcriptStats(paths, from) {
  const out = new Array(paths.length);
  for (let i = 0; i < paths.length; i += STAT_CONCURRENCY) {
    const batch = paths.slice(i, i + STAT_CONCURRENCY);
    const results = await Promise.all(batch.map((path) => transcriptStat(path, from)));
    results.forEach((result, j) => { out[i + j] = result; });
  }
  return out;
}

// A file's lines, closing the stream however the consumer stops.
async function* readLines(path) {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    yield* lines;
  } finally {
    lines.close();
    input.destroy();
  }
}

// Whether any raw line contains `needle`, parsing nothing and stopping at the
// first hit. False when unreadable. Transcripts are append-only, so a match
// still holds when the file is reopened for the parse.
async function fileMentions(path, needle) {
  try {
    for await (const line of readLines(path)) {
      if (line.includes(needle)) return true;
    }
  } catch { return false; }
  return false;
}

// Streams the lines containing `only` into parsed objects, so the raw transcript
// text is never held whole. Returns null when unreadable.
async function streamJsonLines(path, only) {
  const entries = [];
  try {
    for await (const line of readLines(path)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes(only)) continue;
      // A truncated mid-write line is expected; skip it.
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') entries.push(parsed);
      } catch { continue; }
    }
  } catch { return null; }
  return entries;
}

/**
 * Every conversation `agy` recorded. `history.jsonl` names only the ones with a
 * logged workspace (a small minority — most conversations never get a line
 * carrying a `conversationId`), so the brain directory is the authoritative
 * list; a conversation absent from history has `workspace: null`.
 */
export async function listAgyConversations(root) {
  const conversations = [...await parseIndexMemoized(join(root, 'history.jsonl'), parseAgyHistory)];
  const known = new Set(conversations.map((c) => c.conversationId));
  for (const conversationId of await listSubdirs(join(root, 'brain'))) {
    if (!known.has(conversationId)) conversations.push({ conversationId, workspace: null, timestamp: null });
  }
  return conversations;
}

const queueAgyTranscript = createKeyCachedQueue();

async function readAgySessions({ home, workspacePath, from, to, fold, claim, releaseClaim, excludeFor }) {
  // Antigravity writes no token counts anywhere, so every row it produces is
  // an honest chars/4 estimate. `history.jsonl` is the only cwd-keyed index;
  // the brain transcript it points at carries the per-step timestamps that
  // place the work inside a run's window.
  const root = join(home, '.gemini', 'antigravity-cli');
  const conversations = await listAgyConversations(root);
  const transcriptPaths = conversations.map((c) => join(root, 'brain', c.conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
  // Only conversations that can match this workspace need a stat at all.
  const relevant = conversations.map((c) => !c.workspace || cwdMatches(c.workspace, workspacePath));
  const stats = await transcriptStats(transcriptPaths.filter((_, i) => relevant[i]), from);
  let statIndex = 0;
  for (const [index, conversation] of conversations.entries()) {
    if (!relevant[index]) continue;
    const { stale } = stats[statIndex++];
    // A conversation history never logged has no workspace; its transcript
    // names the files it touched, so a worktree path appearing in it is the
    // match (worktree paths are unique per run).
    const transcriptPath = transcriptPaths[index];
    if (stale) continue;
    if (!conversation.workspace && !(await fileMentions(transcriptPath, workspacePath))) continue;
    // One reader per transcript at a time: a step's claim and the measured vs
    // estimated choice both need the whole window's steps in one read.
    await queueAgyTranscript(transcriptPath, async () => {
      const { parsed, release } = await parseClaimed(transcriptPath, parseAgyTranscriptLines, { from, to, claim, releaseClaim, excludeFor });
      const estimated = parsed && agyEstimatedBuckets(parsed);
      // Unreadable or nothing billable: leave the steps unclaimed.
      if (!estimated || totalTranscriptTokens(estimated) === 0) {
        release();
        return;
      }
      // No model is named anywhere in the transcript — the UNKNOWN_MODEL bucket
      // lets the caller attribute it to the provider's own configured model.
      fold({ ...estimated, models: [], byModel: { [UNKNOWN_MODEL]: { ...estimated } } }, estimated.source || 'estimate');
    });
  }
}

async function readKimiSessions({ home, workspacePath, from, to, fold, reserveFrom, excludeFor }) {
  // `~/.kimi-code/session_index.jsonl` is a single GLOBAL, append-only index
  // of every session ever created on this machine — filter by exact `workDir`
  // rather than trying to decode `sessions/wd_<basename>_<hash>/`, whose hash
  // suffix is undocumented.
  for (const session of await parseIndexMemoized(join(home, '.kimi-code', 'session_index.jsonl'), parseKimiSessionIndex)) {
    if (!cwdMatches(session.workDir, workspacePath)) continue;
    // Real usage lives per-AGENT, not per-session: a subagent's own spend is
    // in its own `agents/<subAgentId>/wire.jsonl`, never the parent's (see the
    // Kimi section of `providerTranscriptUsage.js`) — sum every agent dir.
    const agentsRoot = join(session.sessionDir, 'agents');
    const wirePaths = (await listSubdirs(agentsRoot)).map((agentId) => join(agentsRoot, agentId, 'wire.jsonl'));
    const stats = await transcriptStats(wirePaths, from);
    for (const [index, wirePath] of wirePaths.entries()) {
      if (stats[index].stale || stats[index].empty) continue;
      const entries = await streamJsonLines(wirePath, '"usage.record"');
      if (!entries) continue;
      const parsed = parseKimiWireLog(entries, { from, to, exclude: excludeFor(wirePath) });
      reserveFrom(wirePath, parsed);
      fold(parsed);
    }
  }
}

async function readCodexSessions({ home, workspacePath, from, to, fold, codexReserved }) {
  const inventory = await readCodexAccountingSources({ home, modifiedSince: from });
  // Unknown/conflicting copies can overlap otherwise valid sessions.
  assertCodexInventoryComplete(inventory);
  // Parse everything, then claim in one synchronous step: an overlapping run never
  // sees a claim from a read that a later load fails. Records are dropped per session.
  const overlapping = [];
  for (const session of inventory.sessions) {
    if (!cwdMatches(session.cwd, workspacePath)) continue;
    const records = await session.loadRecords();
    // Require the run's own window to overlap this rollout at all, so a
    // rollout from an unrelated period isn't attributed to this run.
    if (totalTranscriptTokens(parseCodexRollout(records, { from, to })) === 0) continue;
    overlapping.push({ session, records });
  }
  for (const { session, records } of overlapping) {
    // A Codex rollout bills as a cumulative DELTA, so a timestamp claim is
    // not enough: a rollout that GROWS between two overlapping runs presents
    // a later snapshot under a different key, and its delta (measured from a
    // baseline before both runs) re-includes what the first run already
    // billed. Track the highest cumulative boundary billed per file and
    // re-parse from there, so each run charges only the genuinely new part.
    // Read the rollout's cumulative position AS OF THIS RUN'S WINDOW END —
    // absolute (no lower bound) so the watermark arithmetic below is a plain
    // subtraction, but capped at `to` so a run only ever bills through its
    // own end. Both halves are load-bearing:
    //   - Absolute (no `from`): a windowed parse already nets out the earlier
    //     snapshot as its baseline, so subtracting the watermark from it would
    //     double-subtract (measured: a later run billed 50, not 150). It also
    //     keeps the math immune to several snapshots sharing one epoch ms,
    //     which is why the timestamp boundary this replaced was unsound.
    //   - Capped at `to`: without it, an EARLY run reading the file after it
    //     grew would bill growth generated after its own window and advance
    //     the watermark past it, leaving the run that actually produced those
    //     tokens with nothing (measured: early run billed 250, late run 0).
    const path = codexSessionClaimKey(session.id);
    const previous = codexHighWater.get(path);
    // Old snapshots used a raw source path. Adopt an extant alias or the
    // standard rollout filename identity even after it moved/compressed.
    const billed = resolveCodexBoundary(session, codexHighWater, previous, codexLegacyIndex);
    // Speed on this absolute read is only the growth past `billed`. Base
    // tokens stay cumulative so subtractBuckets still nets them. A missing
    // billed field does not constrain the frontier.
    const absolute = parseCodexRollout(records, { to, billedBaseline: billed || null });
    const net = { ...absolute, ...subtractBuckets(absolute, billed) };
    if (totalTranscriptTokens(net) === 0) continue;
    // A first bill includes the whole cumulative speed, so the historical
    // repair must not add it again. A legacy boundary that only bills the
    // growth does not take that id — the repair still owes the covered part.
    if (billed == null && hasSpeed(net)) net.codexSpeedRepairIds = [codexSpeedRepairId(session.id)];

    // Advance the mark to the absolute position just read, before the next
    // `await` — for the same reason the Claude claim reserves per file: two
    // overlapping runs must not both act on the pre-update value. `Math.max`
    // guards a rollout that was truncated/rewritten smaller, so the mark
    // never moves backwards and re-bills what it already charged.
    // Speed stored here is the accounted total (previous + this net), not the
    // absolute cumulative, and only when it is non-zero.
    const boundary = maxBuckets(billed, absolute);
    for (const field of SPEED_LEDGER_FIELDS) {
      const accounted = (billed?.[field] || 0) + (net[field] || 0);
      if (accounted) boundary[field] = accounted;
    }
    codexHighWater.set(path, boundary);
    codexReserved.push([path, previous, boundary]);
    // Mirror the net into `byModel` — callers bill from the per-model records,
    // so leaving them at absolute totals would re-charge the billed portion.
    // Codex reports one model per rollout, so the whole net is that model's.
    const modelKey = Object.keys(absolute.byModel || {})[0];
    fold(modelKey
      ? { ...net, byModel: { [modelKey]: addBuckets({}, net) } }
      : net);
  }
}

// A null prototype keeps every unknown family (including Object property names)
// on the historical Codex fallback.
const FAMILY_READERS = Object.assign(Object.create(null), {
  claude: readClaudeSessions,
  grok: readGrokSessions,
  agy: readAgySessions,
  kimi: readKimiSessions,
  codex: readCodexSessions
});

/**
 * Sum every transcript that overlaps a run's window in its working directory.
 * Returns null when no transcript could be attributed (so the caller keeps its
 * estimate rather than recording a measured zero).
 *
 * @param {object} run
 * @param {string} run.workspacePath cwd the run executed in
 * @param {string|null} run.startTime ISO
 * @param {string|null} run.endTime ISO
 * @param {'claude'|'codex'|'grok'|'agy'|'kimi'} run.family
 * @param {string} [run.home] override for tests
 * @param {string|null} [run.seenUntil] ISO; caps the window end at the moment a
 *   transcript could last have been read, for replaying a read made back then
 * @returns {Promise<null|{ source: 'measured'|'estimate'|'mixed', family: string,
 *   sessions: number, model: string|null, messages: number, tokensIn: number,
 *   tokensOut: number, cacheReadTokens: number, cacheWriteTokens: number,
 *   byModel: object }>} `source` reflects what was actually read: grok is
 *   measured from a completed turn but estimated from chat history when a run
 *   died mid-turn, and Antigravity is always an estimate (it writes no token
 *   counts anywhere).
 */
export async function readMeasuredUsage({ workspacePath, startTime, endTime, family, home = homedir(), seenUntil = null, onCodexClaims = null } = {}) {
  if (!workspacePath || !family) return null;

  const startMs = Date.parse(startTime || '');
  const endMs = Date.parse(endTime || '');
  const seenMs = Date.parse(seenUntil || '');
  const from = Number.isNaN(startMs) ? null : startMs - WINDOW_SLACK_MS;
  const slackTo = Number.isNaN(endMs) ? null : endMs + WINDOW_SLACK_MS;
  const to = slackTo != null && Number.isFinite(seenMs) ? Math.min(slackTo, seenMs) : slackTo;

  const totals = {
    source: 'measured',
    family,
    sessions: 0,
    model: null,
    ...addBuckets({}, {})
  };
  const modelCounts = new Map();
  // Per-model token buckets across every folded session, so a run that switched
  // models is priced at each model's own rate rather than billing the whole
  // aggregate at the majority model.
  const byModel = new Map();

  // How each folded session's counts were obtained. Grok can contribute both
  // (a completed turn is measured; a killed session's chat_history is chars/4),
  // and Antigravity is always an estimate — so the record's `source` is derived
  // from what actually landed rather than assumed.
  const sourcesSeen = new Set();

  const fold = (parsed, source = 'measured') => {
    if (!parsed || totalTranscriptTokens(parsed) === 0) return;
    sourcesSeen.add(source);
    totals.sessions += 1;
    addBuckets(totals, parsed);
    if (parsed.longTurns?.length) {
      totals.longTurns ??= [];
      totals.longTurns.push(...parsed.longTurns);
    }
    if (parsed.fastTurns?.length) {
      totals.fastTurns ??= [];
      totals.fastTurns.push(...parsed.fastTurns);
    }
    if (parsed.codexSpeedRepairIds?.length) {
      totals.speedRepairIds ??= [];
      totals.speedRepairIds.push(...parsed.codexSpeedRepairIds);
    }
    for (const model of parsed.models?.length ? parsed.models : [parsed.model]) {
      if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    }
    for (const [model, bucket] of Object.entries(parsed.byModel || {})) {
      if (!byModel.has(model)) {
        byModel.set(model, {});
      }
      addBuckets(byModel.get(model), bucket);
    }
  };

  // [fileKey, messageKey] pairs reserved by THIS call, so a failed/empty read
  // can release them. Every message this call counts lies inside its window,
  // so the window end (or now, for an unbounded read) bounds its timestamp.
  const reserved = [];
  const claim = (fileKey, messageKey, laterStampMs = null) => {
    addClaim(fileKey, messageKey, Math.max(to ?? Date.now(), laterStampMs ?? -Infinity));
    reserved.push([fileKey, messageKey]);
  };
  // Codex high-water marks advanced by this call, as [path, previousValue], so
  // an empty read restores the prior boundary instead of stranding it.
  const codexReserved = [];
  // Per-file view of the global ledger: a message key is only meaningful within
  // its own transcript, so scope the claim by file path to avoid a same-id
  // collision across two different sessions.
  const excludeFor = (fileKey) => ({
    has: (messageKey) => isClaimed(fileKey, messageKey)
  });
  // Reserve IMMEDIATELY after each file is parsed, before the next `await`.
  // Deferring every claim to the end of the read would reopen the race the
  // ledger exists to close: this function awaits once per file, so two
  // overlapping runs could both parse file A, both see it unclaimed, and both
  // bill it. Reserving synchronously per file means the second run's read of
  // file A already sees the first run's claim.
  const reserveFrom = (fileKey, parsed) => {
    for (const key of parsed.countedKeys || []) claim(fileKey, key);
  };
  // Nothing was attributable after all — release so a later run can claim it.
  const releaseReserved = () => {
    for (const [fileKey, messageKey] of reserved) removeClaim(fileKey, messageKey);
    for (const [path, previous] of codexReserved) {
      if (previous == null) codexHighWater.delete(path);
      else codexHighWater.set(path, previous);
    }
  };

  const releaseClaim = (fileKey, messageKey) => {
    removeClaim(fileKey, messageKey);
    const index = reserved.findIndex(([f, m]) => f === fileKey && m === messageKey);
    if (index >= 0) reserved.splice(index, 1);
  };

  const scan = { home, workspacePath, from, to, fold, reserveFrom, excludeFor, claim, releaseClaim, codexReserved };
  try {
    await (FAMILY_READERS[family] ?? FAMILY_READERS.codex)(scan);
  } catch (error) {
    releaseReserved();
    throw error;
  }

  if (totals.sessions === 0) {
    releaseReserved();
    return null;
  }
  completionClaims.getStore()?.push(releaseReserved);
  // Capture this read's boundaries now, not the global map after other runs
  // have advanced it while subsequent family reads or persistence await.
  if (codexReserved.length) onCodexClaims?.(codexReserved.map(([path, , boundary]) => [path, { ...boundary }]));

  totals.model = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  totals.byModel = Object.fromEntries(byModel);
  totals.source = sourcesSeen.size === 1 ? [...sourcesSeen][0] : 'mixed';
  return totals;
}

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
 * count fields, so the marker never reaches usage.json.
 */
export function recordsFromMeasured(providerId, recordedModel, measured, role) {
  // A family that mixed a measured session with an estimated one reports
  // `mixed` on every record it produced: the two shapes fold into the same
  // per-model buckets, so no record can honestly claim to be purely measured.
  const source = measured.source || 'measured';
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
      source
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
      source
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
  const releases = [];
  await completionClaims.run(releases, async () => {
    try {
      if (!selfContained && Number.isFinite(since)) {
        mergeUsageClaims({ codexHighWater: await getRecentCodexUsageClaims(since) });
      }
      const records = await reconcileRunUsage(metadata, estimate, {
        home, providers: resolved, estimateSource,
        onCodexClaims: (claims) => codexClaims.push(...claims)
      });
      await recordRunUsage(records, { reconciledRunId: metadata?.id ?? null, siblings: siblingsScanned, codexHighWater: codexClaims });
    } catch (error) {
      for (const release of releases.reverse()) release();
      throw error;
    }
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
