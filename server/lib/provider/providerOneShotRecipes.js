/** Fixed vendor argv and option stripping for restricted one-shot prompts. */
import { ANTIGRAVITY_PRINT_FLAGS } from '../aiToolkit/internal/antigravity.js';
import { GROK_NO_TOOL_ARGS, GROK_IMAGE_READ_ARGS } from '../grok.js';

// Approval/permission-bypass switches, in every vendor's spelling. A one-shot
// text call (Ask, AI app detection) hands the model caller-supplied text, so it
// must never carry one: with it, the CLI is an agent that runs shell commands
// with the PortOS user's privileges. Boolean flags; a `--flag=value` spelling is
// dropped too. Short aliases are vendor-specific (`-f` is not a bypass
// everywhere), so they live on the vendor rows as `bypassAliases`.
const APPROVAL_BYPASS_FLAGS = [
  '--dangerously-skip-permissions', // claude, agy
  '--allow-dangerously-skip-permissions', // claude
  '--dangerously-bypass-approvals-and-sandbox', // codex
  '--full-auto', // codex
  '--yolo', // codex, cursor, kimi
  '--auto', // kilo, kimi
  '--approve', // pi
  '--force', // cursor
  '--auto-review', // cursor
  '--always-approve', // grok
  '--yes-always', // aider
  '--allow-all-tools', // copilot
];
// Valued options whose VALUE is the bypass (`--permission-mode bypassPermissions`
// for claude and grok, codex's unsandboxed mode).
const APPROVAL_BYPASS_VALUES = new Map([
  ['--permission-mode', 'bypassPermissions'],
  ['--sandbox', 'danger-full-access'],
  ['-s', 'danger-full-access'],
]);

const flagMatches = (arg, flag) => arg === flag || arg.startsWith(`${flag}=`);

/**
 * Remove each option in `flags` together with its value(s): the joined
 * `--flag=value` spelling, or the separate tokens that follow it. `variadic`
 * options consume every following token up to the next flag (Claude's
 * `--tools <tools...>`); the others consume exactly one.
 */
function dropOptions(args, flags, { variadic = false } = {}) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const flag = typeof arg === 'string' && flags.find((f) => flagMatches(arg, f));
    if (!flag) {
      out.push(arg);
      continue;
    }
    if (arg !== flag) continue; // joined form carries its own value
    if (!variadic) {
      i += 1;
      continue;
    }
    while (i + 1 < args.length && !(typeof args[i + 1] === 'string' && args[i + 1].startsWith('-'))) i += 1;
  }
  return out;
}

/** Strip every approval-bypass switch. `removed` says whether one was present. */
export function stripApprovalBypassArgs(args, aliases = []) {
  const booleans = [...APPROVAL_BYPASS_FLAGS, ...aliases];
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string') { out.push(arg); continue; }
    if (booleans.some((f) => flagMatches(arg, f))) continue;
    const valued = [...APPROVAL_BYPASS_VALUES].find(([flag]) => flagMatches(arg, flag));
    if (valued) {
      const [flag, bypass] = valued;
      if (arg === `${flag}=${bypass}`) continue;
      if (arg === flag && args[i + 1] === bypass) { i += 1; continue; }
    }
    out.push(arg);
  }
  return { args: out, removed: out.length !== args.length };
}

// Claude Code: no built-in tools, no MCP servers (a project `.mcp.json` would
// otherwise start processes), and only the USER's settings — a project or local
// `.claude/settings*.json` in the working directory can declare hooks, which
// run shell commands without any tool call, and print mode skips the trust
// dialog that would otherwise gate them. `--restricted` is not used: it also
// drops user settings, where a Bedrock or gateway install keeps its env.
const CLAUDE_TOOL_FREE_ARGS = [
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--setting-sources', 'user',
];
// Keep structured Messages events in the child pipe and disable native transcript writes.
export function claudeMessagesOneShotArgs(args) {
  const booleans = ['--verbose', '--include-partial-messages', '--no-session-persistence'];
  return [
    ...dropOptions(args, ['--output-format']).filter((arg) => typeof arg !== 'string' || !booleans.some((flag) => flagMatches(arg, flag))),
    '--output-format', 'stream-json', ...booleans,
  ];
}

// Native schema constrains output; text mode returns the object itself rather
// than wrapping it in Claude's result envelope.
export function claudeStructuredTextArgs(args, schema) {
  // The CLI validator accepts this object shape but rejects a 2020-12 dialect declaration.
  const { $schema: _dialect, ...nativeSchema } = schema;
  return [
    ...dropOptions(args, ['--json-schema', '--output-format']),
    '--output-format', 'text', '--json-schema', JSON.stringify(nativeSchema),
  ];
}

export function claudeToolFreeArgs(args) {
  const cleared = dropOptions(
    dropOptions(args, ['--tools', '--allowedTools', '--allowed-tools', '--mcp-config'], { variadic: true }),
    ['--setting-sources'],
  ).filter((arg) => arg !== '--strict-mcp-config');
  return [...cleared, ...CLAUDE_TOOL_FREE_ARGS];
}

// Claude Code reading a staged image (#15576): the tool-free posture, but the
// Read tool stays inside the staged-image directory under restricted mode.
export function claudeImageReadArgs(args) {
  const confined = dropOptions(dropOptions(claudeToolFreeArgs(args), ['--add-dir'], { variadic: true }), ['--settings']);
  const at = confined.lastIndexOf('--tools');
  return [...confined.slice(0, at), '--restricted', '--tools', 'Read', ...confined.slice(at + 2)];
}

// Grok's read-only permission mode with every built-in tool removed — the same
// posture its no-tool public-review recipe enforces (#14476).
export function grokToolFreeArgs(args) {
  return [...dropOptions(args, ['--permission-mode', '--tools', '--disallowed-tools']), ...GROK_NO_TOOL_ARGS];
}

export function grokImageReadArgs(args) {
  return [...dropOptions(args, ['--permission-mode', '--tools', '--disallowed-tools']), ...GROK_IMAGE_READ_ARGS];
}

// Pi: `--no-builtin-tools` alone leaves extension tools enabled, so extensions
// and skills go too (the no-tool public-review recipe's rule).
const PI_TOOL_FREE_ARGS = ['--no-approve', '--no-tools', '--no-builtin-tools', '--no-extensions', '--no-skills'];
export function piToolFreeArgs(args) {
  return [...args.filter((arg) => !PI_TOOL_FREE_ARGS.includes(arg)), ...PI_TOOL_FREE_ARGS];
}

// ─── codex ──────────────────────────────────────────────────────────────────

// Codex has no tool-disable switch, so a one-shot is never `toolFree`. It can
// still be confined: OS-level read-only sandbox (no writes, no mutating
// commands), no session persisted, no user config re-routing the run. Callers
// that only need that bound (music-video code authoring over the user's own
// brief) accept it through `isReadOnlySandboxOneShotProvider`; the Ask/app-detect
// host-control guard keeps treating codex as non-tool-free.
const CODEX_READ_ONLY_ONE_SHOT_ARGS = ['--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config'];
export function codexReadOnlyOneShotArgs(args) {
  const cleared = dropOptions(args, ['--sandbox', '-s']).filter((arg) => !CODEX_READ_ONLY_ONE_SHOT_ARGS.includes(arg));
  // Options precede the stdin-prompt marker, which stays last.
  const tail = cleared.at(-1) === '-' ? ['-'] : [];
  return [...cleared.slice(0, cleared.length - tail.length), ...CODEX_READ_ONLY_ONE_SHOT_ARGS, ...tail];
}

// ─── antigravity ────────────────────────────────────────────────────────────

// Antigravity (`agy`) reading staged media files: default request-review mode
// (`agentMode: ""`) with non-workspace reads off, slash commands disabled, and
// every mutating, shell, MCP and network action explicitly denied. Because
// Antigravity evaluates Deny > Ask > Allow, these session-only `--settings`
// rules override any user-saved allow rules in ~/.gemini/antigravity-cli/settings.json
// while keeping workspace-scoped `read_file` enabled for the staged temp dir.
export const ANTIGRAVITY_IMAGE_READ_SETTINGS = JSON.stringify({
  toolPermission: 'request-review',
  agentMode: '',
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  permissions: {
    deny: [
      'command(*)',
      'unsandboxed(*)',
      'write_file(*)',
      'mcp(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
    ],
  },
});

const ANTIGRAVITY_IMAGE_READ_DROPPED_VALUED = [
  '--settings', '--mode', '--add-dir', '--agent', '--conversation', '-r', '--resume', '--project', '--hub-port', '-i', '--prompt-interactive', '--input-format', '--output-format',
];
const ANTIGRAVITY_IMAGE_READ_DROPPED_BOOLS = [
  '--sandbox', '--disable-slash-commands', '-c', '--continue', '--remote-agent', '--new-project', '--remote-control', '--hub',
];
// Go's `flag` package accepts `-flag` identically to `--flag`, so every double-dash
// spelling must also drop its single-dash equivalent (and `=value` form).
const withSingleDashFlags = (flags) => flags.flatMap((flag) => (flag.startsWith('--') ? [flag, flag.slice(1)] : [flag]));
const ANTIGRAVITY_IMAGE_READ_VALUED_FLAGS = withSingleDashFlags(ANTIGRAVITY_IMAGE_READ_DROPPED_VALUED);
const ANTIGRAVITY_IMAGE_READ_BOOL_FLAGS = withSingleDashFlags(ANTIGRAVITY_IMAGE_READ_DROPPED_BOOLS);
const ANTIGRAVITY_IMAGE_READ_PRINT_FLAGS = withSingleDashFlags(ANTIGRAVITY_PRINT_FLAGS);

export function antigravityImageReadArgs(args) {
  const filtered = dropOptions(args, ANTIGRAVITY_IMAGE_READ_VALUED_FLAGS)
    .filter((arg) => typeof arg !== 'string' || !ANTIGRAVITY_IMAGE_READ_BOOL_FLAGS.some((flag) => flagMatches(arg, flag)));
  let printFlag = null;
  const cleared = [];
  for (const arg of filtered) {
    if (typeof arg === 'string' && ANTIGRAVITY_IMAGE_READ_PRINT_FLAGS.some((flag) => flagMatches(arg, flag))) {
      printFlag = '--print';
      continue;
    }
    cleared.push(arg);
  }
  return [
    ...cleared,
    '--disable-slash-commands',
    '--settings', ANTIGRAVITY_IMAGE_READ_SETTINGS,
    ...(printFlag ? [printFlag] : []),
  ];
}

// Hosts a web-only run must not read: loopback, private, link-local and tailnet
// addresses, plus names that only resolve inside a network. Claude Code already
// refuses `localhost` and every host without a dot (IPv6 literals included).
// A `*` between two dots matches one label, so address ranges that do not end
// on an octet are listed octet by octet. Claude Code matches the hostname only,
// so these are the second layer: the egress guard checks the resolved address.
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const WEB_ONLY_DENIED_HOSTS = Object.freeze([
  'localhost', '*.localhost', '*.local', '*.internal', '*.lan', '*.home.arpa', '*.ts.net',
  '0.*.*.*', '10.*.*.*', '127.*.*.*', '169.254.*.*', '192.168.*.*',
  ...range(16, 31).map((octet) => `172.${octet}.*.*`),
  ...range(64, 127).map((octet) => `100.${octet}.*.*`),
]);

const DENY_FLAG = '--disallowedTools';
const denyHost = (host) => `WebFetch(domain:${host})`;

/**
 * Claude Code with web search and page reading and nothing else (#28167), for a
 * run that reads untrusted pages. A FIXED recipe: saved provider args are
 * dropped, because `--settings`, `--mcp-config`, `--plugin-dir`, `--agents` or
 * `--add-dir` would put back what these switches remove.
 *
 * Evidence, from `claude --help` (2.1.358) and code.claude.com/docs
 * (cli-reference, permissions, tools-reference, sub-agents):
 *   - `--restricted` ignores user, project and local settings files and refuses
 *     bypassPermissions. It needs 2.1.248; an older CLI exits on the unknown
 *     flag, so the run fails instead of starting with tools.
 *   - `--safe-mode` starts without instruction files, skills, plugins, hooks,
 *     MCP servers, and custom commands and agents.
 *   - `--tools` is the allowlist of built-in tools. MCP tools are outside it,
 *     so `mcp__*` is also denied (a built-in server survives the empty,
 *     strict MCP config).
 *   - `dontAsk` refuses every call that `--allowedTools` does not name.
 *   - `Agent(web-fetch)` is the documented off switch for the subagent that
 *     otherwise replaces WebFetch on a claude.ai sign-in.
 *   - `WebFetch(domain:…)` deny rules win over the WebFetch allow.
 *
 * Evidence for the egress guard (`egress/webOnlyEgress.js`, #28183), from this
 * recipe on 2.1.358 with a logging proxy on loopback:
 *   - WebFetch reads pages from this machine and honors the proxy variables. An
 *     http:// page arrived as CONNECT on port 443, by name.
 *   - Model, sign-in and WebSearch traffic is CONNECT to api.anthropic.com. The
 *     search itself runs on the vendor's servers.
 *   - Credentials in the proxy URL are sent on every connection.
 *   - The first one set is used: https_proxy, HTTPS_PROXY, http_proxy, HTTP_PROXY.
 */
export function claudeWebOnlyArgs() {
  return [
    '--restricted', '--safe-mode',
    '--permission-mode', 'dontAsk',
    '--tools', 'WebSearch,WebFetch',
    '--allowedTools', 'WebSearch', 'WebFetch',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--no-chrome', '--disable-slash-commands', '--no-session-persistence',
    DENY_FLAG, 'Agent', 'Agent(web-fetch)', 'mcp__*',
    ...WEB_ONLY_DENIED_HOSTS.map(denyHost),
  ];
}

/** `args` of a web-only run that also deny reading `hosts`. Throws when `args` has no deny list to extend. */
export function denyWebOnlyHosts(args, hosts) {
  const at = args.indexOf(DENY_FLAG) + 1;
  if (!at) throw new Error('Not a web-only argument list');
  return args.toSpliced(at, 0, ...hosts.map(denyHost));
}
