/**
 * Drive `gh auth refresh -h <host> -s <scopes>` for the Pull Requests tab, so a
 * token that lacks an OAuth scope can be fixed from the UI instead of a terminal.
 *
 * `gh` needs no TTY for this: with piped stdio it prints the one-time code and
 * the device URL on stderr and then waits for the user to approve in a browser.
 * The user is usually NOT on this host (the tailnet), so the browser launch is
 * disabled and the code + URL travel to the UI as an SSE frame instead.
 *
 * Frames (per job, `broadcastSse`): `device-code` {code,url} → `complete` |
 * `error` {error} | `canceled`. The device-code frame is retained, so a client
 * that attaches late (a reload mid-flow) still sees what to enter.
 *
 * One refresh per host at a time: a second request for the same host adopts the
 * running job rather than starting another device flow.
 *
 * `gh auth refresh` has no account flag — it refreshes the host's ACTIVE login.
 * When the merge ran as a different owner-matched account, refreshing the active
 * one would leave the merge failing, so that mismatch refuses up front.
 */

import { execGh } from './github/github.js';
import { REFRESHABLE_FORGE_SCOPES, forgeScopeRefreshCommand, isForgePersonalTokenRefusal } from '../lib/forgeAccessErrors.js';
import { ServerError } from '../lib/errorHandler.js';
import { GH_DEVICE_FLOW_TIMEOUT_MS, createGhDeviceFlowJobs, ghDeviceFlowEnv } from '../lib/ghDeviceFlow.js';
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';

export const FORGE_REFRESH_TIMEOUT_MS = GH_DEVICE_FLOW_TIMEOUT_MS;
const ACTIVE_USER_TIMEOUT_MS = 15_000;

// The variable gh would authenticate with for `host` ahead of the keyring. On
// any host an owner-matched account's token is minted from the keyring and
// overrides any ambient GH_TOKEN, so it only counts when no account was resolved.
const envTokenFor = (host, expectedAccount) => {
  const names = (host === 'github.com' || host.endsWith('.ghe.com')) ? ['GH_TOKEN', 'GITHUB_TOKEN'] : ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
  if (expectedAccount) return null;
  return names.find((name) => process.env[name]) || null;
};

const flows = createGhDeviceFlowJobs({
  label: 'Forge scope refresh',
  ghArgs: (job) => ['auth', 'refresh', '-h', job.host, '-s', job.scopes.join(',')],
  completeFrame: (job) => ({ scopes: job.scopes }),
  expiredMessage: 'The one-time code expired before it was approved. Start the refresh again.',
});

async function activeLogin(host) {
  const env = ghDeviceFlowEnv();
  return execGh(['api', 'user', '--hostname', host, '--jq', '.login'], ACTIVE_USER_TIMEOUT_MS, { env })
    .catch(() => null);
}

/**
 * Start (or adopt) the scope refresh for `host`.
 *
 * @param {object} options
 * @param {string} options.appId - ID of the app starting or adopting the refresh
 * @param {string} options.host - forge host derived from the app's origin, never client-supplied
 * @param {string[]} options.scopes - must all be in `REFRESHABLE_FORGE_SCOPES`
 * @param {string|null} [options.expectedAccount] - login the merge actually authenticates as, when known
 * @returns {Promise<{jobId: string, host: string, scopes: string[], adopted: boolean}>}
 */
export async function startForgeScopeRefresh({ appId, host, scopes, expectedAccount = null }) {
  const refused = scopes.filter((scope) => !REFRESHABLE_FORGE_SCOPES.includes(scope));
  if (refused.length > 0) {
    throw new ServerError(`PortOS will not request the ${refused.join(', ')} scope. Run the gh command in a terminal instead.`, {
      status: 400,
      code: 'FORGE_SCOPE_NOT_REFRESHABLE',
    });
  }

  const envToken = envTokenFor(host, expectedAccount);
  if (envToken) {
    throw new ServerError(
      `The ${host} credential PortOS uses comes from the ${envToken} environment variable, which gh auth refresh cannot re-scope. Reissue that token with the ${scopes.join(', ')} scope instead.`,
      { status: 409, code: 'FORGE_TOKEN_FROM_ENV', context: { host, variable: envToken } },
    );
  }

  const running = flows.running(host);
  if (running) {
    if ((running.expectedAccount || '').toLowerCase() !== (expectedAccount || '').toLowerCase()
      || scopes.some((scope) => !running.scopes.includes(scope))) {
      throw new ServerError(`A different token refresh is already in progress on ${host}. Finish or cancel it before starting this one.`, {
        status: 409, code: 'FORGE_REFRESH_IN_PROGRESS',
      });
    }
    // A reservation is not a usable job until its account check has succeeded.
    await running.ready;
    running.appIds.add(appId);
    return { jobId: running.id, host, scopes: running.scopes, adopted: true };
  }

  const job = flows.reserve(host, { appIds: new Set([appId]), scopes, expectedAccount });

  job.ready = (async () => {
    const active = expectedAccount ? await activeLogin(host) : null;
    if (expectedAccount && !active) {
      throw new ServerError(`Could not verify gh's active account on ${host}. Sign in on ${host} from GitHub › Accounts, then try again.`, {
        status: 409, code: 'FORGE_ACCOUNT_UNVERIFIED',
      });
    }
    if (expectedAccount && active.toLowerCase() !== expectedAccount.toLowerCase()) {
      throw new ServerError(
        `PortOS merges as ${expectedAccount} on ${host}, but gh's active account there is ${active}, and gh can only refresh the active one. `
        + `Switch to ${expectedAccount} from the account menu on the GitHub page, then try again.`,
        { status: 409, code: 'FORGE_ACCOUNT_NOT_ACTIVE', context: { host, expectedAccount, active } },
      );
    }
    // Cancelled while the account check was in flight: never spawn.
    if (job.canceled) return flows.finish(job, { type: 'canceled' });
    flows.spawn(job);
  })().catch((error) => {
    flows.finish(job, { type: 'error', error: error.message });
    throw error;
  });
  await job.ready;
  return { jobId: job.id, host, scopes, adopted: false };
}

const getAppRefreshJob = (jobId, appId) => {
  const job = flows.jobs.get(jobId);
  return job?.appIds.has(appId) ? job : null;
};

/** Whether the app's refresh job is running or inside its post-terminal replay window. */
export const hasForgeScopeRefresh = (jobId, appId) => getAppRefreshJob(jobId, appId) !== null;

/** Attach an SSE response to a refresh started or adopted by the app. */
export const attachForgeScopeRefreshClient = (jobId, res, appId) => {
  const job = getAppRefreshJob(jobId, appId);
  return job !== null && flows.attach(job, res);
};

/** Request cancellation of a refresh started or adopted by the app. */
export function cancelForgeScopeRefresh(jobId, appId) {
  const job = getAppRefreshJob(jobId, appId);
  return job ? flows.cancel(job) : null;
}

export const stopForgeScopeRefreshForShutdown = () => flows.stopAll();

registerShutdownHook('forgeScopeRefresh:stop', stopForgeScopeRefreshForShutdown);

/**
 * The one error a route throws when a forge call failed on a missing OAuth scope.
 * Carries the hand-run command AND whether PortOS can drive the refresh itself,
 * so the client never has to re-derive either.
 *
 * @param {{host: string|null, scopes: string[], error: string}} failure
 * @returns {ServerError}
 */
export function forgeScopeMissingError({ host, scopes, error }) {
  const forgeHost = host || 'github.com';
  // A PAT cannot be re-scoped by `gh auth refresh`: offering it would "succeed"
  // on the keyring and leave the failing credential untouched, forever.
  const personalToken = isForgePersonalTokenRefusal(error);
  return new ServerError(error, {
    status: 403,
    code: 'FORGE_TOKEN_SCOPE_MISSING',
    context: {
      host: forgeHost,
      scopes,
      command: personalToken ? null : forgeScopeRefreshCommand(forgeHost, scopes),
      credential: personalToken ? 'personal-access-token' : 'oauth',
      refreshable: !personalToken && scopes.every((scope) => REFRESHABLE_FORGE_SCOPES.includes(scope)),
    },
  });
}
