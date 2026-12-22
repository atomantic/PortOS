/** Compatibility entry point for GitHub CLI, health, repository and pull request consumers. */

export { execGh, runGitHubCli, ghCallAccountingSnapshot, __resetGhCallBackoff } from './ghCli.js';
export {
  classifyGhProbe,
  ghRemedy,
  checkGhHealth,
  getGitHubAuthStatus,
  ensureForgeReachable,
  __resetGhHealthCache,
} from './ghHealth.js';
export {
  withLiveRestore,
  __resetGitHubDataCache,
  syncRepos,
  getRepos,
  updateRepoFlags,
  removeMissingRepo,
  setSecret,
  deleteSecret,
  syncSecretToRepos,
  setRepoArchived,
  getSecrets,
  getStatus,
} from './githubRepos.js';
export { findPullRequestForBranch, getPullRequestState, getIssueDispatchHint } from './githubPullRequests.js';
