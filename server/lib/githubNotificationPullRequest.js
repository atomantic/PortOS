/**
 * `notificationPullRequestTarget`, `notificationPullRequestView` — same-host PR targets and the inbox
 * action eligibility projection.
 *
 * Mutations always re-read the forge.
 */

import { repoApiPath } from './githubNotificationParse.js';

/** A notification can name only a PR in its own repository and account host. */
export function notificationPullRequestTarget(account, row) {
  if (!account || row?.subject_type !== 'PullRequest') return null;
  const path = repoApiPath(row.subject_api_url, account.host);
  const match = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d{1,9})$/.exec(path || '');
  if (!match || match[1].toLowerCase() !== row.repo_full_name?.toLowerCase()) return null;
  const number = Number(match[2]);
  return number > 0 ? { number, repo: match[1], repoSpec: `${account.host}/${match[1]}` } : null;
}

/** Cheap list projection; every mutation re-reads the forge and checks again. */
export function notificationPullRequestView(account, row) {
  const target = notificationPullRequestTarget(account, row);
  if (!target || row.state !== 'open' || row.suspect || ['closed', 'merged'].includes(row.evidence?.subjectState)) return null;
  const trusted = ['yours', 'trusted'].includes(row.trust);
  // A bot the operator listed as a trusted author is reviewed like any other
  // trusted author; GitHub-native bots trusted by default keep the screened lane.
  const actor = typeof row.evidence?.actor === 'string' ? row.evidence.actor.toLowerCase() : null;
  const listedAuthor = Boolean(actor) && Array.isArray(account.trustedBots)
    && account.trustedBots.some((login) => typeof login === 'string' && login.toLowerCase() === actor);
  const agentsAllowed = account.trust !== 'private' || account.allowAgents === true;
  return {
    number: target.number,
    // Your PR into a repo you cannot push to is the maintainers' to merge.
    mergeEligible: trusted && row.evidence?.viewerCanPush !== false,
    doReviewEligible: agentsAllowed && trusted,
    // Native bots are trusted inbox actors, but the app's PR reviewer still
    // screens their dependency patches through its external-contributor lane.
    reviewEligible: agentsAllowed && row.evidence?.repoManaged === true && (!trusted || (row.evidence?.actorType === 'Bot' && !listedAuthor)),
  };
}
