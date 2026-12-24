/** GitHub's CI issue bot is eligible to be picked, not trusted to authorize actions. */
import { UPSTREAM_FULL_NAME } from '../gitRemote.js';

export const GITHUB_ACTIONS_ISSUE_LOGIN = 'github-actions[bot]';
export const GITHUB_ACTIONS_CLI_AUTHOR = 'app/github-actions';

export const isPortosActionsClaimRepo = (host, fullName) =>
  host === 'github.com' && fullName?.toLowerCase() === UPSTREAM_FULL_NAME.toLowerCase();

export const matchesGithubActionsIssueLogin = login =>
  [GITHUB_ACTIONS_ISSUE_LOGIN, GITHUB_ACTIONS_CLI_AUTHOR].includes(login?.toLowerCase());

/** The title of the one issue that CI keeps open while `main` fails (`MAIN_RED_TITLE` in scripts/ci-nightly-report.js). */
export const MAIN_RED_TITLE = 'main is red';

/** Whether an issue says that `main` fails. Every other change lands on top of that, so agents take it first. */
export const isMainRedIssue = ({ title, authorLogin }) => title === MAIN_RED_TITLE && matchesGithubActionsIssueLogin(authorLogin);
