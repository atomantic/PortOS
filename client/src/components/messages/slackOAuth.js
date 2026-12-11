import { useEffect } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { safeReadSession, safeRemoveSession, safeWriteSession } from '../../lib/safeStorage.js';
import { pairBridgeAccount } from '../../services/apiMessages.js';
import toast from '../ui/Toast';
import { failureMessage } from './failureMessage';

const STORAGE_KEY = 'messages.slack.oauthAccount';

export function openSlackAuthorization(accountId, authorizationUrl) {
  safeWriteSession(STORAGE_KEY, accountId);
  if (safeReadSession(STORAGE_KEY) !== accountId) throw new Error('Allow session storage in this tab to complete Slack authorization.');
  window.location.assign(authorizationUrl);
}

export function useSlackOAuthReturn(onAccountChange) {
  const navigate = useNavigate();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('state');
    const code = params.get('code');
    const denied = params.has('error');
    const accountId = safeReadSession(STORAGE_KEY);
    if (!accountId || !state || (!code && !denied)) return;

    // Remove the one-time code from the current history entry before beginning the exchange.
    safeRemoveSession(STORAGE_KEY);
    navigate('/messages/config', { replace: true });
    if (denied) {
      toast.error('Slack authorization did not complete. Try again when ready.');
      return;
    }
    pairBridgeAccount(accountId, { step: 'slack-callback', state, code, origin: window.location.origin }, { silent: true })
      .then(result => {
        onAccountChange(result.account);
        toast.success(`Paired with ${result.identity.name}`);
      })
      .catch(error => toast.error(failureMessage('Could not authorize Slack', error)));
  }, [navigate, onAccountChange]);
}
