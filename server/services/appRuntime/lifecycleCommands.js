// Runs owner-configured lifecycle commands without inheriting the PortOS service environment.
import { connect } from 'node:net';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { validateAppLifecycleCommand } from '../../lib/commandSecurity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { sleep } from '../../lib/fileUtils.js';

const HOST_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'HOMEDRIVE', 'HOMEPATH',
]);

const LOOPBACK_UNAVAILABLE_CODES = new Set(['EAFNOSUPPORT', 'EPROTONOSUPPORT', 'EADDRNOTAVAIL']);

function probeLoopback(host, port) {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const finish = (status) => { socket.destroy(); resolve(status); };
    socket.once('connect', () => finish('online'));
    socket.once('error', ({ code }) => finish(code === 'ECONNREFUSED' ? 'refused'
      : LOOPBACK_UNAVAILABLE_CODES.has(code) ? 'unavailable' : 'unknown'));
    socket.setTimeout(500, () => finish('unknown'));
  });
}

// Literal loopback addresses only: no DNS, HTTP, custom headers or remote access.
// Probe in parallel so the second family cannot extend the socket timeout.
export async function readAppLifecycleStatus(app) {
  const port = app.lifecycle?.statusPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'unknown';
  const states = await Promise.all([probeLoopback('127.0.0.1', port), probeLoopback('::1', port)]);
  if (states.includes('online')) return 'online';
  // A disabled address family cannot host the app, but an ambiguous socket
  // error (including a timeout) is not evidence that the app is stopped.
  return states.includes('refused') && !states.includes('unknown') ? 'stopped' : 'unknown';
}

export async function runAppLifecycleCommand(app, action, command = app.lifecycle?.[action]) {
  const checked = validateAppLifecycleCommand(command);
  if (!checked.valid) {
    throw new ServerError(`Invalid ${action} command: ${checked.error}`, { status: 422, code: 'INVALID_APP_LIFECYCLE_COMMAND' });
  }
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => HOST_ENV_KEYS.has(key.toUpperCase()) || key.startsWith('LC_')));
  const invocation = prepareCliSpawn(checked.baseCommand, checked.args, env);
  const result = await bufferedSpawn(invocation.command, invocation.args, {
    cwd: app.repoPath, env: withSpawnCwdEnv(env, app.repoPath), timeoutMs: ['update', 'build'].includes(action) ? 300_000 : 60_000, shell: false, processGroup: true,
  });
  if (!result.success) {
    // App script output may include private configuration. Leave it with the native supervisor.
    const detail = result.timedOut ? 'timed out' : result.signal || (result.code > 0 ? `exit code ${result.code}` : 'could not run');
    throw new ServerError(`App ${action} command failed (${detail})`, { status: 502, code: 'APP_LIFECYCLE_COMMAND_FAILED' });
  }
}

export async function operateAppLifecycle(app, action) {
  const expected = action === 'stop' ? 'stopped' : 'online';
  const before = await readAppLifecycleStatus(app);
  if (action !== 'restart' && before === expected) return { success: true, alreadyInState: true };
  if (before === 'unknown' || (action === 'restart' && before !== 'online')) {
    throw new ServerError('The app’s local port did not confirm the state needed for this action', { status: 409, code: 'APP_LIFECYCLE_STATUS_UNCERTAIN' });
  }
  await runAppLifecycleCommand(app, action);
  const until = Date.now() + 15_000;
  do {
    if (await readAppLifecycleStatus(app) === expected) return { success: true };
    await sleep(250);
  } while (Date.now() < until);
  throw new ServerError(`App ${action} finished, but the configured port did not report ${expected}`, { status: 502, code: 'APP_LIFECYCLE_STATUS_MISMATCH' });
}
