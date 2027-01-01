/**
 * Sign gh in to a GitHub host from the UI: runs `gh auth login --web` on the PortOS host and shows the
 * one-time code to approve in any browser. `onSignedIn()` fires once GitHub confirms.
 * `itemLabel` names the record in the accessible name, for lists that show one sign-in per record.
 */
import useSseJobSlot from '../../hooks/useSseJobSlot.js';
import { copyToClipboard } from '../../lib/clipboard';
import { cancelGitHubSignIn, gitHubSignInEventsUrl, startGitHubSignIn } from '../../services/apiGithub';
import BrailleSpinner from '../BrailleSpinner';
import { Copy, ExternalLink } from '../icons';

const LINK_CLASS = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-3 text-xs text-gray-300 hover:text-white pointer-fine:sm:min-h-0 pointer-fine:sm:py-1.5';

export default function GitHubSignIn({ host, label = `Sign in on ${host}`, onSignedIn, itemLabel, className = 'port-btn port-btn-primary' }) {
  const { active, pending, latest, start, cancel } = useSseJobSlot({
    startRequest: () => startGitHubSignIn(host, { silent: true }),
    eventsUrl: gitHubSignInEventsUrl,
    cancelRequest: cancelGitHubSignIn,
    onComplete: () => onSignedIn?.(),
    successToast: () => `Signed in on ${host}`,
    errorFallback: 'GitHub sign-in failed',
    canceledMessage: 'GitHub sign-in cancelled',
    lostConnectionMessage: 'Lost connection to the GitHub sign-in. Start it again.',
    startErrorFallback: 'Could not start the GitHub sign-in',
  });
  const device = latest?.type === 'device-code' ? latest : null;

  if (!active) return <button type="button" onClick={() => start()} aria-label={itemLabel ? `${label}: ${itemLabel}` : undefined} className={className}>{label}</button>;
  return (
    <div className="space-y-2">
      <div className="space-y-2" aria-live="polite">
      {device ? (
        <>
          <p className="text-xs text-gray-300">Enter this code on {host} and approve the sign-in:</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded border border-port-border bg-port-bg px-3 py-1.5 font-mono text-lg tracking-widest text-white select-all">{device.code}</code>
            <button type="button" onClick={() => copyToClipboard(device.code, 'Code copied')} className={LINK_CLASS}>
              <Copy size={12} aria-hidden="true" /> Copy code
            </button>
            <a href={device.url} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
              <ExternalLink size={12} aria-hidden="true" /> Open {host}
            </a>
          </div>
          <BrailleSpinner text="Waiting for you to approve in the browser" />
        </>
      ) : (
        <BrailleSpinner text={pending ? 'Starting the sign-in' : 'Waiting for a code from GitHub'} />
      )}
      </div>
      <button type="button" onClick={cancel} className={LINK_CLASS}>Cancel</button>
    </div>
  );
}
