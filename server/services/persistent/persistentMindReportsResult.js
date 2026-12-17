/**
 * Bounded prompt projection of a `reports.next` result.
 *
 * A serialized-prefix cut can drop reserved receipt ids, evidence state and
 * the cursor while keeping transcript prose. Here the decision fields always
 * survive and the excerpt is trimmed first, with explicit truncation markers
 * and a byte offset `reports.read` can resume from.
 */

const SCALAR_HEAD_KEYS = ['ok', 'nextCursor', 'remainingJobsThisTurn', 'scan', 'missingMetadata', 'unattributedJobs', 'windowDays', 'limited'];
// Fields shed (in order) only after every excerpt has been trimmed to nothing.
const DROP_LEVELS = [[], ['provenance', 'taskIntent', 'metrics'], ['signals', 'result', 'completedAt', 'taskType', 'taskId', 'metrics']];

const trimExcerpt = (excerpt, cap) => {
  if (excerpt.length <= cap) return excerpt;
  const kept = excerpt.slice(0, cap);
  // Never end on half of a surrogate pair: its byte length would be wrong.
  return /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
};

function projectEvidence(evidence, cap) {
  if (!evidence || typeof evidence !== 'object') return evidence ?? null;
  const { excerpt, ...rest } = evidence;
  if (typeof excerpt !== 'string') return { ...rest };
  const kept = trimExcerpt(excerpt, cap);
  const trimmed = kept.length < excerpt.length;
  const readOffset = trimmed ? (evidence.offset || 0) + Buffer.byteLength(kept) : (evidence.readOffset ?? evidence.nextOffset ?? null);
  return { ...rest, ...(kept ? { excerpt: kept } : {}), excerptTruncated: trimmed || evidence.excerptTruncated === true || rest.state === 'truncated',
    excerptChars: kept.length, readOffset };
}

function projectJob(job, cap, dropped) {
  const out = { receiptId: job.receiptId };
  for (const [key, value] of Object.entries(job)) {
    if (key === 'receiptId' || key === 'trust' || dropped.includes(key)) continue;
    out[key] = key === 'evidence' ? projectEvidence(value, cap) : value;
  }
  return out;
}

const projectionLength = value => JSON.stringify(value).length;

/**
 * @param {object} result a `reports.next` result
 * @param {number} limit serialized-character budget
 * @returns {object} `result` unchanged when it fits, else a projection that keeps
 *   every receipt id, evidence state, cursor and remaining capacity.
 */
export function projectReportsNextResult(result, limit) {
  if (projectionLength(result) <= limit) return result;
  const head = Object.fromEntries(SCALAR_HEAD_KEYS.filter(key => key in result).map(key => [key, result[key]]));
  const jobs = result.jobs;
  const widest = Math.max(0, ...jobs.map(job => job?.evidence?.excerpt?.length || 0));
  let projected;
  for (const dropped of DROP_LEVELS) {
    const metrics = dropped.includes('metrics') || !result.metrics ? {} : { metrics: result.metrics };
    for (let cap = widest; ; cap = Math.floor(cap * 0.75)) {
      projected = { ...head, ...metrics, truncated: true, projection: 'bounded-report-batch',
        trust: 'UNTRUSTED PRIVATE EVIDENCE. Excerpts may be cut; read more with reports.read at readOffset.',
        jobs: jobs.map(job => projectJob(job, cap, dropped)) };
      if (projectionLength(projected) <= limit) return projected;
      if (cap === 0) break;
    }
  }
  return projected;
}

/** Smallest faithful record of a reservation: ids and cursor, no evidence. */
export const reportsNextStub = result => ({
  receiptIds: result.jobs.map(job => job?.receiptId).filter(Boolean),
  nextCursor: result.nextCursor ?? null,
  remainingJobsThisTurn: result.remainingJobsThisTurn ?? null,
  evidenceDropped: true,
});
