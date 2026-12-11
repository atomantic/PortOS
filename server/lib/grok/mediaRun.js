/** Prepare isolated working directories for restricted or operator-authorized Grok renders. */
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bufferedSpawn, prepareCliSpawn } from '../bufferedSpawn.js';
import { ServerError } from '../errorHandler.js';
import { GROK_BUILTIN_TOOLS } from '../grok.js';
import { withSpawnCwdEnv } from '../spawnCwd.js';

const MEDIA_TOOLS = new Set(['GenerateImage', 'GenerateVideo', 'image_gen', 'image_edit', 'image_to_video', 'reference_to_video']);
const OPERATOR_TOOLS = ['run_terminal_command', 'read_file', 'write', 'search_replace'];
const IMAGE_OUTPUT = /^(?:[1-9][0-9]*|output|base|first-frame)\.(?:png|jpe?g|webp)$/i;
const VIDEO_OUTPUT = /^(?:[1-9][0-9]*|output)\.mp4$/i;
const DIR_KEYS = ['hooks', 'plugins', 'mcpServers', 'lspServers'];

const scopeError = (why) => new ServerError(
  `Could not start the restricted Grok media runner: ${why}. No unrestricted fallback was used.`,
  { status: 503, code: 'GROK_MEDIA_SCOPE_UNAVAILABLE' },
);

export function assertGrokMediaInspection(raw, cwd) {
  let inspected;
  try { inspected = JSON.parse(raw); } catch { throw scopeError('unrecognized Grok inspect output'); }
  if (inspected?.cwd !== cwd || inspected.projectRoot !== null || DIR_KEYS.some(key => !Array.isArray(inspected[key]))) {
    throw scopeError('Grok did not verify an isolated render workspace');
  }
  if (inspected.hooks.some(hook => hook?.compatibilityStatus !== 'disabled')
    || inspected.plugins.length || inspected.mcpServers.length || inspected.lspServers.length) {
    throw scopeError('the Grok profile loads hooks, plugins, MCP or language servers');
  }
}

function mediaEnv(grokHome) {
  // Do not inherit PortOS keys, bearer tokens, endpoint overrides or process/plugin flags.
  const names = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL',
    'SystemRoot', 'WINDIR', 'PATHEXT', 'USERPROFILE', 'ComSpec'];
  const env = Object.fromEntries(names.flatMap(name => process.env[name] ? [[name, process.env[name]]] : []));
  return {
    ...env,
    GROK_HOME: grokHome,
    GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CLAUDE_MCPS_ENABLED: '0',
    GROK_CLAUDE_AGENTS_ENABLED: '0', GROK_CLAUDE_RULES_ENABLED: '0', GROK_CLAUDE_SKILLS_ENABLED: '0',
    GROK_CURSOR_HOOKS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0',
    GROK_CURSOR_AGENTS_ENABLED: '0', GROK_CURSOR_RULES_ENABLED: '0', GROK_CURSOR_SKILLS_ENABLED: '0',
    GROK_MANAGED_MCPS_ENABLED: '0', GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: '0',
    GROK_WORKFLOWS: '0', GROK_LSP_TOOLS: '0', GROK_WRITE_FILE: '0',
  };
}

/** Prepare and inspect exactly the home, workspace and enforced profile used at launch. */
export async function prepareGrokMediaRun({ bin, scratchDir, tools, prompt, operator = false }) {
  if (!Array.isArray(tools) || !tools.length || tools.some(tool => !MEDIA_TOOLS.has(tool))) {
    throw scopeError('an unsupported tool was requested');
  }
  const cwd = await realpath(scratchDir);
  const grokHome = await realpath(resolve(process.env.GROK_HOME || join(homedir(), '.grok')))
    .catch(() => { throw scopeError('Grok is not set up in this account'); });
  const env = mediaEnv(grokHome);
  const resolvedBin = !isAbsolute(bin) && (bin.includes('/') || bin.includes(sep)) ? resolve(bin) : bin;
  // A named, per-job profile makes restricted Grok refuse if the OS can't enforce it.
  // Grok's built-in profiles instead warn and continue on some hosts.
  const sessionId = randomUUID();
  const profile = `portos-media-${sessionId}`;
  const configDir = join(cwd, '.grok');
  await mkdir(configDir, { mode: 0o700 });
  await writeFile(join(configDir, 'sandbox.toml'),
    `[profiles.${profile}]\nextends = "minimal"\nworkspace_write = true\n`,
    { mode: 0o600, flag: 'wx' });
  const promptPath = join(configDir, 'media-prompt.txt');
  // macOS minimal permits the workspace file but can deny opening /dev/stdin.
  await writeFile(promptPath, prompt, { mode: 0o600, flag: 'wx' });
  // Only the operator render route can select the coding toolset. On current
  // Grok the named sandbox also blocks native asset saves; using the coding
  // runner is explicit, not a retry/fallback from an automated render.
  const coding = operator === true;
  const scoped = ['--sandbox', coding ? 'disabled' : profile];
  const launch = prepareCliSpawn(resolvedBin, [...scoped, 'inspect', '--json']);
  const result = await bufferedSpawn(launch.command, launch.args, {
    cwd, env: withSpawnCwdEnv(env, cwd), timeoutMs: 15_000, shell: false,
  });
  if (!result.success || /sandbox could not be applied|profile is not in effect/i.test(result.stderr)) {
    throw scopeError(coding ? 'the CLI could not inspect the operator workspace' : 'the CLI could not enforce the media sandbox');
  }
  assertGrokMediaInspection(result.stdout, cwd);
  const allowed = [...new Set([...tools, ...(coding ? OPERATOR_TOOLS : [])])];
  const scopedArgs = [
    ...scoped, '--session-id', sessionId, '--output-format', 'plain',
    '--permission-mode', coding ? 'bypassPermissions' : 'dontAsk', '--tools', allowed.join(','),
    '--disallowed-tools', GROK_BUILTIN_TOOLS.filter(tool => !allowed.includes(tool)).join(','),
    // Grok classifies GenerateImage/GenerateVideo's native artifact save as
    // Edit. Restricted renders still use dontAsk and expose no coding tools.
    '--allow', 'Edit',
    ...(coding ? [] : ['--deny', 'Bash', '--deny', 'Read', '--deny', 'Grep']),
    '--deny', 'WebFetch', '--deny', 'WebSearch', '--deny', 'MCPTool',
    '--no-subagents', '--disable-web-search', '--no-memory', '--no-plan',
    '--max-turns', String(coding ? 10 : allowed.length + 2), '--prompt-file', promptPath,
  ];
  return {
    env, args: scopedArgs, cwd,
    // The native image/video tools sometimes save under the session rather
    // than CWD. Never interpret arbitrary assistant prose, paths or URLs.
    sessionRoot: join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId),
  };
}

async function regularFile(path) {
  const st = await lstat(path).catch(() => null);
  return st?.isFile() && st.nlink === 1 ? path : null;
}

/** Accept only the directed scratch output or an unambiguous native artifact from this session. */
export async function findGrokMediaOutput({ stagingPath, sessionRoot, kind }) {
  const staged = await regularFile(stagingPath);
  if (staged) return staged;
  const dir = join(sessionRoot, kind === 'image' ? 'images' : 'videos');
  const real = await realpath(dir).catch(() => null);
  // Canonical directory must be exactly beneath this launch's session. No
  // directory symlinks, and no reuse of files from another session or job.
  if (real !== dir) return null;
  const pattern = kind === 'image' ? IMAGE_OUTPUT : VIDEO_OUTPUT;
  const names = (await readdir(dir).catch(() => [])).filter(name => pattern.test(name));
  if (names.length !== 1) return null;
  return await regularFile(join(dir, names[0]));
}
