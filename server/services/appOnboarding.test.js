import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm, readFile, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { runPrivateAppLaunch } from '../scripts/privateAppLaunch.js';
import { PRIVATE_LAUNCH_RUNNER_PATH } from '../lib/privateLaunchState.js';
import {
  verifiedPrivateBinding, inspectAppOnboarding, configureAppOnboarding, privateLaunchOptions,
  verifyAppOnboarding, privateLaunchPresentation, queueAppOnboardingPr, disableAppOnboarding, resolvePrivateAppRuntime,
} from './appOnboarding.js';

const address = '100.64.0.50';
const dns = 'example-device.example-tailnet.ts.net';
const port = 5701;
const config = `module.exports = { apps: [{ name: 'fixture-app', cwd: '.', script: 'serve.js', env: { PORT: ${port} } }] };`;
const server = `import http from 'node:http';
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 5701;
http.createServer((req, res) => res.end('hello')).listen(PORT, HOST);
`;
let root, app, deps;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'app-onboarding-fixture-')));
  app = { id: 'fixture-app-id', type: 'express', repoPath: root, uiPort: port, pm2ProcessNames: ['fixture-app'] };
  deps = {
    status: vi.fn(async () => ({ running: true, dnsName: dns, magicDnsSuffix: 'example-tailnet.ts.net', selfIps: [address] })),
    interfaces: vi.fn(() => ({ tunnel: [{ address, internal: false }] })),
    getApps: vi.fn(async () => [app]),
    readRevision: vi.fn(async () => 'a'.repeat(40)),
    getStatus: vi.fn(async () => ({ status: 'online', pid: 123, cwd: root })),
    checkListener: vi.fn(async () => true),
    fetch: vi.fn(async () => ({ status: 200 })),
    acquireGate: vi.fn(async () => async () => {}),
    listenerAbsent: vi.fn(async () => true),
    pm2: { deleteApp: vi.fn(async () => ({ success: true })), removeSavedPrivateLaunch: vi.fn(async () => {}), getAppStatusStrict: vi.fn() },
    apps: { getAppById: vi.fn(async () => app), updateApp: vi.fn(async () => app), notifyAppsChanged: vi.fn() },
  };
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function setup() {
  await writeFile(join(root, 'ecosystem.config.cjs'), config);
  await writeFile(join(root, 'serve.js'), server);
}
async function configured() {
  await setup();
  const plan = await inspectAppOnboarding(app, deps);
  expect(plan.status).toBe('ready');
  app.privateLaunchPolicy = plan.policy;
  deps.getStatus.mockResolvedValue({ status: 'online', pid: 123, cwd: root, script: PRIVATE_LAUNCH_RUNNER_PATH, args: [app.id, plan.token] });
  return plan;
}

describe('private onboarding', () => {
  it('requires an actual self IP on a non-loopback interface', async () => {
    expect(await verifiedPrivateBinding(deps)).toEqual({ host: address, dnsName: dns });
    deps.interfaces.mockReturnValue({ other: [{ address: '100.64.0.99' }] });
    expect(await verifiedPrivateBinding(deps)).toBeNull();
    deps.interfaces.mockReturnValue({ other: [{ address, internal: true }] });
    expect(await verifiedPrivateBinding(deps)).toBeNull();
  });

  it('inspects missing configurations without writing anything and preserves existing config', async () => {
    expect((await inspectAppOnboarding(app, deps)).status).toBe('needs-pm2');
    await setup();
    const plan = await inspectAppOnboarding(app, deps);
    expect(plan).toMatchObject({ status: 'ready', url: 'http://' + address + ':' + port + '/' });
    expect(await readFile(join(root, 'ecosystem.config.cjs'), 'utf8')).toBe(config);
    expect(deps.apps.updateApp).not.toHaveBeenCalled();
  });

  it.each([
    ['wildcard bind', server.replace('HOST);', "'0.0.0.0');")],
    ['unrelated port', server.replace('listen(PORT, HOST)', 'listen(5799, HOST)')],
    ['repo-root file serving', server + "\nconst ROOT = resolve(process.cwd()); createReadStream(ROOT);"],
    ['multiple listener', server + "\nother.listen(5702, '0.0.0.0');"],
  ])('holds %s rather than widening the listener', async (_label, source) => {
    await setup();
    await writeFile(join(root, 'serve.js'), source);
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  });

  it('supports a fixed-port Vite config only in the selected process working directory', async () => {
    await writeFile(join(root, 'ecosystem.config.cjs'), "module.exports = { apps: [{ name: 'fixture-app', cwd: '.', script: 'npm', args: 'run dev' }] };");
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
    await writeFile(join(root, 'vite.config.js'), "export default { server: { host: process.env.HOST || '127.0.0.1', port: 5701, strictPort: true } };");
    expect((await inspectAppOnboarding(app, deps)).status).toBe('ready');
    await writeFile(join(root, 'vite.config.ts'), "export default {};");
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  });

  it('does not follow a repository symlink or pick a competing ecosystem', async () => {
    await setup();
    await writeFile(join(root, 'ecosystem.config.js'), config);
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
    await rm(join(root, 'ecosystem.config.js'));
    await rm(join(root, 'serve.js'));
    await symlink(join(root, 'ecosystem.config.cjs'), join(root, 'serve.js'));
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  });

  it('rejects every already registered port or PM2 name', async () => {
    await setup();
    deps.getApps.mockResolvedValue([app, { id: 'other', uiPort: port }]);
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
    deps.getApps.mockResolvedValue([app, { id: 'other', pm2ProcessNames: ['fixture-app'] }]);
    expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  });

  it('saves only the locally pinned compatibility plan, and revalidates changes', async () => {
    await setup();
    const plan = await inspectAppOnboarding(app, deps);
    expect((await configureAppOnboarding(app, plan.token, deps)).status).toBe('configured');
    expect(deps.apps.updateApp).toHaveBeenCalledWith(app.id, { privateLaunchPolicy: plan.policy }, { expectedPrivateLaunchIdentity: app });
    app.privateLaunchPolicy = plan.policy;
    expect(await privateLaunchOptions(app, deps)).toEqual({ privateHost: address, privateAppId: app.id, privateLaunchToken: plan.token });
    deps.readRevision.mockResolvedValueOnce('b'.repeat(40));
    await expect(privateLaunchOptions(app, deps)).rejects.toThrow('refreshed onboarding plan');
    await writeFile(join(root, 'serve.js'), server + '\n// changed');
    await expect(privateLaunchOptions(app, deps)).rejects.toThrow('refreshed onboarding plan');
    await expect(configureAppOnboarding(app, plan.token, deps)).rejects.toThrow('no longer current');
  });

  it('does not start a process name held by another checkout', async () => {
    await configured();
    deps.getStatus.mockResolvedValue({ status: 'online', pid: 123, cwd: tmpdir() });
    await expect(privateLaunchOptions(app, deps)).rejects.toThrow('PM2 process identity');
    const verify = await verifyAppOnboarding(app, deps);
    expect(verify.reachable).toBe(false);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('only verifies an online process with matching listener and successful exact HTTP response', async () => {
    const plan = await configured();
    deps.getStatus.mockResolvedValue({ status: 'stopped', cwd: root });
    expect((await verifyAppOnboarding(app, deps)).reachable).toBe(false);
    expect(deps.fetch).not.toHaveBeenCalled();
    deps.getStatus.mockResolvedValue({ status: 'online', pid: 123, cwd: root, script: PRIVATE_LAUNCH_RUNNER_PATH, args: [app.id, plan.token] });
    deps.checkListener.mockResolvedValueOnce(false);
    expect((await verifyAppOnboarding(app, deps)).reachable).toBe(false);
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.pm2.deleteApp).toHaveBeenCalledWith('fixture-app', undefined);
    expect(await privateLaunchPresentation(app, deps)).toEqual({ privateLaunchEnabled: true, privateLaunchHost: null });
    expect((await verifyAppOnboarding(app, deps)).reachable).toBe(true);
    expect(await privateLaunchPresentation(app, deps)).toEqual({ privateLaunchEnabled: true, privateLaunchHost: address });
    deps.checkListener.mockResolvedValueOnce(false);
    expect(await privateLaunchPresentation(app, deps)).toEqual({ privateLaunchEnabled: true, privateLaunchHost: null });
    expect(deps.checkListener).toHaveBeenCalledWith({ host: address, port, pid: 123 });
    expect(deps.fetch).toHaveBeenCalledWith('http://' + address + ':' + port + '/', expect.objectContaining({
      method: 'HEAD', credentials: 'omit', redirect: 'manual',
    }));
    deps.fetch.mockResolvedValue({ status: 302 });
    expect((await verifyAppOnboarding(app, deps)).reachable).toBe(false);
  });

  it('revalidates persisted policy at the PM2 runner boundary, including revocation and source changes', async () => {
    const plan = await configured();
    const readRegistry = vi.fn(async () => [app]);
    expect(await resolvePrivateAppRuntime(app.id, plan.token, { ...deps, readRegistry })).toMatchObject({
      host: address, runtime: { launcher: { kind: 'node', file: 'serve.js' }, port },
    });
    app.privateLaunchPolicy = { ...plan.policy, revoking: true };
    expect(await resolvePrivateAppRuntime(app.id, plan.token, { ...deps, readRegistry })).toBeNull();
    app.privateLaunchPolicy = plan.policy;
    await writeFile(join(root, 'serve.js'), server + '\n// modified');
    expect(await resolvePrivateAppRuntime(app.id, plan.token, { ...deps, readRegistry })).toBeNull();
  });

  it('durably revokes before deleting registration and removing saved entries; clears policy last', async () => {
    const plan = await configured();
    deps.pm2.getAppStatusStrict.mockResolvedValueOnce({ status: 'online', pid: 123, cwd: root, script: PRIVATE_LAUNCH_RUNNER_PATH, args: [app.id, plan.token] })
      .mockResolvedValueOnce({ status: 'not_found' });
    await disableAppOnboarding(app, deps);
    expect(deps.apps.updateApp).toHaveBeenNthCalledWith(1, app.id, { privateLaunchPolicy: { ...plan.policy, revoking: true } });
    expect(deps.pm2.deleteApp).toHaveBeenCalledWith('fixture-app', undefined);
    expect(deps.pm2.removeSavedPrivateLaunch).toHaveBeenCalledWith(app.id, 'fixture-app', undefined);
    expect(deps.apps.updateApp).toHaveBeenNthCalledWith(2, app.id, { privateLaunchPolicy: null });
    expect(deps.apps.updateApp.mock.invocationCallOrder[0]).toBeLessThan(deps.pm2.deleteApp.mock.invocationCallOrder[0]);
    expect(deps.pm2.removeSavedPrivateLaunch.mock.invocationCallOrder[0]).toBeLessThan(deps.apps.updateApp.mock.invocationCallOrder[1]);
  });
});

describe('portable onboarding PR tasks', () => {
  it('pins the selected fork/upstream independently and never embeds local details', async () => {
    app.contributionMode = 'upstream';
    const upstream = { repoSpec: 'github.com/maintainers/example', repositoryId: 2, branch: 'main' };
    const origin = { repoSpec: 'github.com/contributor/example', repositoryId: 1, branch: 'main' };
    deps.git = { isRepo: vi.fn(async () => true) };
    deps.repositories = {
      resolveAppContributionTarget: vi.fn(async () => ({ origin, upstream })),
      pinAppForkOperation: vi.fn(async () => ({ contributionModeAtQueue: 'origin', contributionTargetAtQueue: { originRepo: origin.repoSpec } })),
    };
    deps.tasks = { addTask: vi.fn(async () => ({ id: 'fixture-task' })) };
    await queueAppOnboardingPr(app, 'upstream', deps);
    expect(deps.tasks.addTask).toHaveBeenLastCalledWith(expect.objectContaining({
      app: app.id, useWorktree: true, openPR: true, prCompletion: 'leave-open',
      metadata: { contributionModeAtQueue: 'upstream', contributionTargetAtQueue: { originRepo: origin.repoSpec, upstreamRepo: upstream.repoSpec, originId: 1, upstreamId: 2, baseBranch: 'main' } },
    }), 'user');
    await queueAppOnboardingPr(app, 'origin', deps);
    const task = deps.tasks.addTask.mock.lastCall[0];
    expect(task.metadata.contributionModeAtQueue).toBe('origin');
    expect(task.prompt).not.toContain(root);
    expect(task.prompt).not.toContain(address);
    expect(task.prompt).not.toContain(dns);
    expect(deps.repositories.pinAppForkOperation).toHaveBeenCalledWith(app);
  });
});

it('pins an actual local Git revision and allows only the inspected uncommitted startup files', async () => {
  await setup();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const emptyConfig = join(root, '.fixture-git-config');
  await writeFile(emptyConfig, '');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig };
  const git = (...args) => run('git', ['-c', 'core.hooksPath=' + join(root, 'empty-hooks'), ...args], { cwd: root, env });
  await git('init', '-q');
  await git('add', 'serve.js', '.fixture-git-config');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  delete deps.readRevision;
  const plan = await inspectAppOnboarding(app, deps);
  expect(plan.status).toBe('ready');
  app.privateLaunchPolicy = plan.policy;
  await writeFile(join(root, 'new-unreviewed.js'), 'export default 1;');
  expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  await rm(join(root, 'new-unreviewed.js'));
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'New revision');
  expect((await inspectAppOnboarding(app, deps)).status).toBe('ready');
  await expect(privateLaunchOptions(app, deps)).rejects.toThrow('refreshed onboarding plan');
});


it('starts the approved app through the runner even with inherited app PORT, but refuses PortOS listener overrides', async () => {
  vi.stubEnv('PORT', '5555');
  vi.stubEnv('PORTOS_HTTP_PORT', '5709');
  const plan = await configured();
  expect(plan.policy.portosRuntimePorts).toEqual([5555, 5709]);
  vi.stubEnv('PORT', String(port)); // PM2 app environment, not the PortOS API port.
  vi.stubEnv('PORTOS_HTTP_PORT', String(port));
  const readRegistry = async () => [app];
  const resolved = await resolvePrivateAppRuntime(app.id, plan.token, { ...deps, readRegistry });
  expect(resolved?.runtime.port).toBe(port);
  const runtimeProcess = Object.assign(new EventEmitter(), {
    env: { PORT: String(port) }, platform: 'darwin', execPath: '/fixture/node', send: vi.fn(),
  });
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  const launch = vi.fn(() => child);
  const check = vi.fn(async () => { setTimeout(() => child.emit('close', 0), 5); return 'ready'; });
  expect(await runPrivateAppLaunch(app.id, plan.token, {
    runtimeProcess, launch, check, acquireGate: deps.acquireGate, waitGroup: vi.fn(async () => true),
    resolveRuntime: (id, token) => resolvePrivateAppRuntime(id, token, { ...deps, readRegistry }),
  })).toBe(0);
  expect(launch).toHaveBeenCalledWith('/fixture/node', [join(root, 'serve.js')], expect.objectContaining({
    env: { HOST: address, PORT: String(port) },
  }));
  expect(runtimeProcess.send).toHaveBeenCalledWith('ready');
  // The real PortOS API-side inspection, unlike the runner, must still
  // reserve its current override. A changed host port requires reapproval.
  expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  vi.stubEnv('PORT', '5555');
  vi.stubEnv('PORTOS_HTTP_PORT', '5709');
  deps.getApps.mockResolvedValue([app, { id: 'portos-default', uiPort: port }]);
  expect((await inspectAppOnboarding(app, deps)).status).toBe('manual');
  expect(await resolvePrivateAppRuntime(app.id, plan.token, { ...deps, readRegistry: async () => [app, { id: 'portos-default', uiPort: port }] })).toBeNull();
});
