/**
 * Run a `gh` command that signs in through GitHub's device flow (`gh auth login --web`, `gh auth refresh`) as a
 * job the UI follows over SSE, so nobody types the command in a terminal.
 *
 * `gh` needs no TTY here: with piped stdio it prints the one-time code and the device URL on stderr and waits
 * for approval in a browser. The user is usually NOT on this host (the tailnet), so the browser launch is
 * disabled and the code + URL travel to the UI as a retained `device-code` frame. Frames: `device-code`
 * {code,url} → `complete` | `error` {error} | `canceled`. One gh auth flow per host at a time, across registries.
 */
import { randomUUID } from 'node:crypto';
import { spawn } from './childProcess.js';
import { CANCEL_ALREADY_TERMINAL } from './cancelResponse.js';
import { ServerError } from './errorHandler.js';
import { attachSseClient, broadcastSse, closeJobAfterDelay } from './sseUtils.js';
import { killWithEscalation } from './killWithEscalation.js';
import { withoutServerSecretsEnv } from './serverSecretEnv.js';

// GitHub's device codes live 15 minutes; past that the flow cannot succeed.
export const GH_DEVICE_FLOW_TIMEOUT_MS = 15 * 60 * 1000;

const DEVICE_CODE_RE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i;
const DEVICE_URL_RE = /(https?:\/\/[^\s]+\/login\/device)/i;
const TOKEN_ENV_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const STDERR_LIMIT = 16 * 1024;

/** `{ code, url }` once gh has printed both, else null. */
function parseGhDeviceCode(stderr) {
  const code = DEVICE_CODE_RE.exec(stderr)?.[1];
  const url = DEVICE_URL_RE.exec(stderr)?.[1];
  return code && url ? { code, url } : null;
}

// An env token takes precedence over the keyring and gh's auth commands refuse to touch it, so the flow runs
// against the keyring alone, with no browser launch and no prompt.
export const ghDeviceFlowEnv = () => {
  const env = { ...withoutServerSecretsEnv(), GH_BROWSER: 'true', BROWSER: 'true', GH_PROMPT_DISABLED: '1' };
  for (const key of TOKEN_ENV_KEYS) delete env[key];
  return env;
};

const lastLine = (text) => text.trim().split('\n').filter(Boolean).pop() || '';

// One gh auth flow per host across EVERY registry (sign-in, scope refresh): two flows writing the same
// credential store would leave the active login to whichever finished last, and a sign-in could change the
// login a refresh already verified. Held from reservation (before any account check) until the job settles.
const hostOwners = new Map();

const hostBusyError = (host, owner) => new ServerError(
  `Another GitHub sign-in, token refresh or account switch on ${host} is in progress. Finish or cancel it first.`,
  { status: 409, code: 'GH_AUTH_FLOW_IN_PROGRESS', context: { host, flow: owner.flowLabel } },
);

/**
 * Run `work()` holding `host`'s credential-store reservation, for a short gh command that writes it (an
 * account switch). Taken before the first await and released once `work` settles; refuses with 409 while
 * any device flow or other holder has the host. Other hosts stay independent.
 */
export async function withGhHostReservation(host, label, work) {
  const owner = hostOwners.get(host);
  if (owner && !owner.settled) throw hostBusyError(host, owner);
  const holder = { flowLabel: label, settled: false };
  hostOwners.set(host, holder);
  try {
    return await work();
  } finally {
    holder.settled = true;
    if (hostOwners.get(host) === holder) hostOwners.delete(host);
  }
}

/**
 * A per-host registry of device-flow jobs.
 *
 * @param {object} options
 * @param {string} options.label - log label, e.g. 'Forge scope refresh'
 * @param {(job: object) => string[]} options.ghArgs - the gh argv for a job
 * @param {(job: object) => object} options.completeFrame - the `complete` frame's extra fields
 * @param {string} options.expiredMessage - the error once the code expired
 */
export function createGhDeviceFlowJobs({ label, ghArgs, completeFrame, expiredMessage, timeoutMs = GH_DEVICE_FLOW_TIMEOUT_MS }) {
  const jobs = new Map();
  const jobIdByHost = new Map();

  const finish = (job, frame) => {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timer);
    clearTimeout(job.killTimer);
    if (jobIdByHost.get(job.host) === job.id) jobIdByHost.delete(job.host);
    if (hostOwners.get(job.host) === job) hostOwners.delete(job.host);
    broadcastSse(job, frame);
    closeJobAfterDelay(jobs, job.id, undefined, job);
  };

  const stop = (job) => {
    const child = job.child;
    job.killTimer = killWithEscalation(child, { label, stillRunning: () => !job.settled && job.child === child });
  };

  function spawnJob(job) {
    const args = ghArgs(job);
    const child = spawn('gh', args, { shell: false, env: ghDeviceFlowEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    // Terminal listeners go on in this same tick: a failed spawn reports on the
    // next tick, and an unlistened `error` would take the server down.
    job.child = child;
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_LIMIT);
      if (job.deviceCode) return;
      const device = parseGhDeviceCode(stderr);
      if (!device) return;
      job.deviceCode = device;
      console.log(`🔑 ${label} for ${job.host} is waiting for browser approval`);
      broadcastSse(job, { type: 'device-code', host: job.host, ...completeFrame(job), ...device });
    });
    child.stdout.on('data', () => {});
    child.on('error', (err) => {
      console.error(`❌ gh device flow (${label}) could not start gh: ${err.message}`);
      finish(job, { type: 'error', error: `Could not run gh: ${err.message}` });
    });
    child.on('close', (code) => {
      if (job.timedOut) return finish(job, { type: 'error', error: expiredMessage });
      if (job.canceled) return finish(job, { type: 'canceled' });
      if (code === 0) {
        console.log(`✅ ${label} for ${job.host} finished`);
        return finish(job, { type: 'complete', host: job.host, ...completeFrame(job) });
      }
      // The user declining in the browser or a restricted OAuth app is an expected
      // outcome, not a defect: stdout, not stderr.
      console.log(`🚫 ${label} for ${job.host} ended with code ${code}`);
      finish(job, { type: 'error', error: lastLine(stderr) || `gh ${args.slice(0, 2).join(' ')} exited with code ${code}` });
    });
    job.timer = setTimeout(() => {
      job.timedOut = true;
      try { stop(job); }
      catch (err) { console.error(`❌ gh device flow (${label}): failed to stop timed-out gh: ${err.message}`); }
    }, timeoutMs);
    job.timer.unref?.();
  }

  return {
    jobs,
    finish,
    spawn: spawnJob,
    /** The unsettled job for `host`, if any. */
    running: (host) => {
      const job = jobs.get(jobIdByHost.get(host));
      return job && !job.settled ? job : null;
    },
    /**
     * Reserve `host` before the first await so two requests cannot both start a flow. Throws 409 while another
     * kind of gh auth flow holds the host: it never adopts that flow's device code.
     */
    reserve(host, fields) {
      const owner = hostOwners.get(host);
      if (owner && !owner.settled) throw hostBusyError(host, owner);
      const job = { id: randomUUID(), host, clients: [], lastPayload: null, settled: false, canceled: false, child: null, timer: null, deviceCode: null, ...fields };
      job.flowLabel = label;
      jobs.set(job.id, job);
      jobIdByHost.set(host, job.id);
      hostOwners.set(host, job);
      return job;
    },
    attach: (job, res) => attachSseClient(jobs, job.id, res),
    cancel(job) {
      if (job.settled) return CANCEL_ALREADY_TERMINAL;
      job.canceled = true;
      try {
        if (job.child) stop(job);
        else finish(job, { type: 'canceled' });
      } catch (err) {
        console.error(`❌ gh device flow (${label}): failed to stop gh: ${err.message}`);
        finish(job, { type: 'canceled' });
      }
      return { ok: true, canceled: true };
    },
    stopAll() {
      for (const job of jobs.values()) {
        if (job.settled) continue;
        job.canceled = true;
        if (!job.child) {
          finish(job, { type: 'canceled' });
          continue;
        }
        try { stop(job); }
        catch (err) { console.error(`❌ gh device flow (${label}): failed to stop gh during shutdown: ${err.message}`); }
      }
    },
  };
}
