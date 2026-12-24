/**
 * Sign gh in from the UI: `gh auth login --web` for one host, run as a device-flow job (lib/ghDeviceFlow.js).
 * The one-time code and URL stream to the GitHub page, where the user approves it in any browser, so nobody
 * runs `gh auth login` in a terminal.
 *
 * Only github.com or the host of a configured GitHub account can be signed in to. One sign-in per host at a
 * time: a second request for the same host adopts the running job.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { createGhDeviceFlowJobs } from '../../lib/ghDeviceFlow.js';
import { registerShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import { listAccounts } from './githubAccounts.js';

const flows = createGhDeviceFlowJobs({
  label: 'GitHub sign-in',
  ghArgs: (job) => ['auth', 'login', '--hostname', job.host, '--web'],
  completeFrame: () => ({}),
  expiredMessage: 'The one-time code expired before it was approved. Sign in again.',
});

/** Start (or adopt) a sign-in on `host`. */
export async function startGitHubSignIn(requestedHost) {
  const host = requestedHost.toLowerCase();
  const known = host === 'github.com' || (await listAccounts()).some((account) => account.host.toLowerCase() === host);
  if (!known) {
    throw new ServerError(`Add a GitHub account for ${host} before signing in to it.`, { status: 404, code: 'GITHUB_HOST_UNKNOWN' });
  }
  const running = flows.running(host);
  if (running) return { jobId: running.id, host, adopted: true };
  const job = flows.reserve(host, {});
  flows.spawn(job);
  return { jobId: job.id, host, adopted: false };
}

/** Attach an SSE response to a sign-in; false when there is none. */
export function attachGitHubSignInClient(jobId, res) {
  const job = flows.jobs.get(jobId);
  return Boolean(job) && flows.attach(job, res);
}

/** Cancel a sign-in; null when there is none. */
export function cancelGitHubSignIn(jobId) {
  const job = flows.jobs.get(jobId);
  return job ? flows.cancel(job) : null;
}

registerShutdownHook('githubSignIn:stop', () => flows.stopAll());
