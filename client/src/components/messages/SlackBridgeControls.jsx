import { useId, useState } from 'react';
import { SLACK_CHANNEL_SELECTION_LIMIT } from '../../../../server/lib/messageTransport.js';
import { Link } from '../../lib/router/index.js';
import { getSlackBridgeChannels, pairBridgeAccount, updateMessageAccount } from '../../services/apiMessages.js';
import { FormField } from '../ui/FormField';
import FormAlert from '../ui/FormAlert';
import toast from '../ui/Toast';
import { failureMessage } from './failureMessage';
import { openSlackAuthorization } from './slackOAuth.js';

const buttonClass = 'px-3 py-2 rounded-lg text-sm border border-port-border bg-port-card hover:bg-port-border disabled:opacity-50 min-h-[44px] pointer-fine:sm:min-h-0';

export function SlackAuthorization({ account }) {
  const errorId = useId();
  const [profile, setProfile] = useState('default');
  const [appToken, setAppToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const origin = window.location.origin;
  const https = window.location.protocol === 'https:';

  const authorize = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    await pairBridgeAccount(account.id, { step: 'slack-start', profile, appToken, origin }, { silent: true })
      .then(result => {
        setAppToken('');
        openSlackAuthorization(account.id, result.authorizationUrl);
      })
      .catch(failure => setError(failureMessage('Could not start Slack authorization', failure)))
      .finally(() => setBusy(false));
  };

  return (
    <form onSubmit={authorize} aria-describedby={error ? errorId : undefined} className="space-y-2">
      <FormAlert id={errorId} as="p" className="text-sm text-port-warning">{error}</FormAlert>
      {!https && <p className="text-sm text-port-warning">Open this PortOS instance over private HTTPS to authorize Slack.</p>}
      <FormField label="Slack app profile" hint="Use the profile name saved in Settings › Credentials.">
        <input
          value={profile}
          onChange={(event) => setProfile(event.target.value)}
          maxLength={40}
          pattern="[a-zA-Z0-9_\-]+"
          className="w-full max-w-xs px-3 py-2 bg-port-bg border border-port-border rounded-lg text-base sm:text-sm"
          required
        />
      </FormField>
      <FormField label="Slack app-level token">
        <input
          type="password"
          value={appToken}
          onChange={(event) => setAppToken(event.target.value)}
          maxLength={512}
          autoComplete="off"
          className="w-full max-w-xs px-3 py-2 bg-port-bg border border-port-border rounded-lg text-base sm:text-sm"
          required
        />
      </FormField>
      <button type="submit" className={buttonClass} disabled={!https || busy}>
        {busy ? 'Opening Slack…' : 'Authorize workspace in Slack'}
      </button>
      <details className="text-sm text-gray-400">
        <summary className="cursor-pointer">Set up a Slack app</summary>
        <ol className="list-decimal space-y-1 pl-5 pt-2">
          <li>Create an app in your workspace in Slack’s app settings. Turn on Socket Mode and generate an app-level token with <code>connections:write</code>.</li>
          <li>Add <code className="break-all">{origin}/messages/config</code> to OAuth & Permissions → Redirect URLs. Leave token rotation disabled.</li>
          <li>In User Token Scopes add <code>chat:write</code> and the <code>:read</code> and <code>:history</code> scopes for <code>channels</code>, <code>groups</code>, <code>im</code> and <code>mpim</code>.</li>
          <li>Subscribe to events on behalf of users. Add <code>message.channels</code>, <code>message.groups</code>, <code>message.im</code> and <code>message.mpim</code>.</li>
          <li>Save a JSON array of profiles under <Link to="/settings/credentials" className="text-port-accent underline">Settings › Credentials → Slack workspace apps</Link>. Each profile has a <code>name</code>, <code>clientId</code> and <code>clientSecret</code>. Enter the app-level token above.</li>
        </ol>
      </details>
    </form>
  );
}

export function SlackChannelSelection({ account, onAccountChange }) {
  const [channels, setChannels] = useState(null);
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = async () => {
    setBusy(true);
    setError(null);
    await getSlackBridgeChannels(account.id, { silent: true })
      .then(result => {
        setChannels(result.channels);
        setSelected((account.syncConfig?.slackChannelIds ?? []).filter(id => result.channels.some(channel => channel.id === id)));
      })
      .catch(failure => setError(failureMessage('Could not load Slack channels', failure)))
      .finally(() => setBusy(false));
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    await updateMessageAccount(account.id, { syncConfig: { slackChannelIds: selected } }, { silent: true })
      .then(updated => {
        onAccountChange(updated);
        setChannels(null);
        toast.success('Slack channels saved');
      })
      .catch(failure => setError(failureMessage('Could not save Slack channels', failure)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="space-y-2">
      {error && <p role="alert" className="text-sm text-port-warning">{error}</p>}
      {channels === null ? (
        <button type="button" className={buttonClass} onClick={load} disabled={busy}>{busy ? 'Loading channels…' : 'Choose Slack channels'}</button>
      ) : (
        <>
          <fieldset className="border border-port-border rounded-lg p-3">
            <legend className="text-sm px-1">Channels to sync ({selected.length}/{SLACK_CHANNEL_SELECTION_LIMIT})</legend>
            <p className="text-xs text-gray-400 mb-2">Direct messages and group DMs sync automatically. Use the Sync tab to fetch recent history from newly selected channels.</p>
            {!channels.length && <p className="text-sm text-gray-400">This workspace returned no channels.</p>}
            <div className="max-h-64 overflow-y-auto">
              {channels.map(({ id, name }) => {
                const checked = selected.includes(id);
                return (
                  <label key={id} className="flex items-center gap-2 p-1 text-sm break-all">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || (!checked && selected.length >= SLACK_CHANNEL_SELECTION_LIMIT)}
                      onChange={() => setSelected(current => checked ? current.filter(channelId => channelId !== id) : [...current, id])}
                    />
                    #{name}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} onClick={save} disabled={busy}>Save channels</button>
            <button type="button" className={buttonClass} onClick={() => { setChannels(null); setError(null); }} disabled={busy}>Cancel</button>
          </div>
        </>
      )}
    </div>
  );
}
