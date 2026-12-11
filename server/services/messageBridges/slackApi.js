/** Slack Web API calls. Keep credentials, raw provider errors and Socket Mode tickets private. */
export const SLACK_USER_SCOPES = [
  'channels:read', 'channels:history', 'groups:read', 'groups:history',
  'im:read', 'im:history', 'mpim:read', 'mpim:history', 'chat:write',
];

const ERRORS = {
  invalid_auth: 'Slack refused the credential.',
  token_revoked: 'The Slack token was revoked. Pair this account again.',
  invalid_code: 'Slack authorization expired. Start pairing again.',
  bad_redirect_uri: 'Slack refused the redirect URL. Check OAuth & Permissions in your Slack app.',
  missing_scope: 'The Slack app is missing a required scope. Check its permissions.',
  not_in_channel: 'The Slack user is no longer in that conversation.',
};

export async function slackApi(method, { token, credentials, fields = {}, form = false, read = false } = {}) {
  const authorization = credentials
    ? `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString('base64')}`
    : `Bearer ${token}`;
  const url = new URL(`https://slack.com/api/${method}`);
  if (read) url.search = new URLSearchParams(fields).toString();
  let response;
  try {
    response = await fetch(url, {
      method: read ? 'GET' : 'POST',
      headers: {
        ...(!read ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
        Authorization: authorization,
      },
      ...(!read ? { body: form ? new URLSearchParams(fields) : JSON.stringify(fields) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Error('Could not reach Slack.');
  }
  if (response.status === 429) throw new Error('Slack is rate limiting this account. Try again later.');
  if (!response.ok) throw new Error('Slack returned an HTTP error.');
  const result = await response.json().catch(() => null);
  if (result?.ok !== true) throw new Error(Object.hasOwn(ERRORS, result?.error) ? ERRORS[result.error] : 'Slack did not complete the request.');
  return result;
}
