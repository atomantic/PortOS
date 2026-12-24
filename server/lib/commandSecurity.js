/** The command allowlists and the output redaction for what PortOS runs on a user's behalf. */

import { redactLocalServerKeys } from './localServerKeyToken.js';

// Allowlist of safe commands
export const ALLOWED_COMMANDS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun',
  'node', 'deno',
  'git', 'gh',
  'pm2',
  'ls', 'cat', 'head', 'tail', 'grep', 'find', 'wc',
  'pwd', 'which', 'echo',
  'curl', 'wget',
  'docker', 'docker-compose',
  'make', 'cargo', 'go', 'python', 'python3', 'pip', 'pip3',
  'brew'
]);

// Pre-sorted list for API responses
export const ALLOWED_COMMANDS_SORTED = Array.from(ALLOWED_COMMANDS).sort();

// Allowlist of safe editor identifiers for POST /api/apps/:id/open-editor and appSchema.
// Security: Only known editor binaries are permitted, with no user-supplied flags or arguments.
export const ALLOWED_EDITORS = new Set([
  'code',      // VS Code
  'cursor',    // Cursor
  'zed',       // Zed
  'subl',      // Sublime Text
  'atom',      // Atom
  'vim',       // Vim
  'nvim',      // Neovim
  'nano',      // Nano
  'emacs',     // Emacs
  'idea',      // IntelliJ IDEA
  'pycharm',   // PyCharm
  'webstorm',  // WebStorm
  'phpstorm',  // PhpStorm
  'rubymine',  // RubyMine
  'goland',    // GoLand
  'clion',     // CLion
  'rider',     // Rider
  'studio',    // Android Studio
  'xed'        // Xcode
]);

export const ALLOWED_EDITORS_SORTED = Array.from(ALLOWED_EDITORS).sort();

/**
 * Validate an app's `editorCommand` value. Accepts blank (clears/defaults to `code`),
 * a bare allowlisted editor name (`code`, `cursor`, `xed`), or the legacy `<editor> .`
 * form. Rejects all extra flags, arguments, control characters, and unknown binaries.
 *
 * @param {unknown} value
 * @returns {{ valid: true, editor: string|null } | { valid: false, code: 'INVALID_EDITOR'|'INVALID_EDITOR_ARGS', error: string }}
 */
export function validateEditorCommand(value) {
  if (typeof value !== 'string') {
    return { valid: false, code: 'INVALID_EDITOR', error: 'Editor command must be a string' };
  }
  if (/[\u0000\r\n]/.test(value)) {
    return { valid: false, code: 'INVALID_EDITOR_ARGS', error: 'Editor command must not contain control characters or line breaks' };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: true, editor: null };
  }
  const [cmd, ...args] = trimmed.split(/[ \t]+/);
  if (!ALLOWED_EDITORS.has(cmd)) {
    return { valid: false, code: 'INVALID_EDITOR', error: `Editor '${cmd}' is not in the allowed editors list` };
  }
  if (args.length > 0 && !(args.length === 1 && args[0] === '.')) {
    return {
      valid: false,
      code: 'INVALID_EDITOR_ARGS',
      error: 'Editor command may only be an allowlisted editor name (optionally followed by ".") with no extra arguments'
    };
  }
  return { valid: true, editor: cmd };
}

// Shell metacharacters that could be used for command injection
// Security: Reject any command containing these to prevent injection via pipes, chaining, etc.
export const DANGEROUS_SHELL_CHARS = /[;|&`$(){}[\]<>\\!#*?~]/;

/**
 * Parse command string into args, respecting quoted strings.
 * e.g. 'git commit -m "msg with spaces"' → ['git', 'commit', '-m', 'msg with spaces']
 */
export function parseCommandArgs(str) {
  const args = [];
  let current = '';
  let inQuote = null;
  let hasQuote = false;
  for (const ch of str) {
    if (inQuote) {
      if (ch === inQuote) { inQuote = null; continue; }
      current += ch;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
      hasQuote = true;
    } else if (/\s/.test(ch)) {
      if (current || hasQuote) { args.push(current); current = ''; hasQuote = false; }
    } else {
      current += ch;
    }
  }
  if (inQuote) return str.split(/\s+/); // fallback on unmatched quotes
  if (current || hasQuote) args.push(current);
  return args;
}

// PM2 runs ONE shared daemon for every app on the machine. These subcommands
// take the whole daemon (and therefore every other app, including PortOS itself)
// down or rewrite system boot config — never legitimate for a single app's
// scoped management. Blocked regardless of who issues them. This list is mirrored
// in the agent PATH-shim (server/lib/agentGuard/bin/pm2) — keep them in sync.
export const PM2_BLOCKED_SUBCOMMANDS = new Set(['kill', 'startup', 'unstartup']);

// Daemon-wide verbs that are fine against a single named process but catastrophic
// with the `all` target (`pm2 stop all`, `pm2 delete all`, `pm2 restart all` —
// the unscoped form the user's AGENTS.md explicitly forbids). Blocked only when
// the target is `all`.
export const PM2_ALL_TARGET_VERBS = new Set([
  'stop', 'delete', 'del', 'restart', 'reload', 'gracefulreload', 'scale',
]);

// Mirror the argument grammar of PM2's Commander CLI before applying policy.
// Required values consume even a flag-shaped token; optional values do not.
const PM2_REQUIRED_OPTIONS = new Set([
  '--ext', '--name', '--interpreter', '--interpreter-args', '--node-args',
  '--output', '--error', '--log-type', '--log-date-format', '--env', '--instances',
  '--parallel', '--pid', '--kill-timeout', '--listen-timeout', '--max-memory-restart',
  '--restart-delay', '--exp-backoff-restart-delay', '--user', '--uid', '--gid',
  '--namespace', '--cwd', '--hp', '--service-name', '--cron', '--cron-restart',
  '--only', '--ignore-watch', '--watch-delay', '--stop-exit-codes', '--sort',
  '-n', '-o', '-e', '-i', '-p', '-k', '-u', '-c',
]);
const PM2_OPTIONAL_OPTIONS = new Set(['--log', '-l', '--filter-env', '--max-restarts', '--watch']);
const PM2_BOOLEAN_OPTIONS = new Set([
  '-v', '--version', '-s', '--silent', '-m', '--mini-list', '--time', '--disable-logs',
  '-a', '--update-env', '-f', '--force', '--shutdown-with-message', '-x', '--execute-command',
  '--wait-ip', '-w', '--write', '--no-daemon', '--source-map-support',
  '--disable-source-map-support', '--wait-ready', '--merge-logs', '--no-color',
  '--no-vizion', '--no-autostart', '--no-autorestart', '--no-treekill', '--no-pmx',
  '--no-automation', '--trace', '--disable-trace', '--attach', '--v8',
  '--event-loop-inspector', '--deep-monitoring', '-h', '--help',
]);

function pm2Positionals(args) {
  const normalized = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { normalized.push(...args.slice(i)); break; }
    if (PM2_REQUIRED_OPTIONS.has(args[i - 1])) normalized.push(arg);
    else if (/^-[^-]/.test(arg)) normalized.push(...arg.slice(1).split('').map(c => `-${c}`));
    else if (arg.startsWith('--') && arg.includes('=')) {
      const split = arg.indexOf('=');
      normalized.push(arg.slice(0, split), arg.slice(split + 1));
    } else normalized.push(arg);
  }
  const positionals = [];
  for (let i = 0; i < normalized.length; i++) {
    const arg = normalized[i];
    if (arg === '--') return [...positionals, ...normalized.slice(i + 1)];
    if (PM2_REQUIRED_OPTIONS.has(arg)) i++;
    else if (PM2_BOOLEAN_OPTIONS.has(arg)) continue;
    else if (PM2_OPTIONAL_OPTIONS.has(arg)) {
      const next = normalized[i + 1];
      if (next != null && (!next.startsWith('-') || next === '-')) i++;
    } else if (arg.length > 1 && arg.startsWith('-')) {
      // Commander retains unknown options separately, consuming a plain value.
      if (normalized[i + 1] != null && !normalized[i + 1].startsWith('-')) i++;
    } else positionals.push(arg);
  }
  return positionals;
}

/**
 * Reject pm2 invocations that would disrupt the shared PM2 daemon or other apps.
 * `args` is everything after the `pm2` base command.
 * Returns { valid, error? }.
 */
export function validatePm2Command(args) {
  const positionals = pm2Positionals(args);
  const sub = (positionals[0] || '').toLowerCase();
  if (PM2_BLOCKED_SUBCOMMANDS.has(sub)) {
    return { valid: false, error: `'pm2 ${sub}' is blocked — it would take down the shared PM2 daemon or every app on this machine (including PortOS). Use a scoped command like 'pm2 restart <process-name>'.` };
  }
  if (PM2_ALL_TARGET_VERBS.has(sub) && positionals.slice(1).some(a => a.toLowerCase() === 'all')) {
    return { valid: false, error: `'pm2 ${sub} all' is blocked — it affects every app on this shared server. Target a specific process by name instead.` };
  }
  return { valid: true };
}

/**
 * Shared shape/metacharacter/allowlist gate for the command runner and the
 * app supervisors; only the allowlist differs.
 * Returns { valid, error?, baseCommand?, args? }
 */
function validateAgainst(command, allowlist, allowlistSorted) {
  if (!command || typeof command !== 'string') {
    return { valid: false, error: 'Command is required' };
  }
  const trimmed = command.trim();
  if (!trimmed) return { valid: false, error: 'Command cannot be empty' };
  if (DANGEROUS_SHELL_CHARS.test(trimmed)) {
    return { valid: false, error: 'Command contains disallowed shell characters' };
  }
  const parts = parseCommandArgs(trimmed);
  const baseCommand = parts[0];
  if (!allowlist.has(baseCommand)) {
    return { valid: false, error: `Command '${baseCommand}' is not in the allowlist. Allowed: ${allowlistSorted.join(', ')}` };
  }
  return { valid: true, baseCommand, args: parts.slice(1) };
}

/**
 * Validate a command against the operator-driven allowlist (the manual command
 * runner, POST /api/commands/execute — a human triggers and watches each run).
 * Returns { valid, error?, baseCommand?, args? }
 */
export function validateCommand(command) {
  const check = validateAgainst(command, ALLOWED_COMMANDS, ALLOWED_COMMANDS_SORTED);
  if (!check.valid) return check;
  if (check.baseCommand === 'pm2') {
    const pm2Check = validatePm2Command(check.args);
    if (!pm2Check.valid) return pm2Check;
  }
  return check;
}

// The managed-app lifecycle is independent of the generic command runner.
const APP_SUPERVISORS = new Set(['launchctl', 'systemctl']);
export function validateAppLifecycleCommand(command) {
  if (typeof command !== 'string' || /[\u0000\r\n]/.test(command)) {
    return { valid: false, error: 'Enter one command with its arguments' };
  }
  if (!APP_SUPERVISORS.has(parseCommandArgs(command.trim())[0])) return validateCommand(command);
  const check = validateAgainst(command, APP_SUPERVISORS, [...APP_SUPERVISORS]);
  if (!check.valid) return check;
  const [first, second, third, ...rest] = check.args;
  const scoped = check.baseCommand === 'systemctl'
    ? first === '--user' && ['start', 'stop', 'restart'].includes(second) && /^[\w][\w.-]*\.service$/.test(third ?? '') && rest.length === 0
    : first === 'kickstart'
      ? (second === '-k' && /^gui\/\d+\/[\w.-]+$/.test(third ?? '') && rest.length === 0)
        || (third === undefined && /^gui\/\d+\/[\w.-]+$/.test(second ?? ''))
      : ['start', 'stop'].includes(first) && /^[\w.][\w.-]*$/.test(second ?? '') && third === undefined;
  return scoped ? check : { valid: false, error: 'Target one named user service' };
}

// Sensitive key names: a segment of the key, separated by `_`, `.` or `-`, so
// `API_TOKEN` and `github.token` match while `author` does not.
const SENSITIVE_KEY_WORDS = 'KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|MACAROON|CERT|CREDENTIAL|AUTH';
// JSON key/value pairs, e.g. `"SECRET_KEY": "value"` in `pm2 jlist` env blocks.
const SENSITIVE_ENV_PATTERN = new RegExp(`("(?:[a-z0-9]+_)*(?:${SENSITIVE_KEY_WORDS})(?:_[a-z0-9]+)*":\\s*)"[^"]+(?:"|$)`, 'gi');
// Assignment lines, e.g. `API_TOKEN=value` from a dotenv read or
// `github.token=value` from `git config --list` (#12019). Anchored to the
// line (horizontal whitespace only) so a value is only ever the remainder of
// its own line.
const SENSITIVE_ASSIGNMENT_PATTERN = new RegExp(`^([ \\t]*(?:export[ \\t]+)?(?:[a-z0-9]+[_.-])*(?:${SENSITIVE_KEY_WORDS})(?:[_.-][a-z0-9]+)*[ \\t]*=)(.+)$`, 'gim');

/**
 * Redact sensitive values from command output before it is persisted,
 * broadcast, or returned. Covers JSON key/value pairs and `KEY=value`
 * assignment lines whose key names a secret. Shell-level leaks (env
 * expansion, command substitution) are not covered — the allowlist and the
 * metacharacter filter keep those out of the spawn in the first place.
 */
export function redactOutput(output) {
  if (!output) return output;
  return redactLocalServerKeys(output)
    .replace(SENSITIVE_ENV_PATTERN, '$1"[REDACTED]"')
    .replace(SENSITIVE_ASSIGNMENT_PATTERN, '$1[REDACTED]');
}
