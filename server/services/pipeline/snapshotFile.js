// Shared snapshot reader and issue-snapshot getter for the pipeline's editorial judges.

import { tryReadFile, safeJSONParse } from '../../lib/fileUtils.js';
import { assertValidIssueId } from '../../lib/pipeline/pipelineIds.js';
import { getIssue } from './issues.js';

/**
 * Read one snapshot file as a genuine object; null when missing or corrupt.
 * `allowArray: false` only rejects a root array, so a bare JSON scalar
 * (corrupted snapshot) still parses; callers spread the result into a
 * response object, hence the explicit object guard.
 */
export async function readSnapshotObject(path) {
  const content = await tryReadFile(path);
  if (content === null) return null;
  const parsed = safeJSONParse(content, null, { allowArray: false, logError: true, context: path });
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/**
 * Load one issue's stored snapshot with a `stale` flag. Returns null when the
 * module never stored one. `load(issueId)` and `isStale(snapshot, issue)` are
 * the calling module's own loader and staleness check.
 */
export async function getIssueSnapshotWithStale(issueId, { load, isStale }) {
  assertValidIssueId(issueId);
  const snap = await load(issueId);
  if (!snap) return null;
  const issue = await getIssue(issueId).catch(() => null);
  return { ...snap, stale: isStale(snap, issue) };
}
