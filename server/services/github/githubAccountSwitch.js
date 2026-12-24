/**
 * List the logins gh holds for a host and switch the active one from the GitHub page, so nobody runs
 * `gh auth switch` in a terminal. Only keyring logins count: an environment token pins gh to one account,
 * so the probe strips token variables and the page hides the switch while one is set.
 */
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/errorHandler.js';
import { ghDeviceFlowEnv, withGhHostReservation } from '../../lib/ghDeviceFlow.js';
import { forgetGitHubAuthStatus } from './ghHealth.js';

const STATUS_TIMEOUT_MS = 20_000;
const SWITCH_TIMEOUT_MS = 10_000;

/**
 * `[{ login, active }]` from `gh auth status` text. gh prints each login as "Logged in to HOST account LOGIN"
 * followed by "Active account: true|false"; logins whose token fails print "Failed to log in" and are left out,
 * since switching to one would leave gh signed out.
 */
export function parseGhAuthLogins(text, host) {
  const logins = [];
  for (const block of String(text).split(/(?=Logged in to |(?:X|✗) Failed to log in to )/)) {
    const match = block.match(/^Logged in to (\S+) account (\S+)/);
    if (!match || match[1].toLowerCase() !== host) continue;
    logins.push({ login: match[2], active: /Active account:\s*true/i.test(block) });
  }
  return logins;
}

/** Keyring logins for `host`, with the active one marked. */
export async function listGitHubLogins(host) {
  const result = await bufferedSpawn('gh', ['auth', 'status', '--hostname', host], {
    timeoutMs: STATUS_TIMEOUT_MS, shell: false, env: ghDeviceFlowEnv(),
  });
  if (result.error) {
    throw new ServerError('The GitHub CLI could not be run. Install it from Settings › Software.', { status: 503, code: 'GH_NOT_INSTALLED' });
  }
  if (result.timedOut) throw new ServerError('gh auth status did not answer in time.', { status: 504, code: 'GH_TIMEOUT' });
  // Older gh prints status on stderr; it also exits 1 when any one login fails, which is not an error here.
  return { host, logins: parseGhAuthLogins(`${result.stdout || ''}\n${result.stderr || ''}`, host) };
}

/**
 * Make `login` the active gh account on `host`. Holds the host's shared credential reservation from before
 * the status probe until the switch settles, so no sign-in, scope refresh or second switch overlaps it.
 */
export function switchGitHubAccount(host, login) {
  return withGhHostReservation(host, 'GitHub account switch', () => switchHeld(host, login));
}

async function switchHeld(host, login) {
  const { logins } = await listGitHubLogins(host);
  const target = logins.find((entry) => entry.login.toLowerCase() === login.toLowerCase());
  if (!target) {
    throw new ServerError(`@${login} is not signed in on ${host}. Add it with "Add GitHub account".`, { status: 404, code: 'GITHUB_LOGIN_UNKNOWN' });
  }
  if (!target.active) {
    const result = await bufferedSpawn('gh', ['auth', 'switch', '--hostname', host, '--user', target.login], {
      // A process group settles only once the child has exited, so the reservation never outlives a writer.
      timeoutMs: SWITCH_TIMEOUT_MS, shell: false, env: ghDeviceFlowEnv(), processGroup: true,
    });
    if (!result.success) {
      const detail = (result.stderr || result.error?.message || '').trim().split('\n').pop();
      throw new ServerError(`gh could not switch to @${target.login}${detail ? `: ${detail}` : ''}`, { status: 502, code: 'GITHUB_SWITCH_FAILED' });
    }
    forgetGitHubAuthStatus();
  }
  return { host, login: target.login, logins: logins.map((entry) => ({ ...entry, active: entry.login === target.login })) };
}
