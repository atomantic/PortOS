/** App-local external contributor allowlists; never grant forge write trust. */
export const MAX_PR_REVIEWER_AUTHORS = 50;
const HUMAN_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
export const prReviewerLoginKey = (value) => typeof value === 'string' ? value.trim().replace(/^@/, '').toLowerCase() : '';
export const isPrReviewerLogin = (value) => HUMAN_LOGIN.test(prReviewerLoginKey(value));

export function prReviewerRepositoryKey(host, fullName) {
  if (!host || !fullName) return null;
  return `${host}/${fullName}`.toLowerCase();
}

function isListedRepoAuthor(policy, host, fullName, author) {
  const repo = prReviewerRepositoryKey(host, fullName);
  const login = prReviewerLoginKey(author);
  return Boolean(repo && policy?.repository === repo && HUMAN_LOGIN.test(login)
    && Array.isArray(policy.logins) && policy.logins.includes(login));
}

export function isListedPrReviewerAuthor(app, host, fullName, author) {
  return isListedRepoAuthor(app?.prReviewerAuthorPolicy, host, fullName, author);
}

/** True when `author` is an operator-listed trusted issue contributor for this exact repo. */
export function isListedTrustedIssueAuthor(app, host, fullName, author) {
  return isListedRepoAuthor(app?.trustedIssueAuthorPolicy, host, fullName, author);
}

/** Validated lowercased logins from `app.trustedIssueAuthorPolicy` when bound to this exact repo. */
export function listedTrustedIssueLogins(app, host, fullName) {
  const policy = app?.trustedIssueAuthorPolicy;
  const repo = prReviewerRepositoryKey(host, fullName);
  if (!repo || policy?.repository !== repo || !Array.isArray(policy.logins)) return [];
  return [...new Set(policy.logins.map(prReviewerLoginKey).filter((login) => HUMAN_LOGIN.test(login)))];
}
