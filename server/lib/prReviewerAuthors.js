/** App-local external PR allowlist; never grants forge write trust. */
export const MAX_PR_REVIEWER_AUTHORS = 50;
const HUMAN_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
export const prReviewerLoginKey = (value) => typeof value === 'string' ? value.trim().replace(/^@/, '').toLowerCase() : '';
export const isPrReviewerLogin = (value) => HUMAN_LOGIN.test(prReviewerLoginKey(value));

export function prReviewerRepositoryKey(host, fullName) {
  if (!host || !fullName) return null;
  return `${host}/${fullName}`.toLowerCase();
}

export function isListedPrReviewerAuthor(app, host, fullName, author) {
  const policy = app?.prReviewerAuthorPolicy;
  const repo = prReviewerRepositoryKey(host, fullName);
  const login = prReviewerLoginKey(author);
  return Boolean(repo && policy?.repository === repo && HUMAN_LOGIN.test(login)
    && Array.isArray(policy.logins) && policy.logins.includes(login));
}
