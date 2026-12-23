/**
 * Optional outbound reporting of the PortOS Metrics report to a Google Stitch
 * Loop workspace, so Stitch's improvement loops can measure PortOS use.
 *
 * Off unless BOTH the `stitch-loop` instance feature is on for this install
 * (default off) AND a workspace id is saved. While off, nothing is installed,
 * spawned or sent. The Stitch CLI is an optional npm runtime
 * (`server/runtimes/stitch`) provisioned on the first send.
 *
 * What leaves the machine is exactly the aggregate report from `./report.js`
 * (counts, scores, percentages and dates): the same object the Insights tab
 * shows. One rolling Stitch context is created once and then edited in place,
 * so the workspace holds the current snapshot rather than a growing pile.
 *
 * Auth, first match wins: a Stitch API key saved in PortOS (the `stitch`
 * credential, kept in the machine-local private key store and passed to the
 * CLI as STITCH_API_KEY), then STITCH_API_KEY in the PortOS environment or
 * install `.env`, then a `stitch login` session on this machine
 * (`~/.stitch/credentials.json`). Status reports only which one applies.
 *
 * Storage: file-primary — the `portosMetricsStitch` slice of machine-local
 * `data/settings.json` (workspace id, context id, last result; the saved key
 * lives in `data/private/api-keys.json`). Never federated: each install
 * reports, or not, on its own. Losing it only means the next send creates a
 * new context.
 */

import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/http/serverError.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { isPlainObject } from '../../lib/objects.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { getSettings, settingsEvents, updateSettingsWith } from '../settings.js';

export const STITCH_FEATURE_ID = 'stitch-loop';
export const STITCH_SETTINGS_KEY = 'portosMetricsStitch';
export const STITCH_DATA_SOURCE = 'portos-metrics';
export const STITCH_WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STITCH_CONTEXT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DESCRIPTION = 'Daily aggregate PortOS product metrics from one private install: POST (daily cognitive exercise) use, adherence and streaks, per-domain score trends, memory practice and skill retention, creative feedback coverage, and a 30-day daily series. Counts, scores, percentages and dates only; "unavailable" means a read failed, not zero activity; "disabled" means the feature is off.';
const CLI_TIMEOUT_MS = 60_000;
const SEND_INTERVAL_MS = 23 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const ERROR_MAX_CHARS = 300;

const flight = createSingleFlight();

/** Normalize the stored slice; anything malformed reads as unset rather than throwing. */
export function normalizeStitchSettings(raw) {
  const value = isPlainObject(raw) ? raw : {};
  const text = (field, pattern) => (typeof value[field] === 'string' && pattern.test(value[field]) ? value[field] : null);
  const at = (field) => (typeof value[field] === 'string' && Number.isFinite(Date.parse(value[field])) ? value[field] : null);
  return {
    workspaceId: text('workspaceId', STITCH_WORKSPACE_ID_PATTERN),
    contextId: text('contextId', STITCH_CONTEXT_ID_PATTERN),
    lastSentAt: at('lastSentAt'),
    lastAttemptAt: at('lastAttemptAt'),
    lastError: typeof value.lastError === 'string' && value.lastError ? value.lastError.slice(0, ERROR_MAX_CHARS) : null,
  };
}

async function readStitchSettings() {
  return normalizeStitchSettings((await getSettings())?.[STITCH_SETTINGS_KEY]);
}

// Fields outside the normalized shape (the saved API key, which the settings
// store moves to the private key store) must survive every write: dropping
// one would read as the owner clearing it.
const withSlice = (current, next) => ({
  ...current,
  [STITCH_SETTINGS_KEY]: { ...(isPlainObject(current?.[STITCH_SETTINGS_KEY]) ? current[STITCH_SETTINGS_KEY] : {}), ...next },
});

async function writeStitchSettings(patch, actor = 'system') {
  let next;
  await updateSettingsWith((current) => {
    next = normalizeStitchSettings({ ...normalizeStitchSettings(current?.[STITCH_SETTINGS_KEY]), ...patch });
    return withSlice(current, next);
  }, { actor });
  return next;
}

const savedApiKey = (settings) => {
  const value = settings?.[STITCH_SETTINGS_KEY]?.apiKey;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
};

/** Where a `stitch login` session lives for the user PortOS runs as. */
export const stitchLoginPath = (env = process.env) => join(env.HOME || homedir(), '.stitch', 'credentials.json');

export async function hasStitchLogin(env = process.env) {
  return access(stitchLoginPath(env)).then(() => true, () => false);
}

/**
 * Which credential the CLI will use, and the key to hand it. `source` is one
 * of settings | env | env-file | cli | none (the Credentials page's labels).
 */
export async function resolveStitchAuth({ settings, env = process.env, envFile } = {}) {
  const fromSettings = savedApiKey(settings ?? await getSettings());
  if (fromSettings) return { source: 'settings', apiKey: fromSettings };
  if (env.STITCH_API_KEY?.trim()) return { source: 'env', apiKey: env.STITCH_API_KEY.trim() };
  const file = envFile ?? await (await import('../credentialInventory.js')).loadInstallEnvFile();
  const fromFile = file.get?.('STITCH_API_KEY')?.trim();
  if (fromFile) return { source: 'env-file', apiKey: fromFile };
  return { source: (await hasStitchLogin(env)) ? 'cli' : 'none', apiKey: null };
}

export async function getStitchReportingStatus() {
  const settings = await getSettings();
  const [enabled, auth] = await Promise.all([isInstanceFeatureEnabled(STITCH_FEATURE_ID), resolveStitchAuth({ settings })]);
  return { enabled, ...normalizeStitchSettings(settings?.[STITCH_SETTINGS_KEY]), auth: { source: auth.source } };
}

/** Save (or clear, with null) the workspace. A new workspace starts a new context. */
export async function saveStitchWorkspace(workspaceId) {
  const current = await readStitchSettings();
  const changed = current.workspaceId !== workspaceId;
  await writeStitchSettings(changed
    ? { workspaceId, contextId: null, lastSentAt: null, lastAttemptAt: null, lastError: null }
    : { workspaceId }, 'user');
  return getStitchReportingStatus();
}

/** The exact context payload PortOS sends: the aggregate report and nothing else. */
export function buildStitchContextPayload(report) {
  return { dataSource: STITCH_DATA_SOURCE, description: DESCRIPTION, data: report };
}

/**
 * Child environment for the CLI: only what it needs to find its stored login
 * or API key and the workspace. PortOS's own tokens and secrets stay out.
 */
export function stitchCliEnv(workspaceId, env = process.env, apiKey = null) {
  const passthrough = ['SystemRoot', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP'];
  return {
    HOME: env.HOME || homedir(),
    PATH: [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter),
    ...Object.fromEntries(passthrough.filter((key) => env[key]).map((key) => [key, env[key]])),
    ...(apiKey ? { STITCH_API_KEY: apiKey } : {}),
    STITCH_WORKSPACE: workspaceId,
    // Never open a browser from a background send; signing in is the owner's action.
    STITCH_NO_BROWSER: '1',
  };
}

/** Pull a context id out of CLI JSON output: `{ id }`, `{ name: 'workspaces/w/contexts/<id>' }`, or wrapped in `item`. */
export function parseStitchContextId(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch {
    return null;
  }
  const item = isPlainObject(parsed?.item) ? parsed.item : parsed;
  if (!isPlainObject(item)) return null;
  const candidate = typeof item.id === 'string' ? item.id
    : typeof item.name === 'string' ? item.name.split('/contexts/')[1] : null;
  return candidate && STITCH_CONTEXT_ID_PATTERN.test(candidate) ? candidate : null;
}

const cliFailure = (result) => {
  const text = scrubHomePath(`${result.stderr || ''} ${result.stdout || ''}`).replace(/\s+/g, ' ').trim();
  if (result.timedOut) return 'The Stitch CLI timed out.';
  if (/NEEDS_LOOP_AUTH|NEEDS_STITCH_AUTH|not signed in|unauthenticated|401/i.test(text)) {
    return 'Stitch did not accept the sign-in. Save a Stitch API key on the Stitch Loop reporting card, then retry.';
  }
  return (text || `The Stitch CLI exited with code ${result.code ?? 'unknown'}.`).slice(0, ERROR_MAX_CHARS);
};

async function runStitch(cliPath, args, workspaceId, apiKey, spawn) {
  return spawn(process.execPath, [cliPath, ...args, '--format', 'json'], {
    env: stitchCliEnv(workspaceId, process.env, apiKey), timeoutMs: CLI_TIMEOUT_MS, shell: false,
  });
}

const readMetricsReport = () => import('./report.js').then(({ getPortosMetricsReport }) => getPortosMetricsReport());

async function loadStitchCli() {
  const { loadOptionalNpmRuntime } = await import('../optionalRuntimes/npmRuntime.js');
  return (await loadOptionalNpmRuntime('stitch')).stitchCliPath;
}

/**
 * Send the current report. `dryRun` validates through the CLI without writing.
 * Refuses (409) while the feature is off or no workspace is saved, so an
 * unconfigured install never installs or spawns anything.
 */
export async function sendStitchReport({ dryRun = false, reason = 'manual', deps = {} } = {}) {
  const { spawn = bufferedSpawn, loadCli = loadStitchCli, readReport = readMetricsReport, resolveAuth = resolveStitchAuth } = deps;
  return flight.run(dryRun ? 'dry-run' : 'send', async () => {
    const status = await getStitchReportingStatus();
    assertSendable(status);
    // The configuration that authorized this send. Preparing the report and the
    // first CLI download can take a while; if the owner turns reporting off or
    // changes the workspace meanwhile, nothing more is spawned and no late
    // result is written over the new configuration.
    const authorized = { workspaceId: status.workspaceId, contextId: status.contextId };
    const payload = JSON.stringify(buildStitchContextPayload(await readReport()));
    const cliPath = await loadCli();
    const attemptAt = new Date().toISOString();
    const run = async (args) => {
      await assertStillAuthorized(authorized);
      const { apiKey } = await resolveAuth();
      return runStitch(cliPath, [...args, '--json', payload, ...(dryRun ? ['--dry-run'] : [])], authorized.workspaceId, apiKey, spawn);
    };
    let result;
    let contextId = authorized.contextId;
    if (contextId) {
      result = await run(['edit', 'context', contextId]);
      // The rolling context was deleted in Stitch: start a new one.
      if (!result.success && /NOT_FOUND|not found|404/i.test(`${result.stderr} ${result.stdout}`)) {
        contextId = null;
        result = await run(['create', 'context']);
      }
    } else {
      result = await run(['create', 'context']);
    }
    if (dryRun) {
      if (!result.success) throw new ServerError(cliFailure(result), { status: 502, code: 'STITCH_SEND_FAILED' });
      return { ...status, dryRun: true };
    }
    if (!result.success) {
      const lastError = cliFailure(result);
      console.log(`⚠️ Stitch Loop report not sent (${reason}): ${lastError}`);
      await writeSendResult(authorized, { lastAttemptAt: attemptAt, lastError });
      throw new ServerError(lastError, { status: 502, code: 'STITCH_SEND_FAILED' });
    }
    const nextContextId = contextId || parseStitchContextId(result.stdout);
    console.log(`📈 Stitch Loop report sent (${reason})${nextContextId ? '' : '; context id not reported, the next send creates a new one'}`);
    await writeSendResult(authorized, { contextId: nextContextId, lastSentAt: attemptAt, lastAttemptAt: attemptAt, lastError: null });
    return getStitchReportingStatus();
  });
}

function assertSendable(status) {
  if (!status.enabled) {
    throw new ServerError('Stitch Loop reporting is off for this install. Turn it on in Settings > Features first.', { status: 409, code: 'STITCH_REPORTING_DISABLED' });
  }
  if (!status.workspaceId) {
    throw new ServerError('Save a Stitch Loop workspace id first.', { status: 409, code: 'STITCH_WORKSPACE_MISSING' });
  }
}

const sameConfiguration = (settings, authorized) => settings.workspaceId === authorized.workspaceId
  && settings.contextId === authorized.contextId;

async function assertStillAuthorized(authorized) {
  const status = await getStitchReportingStatus();
  assertSendable(status);
  if (!sameConfiguration(status, authorized)) {
    throw new ServerError('The Stitch Loop workspace changed while this report was being prepared, so it was not sent.', { status: 409, code: 'STITCH_CONFIGURATION_CHANGED' });
  }
}

/** Record a send's outcome only if the configuration that authorized it is still the saved one. */
async function writeSendResult(authorized, patch) {
  let applied = false;
  await updateSettingsWith((current) => {
    const stored = normalizeStitchSettings(current?.[STITCH_SETTINGS_KEY]);
    if (!sameConfiguration(stored, authorized)) return current;
    applied = true;
    return withSlice(current, normalizeStitchSettings({ ...stored, ...patch }));
  }, { actor: 'system' });
  if (!applied) console.log('📈 Stitch Loop result not recorded: the workspace changed during the send');
  return applied;
}

/** Whether the daily send is due. A failed attempt waits a full check interval before retrying. */
export function isStitchReportDue(settings, now = Date.now()) {
  if (!settings.workspaceId) return false;
  const lastSent = settings.lastSentAt ? Date.parse(settings.lastSentAt) : null;
  const lastAttempt = settings.lastAttemptAt ? Date.parse(settings.lastAttemptAt) : null;
  if (lastAttempt && now - lastAttempt < CHECK_INTERVAL_MS) return false;
  return lastSent === null || now - lastSent >= SEND_INTERVAL_MS;
}

let timer = null;

async function tick() {
  const status = await getStitchReportingStatus();
  if (!status.enabled) {
    stopStitchReportingSchedule();
    return;
  }
  if (isStitchReportDue(status)) await sendStitchReport({ reason: 'daily' });
}

const runTick = () => {
  tick().catch((error) => console.log(`⚠️ Stitch Loop daily report skipped: ${error?.message || error}`));
};

export function stopStitchReportingSchedule() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Start or stop the daily schedule to match the feature flag. Off means no timer at all. */
export async function reconcileStitchReportingSchedule() {
  const enabled = await isInstanceFeatureEnabled(STITCH_FEATURE_ID);
  if (!enabled) {
    stopStitchReportingSchedule();
    return false;
  }
  if (!timer) {
    timer = setInterval(runTick, CHECK_INTERVAL_MS);
    timer.unref?.();
    runTick();
  }
  return true;
}

let subscribed = false;
/** Boot hook: reconcile now and whenever settings (including feature toggles) change. */
export function startStitchReportingSchedule() {
  if (!subscribed) {
    subscribed = true;
    settingsEvents.on('settings:updated', () => {
      reconcileStitchReportingSchedule().catch((error) => console.log(`⚠️ Stitch Loop schedule reconcile skipped: ${error?.message || error}`));
    });
  }
  return reconcileStitchReportingSchedule();
}
