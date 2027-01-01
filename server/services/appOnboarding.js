/** Preview and authorize a local private-launch setting independently of portable PM2 repository changes. */
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import { realpath, stat, readFile, lstat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { sha256Text } from '../lib/fileCore.js';
import { isPathInsideDir } from '../lib/pathSafety.js';
import { isBrowserUnsafePort } from '../lib/browserUnsafePorts.js';
import { isTailnetPeer } from '../lib/tailnetPeer.js';
import { getTailscaleStatus } from '../lib/tailscale.js';
import { PORTS } from '../lib/ports.js';
import { verifyPrivateListener } from '../lib/privateListener.js';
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

/** No LLM, shell, source execution, or repository edits during preview. */
export async function inspectAppOnboarding(app, deps = {}) {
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
  const registered = await (deps.getApps || (await import('./apps.js')).getAllApps)();
  if (registered.some(row => row.id !== app.id && row.pm2ProcessNames?.includes(launch.name) && (row.pm2Home || null) === (app.pm2Home || null))) return manual('The PM2 process name is also registered to another app. Choose a unique name first.');
  const otherPorts = registered.filter(row => row.id !== app.id).flatMap(row => [
    row.uiPort, row.devUiPort, row.apiPort, row.tlsPort,
    ...(row.processes || []).flatMap(proc => [proc.port, ...Object.values(proc.ports || {})]),
  ]);
  if ([...Object.values(PORTS), process.env.PORT, process.env.PORTOS_HTTP_PORT, ...otherPorts].some(value => Number(value) === port)) return manual('The selected port is reserved by PortOS or another managed app. Choose a unique app port first.');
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
  if (launcher.kind === 'node') {
    source = await containedRead(root, join(launch.cwd, launcher.file));
    if (source && /\b(?:createReadStream|readFile|sendFile|express\.static)\b/.test(source)
      && /(?:\b(?:resolve|join)\s*\(\s*process\.cwd\s*\(\s*\)\s*\)|=\s*process\.cwd\s*\(\s*\))/.test(source)) return manual('The server reads or serves files. Review its public document root, hidden-file and symlink protections in a portable repository change before enabling private launch.');
    if (!source || !nodeSupportsPrivateHost(source, launch.port, port)) return manual('The selected Node server does not have a verified HOST-to-listen loopback fallback. A portable server change is needed; no bind setting was changed.');
  } else {
    const configs = await presentConfigs(workDir, VITE_CONFIG_FILENAMES);
    if (configs?.length !== 1) return manual('No unique contained Vite config could be verified.');
    source = await containedRead(root, join(launch.cwd, configs[0]));
    if (!source || !viteSupportsPrivateHost(source, /\.(?:ts|mts|cts)$/.test(configs[0]), launch.port, port)) return manual('Vite needs a verified env-driven server.host, fixed port, and a restrictive host guard; no config was rewritten.');
    const hostCheck = parseAllowedHosts(source);
    if (!hostIsAllowed(hostCheck, binding.host) || hostCheck.allowsAll) return manual('Vite host validation requires a restrictive policy that accepts the exact private IP. Do not disable host checking.');
  }
  const token = sha256Text(JSON.stringify([root, workDir, app.id, app.pm2Home || null, config, packageSource, source, launch.name, port, binding]));
  const policy = { processName: launch.name, kind: launcher.kind, repoKey: sha256Text(root), workDirKey: sha256Text(workDir), token };
  const configured = app.privateLaunchPolicy?.repoKey === policy.repoKey && app.privateLaunchPolicy?.processName === policy.processName
    && app.privateLaunchPolicy?.kind === policy.kind && app.privateLaunchPolicy?.token === token;
  return { status: configured ? 'configured' : 'ready', token, policy, host: binding.host, dnsName: binding.dnsName, port, url: 'http://' + binding.host + ':' + port + '/',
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
  await updateApp(app.id, { privateLaunchPolicy: plan.policy });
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
  return { privateHost: plan.host };
}

export async function privateLaunchPresentation(app, deps = {}) {
  if (!app?.privateLaunchPolicy) return {};
  const receipt = verifiedLaunches.get(app.id);
  if (!receipt) return { privateLaunchEnabled: true, privateLaunchHost: null };
  const plan = await inspectAppOnboarding(app, deps).catch(() => null);
  if (plan?.status !== 'configured' || receipt?.token !== plan.token) return { privateLaunchEnabled: true, privateLaunchHost: null };
  const process = await currentProcess(app, plan.policy, deps).catch(() => null);
  const owned = process?.status === 'online' && process.pid === receipt.pid
    && await (deps.checkListener || verifyPrivateListener)({ host: plan.host, port: plan.port, pid: process.pid });
  return { privateLaunchEnabled: true, privateLaunchHost: owned ? plan.host : null };
}

async function currentProcess(app, policy, deps = {}) {
  const getStatus = deps.getStatus || (await import('./pm2.js')).getAppStatusStrict;
  const status = await getStatus(policy.processName, app.pm2Home, { includeIdentity: true }).catch(() => null);
  if (status?.status === 'not_found') return status;
  const cwd = status?.cwd && await realpath(status.cwd).catch(() => null);
  return cwd && sha256Text(cwd) === policy.workDirKey ? status : null;
}

export async function verifyAppOnboarding(app, deps = {}) {
  verifiedLaunches.delete(app.id);
  const plan = await inspectAppOnboarding(app, { ...deps, force: true });
  if (plan.status !== 'configured') return { ...plan, reachable: false };
  const process = await currentProcess(app, plan.policy, deps);
  if (process?.status !== 'online') return { ...plan, reachable: false, message: 'The selected PM2 process is not online. Start or restart it first.' };
  const checkListener = deps.checkListener || verifyPrivateListener;
  if (!await checkListener({ host: plan.host, port: plan.port, pid: process.pid })) return {
    ...plan, reachable: false, message: 'The exact private listener could not be attributed to this PM2 process. No launch verification was recorded.'
  };
  try {
    const response = await (deps.fetch || fetch)(plan.url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500), credentials: 'omit' });
    const reachable = response.status >= 200 && response.status < 300
      && await checkListener({ host: plan.host, port: plan.port, pid: process.pid });
    if (reachable) verifiedLaunches.set(app.id, { token: plan.token, pid: process.pid });
    return { ...plan, reachable, httpStatus: response.status, message: reachable ? 'The exact private listener belongs to this PM2 process and its HTTP endpoint responded successfully.' : 'The endpoint did not pass the HTTP and listener ownership checks; check the app before opening it.' };
  } catch {
    return { ...plan, reachable: false, message: 'The private HTTP endpoint is not reachable. Start or restart the app, then verify again.' };
  }
}

/** Only store settings local to this installation, never the IP in repository files. */
export async function disableAppOnboarding(app) {
  const { updateApp, notifyAppsChanged } = await import('./apps.js');
  // The current process can still be listening on the private address. Stop
  // it before removing the policy; the next start uses the original config.
  const { stopApp } = await import('./pm2.js');
  if (app.privateLaunchPolicy?.processName && app.pm2ProcessNames?.includes(app.privateLaunchPolicy.processName)) {
    const process = await currentProcess(app, app.privateLaunchPolicy);
    if (!process) throw new ServerError('The configured process identity could not be verified; policy retained.', { status: 409 });
    if (process.status !== 'not_found' && process.status !== 'stopped') {
      const result = await stopApp(app.privateLaunchPolicy.processName, app.pm2Home);
      if (result?.success === false) throw new ServerError('Could not stop the private listener; policy retained.', { status: 409 });
    }
  } else if (app.privateLaunchPolicy) {
    throw new ServerError('The configured PM2 process has changed. Stop its listener manually before clearing private launch.', { status: 409 });
  }
  verifiedLaunches.delete(app.id);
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
