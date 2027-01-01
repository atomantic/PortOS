import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const blender = vi.hoisted(() => ({ executable: null, mode: 'trusted-local', candidates: [] }));
vi.mock('../codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: async () => ({
    executionMode: blender.mode, tools: { blender: { executable: blender.executable, engine: 'CYCLES' } }, lanes: { blender: { ready: true, reason: null } },
  }),
}));
vi.mock('../softwareInventory.js', () => ({ getInstalledBlenderCandidates: async () => blender.candidates }));

const { __resetBlenderAgentReadinessForTests, checkBlenderAgentReadiness, knownBlenderAgentReadiness, prepareBlenderAgentPreflight } = await import('./agentReadiness.js');

// Real processes: a stand-in Blender and a stand-in `codex sandbox` that marks what it starts, as the real sandbox changes what Blender sees.
let root;
let calls;
const script = (name, body) => {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};
const OK = 'echo "Blender 5.3.0"; echo "PORTOS_BLENDER_READY 5.3.0"';
const installBlender = (body) => { blender.executable = script('Blender', `echo "blender \${INSIDE:-host} $PWD" >> "${calls}"\n${body}`); };
const installCodex = (body = 'export INSIDE=sandbox; while [ "$1" != "--" ]; do shift; done; shift; exec "$@"') =>
  script('codex', `echo "codex $*" >> "${calls}"\n${body}`);
const codex = (args = ['--sandbox', 'workspace-write'], id = 'codex-example') =>
  ({ id, type: 'tui', command: 'codex', args, envVars: { PATH: `${root}:/usr/bin:/bin`, CODEX_HOME: join(root, 'codex-home') } });
const log = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
const scratchLeft = () => readdirSync(tmpdir()).filter((name) => name.startsWith('portos-blender-agent-'));

// The stand-ins are shell scripts.
describe.skipIf(process.platform === 'win32')('Blender readiness in an agent execution context', () => {
  let before;
  beforeEach(() => {
    before = scratchLeft();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-agent-blender-test-')));
    calls = join(root, 'calls.log');
    Object.assign(blender, { executable: null, mode: 'trusted-local', candidates: [] });
    __resetBlenderAgentReadinessForTests();
    mkdirSync(join(root, 'codex-home'));
    installCodex();
  });
  afterEach(() => {
    // Every run's scratch is gone, whatever it ended as.
    expect(scratchLeft().filter((name) => !before.includes(name))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it('runs the fixed script on the host and then in the sandbox mode the launch carries', async () => {
    installBlender(OK);
    const readiness = await checkBlenderAgentReadiness(codex(['--sandbox', 'workspace-write', '-c', 'model="example"']));
    expect(readiness).toMatchObject({
      status: 'ready', outcome: 'ready', host: { outcome: 'ready', version: '5.3.0' },
      route: { providerId: 'codex-example', harness: 'codex', mode: 'workspace-write', launch: 'terminal' },
    });
    const [host, launch, inside] = log();
    expect(host).toMatch(/^blender host /);
    expect(launch).toMatch(/^codex sandbox -c sandbox_mode="workspace-write" -- \S+\/Blender --background --factory-startup --disable-autoexec /);
    expect(inside).toMatch(/^blender sandbox .*portos-blender-agent-/);
    expect(JSON.stringify(readiness)).not.toContain(root);
  });

  it('calls a sandbox-only crash an incompatibility, tells the agent what remains, and never reports success', async () => {
    installBlender(`[ -n "$INSIDE" ] && exit 139\n${OK}`);
    const { readiness, guidance } = await prepareBlenderAgentPreflight({
      task: { id: 'task-example', description: 'Example', metadata: { needsBlender: true } }, provider: codex(),
    });
    expect(readiness).toMatchObject({ status: 'incompatible', outcome: 'crashed', exitCode: 139, signal: 'SIGSEGV', host: { outcome: 'ready', version: '5.3.0' } });
    expect(guidance).toContain('execution-context incompatibility, not a broken Blender install');
    expect(guidance).toMatch(/Do not reinstall Blender, and do not change a sandbox, approval, permission or Trusted local setting/);
    expect(guidance).toMatch(/portable GLB/);
    expect(guidance).toMatch(/POST \/api\/blender-checks/);
    expect(guidance).not.toMatch(/You can start it directly/);
    blender.mode = 'contained';
    const blocked = await prepareBlenderAgentPreflight({ task: { id: 'task-example', metadata: { needsBlender: true } }, provider: codex() });
    expect(blocked.guidance).toMatch(/not available either: .*Trusted local mode.*Only the operator can change that/);
    expect(await prepareBlenderAgentPreflight({ task: { id: 'task-other', description: 'Fix a typo', metadata: {} }, provider: codex() })).toBeNull();
  });

  it('blames the host when Blender fails there too, and does not enter the sandbox', async () => {
    installBlender('exit 1');
    expect(await checkBlenderAgentReadiness(codex())).toMatchObject({ status: 'unavailable', outcome: 'exited', exitCode: 1, host: { outcome: 'exited' } });
    expect(log()).toHaveLength(1);
    blender.executable = null;
    expect(await checkBlenderAgentReadiness(codex())).toMatchObject({ status: 'unavailable', outcome: 'not-installed', summary: 'Blender was not found on this computer.' });
  });

  it('is unsure, not negative, when the sandbox itself starts nothing or PortOS cannot repeat it', async () => {
    installBlender(OK);
    installCodex('exit 2');
    expect(await checkBlenderAgentReadiness(codex())).toMatchObject({ status: 'unverified', host: { outcome: 'ready' } });
    expect(await checkBlenderAgentReadiness({ id: 'cursor-example', type: 'tui', command: 'cursor-agent', args: [] })).toMatchObject({ status: 'unverified', route: { mode: 'unknown' } });
    const claude = { id: 'claude-example', type: 'tui', command: 'claude', args: [], envVars: { CLAUDE_CONFIG_DIR: join(root, 'claude') } };
    expect(await checkBlenderAgentReadiness(claude)).toMatchObject({ status: 'ready', route: { mode: 'none' } });
    mkdirSync(join(root, 'claude'));
    writeFileSync(join(root, 'claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }));
    expect(await checkBlenderAgentReadiness(claude)).toMatchObject({ status: 'unverified', route: { mode: 'unknown' } });
  });

  it('remembers an answer per tool, harness and sandbox, and drops it when any of them changes', async () => {
    installBlender(OK);
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
    expect(log()).toHaveLength(0);
    await Promise.all([checkBlenderAgentReadiness(codex()), checkBlenderAgentReadiness(codex())]);
    expect(log()).toHaveLength(3);
    // Another provider with the same command and sandbox gets the same answer under its own name.
    expect(await knownBlenderAgentReadiness(codex(undefined, 'codex-other'))).toMatchObject({ status: 'ready', route: { providerId: 'codex-other' } });
    expect(await knownBlenderAgentReadiness(codex(['--sandbox', 'read-only']))).toBeNull();
    await checkBlenderAgentReadiness(codex());
    expect(log()).toHaveLength(3);
    await checkBlenderAgentReadiness(codex(), { refresh: true });
    expect(log()).toHaveLength(6);

    writeFileSync(join(root, 'codex-home', 'config.toml'), 'model = "example"\n');
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
    await checkBlenderAgentReadiness(codex());
    installCodex('exit 2 # a different build of the harness');
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
    await checkBlenderAgentReadiness(codex());
    installBlender(`${OK} # updated`);
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
  });

  it('ends a stalled or canceled check and does not remember it', async () => {
    installBlender(`[ -n "$INSIDE" ] && exec sleep 30\n${OK}`);
    expect(await checkBlenderAgentReadiness(codex(), { timeoutMs: 1500 })).toMatchObject({ status: 'incompatible', outcome: 'timed-out' });
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
    const cancel = new AbortController();
    const canceled = checkBlenderAgentReadiness(codex(), { signal: cancel.signal });
    await vi.waitFor(() => expect(log().filter((line) => line.startsWith('blender sandbox'))).toHaveLength(2), 5000);
    cancel.abort();
    expect(await canceled).toMatchObject({ status: 'unverified', outcome: 'canceled' });
    expect(await knownBlenderAgentReadiness(codex())).toBeNull();
  });
});
