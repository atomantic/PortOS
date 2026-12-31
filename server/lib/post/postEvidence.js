/**
 * Pure evidence detection for POST drill results, scored sessions, and training records.
 *
 * Distinguishes real user responses (including legitimate deliberate non-presses
 * on signal-detection tasks like `go-no-go` and `n-back` when zero go/match
 * targets were omitted/missed) from unattended zero-answer timer expiries,
 * while preserving historical/minimal records that omit per-item detail.
 */

const SIGNAL_DETECTION_DRILL_TYPES = new Set(['go-no-go', 'n-back']);

export function hasAnsweredValue(value) {
  if (Array.isArray(value)) {
    return value.some((entry) => entry?.value != null && String(entry.value).trim() !== '');
  }
  if (typeof value === 'string') return value.trim() !== '';
  return value !== null && value !== undefined;
}

function hasTextResponseValue(item) {
  if (!item || typeof item !== 'object') return false;
  return (typeof item.response === 'string' && item.response.trim() !== '')
    || (Array.isArray(item.items) && item.items.length > 0)
    || (Array.isArray(item.answers) && item.answers.some((ans) => typeof ans === 'string' && ans.trim() !== ''));
}

function hasSignalDetectionEvidence(task, type) {
  if (typeof task.hits === 'number' && task.hits > 0) return true;
  if (typeof task.falseAlarms === 'number' && task.falseAlarms > 0) return true;
  // `scoreNBack` sets `answeredCount = recomputed.length` even with zero presses,
  // whereas `scoreGoNoGo` sets `answeredCount = pressed.length`.
  if (type === 'go-no-go' && typeof task.answeredCount === 'number' && task.answeredCount > 0) return true;

  const questions = Array.isArray(task.questions) ? task.questions : null;
  if (questions && questions.length > 0) {
    if (questions.some((q) => hasAnsweredValue(q?.answered))) return true;
    const attempted = questions.some((q) => q && typeof q === 'object' && Object.hasOwn(q, 'attempted'))
      ? questions.filter((q) => q?.attempted)
      : questions;
    if (attempted.length === 0) return false;
    // Deliberate non-press evidence: every attempted trial was a no-go / no-match
    // stimulus (zero go/match targets were missed), so withholding all presses
    // was a valid deliberate response rather than an unattended timeout.
    if (type === 'go-no-go') {
      return attempted.every((q) => q?.noGo === true || q?.expected === 'withhold');
    }
    return attempted.every((q) => q?.expected === 'no-match');
  }

  const missedTargets = type === 'go-no-go' ? task.omissions : task.misses;
  if (typeof task.correctRejections === 'number' && task.correctRejections > 0) {
    return !(typeof missedTargets === 'number' && missedTargets > 0);
  }
  return false;
}

/** True when a single drill result / task / training attempt contains recorded user evidence. */
export function hasTaskRecordedEvidence(task) {
  if (!task || typeof task !== 'object') return false;
  const type = task.type || task.drillType;
  if (SIGNAL_DETECTION_DRILL_TYPES.has(type)) {
    const hasSdtDetail = (Array.isArray(task.questions) && task.questions.length > 0)
      || typeof task.hits === 'number'
      || typeof task.falseAlarms === 'number'
      || typeof task.correctRejections === 'number'
      || typeof task.omissions === 'number'
      || typeof task.misses === 'number';
    if (hasSdtDetail) return hasSignalDetectionEvidence(task, type);
  }

  if (typeof task.answeredCount === 'number') {
    if (task.answeredCount > 0) return true;
    // Schulte records wrong clicks in attemptCount even when answeredCount is 0.
    if (typeof task.attemptCount === 'number' && task.attemptCount > 0) return true;
    if (Array.isArray(task.questions) && task.questions.some((q) => hasAnsweredValue(q?.answered))) return true;
    return false;
  }
  if (typeof task.attemptCount === 'number') {
    return task.attemptCount > 0;
  }

  const hasQuestions = Array.isArray(task.questions) && task.questions.length > 0;
  if (hasQuestions) {
    if (task.questions.some((q) => hasAnsweredValue(q?.answered) || hasTextResponseValue(q))) {
      return true;
    }
    const hasResponseFields = task.questions.some((q) => q && typeof q === 'object' && (
      Object.hasOwn(q, 'answered')
      || Object.hasOwn(q, 'response')
      || Object.hasOwn(q, 'items')
      || Object.hasOwn(q, 'answers')
    ));
    if (hasResponseFields) return false;
    if (task.questions.some((q) => q?.correct === true)) return true;
  }

  const hasResponses = Array.isArray(task.responses) && task.responses.length > 0;
  if (hasResponses) {
    return task.responses.some((resp) => (
      hasTextResponseValue(resp)
      || (typeof resp?.responseMs === 'number' && resp.responseMs > 0)
    ));
  }

  // Compact/summary records without per-item questions[] or responses[]
  // (e.g. standalone Morse copy/send trainer entries `{ questionCount, correctCount, totalMs }`).
  // Do not conflate accuracy (`correctCount === 0`, `score === 0`) with participation:
  // a submitted compact attempt with `questionCount > 0` and non-zero completion is
  // real user practice evidence even when every answer was wrong.
  if (
    !Array.isArray(task.questions)
    && !Array.isArray(task.responses)
    && typeof task.questionCount === 'number'
    && task.questionCount > 0
    && task.completion !== 0
  ) {
    return true;
  }
  if (typeof task.correctCount === 'number' && task.correctCount > 0) return true;
  if (typeof task.avgResponseMs === 'number' && task.avgResponseMs > 0) return true;
  if (typeof task.score === 'number' && task.score > 0) return true;
  return false;
}

/** True when at least one drill in the run captured an actual user response. */
export function hasRecordedEvidence(drillResults) {
  if (!Array.isArray(drillResults) || drillResults.length === 0) return false;
  return drillResults.some((result) => hasTaskRecordedEvidence(result));
}

function hasEvidenceDetailFields(item) {
  if (!item || typeof item !== 'object') return false;
  return (Array.isArray(item.questions) && item.questions.length > 0)
    || (Array.isArray(item.responses) && item.responses.length > 0)
    || typeof item.answeredCount === 'number'
    || typeof item.attemptCount === 'number'
    || typeof item.hits === 'number'
    || typeof item.falseAlarms === 'number'
    || typeof item.correctRejections === 'number'
    || typeof item.omissions === 'number'
    || typeof item.misses === 'number';
}

/**
 * True when a stored POST session or training record represents actual user
 * practice evidence (not lapsed and not a provably zero-evidence timed run).
 *
 * When a server-derived boolean `activityEvidence` marker is persisted on the
 * record, it is authoritative (for non-lapsed records) so newly-created empty
 * records are never mistaken for compact historical/legacy records.
 *
 * Preserves historical semantics when `activityEvidence` is absent and
 * `allowLegacyFallback` is true: legacy/minimal records (or legacy tasks inside
 * `tasks[]`/`attempts[]`) that omit per-item and count detail remain valid.
 */
export function hasPostRecordEvidence(record, { allowLegacyFallback = true } = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.status === 'lapsed') return false;
  if (typeof record.activityEvidence === 'boolean') return record.activityEvidence;

  if (Array.isArray(record.tasks)) {
    if (record.tasks.length === 0) return allowLegacyFallback;
    return record.tasks.some((task) => (
      !allowLegacyFallback || hasEvidenceDetailFields(task)
        ? hasTaskRecordedEvidence(task)
        : true
    ));
  }

  if (Array.isArray(record.attempts)) {
    if (record.attempts.length === 0) return allowLegacyFallback;
    return record.attempts.some((attempt) => (
      !allowLegacyFallback || hasEvidenceDetailFields(attempt)
        ? hasTaskRecordedEvidence(attempt)
        : true
    ));
  }

  if (!allowLegacyFallback || hasEvidenceDetailFields(record)) {
    return hasTaskRecordedEvidence(record);
  }

  return true;
}

/**
 * Strict creation-time evidence predicate for newly submitted session/training
 * records. Never falls back to compact-legacy assumptions when `questions[]` or
 * `responses[]` are empty or count metrics were stripped.
 */
export function hasStrictPostRecordEvidence(record) {
  return hasPostRecordEvidence(record, { allowLegacyFallback: false });
}
