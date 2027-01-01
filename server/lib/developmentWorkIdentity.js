/**
 * Canonical development task identity and cross-producer ownership matching.
 */

import { isTruthyMeta } from './metadataFlags.js';
/** Structured work ownership shared by scheduler, manual actions and the maintenance scan. */
export const DEVELOPMENT_ACTIVE_STATUSES = new Set(['pending', 'queued', 'running', 'in_progress', 'finalizing', 'blocked', 'paused']);

export function developmentWorkIdentity(task) {
  const m = { ...task, ...task?.metadata };
  const app = m.app || m.appId || m.taskApp;
  const url = m.contributionFollowUp?.url || m.reviewLoopPRUrl || m.prUrl;
  if (typeof url === 'string') {
    const match = url.match(/^https?:\/\/([^/]+)\/(.+?)\/(?:pull|merge_requests|-\/merge_requests)\/(\d+)(?:[/?#]|$)/);
    if (match) {
      const upstreamId = m.contributionFollowUp?.baseRepositoryId;
      const repository = Number.isSafeInteger(upstreamId) && upstreamId > 0 ? `repo-id:${upstreamId}` : match[2];
      return { app, key: `${match[1]}/${repository}/pr/${match[3]}`.toLowerCase(), kind: 'pr' };
    }
  }
  if (isTruthyMeta(m.claimFlow) || ['claim-work', 'claim-issue', 'claim-issue-gitlab'].includes(m.taskAnalysisType)) {
    const pin = m.contributionTargetAtQueue;
    const repositoryId = m.contributionModeAtQueue === 'upstream' ? pin?.upstreamId : pin?.originId;
    return { app, kind: 'issue', key: m.claimTarget ? `issue/${m.claimTarget}` : '*',
      ...(Number.isSafeInteger(repositoryId) && repositoryId > 0 ? { repositoryId } : {}) };
  }
  return null;
}

export function sameDevelopmentWork(left, right) {
  const a = developmentWorkIdentity(left);
  const b = developmentWorkIdentity(right);
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'pr' && a.key !== '*' && b.key !== '*') return a.key === b.key;
  if (a.kind === 'issue' && a.repositoryId && b.repositoryId && a.repositoryId !== b.repositoryId) return false;
  return !!a.app && a.app === b.app && (a.key === '*' || b.key === '*' || a.key === b.key);
}

const createIssueBucket = () => ({ first: null, unscoped: null, byRepo: new Map() });

function earlierEntry(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a.index <= b.index ? a : b;
}

function recordIssueEntry(bucket, entry, repositoryId) {
  if (!bucket.first) bucket.first = entry;
  if (repositoryId) {
    if (!bucket.byRepo.has(repositoryId)) bucket.byRepo.set(repositoryId, entry);
  } else if (!bucket.unscoped) {
    bucket.unscoped = entry;
  }
}

function matchIssueBucket(bucket, repositoryId) {
  if (!bucket) return null;
  if (!repositoryId) return bucket.first;
  return earlierEntry(bucket.unscoped, bucket.byRepo.get(repositoryId));
}

function getOrCreateBucket(map, key) {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = createIssueBucket();
    map.set(key, bucket);
  }
  return bucket;
}

export function createDevelopmentWorkIndex(tasks = []) {
  const prByKey = new Map();
  const issueExactByApp = new Map();
  const issueWildcardByApp = new Map();
  const issueAnyByApp = new Map();

  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index];
    if (!task || !DEVELOPMENT_ACTIVE_STATUSES.has(task.status)) continue;
    const id = developmentWorkIdentity(task);
    if (!id) continue;
    if (id.kind === 'pr') {
      if (!prByKey.has(id.key)) prByKey.set(id.key, task);
      continue;
    }
    if (id.kind === 'issue' && id.app) {
      const entry = { task, index };
      recordIssueEntry(getOrCreateBucket(issueAnyByApp, id.app), entry, id.repositoryId);
      if (id.key === '*') {
        recordIssueEntry(getOrCreateBucket(issueWildcardByApp, id.app), entry, id.repositoryId);
      } else {
        let appKeys = issueExactByApp.get(id.app);
        if (!appKeys) {
          appKeys = new Map();
          issueExactByApp.set(id.app, appKeys);
        }
        recordIssueEntry(getOrCreateBucket(appKeys, id.key), entry, id.repositoryId);
      }
    }
  }

  return {
    findOwner(candidate) {
      const id = developmentWorkIdentity(candidate);
      if (!id) return undefined;
      if (id.kind === 'pr') return prByKey.get(id.key);
      if (id.kind === 'issue') {
        if (!id.app) return undefined;
        if (id.key === '*') return matchIssueBucket(issueAnyByApp.get(id.app), id.repositoryId)?.task;
        const exact = matchIssueBucket(issueExactByApp.get(id.app)?.get(id.key), id.repositoryId);
        const wildcard = matchIssueBucket(issueWildcardByApp.get(id.app), id.repositoryId);
        return earlierEntry(exact, wildcard)?.task;
      }
      return undefined;
    },
  };
}
