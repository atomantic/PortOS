/** Launch headless coding harnesses with an isolated home, a filesystem sandbox and a local inference relay. */

import { constants } from 'node:fs';
import { access, mkdir, open, realpath } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { basename, isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { CODE_ANIMATION_SEATBELT } from '../lib/codeAnimation/containment.js';
import { localServerKeyForUrl } from '../lib/localServerKeys.js';
import { buildOpencodeEnvVars } from '../lib/opencodeConfig.js';
import { prefixOpencodeModel } from '../lib/provider/providerModels.js';
import { whichFirst } from '../lib/processEnv.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { resolveSplashHarnessContext } from '../lib/splashHarnessLaunch.js';
import { ServerError } from '../lib/errorHandler.js';
import { runOpencodeTask } from './opencodeTask.js';

const ROUTES = {
  opencode: new Set(['GET /v1/models', 'POST /v1/chat/completions']),
  claude: new Set(['POST /v1/messages', 'POST /v1/messages/count_tokens']),
};

export async function openCodingTrialRelay({ endpoint, harness, model }) {
  const server = createServer(async (incoming, outgoing) => {
    const { method } = incoming;
    const path = incoming.url?.split('?')[0];
    if (!ROUTES[harness].has(`${method} ${path}`)) {
      outgoing.writeHead(404).end();
      return;
    }

    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of incoming) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          outgoing.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (method === 'POST' && JSON.parse(body.toString()).model !== model) {
        outgoing.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"Coding trial model mismatch"}');
        return;
      }
      if (outgoing.destroyed) return;
      const headers = { 'content-type': 'application/json', 'content-length': body.length };
      if (harness === 'claude') headers['anthropic-version'] = '2023-06-01';
      // `http.request` does not pass through the keyed `fetch`.
      const key = localServerKeyForUrl(endpoint);
      if (key) headers.authorization = `Bearer ${key}`;
      const upstream = request(new URL(path, endpoint), { method, headers, agent: false }, (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400) {
          response.resume();
          outgoing.writeHead(502).end();
          return;
        }
        outgoing.writeHead(response.statusCode, {
          'content-type': response.headers['content-type'] || 'application/json',
        });
        response.on('error', () => outgoing.destroy());
        response.pipe(outgoing);
      });
      upstream.on('error', () => {
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      outgoing.on('close', () => upstream.destroy());
      upstream.end(body);
    } catch {
      if (!outgoing.destroyed && !outgoing.headersSent) outgoing.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function codingTrialHarnessAvailability() {
  if (process.platform !== 'darwin') return 'Coding trials require the macOS harness sandbox.';
  const usable = await access(CODE_ANIMATION_SEATBELT, constants.X_OK).then(() => true, () => false);
  return usable ? null : 'The macOS harness sandbox is unavailable.';
}

// The sandbox allows execution and reads of the native binary itself. An
// interpreter wrapper would require granting access to its own package tree.
const MACH_O_HEADERS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

async function isNativeExecutable(path) {
  await access(path, constants.X_OK);
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return false;
    const header = Buffer.alloc(4);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === header.length && MACH_O_HEADERS.has(header.readUInt32BE());
  } finally {
    await file.close();
  }
}

export async function resolveCodingTrialExecutable({ command, harness }) {
  const path = isAbsolute(command) ? command : command === harness ? await whichFirst(command) : null;
  const executable = path && await realpath(path).catch(() => null);
  if (!executable || basename(path) !== harness || !await isNativeExecutable(executable).catch(() => false)) {
    throw new ServerError(`Install the native ${harness} CLI or point the preset at its native executable. Script wrappers cannot run in the trial sandbox.`,
      { status: 409, code: 'CODING_TRIAL_HARNESS_UNAVAILABLE' });
  }
  return executable;
}

function sandboxProfile(executable, workspace, home, port) {
  const path = (value) => JSON.stringify(value);
  return [
    '(version 1)',
    '(deny default)',
    '(allow sysctl-read)',
    '(allow process-fork)',
    '(allow dynamic-code-generation)',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow process-info-pidinfo (target self))',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))',
    `(allow process-exec (literal ${path(executable)}))`,
    `(allow file-read* (literal ${path(executable)}) (subpath ${path(workspace)}) (subpath ${path(home)})
      (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
      (subpath "/System/Volumes/Preboot/Cryptexes/OS/usr")
      (subpath "/private/var/db/timezone") (literal "/dev/random")
      (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/private/etc/localtime"))`,
    '(allow file-read-metadata)',
    `(allow file-write* (subpath ${path(workspace)}) (subpath ${path(home)}) (literal "/dev/null"))`,
    `(allow network-outbound (remote ip ${path(`localhost:${port}`)}))`,
  ].join('\n');
}

async function openCodeEnv(candidate, relay) {
  const { provider, runtime, model, effort } = candidate;
  const config = {
    enabled_providers: [runtime],
    provider: { [runtime]: { options: { baseURL: `${relay.url}/v1` } } },
    model: prefixOpencodeModel(provider, model),
    autoupdate: false,
    share: 'disabled',
    permission: { '*': 'deny', read: 'allow', edit: 'allow', glob: 'allow', grep: 'allow', list: 'allow' },
    agent: { title: { disable: true } },
  };
  const projected = {
    command: provider.command,
    [`${runtime}Backed`]: true,
    ...(typeof provider.thinking === 'boolean' ? { thinking: provider.thinking } : {}),
    ...(effort ? { effort } : {}),
    envVars: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  };
  const resolved = await resolveSplashHarnessContext(projected, model);
  return {
    ...buildOpencodeEnvVars(resolved, model),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_LSP: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  };
}

export async function runCodingTrialHarness({ candidate, workspace, home, prompt, timeoutMs, signal }) {
  const { executable, harness, model, effort } = candidate;
  const relay = await openCodingTrialRelay(candidate);
  try {
    await mkdir(home);
    const env = {
      HOME: home, TMPDIR: home, PWD: workspace, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
      ...(harness === 'opencode' ? await openCodeEnv(candidate, relay) : {
        ANTHROPIC_BASE_URL: relay.url,
        ANTHROPIC_API_KEY: 'portos-local',
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_TMPDIR: home,
      }),
    };
    const isolation = ['-p', sandboxProfile(executable, workspace, home, relay.port), executable];
    if (harness === 'opencode') {
      const taskArgs = ['--pure', ...(effort ? ['--variant', effort] : [])];
      return await runOpencodeTask({
        provider: candidate.provider, modelId: model, cwd: workspace, prompt, timeoutMs, signal,
        isolatedLaunch: { command: CODE_ANIMATION_SEATBELT, prefixArgs: isolation, taskArgs, env },
      });
    }
    const args = [
      ...isolation, '--print', '--bare', '--no-session-persistence', '--strict-mcp-config',
      '--model', model, ...(effort ? ['--effort', effort] : []),
      '--permission-mode', 'acceptEdits', '--tools', 'Read,Edit,Write,Glob,Grep', '--', prompt,
    ];
    return await runStreamingCommand(CODE_ANIMATION_SEATBELT, args, undefined, {
      cwd: workspace, env, inheritEnv: false, processGroup: true, waitForCloseOnTimeout: true, timeoutMs, signal,
    });
  } finally {
    relay.close();
  }
}
