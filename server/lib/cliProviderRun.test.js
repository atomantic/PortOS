import { once } from 'node:events';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { isProcessAlive } from '../test/processAlive.js';

// Wrap the REAL resolveWindowsExecutable in a spy (not a stub) so every
// existing real-spawn test below is unaffected (a no-op pass-through on the
// non-win32 host running this suite) while one test can force a specific
// resolved path to prove runCliProviderPrompt actually spawns it.
vi.mock('./bufferedSpawn.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, resolveWindowsExecutable: vi.fn(actual.resolveWindowsExecutable) };
});
// The real spawn, spied so a test can await the child's own `close`.
vi.mock('./childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const { spawn } = await import('./childProcess.js');
const { pickCliProvider, runCliProviderPrompt } = await import('./cliProviderRun.js');
const { resolveWindowsExecutable } = await import('./bufferedSpawn.js');
const { resolveBootstrapEnv } = await import('./credentialBootstrap.js');

const cli = (id, extra = {}) => ({ id, type: 'cli', command: id, enabled: true, models: [], ...extra });

// A harness that reports what it actually received, and a stand-in for a real
// minting wrapper: it execs \`<harness> <args...>\` with a credential in the
// child's environment, exactly as \`<bootstrap> run <harness> -- <args>\` does at
// a shell.
async function writeBootstrapFixture(dir) {
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const command = join(dir, 'claude');
  await writeFile(command, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), auth: process.env.ANTHROPIC_AUTH_TOKEN || null, wrapperToken: process.env.EXAMPLE_WRAPPER_TOKEN || null })));', { mode: 0o755 });
  const bootstrap = join(dir, 'token-cli');
  await writeFile(bootstrap, [
    '#!/usr/bin/env node',
    'const { spawn } = require("child_process");',
    'const [, , mode, harness, ...rest] = process.argv;',
    'if (mode !== "run") { process.exit(64); }',
    'const args = rest[0] === "--" ? rest.slice(1) : rest;',
    'const child = spawn(harness, args, { stdio: "inherit", env: { ...process.env, EXAMPLE_WRAPPER_TOKEN: "example-wrapper-token" } });',
    'child.on("exit", (code) => process.exit(code ?? 1));',
  ].join('\n'), { mode: 0o755 });
  return { command, bootstrap };
}

// Run a grok code review against a stand-in CLI that emits `events` as its
// streaming-json transcript.
async function runGrokTranscript(prefix, events) {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const command = join(dir, 'grok');
  await writeFile(command, `#!/usr/bin/env node\nconst format = process.argv[process.argv.indexOf('--output-format') + 1];\nprocess.stdin.resume(); process.stdin.on('end', () => process.stdout.write(format === 'streaming-json' ? ${JSON.stringify(events.map((event) => JSON.stringify(event)).join('\n'))} : 'plain'));`, { mode: 0o755 });
  return runCliProviderPrompt({
    provider: { ...cli('grok-cli'), command },
    model: 'grok-4.7', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate', codeReview: true,
  }).finally(() => rm(dir, { recursive: true, force: true }));
}

describe('pickCliProvider', () => {
  const providers = {
    'claude-code': cli('claude-code', { defaultModel: 'claude-opus-4-7', models: ['claude-opus-4-7', 'claude-haiku-4-5'] }),
    'codex': cli('codex', { defaultModel: 'codex-configured-default', models: ['codex-configured-default'] }),
    'antigravity-cli': cli('antigravity-cli', { command: 'agy', defaultModel: 'antigravity-configured-default', models: ['antigravity-configured-default'] }),
    'ollama': { id: 'ollama', type: 'api', enabled: true, defaultModel: 'llama3' },
    'disabled-cli': cli('disabled-cli', { enabled: false }),
  };

  it('accepts the on-disk map shape (keyed by id)', () => {
    const { provider } = pickCliProvider(providers, { providerId: 'codex' });
    expect(provider.id).toBe('codex');
  });

  it('accepts an array shape', () => {
    const { provider } = pickCliProvider(Object.values(providers), { providerId: 'antigravity-cli' });
    expect(provider.id).toBe('antigravity-cli');
  });

  it('falls back to claude-code when providerId is unset', () => {
    const { provider, model } = pickCliProvider(providers, {});
    expect(provider.id).toBe('claude-code');
    expect(model).toBe('claude-opus-4-7');
  });

  it('prefers the install active provider when the feature has no provider pin', () => {
    const { provider } = pickCliProvider(providers, { activeProvider: 'codex' });
    expect(provider.id).toBe('codex');
  });

  it('falls back to claude-code when the requested provider does not exist', () => {
    const { provider } = pickCliProvider(providers, { providerId: 'nonexistent' });
    expect(provider.id).toBe('claude-code');
  });

  it('honors a custom fallbackId', () => {
    const { provider } = pickCliProvider(providers, { providerId: 'nope', fallbackId: 'codex' });
    expect(provider.id).toBe('codex');
  });

  it('never selects an API provider', () => {
    const { provider } = pickCliProvider(providers, { providerId: 'ollama' });
    expect(provider.id).not.toBe('ollama');
    expect(provider.type).toBe('cli');
  });

  it('never selects a disabled CLI provider', () => {
    const { provider } = pickCliProvider(providers, { providerId: 'disabled-cli' });
    expect(provider.id).not.toBe('disabled-cli');
  });

  it('honors a requested model when the provider offers it', () => {
    const { model } = pickCliProvider(providers, { providerId: 'claude-code', model: 'claude-haiku-4-5' });
    expect(model).toBe('claude-haiku-4-5');
  });

  it('drops a stale model the provider does not offer, falling back to its default', () => {
    const { model } = pickCliProvider(providers, { providerId: 'claude-code', model: 'gemini-2.5-pro' });
    expect(model).toBe('claude-opus-4-7');
  });

  it('errors when no CLI provider is configured', () => {
    const result = pickCliProvider({ ollama: providers.ollama }, {});
    expect(result.error).toMatch(/No enabled CLI provider/);
  });

  // A locally-backed provider's `models` array is a cached snapshot; the daemon
  // is the authority. Judging the pin against the record drops a model the user
  // just pulled and silently downgrades the run to the provider's default.
  it('honors a model pin on a local-runtime provider whose cached list omits it', () => {
    const local = cli('grok-ollama', {
      command: 'grok', ollamaBacked: true,
      models: ['qwen3-coder:30b'], defaultModel: 'qwen3-coder:30b',
    });
    const { model } = pickCliProvider([local], { providerId: 'grok-ollama', model: 'gemma3:27b' });
    expect(model).toBe('gemma3:27b');
  });

  // A provider that enumerates nothing has no catalog to validate against, so
  // the pin stands rather than collapsing to the provider default.
  it('honors a model pin on a provider that enumerates no models', () => {
    const bare = cli('bare-cli', { defaultModel: 'configured-default' });
    const { model } = pickCliProvider([bare], { providerId: 'bare-cli', model: 'anything-goes' });
    expect(model).toBe('anything-goes');
  });

  it('skips a retired provider defaultModel missing from an enumerated catalog', () => {
    const agy = cli('antigravity-cli', {
      command: 'agy',
      defaultModel: 'gemini-3.1-pro-high',
      mediumModel: 'gemini-4-neon-medium',
      models: ['antigravity-configured-default', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
    });
    expect(pickCliProvider([agy], { providerId: 'antigravity-cli' }).model).toBe('gemini-4-neon-medium');
    expect(pickCliProvider([{ ...agy, mediumModel: null }], { providerId: 'antigravity-cli' }).model).toBe('antigravity-configured-default');
  });
});

describe('runCliProviderPrompt', () => {
  it('refuses unknown safety profiles, unsupported commands, and extra arguments before spawning', async () => {
    for (const args of [
      { provider: cli('claude'), safetyProfile: 'unknown-profile' },
      { provider: cli('custom-agent'), safetyProfile: 'public-review-gate' },
      { provider: cli('claude'), safetyProfile: 'public-review-gate', extraArgs: ['--dangerously-skip-permissions'] },
    ]) {
      expect(await runCliProviderPrompt({ ...args, prompt: 'untrusted diff' })).toMatchObject({ error: expect.stringContaining('no enforced tool-free') });
    }
  });

  // #9409: a vendor with no enforced reviewer recipe (agy) falls back to its ordinary argv.
  it.skipIf(process.platform === 'win32')('strips blanket permission grants from the ordinary review fallback but keeps pins', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'review-cli-fallback-'));
    const command = join(dir, 'agy');
    await writeFile(command, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2) })));\nif (!process.stdin.readable) process.stdout.write(JSON.stringify({ args: process.argv.slice(2) }));', { mode: 0o755 });
    const result = await runCliProviderPrompt({
      provider: { ...cli('example-agy'), command, args: ['--dangerously-skip-permissions', '--yolo'] },
      model: 'pinned-model', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate', codeReview: true,
    }).finally(() => rm(dir, { recursive: true, force: true }));
    const argv = result.text || '';
    expect(result.error).toBeUndefined();
    expect(argv).not.toMatch(/skip-permissions|yolo/);
    expect(argv).toContain('pinned-model');
  });

  // #15260: a batched review is ~118 KiB of prompt through `--prompt-file /dev/stdin`. The stand-in drains fd 0 instead of opening /dev/stdin, which Linux refuses (ENXIO) for a socket stdin. A real
  // grok-4.7 call on a 118 KiB and a 131 KiB filler prompt ending in a sentinel echoed the
  // sentinel back, so the transport does not truncate; this pins PortOS's side of that
  // delivery, so a `complete: true` coverage claim means the CLI received every byte.
  it.skipIf(process.platform === 'win32')('delivers a long grok prompt to the CLI byte for byte', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'grok-long-prompt-'));
    const command = join(dir, 'grok');
    await writeFile(command, '#!/usr/bin/env node\nconst chunks = [];\nprocess.stdin.on("data", (chunk) => chunks.push(chunk));\nprocess.stdin.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); process.stdout.write(JSON.stringify({ bytes: Buffer.byteLength(text), tail: text.slice(-12) })); });', { mode: 0o755 });
    const prompt = `${'line of filler text for transport measurement\n'.repeat(3000)}END-SENTINEL`;
    const result = await runCliProviderPrompt({ provider: { ...cli('grok-cli'), command }, model: 'grok-4.7', prompt, cwd: dir })
      .finally(() => rm(dir, { recursive: true, force: true }));
    expect(prompt.length).toBeGreaterThan(128 * 1024);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.text)).toEqual({ bytes: Buffer.byteLength(prompt), tail: prompt.slice(-12) });
  });

  // #14391: the reviewer must receive only grok's final message so the strict
  // verdict parser sees bare JSON, not the transcript's other events.
  it.skipIf(process.platform === 'win32')('hands the code reviewer only the final message of a grok transcript', async () => {
    const result = await runGrokTranscript('review-grok-test-', [
      { type: 'thought', data: 'Reading the diff.' },
      { type: 'text', data: '{"verdict":"clean",' },
      { type: 'text', data: '"findings":[]}' },
      { type: 'end', stopReason: 'end_turn' },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('{"verdict":"clean","findings":[]}');
    expect(result.finishReason).toBe('stop');
    expect(result.streamFormat).toBeUndefined();
  });

  // A tool that escaped the no-tool denylist and was called may have read host
  // content into the verdict, so that run's answer must not be accepted.
  it.skipIf(process.platform === 'win32')('refuses a grok review whose no-tool run called a tool', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await runGrokTranscript('review-grok-call-test-', [
      { type: 'text', data: "I'll check the callers first." },
      { type: 'tool_call', toolName: 'example_new_tool' },
      { type: 'text', data: '{"verdict":"clean","findings":[]}' },
      { type: 'end', stopReason: 'end_turn' },
    ]);
    expect(result.error).toContain('example_new_tool');
    expect(result.text).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('example_new_tool'));
    warn.mockRestore();
  });

  // #14476: `--tools ''` left every grok tool enabled. The reviewer's child must
  // receive the no-tool allowlist and denylist in place of a saved `--tools`, and
  // the drift probe must name a tool grok still offers — but not an MCP server's
  // tool, which the denylist strands — and an allowlist grok ignored (#25656).
  it.skipIf(process.platform === 'win32')('removes every grok built-in tool and reports one that escapes the list', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'review-grok-tools-test-'));
    const command = join(dir, 'grok');
    const script = [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      "const events = [{ type: 'available_commands', tools: [] }, { type: 'available_commands', tools: ['example__navigate', 'example_new_tool'] }, { type: 'text', data: JSON.stringify(args) }];",
      "console.error('warning: --tools \"read_file\" names no tool, so other tools stay available');",
      "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(events.map((e) => JSON.stringify(e)).join('\\n')));",
    ].join('\n');
    await writeFile(command, script, { mode: 0o755 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await runCliProviderPrompt({
      provider: { ...cli('grok-cli'), command, args: ['--tools', 'run_terminal_command'] },
      model: 'grok-4.7', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate', codeReview: true,
    }).finally(() => rm(dir, { recursive: true, force: true }));
    const childArgs = JSON.parse(result.text);
    const denied = childArgs[childArgs.indexOf('--disallowed-tools') + 1].split(',');
    expect(denied).toEqual(expect.arrayContaining(['list_dir', 'read_file', 'grep', 'run_terminal_command', 'search_tool', 'use_tool', 'x_search', 'CallMcpTool', 'CreateGoal', 'SwitchMode']));
    expect(childArgs).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--no-subagents', '--disable-web-search']));
    expect(childArgs.flatMap((arg, i) => arg === '--tools' ? [childArgs[i + 1]] : [])).toEqual(['read_file']);
    const warnings = warn.mock.calls.map(([line]) => line);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('ignored the no-tool allowlist');
    expect(warnings[1]).toContain('example_new_tool');
    expect(warnings[1]).not.toContain('example__navigate');
    warn.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('enforces the shared no-tool argv and environment on an actual child', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'review-cli-test-'));
    const command = join(dir, 'claude');
    await writeFile(command, '#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), forgeToken: process.env.GH_TOKEN || null })));', { mode: 0o755 });
    const result = await runCliProviderPrompt({
      provider: { ...cli('example-claude'), command, args: ['--dangerously-skip-permissions', '--model', 'wrong-model'], envVars: { GH_TOKEN: 'example-secret' } },
      model: 'pinned-model', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate',
    }).finally(() => rm(dir, { recursive: true, force: true }));
    expect(result.partial).toBe(false);
    const child = JSON.parse(result.text);
    expect(child.args).toEqual(expect.arrayContaining(['--restricted', '--tools', '', '--model', 'pinned-model']));
    expect(child.args).not.toContain('--dangerously-skip-permissions');
    expect(child.args).not.toContain('wrong-model');
    expect(child.forgeToken).toBeNull();
  });

  // #7720: the tool-free reviewer spawn IS credential-bootstrap-wrapped, and
  // both halves of that have to hold at once — the harness must receive the
  // enforced recipe unchanged THROUGH the wrapper, and it must receive the
  // credential the wrapper mints, which a bare spawn could never give it.
  // Spawned bare, a bootstrap-only record answers "no matching provider is
  // authenticated" and the review gate waits out a round that never completes.
  it.skipIf(process.platform === 'win32')('runs the enforced no-tool recipe THROUGH the credential bootstrap, so the reviewer starts authenticated', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'review-cli-bootstrap-'));
    const { command, bootstrap } = await writeBootstrapFixture(dir);
    const provider = { ...cli('example-claude'), command,
      credentialBootstrap: { command: bootstrap, args: ['run'], argsSeparator: '--' } };
    const result = await runCliProviderPrompt({
      provider, model: 'pinned-model', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate',
    }).finally(() => rm(dir, { recursive: true, force: true }));
    expect(result.error).toBeUndefined();
    const child = JSON.parse(result.text);
    expect(child.args).toEqual(expect.arrayContaining(['--restricted', '--tools', '', '--model', 'pinned-model']));
    // The wrapper is an intermediary, not a way around the recipe.
    expect(child.args).not.toContain('--dangerously-skip-permissions');
    expect(child.wrapperToken).toBe('example-wrapper-token');
  });

  // The other credential shape: a bootstrap that PRINTS assignments rather than
  // exec'ing the harness. `resolveBootstrapEnv` materializes them separately —
  // the command never sees the prompt or the enforced argv — and only recognized
  // auth keys survive `buildCliChildEnv`.
  it.skipIf(process.platform === 'win32')('also delivers credentials a bootstrap prints rather than execs', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'review-cli-bootstrap-env-'));
    const { command, bootstrap } = await writeBootstrapFixture(dir);
    const provider = { ...cli('example-claude'), command, credentialBootstrap: { command: bootstrap, args: ['run'], argsSeparator: '--',
      envCommand: [process.execPath, '-e', 'console.log("ANTHROPIC_AUTH_TOKEN=example-token")'] } };
    const bootstrapEnv = await resolveBootstrapEnv(provider, { safetyProfile: 'public-review-gate' });
    const result = await runCliProviderPrompt({
      provider, bootstrapEnv, model: 'pinned-model', prompt: 'untrusted diff', cwd: dir, safetyProfile: 'public-review-gate',
    }).finally(() => rm(dir, { recursive: true, force: true }));
    expect(result.error).toBeUndefined();
    const child = JSON.parse(result.text);
    expect(child.args).toEqual(expect.arrayContaining(['--restricted', '--tools', '']));
    expect(child.auth).toBe('example-token');
  });

  it('rejects a missing command without spawning', async () => {
    const result = await runCliProviderPrompt({ provider: { id: 'x' }, prompt: 'hi' });
    expect(result.error).toMatch(/no command/i);
  });

  it('rejects an empty prompt without spawning', async () => {
    const result = await runCliProviderPrompt({ provider: cli('antigravity-cli'), prompt: '' });
    expect(result.error).toMatch(/non-empty/);
  });

  it('delivers the prompt via stdin and collects stdout', async () => {
    // A legacy gemini-cli test double with no model returns [] (no flags), so `cat`
    // simply echoes stdin back out — a clean end-to-end spawn test.
    const result = await runCliProviderPrompt({
      provider: { id: 'gemini-cli', type: 'cli', command: 'cat', args: [] },
      prompt: 'hello stdin world',
    });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('hello stdin world');
    expect(result.exitCode).toBe(0);
  });

  it('surfaces a spawn failure for a nonexistent binary', async () => {
    const result = await runCliProviderPrompt({
      provider: { id: 'gemini-cli', type: 'cli', command: 'this-binary-does-not-exist-xyz', args: [] },
      prompt: 'hi',
    });
    expect(result.error).toMatch(/Failed to spawn/);
  });

  it('settles cleanly when the child exits before reading stdin (no EPIPE crash)', async () => {
    // `true` exits 0 immediately and never drains stdin. Writing a large prompt
    // to its closed stdin would emit EPIPE — the helper must swallow that and
    // resolve via the close handler instead of throwing an unhandled error.
    const result = await runCliProviderPrompt({
      provider: { id: 'gemini-cli', type: 'cli', command: 'true', args: [] },
      prompt: 'x'.repeat(100000),
    });
    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(0);
  });

  it('spawns the resolveWindowsExecutable-resolved path when one is found (#1865)', async () => {
    // Force resolution to a real binary (resolved via `which`, so this works
    // regardless of the host's exact PATH layout) so the round-trip still
    // completes — proves the resolved path, not the bare provider.command,
    // is what actually gets spawned.
    const { execFileSync } = await import('./childProcess.js');
    const isWin = process.platform === 'win32';
    const catPath = isWin
      ? execFileSync('where', ['node']).toString().split(/\r?\n/)[0].trim()
      : execFileSync('which', ['cat']).toString().trim();
    vi.mocked(resolveWindowsExecutable).mockReturnValueOnce(catPath);
    const result = await runCliProviderPrompt({
      provider: {
        id: 'gemini-cli',
        type: 'cli',
        command: 'this-name-is-never-spawned-directly',
        args: isWin ? ['-e', 'process.stdin.pipe(process.stdout)'] : [],
      },
      prompt: 'resolved path round-trip',
    });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('resolved path round-trip');
    expect(result.exitCode).toBe(0);
  });

  it('settles a refused Windows batch launch as an error result, never a rejection (#12346)', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { pinPlatform } = await import('./testHelper.js');
    const dir = await mkdtemp(join(tmpdir(), 'cli-run-batch-'));
    const batch = join(dir, 'custom.bat');
    await writeFile(batch, '@echo off\r\necho %*\r\n');
    vi.mocked(resolveWindowsExecutable).mockReturnValueOnce(batch);
    const restorePlatform = pinPlatform('win32');
    try {
      const result = await runCliProviderPrompt({
        provider: { id: 'gemini-cli', type: 'cli', command: 'custom', args: [] },
        prompt: 'ignored',
        extraArgs: ['--note', 'a " & calc & " b'],
      });
      expect(result.error).toContain('WINDOWS_BATCH_ARG_UNSAFE');
      expect(result.exitCode).toBe(1);
    } finally {
      restorePlatform();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #5302: a non-zero exit that still printed is returned for parsing, but the
  // text may be truncated — callers gate destructive use on `partial === false`.
  describe('non-zero exit agreement', () => {
    const shell = { id: 'gemini-cli', type: 'cli', command: process.platform === 'win32' ? 'cmd' : 'sh' };
    const shellArgs = (script) => (process.platform === 'win32' ? ['/c', script] : ['-c', script]);

    it.skipIf(process.platform === 'win32')('flags stdout from a non-zero exit as partial and carries a stderr tail', async () => {
      const result = await runCliProviderPrompt({
        provider: shell,
        prompt: 'ignored',
        extraArgs: shellArgs('echo \'{"calendars":[\'; echo "rate limit reached" >&2; exit 3'),
      });
      expect(result.error).toBeUndefined();
      expect(result.text).toBe('{"calendars":[');
      expect(result.exitCode).toBe(3);
      expect(result.partial).toBe(true);
      expect(result.stderrTail).toContain('rate limit reached');
    });

    it.skipIf(process.platform === 'win32')('marks a clean exit as not partial', async () => {
      const result = await runCliProviderPrompt({
        provider: shell,
        prompt: 'ignored',
        extraArgs: shellArgs('echo ok'),
      });
      expect(result.partial).toBe(false);
      expect(result.exitCode).toBe(0);
    });

    it.skipIf(process.platform === 'win32')('still errors on a non-zero exit with no stdout, exposing the tail', async () => {
      const result = await runCliProviderPrompt({
        provider: shell,
        prompt: 'ignored',
        extraArgs: shellArgs('echo "boom" >&2; exit 4'),
      });
      expect(result.error).toContain('boom');
      expect(result.exitCode).toBe(4);
      expect(result.stderrTail).toContain('boom');
      expect(result.partial).toBeUndefined();
    });
  });
});

// #7496. With a credentialBootstrap provider the direct child is the user's
// bootstrap CLI, not the harness, and `<bootstrap> run <harness> -- <args>` is
// the shape of a supervising PARENT. Stop/timeout is a safety control, so the
// timeout must take down the harness behind the wrapper, not just the wrapper.
describe('runCliProviderPrompt — credential-bootstrap process-group teardown', () => {
  // `sh -c cat <harnessId>` runs `cat` with $0 set to the harness id, so the
  // stdin round-trip still works through a real bootstrap-shaped wrap.
  const bootstrapProvider = {
    id: 'gemini-cli',
    type: 'cli',
    command: 'cat',
    args: [],
    credentialBootstrap: { command: 'sh', args: ['-c', 'cat'] },
  };

  // A wrapper that survives SIGTERM without forwarding it, over a live
  // grandchild whose pid it prints. The trap is a no-op handler because a trap
  // of "" would set SIG_IGN, which the grandchild inherits. It is installed
  // AFTER the fork: a child forked under it keeps the handler until it execs
  // `sleep`, and a group SIGTERM landing in that window is lost.
  const signalDeafBootstrap = { command: 'sh', args: ['-c', 'sleep 30 & trap ":" TERM; echo $!; wait'] };

  it.skipIf(process.platform === 'win32')('round-trips the prompt through the bootstrap wrapper', async () => {
    const result = await runCliProviderPrompt({ provider: bootstrapProvider, prompt: 'wrapped round-trip' });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('wrapped round-trip');
  });

  it('cancels a pre-aborted call before dispatch', async () => {
    const result = await runCliProviderPrompt({
      provider: cli('example-missing-cli'), prompt: 'example prompt', signal: AbortSignal.abort(),
    });
    expect(result).toEqual({ error: 'Provider call cancelled' });
  });

  it.skipIf(process.platform === 'win32').each([
    ['unwrapped CLI', cli('example-cli', { command: 'sh', args: ['-c', 'echo $$; exec sleep 30'] })],
    ['wrapped harness', { ...bootstrapProvider, credentialBootstrap: signalDeafBootstrap }],
  ])('terminates the %s on abort', async (_kind, provider) => {
    const controller = new AbortController();
    let pid;
    let output = '';
    try {
      const result = await runCliProviderPrompt({
        provider, prompt: 'example prompt', signal: controller.signal, timeoutMs: 3000,
        onData: (chunk, stream) => {
          if (stream !== 'stdout') return;
          output += chunk;
          if (!output.includes('\n')) return;
          pid = Number(output.trim());
          controller.abort();
        },
      });
      expect(result.error).toBe('Provider call cancelled');
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false));
    } finally {
      if (pid > 0 && isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  // The end-to-end proof of the whole change: a wrapper that IGNORES SIGTERM
  // and leaves a live grandchild is exactly the shape the issue describes.
  // Under the old per-pid kill the `sleep` outlived the run; the group kill
  // reaps it with its parent.
  it.skipIf(process.platform === 'win32')('takes the harness down with the wrapper on timeout', async () => {
    const result = await runCliProviderPrompt({
      provider: {
        id: 'gemini-cli',
        type: 'cli',
        command: 'stand-in-harness',
        args: [],
        credentialBootstrap: signalDeafBootstrap,
      },
      prompt: 'ignored',
      timeoutMs: 300,
    });

    expect(result.error).toMatch(/timed out/);
    const grandchildPid = Number(result.text.trim());
    expect(Number.isInteger(grandchildPid)).toBe(true);

    // Signal 0 probes for existence without delivering anything. The group
    // SIGTERM has to have reached the `sleep`, not just the trapping wrapper.
    const reaped = await vi.waitFor(() => expect(isProcessAlive(grandchildPid)).toBe(false), { timeout: 5_000 })
      .then(() => true, () => false);
    if (!reaped) process.kill(grandchildPid, 'SIGKILL');
    expect(reaped).toBe(true);
  });
});

// #27848. Real processes on a fake clock: only the grace period is simulated.
describe.skipIf(process.platform === 'win32')('runCliProviderPrompt — SIGKILL escalation', () => {
  const GRACE_MS = 5000;
  // Each harness prints its pid once its SIGTERM behavior is in place, then lets
  // go of the output pipes, so a wrapper that dies first closes the child while
  // the harness is still in the group.
  const IGNORES_SIGTERM = 'trap "" TERM; echo $$; exec sleep 30 >/dev/null 2>&1';
  const EXITS_ON_SIGTERM = 'echo $$; exec sleep 30 >/dev/null 2>&1';
  const EXITS_AFTER_CLEANUP = 'sleep 30 >/dev/null 2>&1 & trap "sleep 0.2; exit" TERM; echo $$; exec >/dev/null 2>&1; wait';
  // Forks the harness before anything installs a trap, and dies on SIGTERM.
  const wrapper = { credentialBootstrap: { command: 'sh', args: ['-c', '"$0" "$@" & wait'] } };

  let warn;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Runs the harness and ends the call. The clock does not move after that, so
  // awaiting the result here proves it did not wait for the grace period.
  async function endCall(script, wrapped, reason) {
    const controller = new AbortController();
    const started = Promise.withResolvers();
    let output = '';
    const call = runCliProviderPrompt({
      provider: cli('example-cli', { command: 'sh', args: ['-c', script], ...(wrapped ? wrapper : {}) }),
      prompt: 'example prompt', signal: controller.signal, timeoutMs: 1000,
      onData: (chunk, stream) => {
        if (stream !== 'stdout') return;
        output += chunk;
        if (output.includes('\n')) started.resolve(Number(output.trim()));
      },
    });
    const closed = once(vi.mocked(spawn).mock.results.at(-1).value, 'close');
    const pid = await started.promise;
    if (reason === 'abort') controller.abort();
    else vi.advanceTimersByTime(1000);
    return { pid, closed, result: await call };
  }

  it.each([
    ['unwrapped CLI', 'timeout', false],
    ['unwrapped CLI', 'abort', false],
    ['wrapped harness', 'timeout', true],
    ['wrapped harness', 'abort', true],
  ])('kills the %s that ignores SIGTERM when the grace period ends (%s)', async (_kind, reason, wrapped) => {
    const { pid, closed, result } = await endCall(IGNORES_SIGTERM, wrapped, reason);
    try {
      expect(result.error).toBe(reason === 'abort' ? 'Provider call cancelled' : 'Provider call timed out after 1000ms');
      if (wrapped) await closed;
      vi.advanceTimersByTime(GRACE_MS - 1);
      expect(isProcessAlive(pid)).toBe(true);
      expect(warn).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sh ignored SIGTERM'));
    } finally {
      if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  it.each([
    ['unwrapped CLI', EXITS_ON_SIGTERM, false],
    ['wrapped harness', EXITS_ON_SIGTERM, true],
    ['wrapped harness, after its wrapper,', EXITS_AFTER_CLEANUP, true],
  ])('never sends SIGKILL when the %s exits on SIGTERM', async (_kind, script, wrapped) => {
    const kill = vi.spyOn(process, 'kill');
    const { pid, closed } = await endCall(script, wrapped, 'timeout');
    try {
      await closed;
      // Each retry moves the clock 50ms, so this must end within the grace period.
      await vi.waitFor(() => {
        expect(isProcessAlive(pid)).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      }, { timeout: 4000, interval: 50 });
      vi.advanceTimersByTime(GRACE_MS);
      expect(kill).not.toHaveBeenCalledWith(expect.anything(), 'SIGKILL');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});

describe('runCliProviderPrompt — synchronous spawn failure (#10273)', () => {
  it.skipIf(process.platform === 'win32')('resolves a sanitized E2BIG failure for an argv-delivered oversized prompt, releasing prompt resources', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'portos-e2big-'));
    try {
      // Antigravity delivers the prompt as the --print argv VALUE (no stdin).
      const command = join(dir, 'agy');
      await writeFile(command, '#!/bin/sh\necho ok\n', { mode: 0o755 });
      const provider = cli('agy', { command });
      const secret = 'SECRET-PROMPT-BODY';
      const result = await runCliProviderPrompt({ provider, prompt: secret + 'x'.repeat(3_000_000), cwd: dir, timeoutMs: 10000 });
      expect(result).toMatchObject({ code: 'E2BIG' });
      expect(result.error).toMatch(/too large/i);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.error.length).toBeLessThan(300);

      // Negative control: a normal prompt through the same provider launches.
      const ok = await runCliProviderPrompt({ provider, prompt: 'hello', cwd: dir, timeoutMs: 10000 });
      expect(ok).toMatchObject({ text: 'ok', exitCode: 0, partial: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
