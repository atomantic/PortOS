/** Adds PortOS's PM2 privacy variables to the launchd plist or systemd unit `pm2 startup` writes, whose fixed templates carry only PATH and PM2_HOME. */
import { accessSync, chownSync, constants, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { PM2_PRIVACY_KEYS } from './pm2Resolve.js';

// The platform names `pm2 startup [platform]` accepts for each init system.
const PLATFORM_ALIASES = {
  launchd: ['launchd', 'darwin', 'macos'],
  systemd: ['systemd', 'ubuntu', 'centos', 'arch', 'oracle'],
};

const FORMATS = {
  launchd: {
    where: 'inside the <dict> under <key>EnvironmentVariables</key>',
    line: (keys) => keys.map((key) => `<key>${key}</key><string>true</string>`).join(''),
    has: (contents, key) => contents.includes(`<key>${key}</key>`),
    anchor: /<key>EnvironmentVariables<\/key>\s*<dict>/,
    indent: '      ',
  },
  systemd: {
    where: 'under [Service]',
    line: (keys) => `Environment=${keys.map((key) => `${key}=true`).join(' ')}`,
    has: (contents, key) => new RegExp(`^[ \\t]*Environment=.*\\b${key}=`, 'm').test(contents),
    anchor: /^\[Service\][ \t]*$/m,
    indent: '',
    // systemd keeps its cached unit until told to read it again.
    reload: 'sudo systemctl daemon-reload',
  },
};

/**
 * The boot service `pm2 startup <args>` writes, named by pm2's own rules.
 * @returns {{system: 'launchd'|'systemd', user: string, file: string}|null}
 */
export function bootService(args, { env = process.env, platform = process.platform, unitDir = '/etc/systemd/system' } = {}) {
  const { values, positionals } = parseArgs({
    args,
    strict: false,
    allowPositionals: true,
    options: { user: { type: 'string', short: 'u' }, hp: { type: 'string' }, 'service-name': { type: 'string' } },
  });
  const requested = positionals[0] ?? { darwin: 'launchd', linux: 'systemd' }[platform];
  const system = Object.keys(PLATFORM_ALIASES).find((name) => PLATFORM_ALIASES[name].includes(requested));
  const user = values.user || env.USER || env.LOGNAME;
  if (!system || !user) return null;
  const name = values['service-name'];
  if (system === 'systemd') return { system, user, file: join(unitDir, `${name || `pm2-${user}`}.service`) };
  // Under sudo, HOME may be root's: the target user's `--hp` wins when its agent exists.
  const agents = [values.hp, env.HOME].filter(Boolean)
    .map((home) => join(home, 'Library', 'LaunchAgents', `${name || `pm2.${user}`}.plist`));
  const file = agents.find((agent) => existsSync(agent)) ?? agents[0];
  return file ? { system, user, file } : null;
}

// Replace through a sibling temp file so an interrupted write never truncates the boot service.
function replaceFile(file, contents) {
  const target = realpathSync(file);
  const { mode, uid, gid } = statSync(target);
  const temporary = `${target}.portos-tmp`;
  try {
    writeFileSync(temporary, contents, { mode });
    // Windows has no ownership to keep; elsewhere a non-owner cannot restore it.
    try { chownSync(temporary, uid, gid); } catch { /* keeps the writer's ownership */ }
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function inspectBootService(args, options) {
  const service = bootService(args, options);
  if (!service) return { state: 'unsupported' };
  const { file, system } = service;
  const format = FORMATS[system];
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', service };
    return {
      state: 'unknown',
      service,
      instructions: [
        `Inspect ${file} with an account that can read and edit it. Add only the missing settings ${format.where}.`,
        ...PM2_PRIVACY_KEYS.map((key) => format.line([key])),
        ...(format.reload ? [`Then run ${format.reload}`] : []),
      ].join('\n'),
    };
  }
  const missing = PM2_PRIVACY_KEYS.filter((key) => !format.has(contents, key));
  if (!missing.length) return { state: 'current', service };
  let writable = false;
  try {
    accessSync(file, constants.W_OK);
    accessSync(dirname(realpathSync(file)), constants.W_OK);
    writable = true;
  } catch { /* protected: show the edit */ }
  const instructions = [
    `Add this line to ${file} ${format.where}:`,
    format.line(missing),
    ...(format.reload ? [`Then run ${format.reload}`] : []),
  ].join('\n');
  return { state: 'attention', service, contents, missing, repairable: writable && format.anchor.test(contents), instructions };
}

/** Status for the default boot-service file, without exposing its contents. */
export function getBootPrivacyStatus(args, options) {
  const { state, service, repairable, instructions } = inspectBootService(args, options);
  return { state, system: service?.system, repairable, instructions };
}

/**
 * Insert missing settings into a writable service. Existing overrides win.
 * @returns {{ok: boolean, message: string}} ok once the file carries every setting
 */
export function ensureBootEnv(args, options) {
  const { state, service, contents, missing = PM2_PRIVACY_KEYS, repairable } = inspectBootService(args, options);
  if (!service) {
    return { ok: false, message: `⚠️ Set ${PM2_PRIVACY_KEYS.map((key) => `${key}=true`).join(' and ')} in the environment of your pm2 boot script (docs/SETUP.md "Start on boot").` };
  }
  const { system, user, file } = service;
  const format = FORMATS[system];
  if (state === 'current') return { ok: true, message: `✅ PM2 boot service ${file} already sets the privacy variables` };

  if (repairable) {
    const next = contents.replace(format.anchor, (anchor) => `${anchor}\n${format.indent}${format.line(missing)}`);
    try {
      replaceFile(file, next);
      const then = format.reload ? `; apply it with: ${format.reload}` : '';
      return { ok: true, message: `✅ Added ${missing.join(' and ')} to ${file}${then}` };
    } catch { /* protected directory: print the edit */ }
  }

  const when = state === 'missing' ? 'After running the sudo command above, add' : 'Add';
  return {
    ok: false,
    message: [
      `⚠️ PM2 boot service needs PortOS's privacy variables, or the daemon it starts calls version.pm2.io daily.`,
      `${when} this line to ${file} ${format.where}:`,
      `    ${format.line(missing)}`,
      ...(format.reload ? [`Then apply it with: ${format.reload}`] : []),
      `Or let PortOS add it: sudo env PATH=$PATH node scripts/pm2-cli.js boot-env ${system} -u ${user} --hp "$HOME"`,
    ].join('\n'),
  };
}
