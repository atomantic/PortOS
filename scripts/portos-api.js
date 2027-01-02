#!/usr/bin/env node
/**
 * portos-api — call this machine's PortOS API from an agent PortOS did not
 * spawn (a Claude Code or Codex session in a terminal), without the password.
 *
 *   node scripts/portos-api.js whoami
 *   node scripts/portos-api.js get /api/cos/tasks
 *   node scripts/portos-api.js post /api/image-gen/generate '{"prompt":"a lighthouse at dusk"}'
 *   node scripts/portos-api.js post /api/music-video/autonomous @brief.json
 *   node scripts/portos-api.js upload /api/video-gen/upload clip.mp4 @fields.json
 *   node scripts/portos-api.js upload /api/tracks/library/upload voice.wav --file-field track
 *   echo '{"description":"…"}' | node scripts/portos-api.js post /api/cos/tasks -
 *   node scripts/portos-api.js notepad set <job-id> last-pr 12345
 *   node scripts/portos-api.js task "Fix the flaky upload test" --app portos --priority HIGH
 *   node scripts/portos-api.js decide --question "Is this a bug report?" --option yes --option no --premise-file note.txt
 *
 * Credentials, first match wins:
 *   1. `PORTOS_API_TOKEN` — what PortOS injects into the agents it spawns
 *   2. the agent API key file the server keeps when Settings > Security >
 *      Agent API key is on (`~/.portos/agent-key.json`, or
 *      `$PORTOS_AGENT_KEY_FILE`; see lib/agentKeyFile.js)
 * The base URL is `$PORTOS_URL`, else the key file's `url`, else
 * the configured local HTTP listener (the loopback mirror when TLS is usable).
 * A path without a leading `/api/` or `/data/` gets
 * `/api` prepended. The response body goes to stdout (JSON pretty-printed);
 * a non-2xx status exits 1 with the body on stderr.
 *
 * Builtins only, so it runs from any checkout without `npm install`.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PORTS } from '../server/lib/ports.js';
import { resolveInstallRoot } from '../server/lib/dataRoot.js';
import { certPaths } from '../lib/certPaths.js';
import { hasTailscaleCert } from '../lib/tailscale-https.js';
import { parseEnvFile, resolveHttpMirrorPort } from './lib/envFile.js';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { resolveAgentKeyFile } from '../lib/agentKeyFile.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const ROOT = join(import.meta.dirname, '..');

const localConnection = (env) => {
  const root = resolveInstallRoot(ROOT);
  const { PORTOS_HTTP_PORT } = parseEnvFile(join(root, '.env'));
  const apiPort = PORTS.API;
  const mirrorPort = resolveHttpMirrorPort({ env, dotenv: { PORTOS_HTTP_PORT } });
  const tls = hasTailscaleCert(certPaths(join(root, 'data')).dir);
  return { apiPort, mirrorPort, tls, url: `http://127.0.0.1:${tls ? mirrorPort : apiPort}` };
};
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const PRIORITIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

export const USAGE = `Usage:
  portos-api whoami [--timeout <seconds>]
  portos-api <get|post|put|patch|delete> <path> [json | @file | -] [--timeout <seconds>]
  portos-api describe <method> <path> [--timeout <seconds>]   (what one call accepts and answers; path as /api/.../:id or {id})
  portos-api upload <path> <file> [json | @file | -] [--file-field <name>] [--timeout <seconds>]   (multipart: file as --file-field or "file", each top-level JSON key as a field; e.g. upload /api/tracks/library/upload voice.wav --file-field track)
  portos-api fableloom-export <preflight|start|status|watch|download> <loom-id> [job-id] [--episodes id1,id2] [--player true|false] [--characters true|false] [--voice true|false] [--allow-draft true|false] [--profile source|web-720p|web-1080p] [--webm true|false] [--output file.zip] [--timeout seconds]
  portos-api notepad <list|get|set|delete|clear> <job-id> [key] [value | @file | -] [--timeout <seconds>]
  portos-api task "<description>" [--app <id>] [--priority LOW|MEDIUM|HIGH|CRITICAL] [--context "<note>"] [--timeout <seconds>]
  portos-api decide --question "<question>" --option "<answer>" --option "<answer>" [--premise-file <file>] [--profile accurate|fast] [--min-margin <0..1>] [--untrusted true|false] [--timeout <seconds>]
  portos-api decide --decision <registered-decision-id> [--premise-file <file>] [--min-margin <0..1>] [--untrusted true|false] [--timeout <seconds>]

decide asks a local decision classifier to pick one option or abstain. The text comes from --premise-file or stdin, never argv.
It is advisory only, never an authorization or a safety check; "abstained" or an error means decide yourself.
The text is screened by the abuse guard first unless --untrusted false, which is only for text you or the operator wrote.
--decision asks a registered own-text decision with its own wording; it is answered only while the operator set that decision to prefer.

Requests wait up to 30 minutes by default, including the response body.
Discover endpoints: portos-api get /api/api-docs/catalog.json, then describe the one you need.`;

/** `/cos/tasks` → `/api/cos/tasks`; `/api/...` and `/data/...` pass through. */
export const normalizePath = (path) => {
  const withSlash = path.startsWith('/') ? path : `/${path}`;
  return /^\/(api|data)(\/|$)/.test(withSlash) ? withSlash : `/api${withSlash}`;
};

/** Pull `--flag value` pairs out of argv; everything else stays positional. */
const splitFlags = (args) => {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      if (i + 1 >= args.length) throw new Error(`${arg} needs a value`);
      flags[arg.slice(2)] = args[i + 1];
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
};

const parseFableLoomExportOptions = (flags) => {
  const booleanOptions = {
    player: 'includePlayer',
    characters: 'includeCharacters',
    voice: 'includeVoice',
    'allow-draft': 'allowDraft',
    webm: 'includeWebm',
  };
  const options = {};
  for (const [flag, key] of Object.entries(booleanOptions)) {
    if (flags[flag] === undefined) continue;
    if (!['true', 'false'].includes(flags[flag])) throw new Error(`--${flag} must be true or false`);
    options[key] = flags[flag] === 'true';
  }
  if (options.includeVoice && !options.includeCharacters) throw new Error('--voice true needs --characters true');
  if (flags.episodes !== undefined) options.episodeIds = flags.episodes.split(',');
  if (flags.profile !== undefined) {
    if (!['source', 'web-720p', 'web-1080p'].includes(flags.profile)) throw new Error('--profile must be source, web-720p or web-1080p');
    options.mediaProfile = flags.profile;
  }
  return options;
};

const parseFableLoomExportArgs = ({ flags, rest }) => {
  const [action, loomId, jobId] = rest;
  if (!['preflight', 'start', 'status', 'watch', 'download'].includes(action) || !loomId) throw new Error('fableloom-export needs an action and loom ID');
  const allowed = new Set(['timeout', 'episodes', 'player', 'characters', 'voice', 'allow-draft', 'profile', 'webm', 'output']);
  if (Object.keys(flags).some(key => !allowed.has(key))) throw new Error('Unknown fableloom-export flag');
  const options = parseFableLoomExportOptions(flags);
  const starts = ['preflight', 'start'].includes(action);
  if (rest.length !== (starts ? 2 : 3)) throw new Error('Unexpected fableloom-export arguments');
  if (flags.output && action !== 'download') throw new Error('--output must be used with download');
  if (!starts && !jobId) throw new Error(`${action} needs a job ID`);
  if (action === 'download' && !flags.output) throw new Error('download needs --output file.zip');
  if (!starts && Object.keys(options).length) throw new Error('Export options must be supplied to preflight or start');
  const base = `/api/fableloom/${encodeURIComponent(loomId)}/export`;
  const path = starts
    ? `${base}${action === 'preflight' ? '/preflight' : ''}`
    : `${base}/${encodeURIComponent(jobId)}${action === 'download' ? '/download' : ''}`;
  return {
    method: starts ? 'POST' : 'GET',
    path,
    body: starts ? JSON.stringify(options) : null,
    ...(action === 'download' ? { output: flags.output } : {}),
    ...(action === 'watch' ? { watch: true } : {}),
  };
};

const parseNotepadArgs = ({ rest }) => {
  const [action, jobId, key, value, ...extra] = rest;
  const needsKey = ['get', 'set', 'delete'].includes(action);
  if (!['list', 'get', 'set', 'delete', 'clear'].includes(action) || !jobId) throw new Error('notepad needs an action (list, get, set, delete, clear) and a job ID');
  if (needsKey && !key) throw new Error(`notepad ${action} needs a key`);
  if (action === 'set' && value === undefined) throw new Error('notepad set needs a value (text, @file or -)');
  if (extra.length || (!needsKey && key !== undefined) || (action !== 'set' && value !== undefined)) throw new Error('Unexpected notepad arguments');
  const base = `/api/cos/jobs/${encodeURIComponent(jobId)}/notepad`;
  const path = needsKey ? `${base}/${encodeURIComponent(key)}` : base;
  const method = action === 'set' ? 'PUT' : action === 'delete' || action === 'clear' ? 'DELETE' : 'GET';
  // resolveBody reads the input as text and wraps it as { value }.
  let body = null;
  if (action === 'set') {
    if (value === '-') body = { stdin: true, asValue: true };
    else if (value.startsWith('@')) body = { file: value.slice(1), asValue: true };
    else body = { text: value, asValue: true };
  }
  return { method, path, body };
};

const parseDecideArgs = ({ args, flags, rest }) => {
  const allowed = new Set(['timeout', 'question', 'option', 'decision', 'premise-file', 'profile', 'min-margin', 'untrusted']);
  if (rest.length || Object.keys(flags).some(key => !allowed.has(key))) throw new Error('decide needs only its own flags; the text comes from --premise-file or stdin');
  // `--option` repeats and the flag map keeps only the last one. With no positionals, argv is flag/value pairs.
  const options = [];
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === '--option') options.push(args[i + 1]);
  }
  const registered = flags.decision !== undefined;
  if (registered && (flags.question !== undefined || options.length || flags.profile !== undefined)) throw new Error('decide --decision brings its own question, options and profile');
  if (!registered && !flags.question) throw new Error('decide needs --question, or --decision for a registered decision');
  if (!registered && options.length < 2) throw new Error('decide needs at least two --option values');
  // Screen by default: text an agent brings is usually text it read from outside.
  const decide = { ...(registered ? { decisionId: flags.decision } : { question: flags.question, options }), untrusted: true };
  if (flags.untrusted !== undefined) {
    if (!['true', 'false'].includes(flags.untrusted)) throw new Error('--untrusted must be true or false');
    decide.untrusted = flags.untrusted === 'true';
  }
  if (flags.profile !== undefined) {
    if (!['accurate', 'fast'].includes(flags.profile)) throw new Error('--profile must be accurate or fast');
    decide.profile = flags.profile;
  }
  if (flags['min-margin'] !== undefined) {
    const minMargin = Number(flags['min-margin']);
    if (flags['min-margin'].trim() === '' || !(minMargin >= 0 && minMargin <= 1)) throw new Error('--min-margin must be a number from 0 to 1');
    decide.minMargin = minMargin;
  }
  // The text is read from a file or stdin so it never appears in argv or the process list.
  const source = flags['premise-file'] ? { file: flags['premise-file'] } : { stdin: true };
  return { method: 'POST', path: '/api/local-llm/decide', body: { ...source, decide } };
};

const parseTaskArgs = ({ flags, rest }) => {
  const description = rest.join(' ').trim();
  if (!description) throw new Error('task needs a description');
  const task = { description };
  if (flags.app) task.app = flags.app;
  if (flags.context) task.context = flags.context;
  if (flags.priority) {
    const priority = flags.priority.toUpperCase();
    if (!PRIORITIES.has(priority)) throw new Error(`--priority must be one of ${[...PRIORITIES].join(', ')}`);
    task.priority = priority;
  }
  return { method: 'POST', path: '/api/cos/tasks', body: JSON.stringify(task) };
};

const parseHttpArgs = ({ command, rest }) => {
  if (!METHODS.has(command.toLowerCase())) throw new Error(`Unknown command: ${command}`);
  const [path, payload] = rest;
  if (!path) throw new Error(`${command} needs a path`);
  let body = null;
  if (payload === '-') body = { stdin: true };
  else if (payload?.startsWith('@')) body = { file: payload.slice(1) };
  else if (payload !== undefined) body = payload;
  return { method: command.toUpperCase(), path: normalizePath(path), body };
};

const parseDescribeArgs = ({ flags, rest }) => {
  const [verb, path, ...extra] = rest;
  if (!verb || !METHODS.has(verb.toLowerCase()) || !path || extra.length || Object.keys(flags).some(key => key !== 'timeout')) {
    throw new Error('describe needs a method and a path');
  }
  const query = new URLSearchParams({ path: normalizePath(path), method: verb.toLowerCase() });
  return { method: 'GET', path: `/api/api-docs/internal/openapi.json?${query}`, body: null, describe: true };
};

const describeOperations = (paths) => Object.entries(paths)
  .flatMap(([path, item]) => Object.entries(item)
    .map(([method, operation]) => JSON.stringify({ method: method.toUpperCase(), path, ...operation })))
  .join('\n');

const parseTimeout = (value) => {
  if (value === undefined) return {};
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2 ** 31 - 1) throw new Error('--timeout must be positive seconds within the timer limit');
  return { timeoutMs: seconds * 1000 };
};

const parseUploadArgs = ({ flags, rest }) => {
  const allowed = new Set(['timeout', 'file-field']);
  if (Object.keys(flags).some(key => !allowed.has(key))) throw new Error('Unknown upload flag');
  const [path, file, payload, ...extra] = rest;
  if (!path || !file || extra.length) throw new Error('upload needs a path, a file and optionally its JSON fields');
  let fileField = 'file';
  if (flags['file-field'] !== undefined) {
    fileField = flags['file-field'].trim();
    if (!fileField || fileField.startsWith('--')) throw new Error('--file-field must be a non-empty field name');
  }
  let fields = null;
  if (payload === '-') fields = { stdin: true };
  else if (payload?.startsWith('@')) fields = { file: payload.slice(1) };
  else if (payload !== undefined) fields = payload;
  return { method: 'POST', path: normalizePath(path), body: { upload: file, fileField, fields } };
};

const SUBCOMMAND_PARSERS = new Map([
  ['upload', parseUploadArgs],
  ['describe', parseDescribeArgs],
  ['fableloom-export', parseFableLoomExportArgs],
  ['notepad', parseNotepadArgs],
  ['whoami', () => ({ method: 'GET', path: '/api/auth/whoami', body: null })],
  ['decide', parseDecideArgs],
  ['task', parseTaskArgs],
]);

/** Convert CLI arguments into a request descriptor or a help result. */
export const parseArgs = (argv) => {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') return { help: true };
  const { flags, positional: rest } = splitFlags(args);
  const timeout = parseTimeout(flags.timeout);
  const parse = SUBCOMMAND_PARSERS.get(command) ?? parseHttpArgs;
  return { ...parse({ command, args, flags, rest }), ...timeout };
};

/** `{ url, token }` from the environment and the key file (see header). */
export const resolveCredentials = async (env = process.env) => {
  const keyFile = await readFile(resolveAgentKeyFile(env), 'utf8')
    .then((raw) => JSON.parse(raw))
    .catch(() => null);
  const url = (env.PORTOS_URL || keyFile?.url || localConnection(env).url).replace(/\/+$/, '');
  const token = env.PORTOS_API_TOKEN || (typeof keyFile?.token === 'string' ? keyFile.token : null);
  return { url, token };
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const resolveBody = async (body) => {
  if (body === null) return null;
  if (body.asValue) {
    const raw = body.stdin ? await readStdin() : body.file ? await readFile(body.file, 'utf8') : body.text;
    return JSON.stringify({ value: raw });
  }
  if (body.decide) {
    const premise = body.stdin ? await readStdin() : await readFile(body.file, 'utf8');
    return JSON.stringify({ ...body.decide, premise });
  }
  const text = typeof body === 'string' ? body
    : body.stdin ? await readStdin()
      : await readFile(body.file, 'utf8');
  JSON.parse(text); // fail here with a clear message, not as a 400 from the server
  return text;
};

/** `{ bytes, contentType }` for one file plus its text fields. */
const multipartBody = async ({ upload, fileField = 'file', fields }) => {
  const form = new FormData();
  const values = fields === null ? {} : JSON.parse(await resolveBody(fields));
  for (const [name, value] of Object.entries(values)) form.append(name, typeof value === 'string' ? value : JSON.stringify(value));
  form.append(fileField, new Blob([await readFile(upload)]), basename(upload));
  const encoded = new Response(form);
  return { bytes: Buffer.from(await encoded.arrayBuffer()), contentType: encoded.headers.get('content-type') };
};

const isLoopback = ({ hostname }) => ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);

export const validateRequestTransport = (target, headers) => {
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('PORTOS_URL must use HTTP or HTTPS');
  if (target.protocol === 'http:' && !isLoopback(target)
    && Object.entries(headers ?? {}).some(([name, value]) => name.toLowerCase() === 'authorization'
      && /^Bearer\s/i.test(String(value).trimStart()))) {
    throw new Error('Refusing to send a Bearer credential over remote HTTP. Use https:// in PORTOS_URL for remote Tailscale or network hosts.');
  }
};

// Builtin HTTP has no hidden five-minute headers limit. One deadline covers
// connection, headers and body, and destroying the request also closes its socket.
export const requestApi = (url, { method, headers, body, timeoutMs }) => {
  const target = new URL(url);
  validateRequestTransport(target, headers);
  let timer;
  return new Promise((resolve, reject) => {
    const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8'), bytes: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    timer = setTimeout(() => request.destroy(new Error(`Request timed out after ${timeoutMs / 1000} seconds; server work may still be running.`)), timeoutMs);
    request.end(body);
  }).finally(() => clearTimeout(timer));
};

export const main = async (argv = process.argv.slice(2), env = process.env) => {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  const { url, token } = await resolveCredentials(env);
  const multipart = parsed.body?.upload ? await multipartBody(parsed.body) : null;
  const body = multipart ? multipart.bytes : await resolveBody(parsed.body);
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  // Node's http client never chunks a DELETE body, so without a length the server
  // reads it as empty and the route rejects the request.
  if (body !== null) {
    headers['Content-Type'] = multipart?.contentType ?? 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  const deadline = Date.now() + (parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let { status, text, bytes } = await requestApi(`${url}${parsed.path}`, { method: parsed.method, headers, body, timeoutMs: parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS })
    .catch((error) => {
      const target = new URL(url);
      if (error.code === 'ECONNRESET' && target.protocol === 'http:'
        && isLoopback(target)) {
        const local = localConnection(env);
        if (local.tls && Number(target.port || 80) === local.apiPort) {
          throw new Error(`Connection reset: this local API port is configured for HTTPS. Use PORTOS_URL=http://127.0.0.1:${local.mirrorPort} for its HTTP mirror.`, { cause: error });
        }
      }
      throw error;
    });
  if (parsed.watch) {
    while (status >= 200 && status < 300) {
      const job = JSON.parse(text);
      console.log(JSON.stringify(job, null, 2));
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return job.status === 'completed' ? 0 : 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Export watch timed out; job may still be running.');
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, remaining)));
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('Export watch timed out; job may still be running.');
      ({ status, text } = await requestApi(`${url}${parsed.path}`, { method: 'GET', headers, body: null, timeoutMs: left }));
    }
  }
  if (parsed.output && status >= 200 && status < 300) {
    await writeFile(parsed.output, bytes, { flag: 'wx', mode: 0o600 });
    console.log(`Saved ZIP to ${parsed.output}`);
    return 0;
  }
  let out = text;
  try { out = JSON.stringify(JSON.parse(text), null, 2); } catch { /* not JSON: print as-is */ }
  if (status >= 200 && status < 300) {
    // One line per operation, without the document around it: indentation alone doubles a large request schema.
    if (parsed.describe) out = describeOperations(JSON.parse(text).paths);
    if (out) console.log(out);
    return 0;
  }
  console.error(`❌ portos-api: ${parsed.method} ${parsed.path} → ${status}`);
  if (out) console.error(out);
  if (status === 401) {
    if (!token) {
      console.error('No credential found. Turn on Settings > Security > Agent API key in PortOS, or set PORTOS_API_TOKEN.');
    } else {
      const source = env.PORTOS_API_TOKEN ? 'PORTOS_API_TOKEN' : 'Agent API key';
      console.error(`Authentication rejected the selected ${source} credential; the API responded. This does not establish expiry or revocation.`);
      console.error(env.PORTOS_API_TOKEN
        ? 'PORTOS_API_TOKEN takes precedence over the Agent API key; no fallback was attempted. Check the intended PORTOS_URL and obtain a fresh credential through the CoS launch flow.'
        : 'Check the intended PORTOS_URL and refresh the Agent API key in Settings > Security. No alternate credential was attempted.');
      if (env.PORTOS_API_TOKEN) {
        console.error('If using Codex, check shell_environment_policy.set.PORTOS_API_TOKEN in its configuration: a static override can replace the CoS-injected token. If the override is stale, remove only that entry and start a fresh agent.');
      }
    }
  }
  return 1;
};

if (isDirectlyInvoked(import.meta.url)) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((err) => {
      console.error(`❌ portos-api: ${err.message}`);
      if (/needs|Unknown command|must be/.test(err.message)) console.error(USAGE);
      process.exitCode = 1;
    });
}
