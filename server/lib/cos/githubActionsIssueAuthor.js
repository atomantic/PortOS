/** GitHub's CI issue bot is eligible to be picked, not trusted to authorize actions. */
import { UPSTREAM_FULL_NAME } from '../gitRemote.js';

export const GITHUB_ACTIONS_ISSUE_LOGIN = 'github-actions[bot]';
export const GITHUB_ACTIONS_CLI_AUTHOR = 'app/github-actions';

export const isPortosActionsClaimRepo = (host, fullName) =>
  host === 'github.com' && fullName?.toLowerCase() === UPSTREAM_FULL_NAME.toLowerCase();

export const matchesGithubActionsIssueLogin = login =>
  [GITHUB_ACTIONS_ISSUE_LOGIN, GITHUB_ACTIONS_CLI_AUTHOR].includes(login?.toLowerCase());
