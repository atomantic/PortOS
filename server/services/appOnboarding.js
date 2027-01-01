/** Preview and authorize a local private-launch setting independently of portable PM2 repository changes. */
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { realpath, stat, readFile, lstat } from 'node:fs/promises';
import { join, resolve, isAbsolute, relative, sep } from 'node:path';
import { sha256Text } from '../lib/fileCore.js';
import { isPathInsideDir } from '../lib/pathSafety.js';
import { isBrowserUnsafePort } from '../lib/browserUnsafePorts.js';
import { isTailnetPeer } from '../lib/tailnetPeer.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { PORTS } from '../lib/ports.js';
import { APP_REGISTRY_PATH, PRIVATE_LAUNCH_RUNNER_PATH, privateLaunchPolicyMatches, readPrivateLaunchRegistry, acquirePrivateLaunchGate } from '../lib/privateLaunchState.js';
import { verifyPrivateListener, inspectOwnedPrivateListeners, privateListenerAbsent } from '../lib/privateListener.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { EIDOVERSE_PROCESS_NAME } from '../lib/eidoverse/eidoverseProcessIdentity.js';
import { isStandardizable, ECOSYSTEM_CONFIG_FILENAMES } from './streamingDetect.js';
import { usesAppLifecycle, usesPm2 } from './appProcessTypes.js';
import { inspectPrivateEcosystem, nodeSupportsPrivateHost, privateLauncher, viteSupportsPrivateHost } from '../lib/appPrivateLaunch.js';
import { VITE_CONFIG_FILENAMES, parseAllowedHosts, hostIsAllowed } from '../lib/viteAllowedHosts.js';
import { ServerError } from '../lib/errorHandler.js';

const verifiedLaunches = new Map();
const MAX_SOURCE = 128 * 1024;
const manual = message => ({ status: 'manual', message });
const unsupported = app => app?.id === PORTOS_APP_ID || !app?.repoPath || app.archived
  || usesAppLifecycle(app) || !usesPm2(app.type) || !isStandardizable(app.type)
  || app.pm2ProcessNames?.includes(EIDOVERSE_PROCESS_NAME);

async function presentConfigs(root, names) {
  try {
    return (await Promise.all(names.map(async name => {
      try { await lstat(join(root, name)); return name; }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }))).filter(Boolean);
  } catch { return null; }
}

async function containedRead(root, filename) {
  const absolute = resolve(root, filename);
  if (isAbsolute(filename) || !isPathInsideDir(root, absolute)) return null;
  const real = await realpath(absolute).catch(() => null);
  if (!real || !isPathInsideDir(root, real) || !(await lstat(absolute).catch(() => null))?.isFile()) return null;
  const info = await stat(real).catch(() => null);
  if (!info?.isFile() || info.size > MAX_SOURCE) return null;
  return readFile(real, 'utf8').catch(() => null);
}

/** Both the daemon's own assigned IP and the actual local interface must
 * attest the same CGNAT IPv4 address; never accept arbitrary subnet inputs. */
export async function verifiedPrivateBinding({ status = getTailscaleStatus, interfaces = networkInterfaces, force = false } = {}) {
  const tailnet = await status({ force }).catch(() => null);
  if (!tailnet?.running || !isTailnetPeer({ host: tailnet.dnsName }) || !tailnet.magicDnsSuffix
    || !tailnet.dnsName.toLowerCase().endsWith('.' + tailnet.magicDnsSuffix.toLowerCase())) return null;
  const localIps = new Set(Object.values(interfaces()).flat().filter(row => row && !row.internal && isIP(row.address) === 4).map(row => row.address));
  const ips = [...new Set(tailnet.selfIps || [])].filter(ip => isIP(ip) === 4 && isTailnetPeer({ address: ip }) && localIps.has(ip));
  return ips.length === 1 ? { host: ips[0], dnsName: tailnet.dnsName } : null;
}


async function readPrivateRepoRevision(root, allowedPaths) {
  if (!(await lstat(join(root, '.git')).catch(() => null))) return null;
  const { execGitSafe } = await import('../lib/execGit.js');
  const { withoutServerSecretsEnv } = await import('../lib/serverSecretEnv.js');
  const env = { ...withoutServerSecretsEnv(), GIT_OPTIONAL_LOCKS: '0' };
  const git = args => execGitSafe(['-c', 'core.fsmonitor=false', ...args], root, { env, timeout: 5000 });
  const [head, status] = await Promise.all([
    git(['rev-parse', '--verify', 'HEAD']),
    git(['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none']),
  ]);
  if (head.exitCode !== 0 || status.exitCode !== 0 || !/^[a-f0-9]{40,64}$/.test(head.stdout.trim())) return null;
  const paths = new Set(allowedPaths.map(path => relative(root, resolve(root, path)).split(sep).join('/')));
  if (status.stdout.split('\0').filter(Boolean).some(entry => /[RC]/.test(entry.slice(0, 2)) || !paths.has(entry.slice(3)))) return null;
  return head.stdout.trim();
}

/** No LLM, shell, source execution, or repository edits during preview. */
export async function inspectAppOnboarding(app, deps = {}) {
  if (app?.privateLaunchPolicy?.revoking) return manual('Private launch is revoked and awaiting PM2 cleanup. Retry disable before reconfiguring.');
  if (unsupported(app)) return manual('This app does not use the supported managed web/PM2 lifecycle.');
  const root = await realpath(app.repoPath).catch(() => null);
  if (!root) return manual('Repository path is unavailable.');
  const existing = await presentConfigs(root, ECOSYSTEM_CONFIG_FILENAMES);
  if (!existing) return manual('The ecosystem configuration cannot be inspected. Check repository access.');
  if (!existing.length) return { status: 'needs-pm2', message: 'Create a missing PM2 config before inspecting private launch. Existing files and the running app will be left alone.' };
  if (existing.length !== 1) return manual('Multiple PM2 ecosystem files exist; choose the active config manually.');
  const configFile = await lstat(join(root, existing[0])).catch(() => null);
  if (!configFile?.isFile()) return manual('The ecosystem config is not a regular file; inspect it manually.');
  const config = await containedRead(root, existing[0]);
  const launch = config && inspectPrivateEcosystem(config);
  if (!launch || app.pm2ProcessNames?.length !== 1 || app.pm2ProcessNames[0] !== launch.name)
    return manual('Private launch requires a single recognized PM2 process with literal config and no conflicting HOST override. Existing settings are preserved.');
  if (app.tlsPort || (app.uiPort && app.devUiPort && app.uiPort !== app.devUiPort))
    return manual('Multiple launch endpoints or TLS need an explicit service hostname and scheme configuration.');
  const port = app.uiPort || app.devUiPort;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port >= 5553 && port <= 5569 || isBrowserUnsafePort(port))
    return manual('Configure one non-PortOS browser UI port before private launch.');
  // In the managed runner, process.env.PORT belongs to the app, not PortOS.
  // The approval records the trusted PortOS listener overrides; the runtime
  // uses that set together with the current registry and reserved constants.
  const portosRuntimePorts = [...new Set((deps.portosRuntimePorts ?? [process.env.PORT, process.env.PORTOS_HTTP_PORT])
    .map(Number).filter(value => Number.isSafeInteger(value) && value > 0 && value <= 65535))].sort((a, b) => a - b);
  const registered = await (deps.getApps || (await import('./apps.js')).getAllApps)();
  if (registered.some(row => row.id !== app.id && row.pm2ProcessNames?.includes(launch.name) && (row.pm2Home || null) === (app.pm2Home || null))) return manual('The PM2 process name is also registered to another app. Choose a unique name first.');
  const otherPorts = registered.filter(row => row.id !== app.id).flatMap(row => [
    row.uiPort, row.devUiPort, row.apiPort, row.tlsPort,
    ...(row.processes || []).flatMap(proc => [proc.port, ...Object.values(proc.ports || {})]),
  ]);
  if ([...Object.values(PORTS), ...portosRuntimePorts, ...otherPorts].some(value => Number(value) === port)) return manual('The selected port is reserved by PortOS or another managed app. Choose a unique app port first.');
  if (isAbsolute(launch.cwd)) return manual('The process working directory is not a portable relative path.');
  const workDir = await realpath(resolve(root, launch.cwd)).catch(() => null);
  if (!workDir || !(workDir === root || isPathInsideDir(root, workDir))) return manual('The process working directory is outside the repository.');
  const packageSource = await containedRead(root, join(launch.cwd, 'package.json'));
  let pkg = null;
  try { pkg = packageSource && JSON.parse(packageSource); } catch { /* npm launch cannot be verified */ }
  const launcher = privateLauncher(launch.script, launch.args, pkg);
  if (!launcher) return manual('No supported static Node or Vite launcher found. Use a portable HOST environment fallback in the actual server entrypoint; do not bind to all interfaces.');

  const binding = await verifiedPrivateBinding(deps);
  if (!binding) return manual('No unique active local Tailscale IPv4 address was verified. Connect Tailscale and retry; no public or wildcard binding will be configured.');
  let source;
  let entrypoint;
  if (launcher.kind === 'node') {
    entrypoint = join(launch.cwd, launcher.file);
    source = await containedRead(root, entrypoint);
    if (source && /\b(?:createReadStream|readFile|sendFile|express\.static)\b/.test(source)
      && /(?:\b(?:resolve|join)\s*\(\s*process\.cwd\s*\(\s*\)\s*\)|=\s*process\.cwd\s*\(\s*\))/.test(source)) return manual('The server reads or serves files. Review its public document root, hidden-file and symlink protections in a portable repository change before enabling private launch.');
    if (!source || !nodeSupportsPrivateHost(source, launch.port, port)) return manual('The selected Node server does not have a verified HOST-to-listen loopback fallback. A portable server change is needed; no bind setting was changed.');
  } else {
    const configs = await presentConfigs(workDir, VITE_CONFIG_FILENAMES);
    if (configs?.length !== 1) return manual('No unique contained Vite config could be verified.');
    entrypoint = join(launch.cwd, configs[0]);
    source = await containedRead(root, entrypoint);
    if (!source || !viteSupportsPrivateHost(source, /\.(?:ts|mts|cts)$/.test(configs[0]), launch.port, port)) return manual('Vite needs a verified env-driven server.host, fixed port, and a restrictive host guard; no config was rewritten.');
    const hostCheck = parseAllowedHosts(source);
    if (!hostIsAllowed(hostCheck, binding.host) || hostCheck.allowsAll) return manual('Vite host validation requires a restrictive policy that accepts the exact private IP. Do not disable host checking.');
  }
  const revision = await (deps.readRevision || readPrivateRepoRevision)(root, [existing[0], join(launch.cwd, 'package.json'), entrypoint]);
  if (!revision) return manual('Private launch requires a current Git revision with no unrelated checkout edits. Commit or resolve those changes before approving remote access.');
  const token = sha256Text(JSON.stringify([revision, portosRuntimePorts, root, workDir, app.id, app.pm2Home || null, existing[0], config, packageSource, source, launch.name, port, binding]));
  const policy = { processName: launch.name, kind: launcher.kind, repoKey: sha256Text(root), workDirKey: sha256Text(workDir), bindHost: binding.host, port, portosRuntimePorts, token };
  const configured = !app.privateLaunchPolicy?.revoking && app.privateLaunchPolicy?.repoKey === policy.repoKey && app.privateLaunchPolicy?.processName === policy.processName
    && app.privateLaunchPolicy?.kind === policy.kind && app.privateLaunchPolicy?.token === token;
  return { status: configured ? 'configured' : 'ready', token, policy, host: binding.host, dnsName: binding.dnsName, port, url: 'http://' + binding.host + ':' + port + '/',
    ...(deps.includeRuntime ? { runtime: { launcher, command: launch.script, args: launch.args, workDir, port, envPort: launch.port } } : {}),
    message: configured ? 'Private binding is saved for future PortOS starts and restarts.' : 'A local private bind can be configured without changing the repository.' };
}

export async function configureAppOnboarding(app, token, deps = {}) {
  const plan = await inspectAppOnboarding(app, { ...deps, force: true });
  if (!['ready', 'configured'].includes(plan.status) || plan.token !== token) {
    throw new ServerError('The onboarding plan is no longer current. Refresh the preview before applying.', { status: 409, code: 'ONBOARDING_PLAN_CHANGED' });
  }
  const { updateApp, notifyAppsChanged } = deps.apps || await import('./apps.js');
  const latest = await (deps.apps || await import('./apps.js')).getAppById(app.id);
  if (!latest || (await inspectAppOnboarding(latest, { ...deps, force: true })).token !== token) throw new ServerError('App settings changed. Refresh the onboarding preview.', { status: 409, code: 'ONBOARDING_PLAN_CHANGED' });
  verifiedLaunches.delete(app.id);
  await updateApp(app.id, { privateLaunchPolicy: plan.policy }, { expectedPrivateLaunchIdentity: latest });
  notifyAppsChanged('onboarding', app.id);
  return { ...plan, status: 'configured', message: 'Saved locally. Start or restart explicitly, then verify the HTTP endpoint. No repository files or running processes were changed.' };
}

/** Revalidate the exact supported launch before each authorized PM2 operation.
 * A changed or unavailable binding must not be broadened to a public host. */
export async function privateLaunchOptions(app, deps = {}) {
  if (!app?.privateLaunchPolicy) return undefined;
  const plan = await inspectAppOnboarding(app, { ...deps, force: true });
  if (plan.status !== 'configured') throw new ServerError('Private launch requires a refreshed onboarding plan. ' + plan.message, { status: 409, code: 'PRIVATE_LAUNCH_UNAVAILABLE' });
  const process = await currentProcess(app, plan.policy, deps);
  if (!process) throw new ServerError('The PM2 process identity is unavailable or belongs to another checkout.', { status: 409 });
  verifiedLaunches.delete(app.id);
  return { privateHost: plan.host, privateAppId: app.id, privateLaunchToken: plan.token };
}

export async function privateLaunchPresentation(app, deps = {}) {
  if (!app?.privateLaunchPolicy) return {};
  const receipt = verifiedLaunches.get(app.id);
  if (!receipt) return { privateLaunchEnabled: true, privateLaunchHost: null };
  const plan = await inspectAppOnboarding(app, deps).catch(() => null);
  if (plan?.status !== 'configured' || receipt?.token !== plan.token) return { privateLaunchEnabled: true, privateLaunchHost: null };
  const process = await currentProcess(app, plan.policy, deps).catch(() => null);
  const owned = process?.status === 'online' && isOwnedPrivateRuntime(process, app.id, plan.token) && process.pid === receipt.pid
    && await checkPrivateRuntimeListener({ host: plan.host, port: plan.port, pid: process.pid }, deps);
  return { privateLaunchEnabled: true, privateLaunchHost: owned ? plan.host : null };
}

async function currentProcess(app, policy, deps = {}) {
  const getStatus = deps.getStatus || (await import('./pm2.js')).getAppStatusStrict;
  const status = await getStatus(policy.processName, app.pm2Home, { includeIdentity: true }).catch(() => null);
  if (status?.status === 'not_found') return status;
  const cwd = status?.cwd && await realpath(status.cwd).catch(() => null);
  return cwd && sha256Text(cwd) === policy.workDirKey ? status : null;
}

async function retireFailedPrivateRuntime(app, plan, process, deps) {
  const release = await (deps.acquireGate || acquirePrivateLaunchGate)(app.id, { allowDeadOwnerForRevocation: true });
  try {
    const current = await currentProcess(app, plan.policy, deps);
    if (current?.pid !== process.pid || !isOwnedPrivateRuntime(current, app.id, plan.token)) {
      throw new ServerError('Private listener ownership changed; no unrelated process was stopped.', { status: 409 });
    }
    const { updateApp, notifyAppsChanged } = deps.apps || await import('./apps.js');
    await updateApp(app.id, { privateLaunchPolicy: { ...plan.policy, revoking: true } });
    notifyAppsChanged('onboarding', app.id);
    const pm2 = deps.pm2 || await import('./pm2.js');
    const result = await pm2.deleteApp(plan.policy.processName, app.pm2Home);
    if (result?.success === false) throw new ServerError('Failed to retire the unverified private runtime. Its permission remains revoked.', { status: 409 });
  } finally { await release(); }
}

async function checkPrivateRuntimeListener(listener, deps) {
  if (deps.checkListener) return deps.checkListener(listener);
  return await verifyPrivateListener(listener) && await inspectOwnedPrivateListeners(listener) === 'ready';
}

export async function verifyAppOnboarding(app, deps = {}) {
  verifiedLaunches.delete(app.id);
  const plan = await inspectAppOnboarding(app, { ...deps, force: true });
  if (plan.status !== 'configured') return { ...plan, reachable: false };
  const process = await currentProcess(app, plan.policy, deps);
  if (process?.status !== 'online' || !isOwnedPrivateRuntime(process, app.id, plan.token)) return { ...plan, reachable: false, message: 'The approved private PM2 runner is not online. Start or restart it first.' };
  const checkListener = listener => checkPrivateRuntimeListener(listener, deps);
  const listener = { host: plan.host, port: plan.port, pid: process.pid };
  if (!await checkListener(listener)) {
    await retireFailedPrivateRuntime(app, plan, process, deps);
    return { ...plan, reachable: false, message: 'The exact private listener could not be verified. The owned private runtime was retired and its permission revoked; disable and inspect again.' };
  }
  const response = await (deps.fetch || fetch)(plan.url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500), credentials: 'omit' }).catch(() => null);
  const stillOwned = await checkListener(listener);
  if (!stillOwned) await retireFailedPrivateRuntime(app, plan, process, deps);
  const reachable = response?.status >= 200 && response.status < 300 && stillOwned;
  if (reachable) verifiedLaunches.set(app.id, { token: plan.token, pid: process.pid });
  return { ...plan, reachable, httpStatus: response?.status ?? null, message: reachable ? 'The exact private listener belongs to this PM2 process and its HTTP endpoint responded successfully.' : 'The endpoint did not pass the HTTP and listener ownership checks; check the app before opening it.' };
}

/** Only store settings local to this installation, never the IP in repository files. */
export async function disableAppOnboarding(app, deps = {}) {
  if (!app.privateLaunchPolicy) return { success: true };
  const release = await (deps.acquireGate || acquirePrivateLaunchGate)(app.id, { allowDeadOwnerForRevocation: true });
  try { return await revokePrivateAppLaunch(app, deps); }
  finally { await release(); }
}

async function revokePrivateAppLaunch(app, deps) {
  const { updateApp, notifyAppsChanged } = deps.apps || await import('./apps.js');
  const policy = app.privateLaunchPolicy;
  if (!policy) return { success: true };
  if (!policy.processName || !app.pm2ProcessNames?.includes(policy.processName)) {
    throw new ServerError('The configured PM2 process has changed. Stop its listener manually before clearing private launch.', { status: 409 });
  }
  // Revocation is durable BEFORE cleanup; even a concurrent PM2 resurrection
  // or raw restart now refuses to spawn the private child.
  await updateApp(app.id, { privateLaunchPolicy: { ...policy, revoking: true } });
  notifyAppsChanged('onboarding', app.id);
  verifiedLaunches.delete(app.id);
  const pm2 = deps.pm2 || await import('./pm2.js');
  const process = await currentProcess(app, policy, { getStatus: pm2.getAppStatusStrict });
  if (!process) throw new ServerError('The configured process identity could not be verified; private launch remains revoked.', { status: 409 });
  if (process.status !== 'not_found' && isOwnedPrivateRuntime(process, app.id)) {
    const result = await pm2.deleteApp(policy.processName, app.pm2Home);
    if (result?.success === false) throw new ServerError('Could not remove the private PM2 registration; private launch remains revoked.', { status: 409 });
  }
  await pm2.removeSavedPrivateLaunch(app.id, policy.processName, app.pm2Home);
  const after = await currentProcess(app, policy, { getStatus: pm2.getAppStatusStrict });
  if (!after || isOwnedPrivateRuntime(after, app.id) || !await (deps.listenerAbsent || privateListenerAbsent)({ host: policy.bindHost, port: policy.port })) {
    throw new ServerError('The private PM2 registration could not be retired; private launch remains revoked.', { status: 409 });
  }
  await updateApp(app.id, { privateLaunchPolicy: null });
  notifyAppsChanged('onboarding', app.id);
  return { success: true };
}

/** Queue only portable changes in the normal CoS isolated-worktree flow. */
export async function queueAppOnboardingPr(app, destination, deps = {}) {
  if (unsupported(app)) throw new ServerError('This managed app does not support PM2 onboarding.', { status: 409 });
  const { isRepo } = deps.git || await import('./git/status.js');
  if (!(await isRepo(app.repoPath))) throw new ServerError('A Git repository is required to prepare a pull request.', { status: 409 });
  const repositories = deps.repositories || await import('./managedAppRepositories.js');
  let metadata = { contributionModeAtQueue: 'origin' };
  if (destination === 'upstream') {
    if (app.contributionMode !== 'upstream') throw new ServerError('Configure upstream contribution mode first.', { status: 409 });
    const target = await repositories.resolveAppContributionTarget(app);
    if (!target) throw new ServerError('The upstream target could not be verified.', { status: 409 });
    const { contributionTargetPin } = await import('../lib/contributionTargetPin.js');
    metadata = { contributionModeAtQueue: 'upstream', contributionTargetAtQueue: contributionTargetPin(target) };
  } else if (app.contributionMode === 'upstream') {
    metadata = await repositories.pinAppForkOperation(app);
  }
  const { addTask } = deps.tasks || await import('./cos/cosTaskStore.js');
  const result = await addTask({
    app: app.id,
    description: 'Prepare portable managed-app startup and private launch support (' + destination + ')',
    prompt: [
      'Work in the isolated checkout selected by the task repository target. Do not edit or restart the live app.',
      'Inspect the project and add a standard, portable PM2 ecosystem configuration only if missing; preserve existing startup behavior, commands, and configuration.',
      'Use portable environment variable overrides with usable defaults for ports; do not publish instance-assigned port numbers, absolute paths or PM2 homes.',
      'Make the web server accept an explicit HOST environment variable with a loopback-only default. Never bind to all interfaces or relax host validation. Preserve actual port negotiation.',
      'If serving static files, use only the intended public assets, protect hidden files, traversal, symlink escapes, credentials, and source-control metadata; do not serve the checkout root indiscriminately.',
      'Use synthetic fixtures to verify loopback defaults, explicit private bind support and access safety. Do not use actual machine paths, addresses, hostnames, secrets or live data in changes, docs, tests, title or body.',
      'Do not add machine-specific Tailscale config or expose PortOS, set up tunnels, Funnel, firewall rules, or public forwarding. Keep private binding configuration on the managed installation.',
      'Open the PR only for the selected target; leave it open for review. Report actual tests and changes. If no portable changes are needed, report that instead of creating an empty PR.'
    ].join('\n'),
    useWorktree: true, openPR: true, prCompletion: 'leave-open', reviewLoop: false, metadata
  }, 'user');
  if (result?.duplicate || result?.error) throw new ServerError('An onboarding task already exists or could not be queued.', { status: 409 });
  return result;
}


/** Called by the PM2-owned wrapper on every launch, including restart and resurrection. */
export async function resolvePrivateAppRuntime(appId, token, deps = {}) {
  const getRegistry = deps.readRegistry || (() => readPrivateLaunchRegistry(APP_REGISTRY_PATH));
  const registered = await getRegistry();
  const app = registered?.find(row => row.id === appId);
  if (!privateLaunchPolicyMatches(app, token) || !Array.isArray(app.privateLaunchPolicy.portosRuntimePorts)
    || app.privateLaunchPolicy.portosRuntimePorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) return null;
  const plan = await inspectAppOnboarding(app, { ...deps, portosRuntimePorts: app.privateLaunchPolicy.portosRuntimePorts,
    getApps: getRegistry, force: true, includeRuntime: true });
  if (plan.status !== 'configured' || plan.token !== token) return null;
  const current = (await getRegistry())?.find(row => row.id === appId);
  if (!privateLaunchPolicyMatches(current, token) || current.repoPath !== app.repoPath || current.pm2Home !== app.pm2Home
    || JSON.stringify(current.pm2ProcessNames) !== JSON.stringify(app.pm2ProcessNames)) return null;
  return plan;
}

export function isOwnedPrivateRuntime(status, appId, token) {
  const args = Array.isArray(status?.args) ? status.args : typeof status?.args === 'string' ? status.args.trim().split(/\s+/) : [];
  return status?.script === PRIVATE_LAUNCH_RUNNER_PATH && args[0] === appId && (!token || args[1] === token);
}
