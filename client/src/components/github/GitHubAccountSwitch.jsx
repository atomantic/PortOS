/**
 * Switch the GitHub login gh uses on a host, from the account menu: lists the logins gh holds (on demand,
 * since the listing checks each token with GitHub) and makes the picked one active. `onSwitched()` fires after.
 * `itemLabel` names the record in the accessible name, for lists that show one switch per record.
 */
import { useState } from 'react';
import toast from '../ui/Toast';
import { getGitHubLogins, switchGitHubAccount } from '../../services/apiGithub.js';
import BrailleSpinner from '../BrailleSpinner';

const ITEM_CLASS = 'flex min-h-[44px] w-full items-center rounded px-3 py-2 text-left text-sm text-port-text-muted hover:bg-port-border/50 hover:text-port-text disabled:opacity-50';

export default function GitHubAccountSwitch({ host = 'github.com', onSwitched, itemLabel }) {
  const [logins, setLogins] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = async () => {
    setBusy('list');
    const result = await getGitHubLogins(host).catch(() => null);
    setBusy(null);
    if (result) setLogins(result.logins);
  };

  const pick = async (login) => {
    setBusy(login);
    const result = await switchGitHubAccount(host, login).catch(() => null);
    setBusy(null);
    if (!result) return;
    setLogins(result.logins);
    toast.success(`Switched to @${result.login}`);
    onSwitched?.(result);
  };

  if (logins === null) {
    return (
      <button type="button" onClick={load} disabled={busy === 'list'} aria-label={itemLabel && busy !== 'list' ? `Switch GitHub account: ${itemLabel}` : undefined} className={ITEM_CLASS}>
        {busy === 'list' ? <><BrailleSpinner /> <span className="ml-2">Loading accounts…</span></> : 'Switch GitHub account'}
      </button>
    );
  }
  const others = logins.filter((entry) => !entry.active);
  if (others.length === 0) {
    return <p className="px-3 py-2 text-xs text-port-text-muted">No other account is signed in on {host}. Add one under GitHub › Accounts.</p>;
  }
  return (
    <div role="group" aria-label="Switch GitHub account">
      {others.map(({ login }) => (
        <button key={login} type="button" onClick={() => pick(login)} disabled={busy !== null} className={ITEM_CLASS}>
          {busy === login ? <BrailleSpinner /> : null}
          <span className="truncate font-mono">Use @{login}</span>
        </button>
      ))}
    </div>
  );
}
