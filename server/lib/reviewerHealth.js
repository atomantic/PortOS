/**
 * Dependency-free reviewer health helpers: `activeReviewerGroupIndex`, malformed-review diagnostics,
 * configuration-fault vocabulary and `reviewerCommandPermissionFailureCode`.
 *
 * Dependency-free `activeReviewerGroupIndex` (shared runtime/editor pause selection), bounded
 * malformed-review diagnostics and finish metadata, reviewer configuration-fault vocabulary,
 * `reviewerCommandPermissionFailureCode` for explicit headless command-permission refusals, and
 * `reviewerAccessFailureCode`, which recognizes explicit structured OpenCode access refusals without
 * treating generic HTTP or transport failures as permanent faults.
 */

/**
 * Bounded reviewer-failure vocabulary. Keep this leaf independent of provider
 * configuration: health readers must not load a runner or probe a provider.
 */
export const REVIEWER_CONFIG_FAULT_CODES = Object.freeze([
  'EXECUTION_OPTIONS_UNSUPPORTED', 'NO_MODEL', 'REVIEWER_UNAVAILABLE', 'REVIEWER_UNSUPPORTED', 'REVIEWER_ACCESS_DENIED', 'REVIEWER_COMMAND_PERMISSION_DENIED',
  // The preset's own "never use for code review" switch.
  'REVIEWER_DISABLED',
]);

export const isReviewerConfigFault = code => REVIEWER_CONFIG_FAULT_CODES.includes(code);

/**
 * `review-input-over-limit`: the transport counted the prompt against the
 * reviewer's resolved context window and did not send it. Like an explicit
 * context-capacity refusal it is input-specific, never transient: retrying the
 * same input cannot succeed and the reviewer's health is unaffected, so the
 * batcher splits the input and the pipeline falls through or reports it.
 */
export const REVIEW_INPUT_OVER_LIMIT = 'REVIEW_INPUT_OVER_LIMIT';
/** The reviewer's reply was cut at the output-token cap (`done_reason: "length"`): a handled outcome, not a transport failure. */
export const REVIEW_OUTPUT_LIMIT = 'REVIEW_OUTPUT_LIMIT';
export const isReviewInputRefusalCode = code => code === 'REVIEW_CONTEXT_CAPACITY' || code === REVIEW_INPUT_OVER_LIMIT;

/**
 * Classify only an explicit OpenCode access refusal, never a generic 403 or a
 * transport failure. The caller projects these fields from structured CLI
 * output; response bodies, headers and paths are not health evidence.
 */
export function reviewerAccessFailureCode(reviewer, failure) {
  if (reviewer !== 'opencode' || !failure || typeof failure !== 'object') return null;
  const freeTierError = failure.name === 'FreeTierError';
  const accessDenied = failure.name === 'APIError'
    && failure.statusCode === 403
    && failure.isRetryable === false
    && (failure.providerErrorType === 'FreeTierError'
      || failure.message === "OpenCode's free tier can only be used from within OpenCode");
  return freeTierError || accessDenied ? 'REVIEWER_ACCESS_DENIED' : null;
}

/** Match the vendor's explicit headless refusal, never generic permission prose. */
export function reviewerCommandPermissionFailureCode(message) {
  if (typeof message !== 'string') return null;
  return /^(?:jetski:\s*)?no output produced [—–-] a tool required the ["']command["'] permission that headless mode cannot prompt for, so it was auto-denied(?:\.|$)/im.test(message)
    ? 'REVIEWER_COMMAND_PERMISSION_DENIED' : null;
}

/** First nonempty tier with ALL members unpaused, or the first configured tier.
 * Empty drafts never participate. Shared by runtime and the settings preview;
 * configuration faults are warnings, not quota pauses or a new fallback rule.
 */
export function activeReviewerGroupIndex(groups, health = {}, now = Date.now()) {
  const first = groups.findIndex(group => group.length > 0);
  const healthy = groups.findIndex(group => group.length > 0
    && group.every(reviewer => !(Number(health[reviewer]?.pausedUntil) > now)));
  return healthy < 0 ? first : healthy;
}

// Diagnostic values are a closed vocabulary, never provider prose or paths.
export const MALFORMED_REVIEW_REASONS = Object.freeze([
  'invalid_json', 'oversized_content', 'invalid_envelope',
  'incomplete_finding', 'verdict_findings_mismatch', 'unknown',
]);
export const REVIEW_FINISH_REASONS = Object.freeze([
  'stop', 'length', 'content_filter', 'tool_calls', 'error', 'unknown',
]);
// Saturate one character beyond the verdict limit; never retain unbounded size.
export const MAX_REVIEW_RESPONSE_LENGTH = 20001;

export function normalizeReviewFinishReason(value) {
  return REVIEW_FINISH_REASONS.includes(value) ? value : 'unknown';
}

// Only these observations may leave the process boundary. Neither stream text,
// argv, paths, credentials nor vendor-controlled property names are diagnostics.
export const CLI_REVIEW_PHASES = ['no-output', 'output-open', 'exit-drain', 'closed', 'spawn-failed'];
export const CLI_REVIEW_METRICS = ['spawnMs', 'firstOutputMs', 'lastOutputMs', 'exitMs', 'closeMs',
  'elapsedMs', 'parseMs', 'preparationMs', 'teardownMs', 'stdoutBytes', 'stderrBytes',
  'thoughtEvents', 'textEvents', 'endEvents', 'idleMs', 'inactivityTimeoutMs'];
const cliDiagnostics = value => value && CLI_REVIEW_PHASES.includes(value.phase) ? {
  phase: value.phase,
  ...Object.fromEntries(CLI_REVIEW_METRICS.map(key => [key,
    Number.isSafeInteger(value[key]) && value[key] >= 0 ? Math.min(value[key], 2 ** 31 - 1) : null])),
} : null;

/** Project only bounded scalar evidence, including explicit unknown metrics. */
export function reviewFailureDiagnostics(value) {
  const cli = cliDiagnostics(value?.cli);
  const length = value?.responseLengthChars;
  const knownLength = Number.isSafeInteger(length) && length >= 0;
  return {
    ...(cli ? { cli } : {}),
    reason: MALFORMED_REVIEW_REASONS.includes(value?.reason) ? value.reason : 'unknown',
    finishReason: normalizeReviewFinishReason(value?.finishReason),
    responseLengthChars: knownLength ? Math.min(length, MAX_REVIEW_RESPONSE_LENGTH) : null,
    responseLengthCapped: knownLength ? length > MAX_REVIEW_RESPONSE_LENGTH || value?.responseLengthCapped === true : null,
  };
}
