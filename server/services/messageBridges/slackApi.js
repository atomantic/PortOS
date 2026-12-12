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
  channel_not_found: 'Slack could not find that conversation.',
  msg_too_long: 'The message is too long for Slack.',
  not_in_channel: 'The Slack user is no longer in that conversation.',
};

export async function slackApi(method, { token, credentials, fields = {}, form = false, read = false, includeScopes = false } = {}) {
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
  const posting = method === 'chat.postMessage';
  if (response.status === 429) {
    const error = 'Slack is rate limiting this account. Try again later.';
    if (posting) return { success: false, status: 429, code: 'SLACK_RATE_LIMITED', error };
    throw new Error(error);
  }
  if (!response.ok && (!posting || response.status === 408 || response.status >= 500)) throw new Error('Slack returned an HTTP error.');
  const result = await response.json().catch(() => null);
  if (result?.ok !== true || !response.ok) {
    const error = Object.hasOwn(ERRORS, result?.error) ? ERRORS[result.error] : 'Slack did not complete the request.';
    // Slack documents that these application errors may follow a partially successful operation.
    if (posting && result?.ok === false && !['fatal_error', 'internal_error', 'request_timeout'].includes(result.error)) {
      return { success: false, status: 422, code: 'SLACK_SEND_REFUSED', error };
    }
    throw new Error(error);
  }
  if (includeScopes) return { ...result, grantedScopes: response.headers?.get('x-oauth-scopes') };
  return result;
}
