/** Prepare isolated working directories for Grok renders. */
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bufferedSpawn, prepareCliSpawn } from '../bufferedSpawn.js';
import { ServerError } from '../errorHandler.js';
import { GROK_BUILTIN_TOOLS, _withGrokStreamingJsonOutput } from '../grok.js';
import { withSpawnCwdEnv } from '../spawnCwd.js';
import { GROK_OUTPUT_UNAVAILABLE_CODE, grokRestrictedVideoUnavailable } from './restrictedVideo.js';

const MEDIA_TOOLS = new Set(['GenerateImage', 'GenerateVideo', 'image_gen', 'image_edit', 'image_to_video', 'reference_to_video']);
const IMAGE_TOOLS = new Set(['GenerateImage', 'image_gen', 'image_edit']);
// Grok 1.x tools observed asking a person to approve each call (1.0.112).
const LEGACY_APPROVAL_TOOLS = new Set(['image_edit', 'image_to_video']);
// `--tools` takes the shell tool's ID, not the `run_terminal_command` name it is
// shown under. One unknown entry makes grok ignore the whole allowlist (#25656).
const OPERATOR_TOOLS = ['run_terminal_cmd', 'read_file', 'write', 'search_replace'];
// The unified CLI maps the 1.x tool names onto its own tools, so naming either
// one in --disallowed-tools removes the tool: disallowing image_gen or image_edit
// removes GenerateImage, and image_to_video removes GenerateVideo, which also
// serves reference_to_video (observed on 2.0.21 and 2.0.25). Each group lists
// names that must never be disallowed while any one of them is allowed; --tools
// still drops the ones not asked for. Await polls a backgrounded shell command.
const TOOL_ALIASES = [
  ['GenerateImage', 'image_gen', 'image_edit'],
  ['GenerateVideo', 'image_to_video', 'reference_to_video'],
  ['run_terminal_cmd', 'run_terminal_command', 'Shell', 'Await'],
  ['search_replace', 'StrReplace', 'EditNotebook'],
];

/**
 * Built-in tools a media run removes: every tool not allowed, except a name that
 * aliases an allowed tool, since removing it would remove the allowed tool too.
 * @param {string[]} allowed
 * @returns {string[]}
 */
export function grokMediaDisallowedTools(allowed) {
  const kept = new Set(allowed);
  for (const group of TOOL_ALIASES) {
    if (group.some(name => kept.has(name))) group.forEach(name => kept.add(name));
  }
  return GROK_BUILTIN_TOOLS.filter(tool => !kept.has(tool));
}
const IMAGE_OUTPUT = /^(?:[1-9][0-9]*|output|base|first-frame)\.(?:png|jpe?g|webp)$/i;
const VIDEO_OUTPUT = /^(?:[1-9][0-9]*|output)\.mp4$/i;
const DIR_KEYS = ['hooks', 'plugins', 'mcpServers', 'lspServers'];
// A workspace file a media tool may read: a plain name, never a path or glob.
const READABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9]+)?$/;
// Characters a Grok permission rule would read as glob or rule syntax.
const RULE_SYNTAX = /[*?[\]{}()!,\\]|\s/;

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
  return inspected.grokVersion;
}

const readGrantUnavailable = () => new ServerError(
  'Grok cannot be limited to reading only this job\'s staged images from this temp folder, so the restricted render was not submitted. No unrestricted fallback was used.',
  { status: 503, code: 'GROK_MEDIA_INPUT_READ_UNAVAILABLE' },
);

// Grok 1.x asks a person to approve image_edit and image_to_video before they
// run, and dontAsk refuses that ask, so such a restricted render cannot finish.
const legacyToolsUnavailable = () => new ServerError(
  'This Grok CLI (1.x) asks for approval before its image-edit and image-to-video tools run, which a restricted render cannot give, so the render was not submitted. Update to the unified Grok Build 2 CLI, or start the render from Media Gen. No unrestricted fallback was used.',
  { status: 503, code: 'GROK_MEDIA_TOOL_APPROVAL_UNAVAILABLE' },
);

const rulePath = path => sep === '\\' ? path.split(sep).join('/') : path;

/**
 * Exact Read grants for a restricted run. Native media tools check their input
 * reads as `Read`, and a deny always beats an allow, so a blanket `--deny Read`
 * refused the staged first frame (#23709). Under dontAsk a read no rule allows
 * is refused, and the sandbox still bounds what the process can open.
 */
async function readGrants({ cwd, sessionRoot, inputs, intermediates, chained }) {
  const names = [...inputs, ...intermediates];
  if (names.some(name => typeof name !== 'string' || !READABLE_NAME.test(name))) {
    throw scopeError('an unsupported input name was requested');
  }
  for (const name of inputs) {
    const st = await lstat(join(cwd, name)).catch(() => null);
    // A staged input is a fresh single-link copy; never grant through a link.
    if (!st?.isFile() || st.nlink !== 1) throw scopeError('a staged input image is missing');
  }
  const absolute = [...names.map(name => join(cwd, name)), ...(chained ? [join(sessionRoot, 'images', '*')] : [])]
    .map(rulePath);
  // The trailing wildcard is the only glob a grant may carry.
  if (absolute.some(path => RULE_SYNTAX.test(path.replace(/\/\*$/, '')))) throw readGrantUnavailable();
  return [...names.map(name => `./${name}`), ...absolute].flatMap(path => ['--allow', `Read(${path})`]);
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

// Both messages mean nothing was submitted, unlike a post-submission save failure.
const OUTPUT_UNAVAILABLE_ADVICE = 'Choose another renderer or import an existing clip; upgrading Grok has not restored this.';
function restrictedOutputUnavailable({ version, tools }) {
  // A text-start or guided render still uses the native video tool after its
  // image step. Refuse before either call can spend quota on a broken path.
  const tool = tools.find(candidate => grokRestrictedVideoUnavailable({ version, tool: candidate }));
  if (!tool) return null;
  if (tool === 'image_to_video') {
    return `Grok ${version} on macOS cannot save a restricted image-to-video clip. No generation was submitted. ${OUTPUT_UNAVAILABLE_ADVICE}`;
  }
  return `Grok ${version} on macOS cannot confirm output for a restricted cast-reference video, which previously ended with no clip. No generation was submitted. ${OUTPUT_UNAVAILABLE_ADVICE}`;
}

/**
 * Prepare and inspect exactly the home, workspace and enforced profile used at launch.
 * `catalog` is the CLI's detected tool catalog; `inputs` are the job's staged
 * images in the workspace; `intermediates` are workspace names one tool in this
 * run saves for the next to read.
 */
export async function prepareGrokMediaRun({ bin, scratchDir, tools, prompt, catalog, restricted = false, inputs = [], intermediates = [] }) {
  if (!Array.isArray(tools) || !tools.length || tools.some(tool => !MEDIA_TOOLS.has(tool))) {
    throw scopeError('an unsupported tool was requested');
  }
  // On current Grok the named sandbox also blocks native asset saves. The caller
  // chooses the runner; a restricted render never retries or falls back to coding.
  const coding = !restricted;
  const legacy = catalog?.kind !== 'unified';
  if (!coding && legacy && tools.some(tool => LEGACY_APPROVAL_TOOLS.has(tool))) throw legacyToolsUnavailable();
  const cwd = await realpath(scratchDir);
  const grokHome = await realpath(resolve(process.env.GROK_HOME || join(homedir(), '.grok')))
    .catch(() => { throw scopeError('Grok is not set up in this account'); });
  const env = mediaEnv(grokHome);
  const resolvedBin = !isAbsolute(bin) && (bin.includes('/') || bin.includes(sep)) ? resolve(bin) : bin;
  // A named, per-job profile makes restricted Grok refuse if the OS can't enforce it.
  // Grok's built-in profiles instead warn and continue on some hosts.
  const sessionId = randomUUID();
  const profile = `portos-media-${sessionId}`;
  const sessionRoot = join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId);
  // An image tool chained into a video tool reads its own session output.
  const chained = tools.some(tool => IMAGE_TOOLS.has(tool)) && tools.some(tool => !IMAGE_TOOLS.has(tool));
  // Other 1.x runs keep the blanket Read deny; scoped grants are for the unified CLI.
  const grants = coding || legacy ? [] : await readGrants({ cwd, sessionRoot, inputs, intermediates, chained });
  const configDir = join(cwd, '.grok');
  await mkdir(configDir, { mode: 0o700 });
  await writeFile(join(configDir, 'sandbox.toml'),
    `[profiles.${profile}]\nextends = "minimal"\nworkspace_write = true\n`,
    { mode: 0o600, flag: 'wx' });
  const promptPath = join(configDir, 'media-prompt.txt');
  // macOS minimal permits the workspace file but can deny opening /dev/stdin.
  await writeFile(promptPath, prompt, { mode: 0o600, flag: 'wx' });
  const scoped = ['--sandbox', coding ? 'disabled' : profile];
  const launch = prepareCliSpawn(resolvedBin, [...scoped, 'inspect', '--json']);
  const result = await bufferedSpawn(launch.command, launch.args, {
    cwd, env: withSpawnCwdEnv(env, cwd), timeoutMs: 15_000, shell: false,
    // The report lists every installed skill, so it can outgrow the default cap.
    maxStdoutBytes: 4 * 1024 * 1024,
  });
  if (!result.success || /sandbox could not be applied|profile is not in effect/i.test(result.stderr)) {
    throw scopeError(coding ? 'the CLI could not inspect the render workspace' : 'the CLI could not enforce the media sandbox');
  }
  const version = assertGrokMediaInspection(result.stdout, cwd);
  const unavailable = !coding && !legacy && process.platform === 'darwin'
    ? restrictedOutputUnavailable({ version, tools }) : null;
  if (unavailable) {
    throw new ServerError(unavailable, { status: 503, code: GROK_OUTPUT_UNAVAILABLE_CODE });
  }
  const allowed = [...new Set([...tools, ...(coding ? OPERATOR_TOOLS : [])])];
  const scopedArgs = [
    ...scoped, '--session-id', sessionId, '--output-format', 'plain',
    '--permission-mode', coding ? 'bypassPermissions' : 'dontAsk', '--tools', allowed.join(','),
    '--disallowed-tools', grokMediaDisallowedTools(allowed).join(','),
    // Grok classifies GenerateImage/GenerateVideo's native artifact save as
    // Edit. Restricted renders still use dontAsk and expose no coding tools.
    '--allow', 'Edit', ...grants,
    ...(coding ? [] : ['--deny', 'Bash', ...(legacy ? ['--deny', 'Read'] : []), '--deny', 'Grep']),
    '--deny', 'WebFetch', '--deny', 'WebSearch', '--deny', 'MCPTool',
    '--no-subagents', '--disable-web-search', '--no-memory', '--no-plan',
    '--max-turns', String(coding ? 10 : allowed.length + 2), '--prompt-file', promptPath,
  ];
  // Restricted unified runs can exhaust their turns while the actionable file
  // error appears only in a native tool event, never in the CLI's stderr.
  const structured = !coding && !legacy;
  return {
    env, args: structured ? _withGrokStreamingJsonOutput(scopedArgs) : scopedArgs, cwd, structured,
    // The native image/video tools sometimes save under the session rather
    // than CWD. Never interpret arbitrary assistant prose, paths or URLs.
    sessionRoot,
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

const RESTRICTED_TOOL_ERRORS = {
  video: {
    unread: /^Could not read .*\. No video was generated\./i,
    unreadMessage: 'Restricted Grok render could not read the source frame: this Grok CLI refused the job\'s scoped read of its staged input. Update the Grok CLI; PortOS did not widen file access.',
    unsaved: /^Failed to save generated video: permission denied/i,
    unsavedMessage: 'Restricted Grok render could not save the clip. The request was submitted: check usage and history before retrying. Choose another renderer or import an existing clip; upgrading Grok has not restored this.',
  },
  image: {
    unread: /^Could not read .*\. No image was generated\./i,
    unreadMessage: 'Restricted Grok render could not read a staged input image: this Grok CLI refused the job\'s scoped read of its staged input. Update the Grok CLI; PortOS did not widen file access.',
    unsaved: /^Failed to save generated image: permission denied/i,
    unsavedMessage: 'Restricted Grok render could not save the image. The request was submitted: check usage and history before retrying. Choose another renderer or import an existing image; upgrading Grok has not restored this.',
  },
};

/**
 * Watch a restricted streaming-json run for a native save denial as it happens.
 * The CLI may spend another turn regenerating after the denial, which charges
 * the plan again and cannot save either, so the caller stops the run instead.
 * Returns a chunk consumer that answers true for the chunk that completes the first denial, once.
 * @param {'image'|'video'} kind
 * @returns {(chunk: string|Buffer) => boolean}
 */
export function createRestrictedSaveDenialWatch(kind) {
  const known = RESTRICTED_TOOL_ERRORS[kind];
  let partial = '';
  let denied = false;
  return (chunk) => {
    if (denied || !known) return false;
    const lines = `${partial}${chunk}`.split('\n');
    // Keep only a bounded unterminated tail: a tool result line is short.
    partial = lines.pop().slice(-64 * 1024);
    denied = lines.some((line) => {
      let event;
      try { event = JSON.parse(line); } catch { return false; }
      const reason = event?.type === 'tool_call_update' && event.status === 'failed' ? event.content?.[0]?.content?.text : null;
      return typeof reason === 'string' && known.unsaved.test(reason);
    });
    return denied;
  };
}

/**
 * Explain a restricted streaming-json run from its last tool result. Only the
 * last result counts (a retry can succeed), and raw events contain private
 * input paths, prompts and workspace information, so only fixed text is returned.
 * @param {string} tail stdout tail of a `mediaRun.structured` run
 * @param {'image'|'video'} kind
 * @returns {string|null}
 */
export function restrictedGrokMediaError(tail, kind) {
  const known = RESTRICTED_TOOL_ERRORS[kind];
  if (!known) return null;
  let later = false;
  for (const line of String(tail ?? '').split('\n').reverse()) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'tool_call') { later = true; continue; }
    if (event?.type !== 'tool_call_update' || !event.status) continue;
    // A later successful result means a retry worked; only failures are explained.
    if (event.status !== 'failed') return null;
    const reason = event.content?.[0]?.content?.text;
    // Callers consult this only when no artifact exists, so a save denial stays
    // actionable even if another tool call or a turn limit followed it.
    if (typeof reason === 'string' && known.unsaved.test(reason)) return known.unsavedMessage;
    if (!later && typeof reason === 'string' && known.unread.test(reason)) return known.unreadMessage;
    later = true;
  }
  return null;
}
