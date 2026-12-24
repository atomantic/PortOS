import { v4 as uuidv4 } from '../../lib/uuid.js';
import { existsSync } from 'node:fs';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { isLoopbackEndpoint } from '../../lib/localEndpoint.js';
import { hasLocalRuntimeMarker } from '../../lib/aiToolkit/internal/localRuntimeMarkers.js';
import { isOllamaBackedProvider } from '../../lib/aiToolkit/internal/ollamaBacked.js';
import { runPromptThroughProvider } from '../promptRunner.js';
import { clearTombstone, tombstoneTimestamp, supersedingTimestamp } from '../../lib/tombstones.js';

export const DIGITAL_TWIN_DIR = PATHS.digitalTwin;
export const REMOTE_TEST_CONCURRENCY = 4;

/**
 * Concurrency cap for running independent Digital Twin test items against
 * `provider`: single-flight (1) for local inference endpoints/runtimes so we
 * do not queue-thrash a local server, and bounded parallelism (default 4, or a
 * caller-supplied lower cap such as 2 under multi-provider runs) for remote
 * providers.
 */
export function resolveTestConcurrency(provider, maxConcurrency = REMOTE_TEST_CONCURRENCY) {
  if (isLoopbackEndpoint(provider?.endpoint) || isOllamaBackedProvider(provider) || hasLocalRuntimeMarker(provider)) {
    return 1;
  }
  const requested = Number(maxConcurrency ?? REMOTE_TEST_CONCURRENCY);
  return Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : REMOTE_TEST_CONCURRENCY;
}

export function generateId() {
  return uuidv4();
}

export function now() {
  return new Date().toISOString();
}

/** Shown when a model answered but nothing usable could be read from the reply. */
export const UNREADABLE_REPLY = "The model's reply could not be read, so there is no result. Run it again, or pick another model.";

/** The verdict of a test the scorer did not judge. It counts in neither the score nor the total. */
export const unscored = (why) => ({ result: 'unscored', reasoning: why });

/**
 * Parse a JSON-ish scorer response into { result, reasoning }. `verdicts` lists
 * the suite's pass and fail tokens in priority order; `partial` is always read.
 * A reply that parses as JSON with a `result` answers in that field alone, as a
 * whole word. Otherwise a `result: x` that opens a line or a field counts. A
 * reply with neither is unscored, never a half point.
 */
export function parseScorerVerdict(response, verdicts) {
  const allowed = [...verdicts, 'partial'];
  const { value: parsed } = extractJson(response, {
    skipInnerFence: true,
    shapePredicate: (value) => typeof value?.result === 'string'
  });
  // Text such as `expected result: passed` inside the reasoning is not a verdict.
  const result = typeof parsed?.result === 'string'
    ? allowed.find((v) => v === parsed.result.trim().toLowerCase())
    : allowed.find((v) => new RegExp(`(?:^|[\\n{,])[\\s*_-]*"?result"?\\s*:\\s*"?${v}(?![\\w-])`, 'i').test(response));
  if (!result) return unscored("The scorer's reply had no readable verdict.");
  const reasoning = typeof parsed?.reasoning === 'string' && parsed.reasoning.trim()
    ? parsed.reasoning
    : response.match(/"reasoning":\s*"([^"]+)"/)?.[1];
  return { result, reasoning: reasoning ?? response.substring(0, 200) };
}

/**
 * Parse a markdown bullet list (`- item` / `* item`) into a trimmed string
 * array, dropping blanks. Shared by the values-alignment and adversarial-
 * boundary suite parsers (the "Values at Stake" / "Boundary Tested" blocks).
 */
export function parseBulletList(block) {
  return (block || '')
    .split('\n')
    .map(line => line.replace(/^[-*]\s*/, '').trim())
    .filter(Boolean);
}

/**
 * Resolve a persona id (as passed to a test runner) into the fields stamped on
 * a test-history entry, so a run can be attributed to the persona it embodied.
 * Returns `{}` when no persona id is given or it doesn't match a stored persona
 * — leaving the history entry persona-free (the base-twin run). `personas` is
 * `meta.personas`; mirrors how `resolvePersona` in digital-twin-context.js maps
 * an id to a persona for the prompt itself.
 */
export function resolveTestPersona(personas, personaId) {
  if (!personaId) return {};
  const list = Array.isArray(personas) ? personas : [];
  const persona = list.find(p => p.id === personaId);
  if (!persona) return {};
  return { personaId: persona.id, personaName: persona.name };
}

/**
 * Ensure a document entry exists in meta.documents. If absent, push it.
 * Mutates meta in place; caller must saveMeta() after.
 *
 * Re-registering a filename the user had deleted clears its `deletedDocuments`
 * tombstone and stamps a superseding `createdAt`, so peer sync treats the
 * regenerated document as new rather than reaping it against the old tombstone
 * (#3530) — enrichment regenerates its target docs on every session.
 *
 * The caller has just written the document body, so an existing entry gets an
 * `updatedAt` stamp: peer sync replaces a body whose stamp is older than the
 * peer's (#14160), and an unstamped write would lose to an earlier peer edit.
 */
export function ensureDocumentInMeta(meta, filename, title, category, { enabled = true, priority = 30 } = {}) {
  const deletedAt = tombstoneTimestamp(meta.deletedDocuments, filename, 'filename');
  const existing = meta.documents.find(d => d.filename === filename);
  if (existing) {
    existing.updatedAt = now();
    delete existing.contentUpdatedAt;
  }
  if (existing && deletedAt === null) return;
  // An entry that already exists but is still covered by a tombstone would be
  // reaped on the next sync even though the caller just wrote the file — so
  // refresh its stamp and drop the tombstone rather than returning early.
  const createdAt = supersedingTimestamp(deletedAt);
  if (existing) existing.createdAt = createdAt;
  // A peer that has not seen the delete still holds the dated settings of the old document.
  else meta.documents.push({ id: generateId(), filename, title, category, enabled, priority, createdAt, ...(deletedAt !== null && { settingsUpdatedAt: createdAt }) });
  meta.deletedDocuments = clearTombstone(meta.deletedDocuments, filename, 'filename');
}

export async function ensureSoulDir() {
  if (!existsSync(DIGITAL_TWIN_DIR)) {
    await ensureDir(DIGITAL_TWIN_DIR, { mode: 0o700 });
    console.log('🧬 Created soul data directory: data/digital-twin');
  }
}

/**
 * Call any AI provider (CLI / API / TUI) with a prompt and return the response text.
 *
 * Dispatches through the shared `runPromptThroughProvider` so TUI providers
 * (claude-code, etc.) no longer fall into the legacy CLI spawn branch — that
 * branch piped raw stdin into a process that wanted an interactive PTY and
 * either hung or echoed banner chrome into the captured output. The shared
 * runner picks the right transport per provider type and strips TUI chrome
 * before returning the cleaned response.
 *
 * Returns `{ text }` on success, `{ error }` on failure — preserved from the
 * legacy shape so the parse-and-fallback patterns in callers keep working.
 *
 * The prompt holds the user's own documents, so it goes to the provider they chose
 * and to no other: a failure is that provider's error. A model it no longer lists is
 * replaced by one it does; a call that measures the model passes
 * `allowModelCorrection: false`, or the answer is credited to the wrong one. Without an
 * `effort` the provider's saved one applies.
 */
export async function callProviderAI(provider, model, prompt, { effort, allowModelCorrection = true } = {}) {
  return runPromptThroughProvider({
    provider,
    prompt,
    model,
    effort,
    source: 'digital-twin',
    allowFallback: false,
    allowModelCorrection,
  }).then(({ text }) => ({ text: text || '' }))
    .catch((err) => ({ error: err?.message || 'AI request failed' }));
}
