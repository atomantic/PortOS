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
