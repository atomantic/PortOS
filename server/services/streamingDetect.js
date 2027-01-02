import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { discoverEcosystemConfig, planEcosystemPortEdits } from '../lib/ecosystemPortEdits.js';
import { listProcessesStrict } from './pm2.js';
import { safeJSONParse, tryReadFile, atomicWrite, pathExists } from '../lib/fileUtils.js';
import { parseEnvContents } from '../lib/portosEnv.js';
import { detectAppIcon } from './appIconDetect.js';
import { NON_PM2_TYPES, NON_RUNNABLE_TYPES, usesPm2, DESKTOP_TYPES, isDesktopType } from './appProcessTypes.js';
export { NON_PM2_TYPES, NON_RUNNABLE_TYPES, usesPm2, DESKTOP_TYPES, isDesktopType };

/**
 * Language markers, checked FIRST: a repo's LANGUAGE beats its packaging, so a
 * Python service that also ships a `Dockerfile` classifies as `python` (the
 * common case) rather than as a Docker stack.
 */
const LANGUAGE_MARKERS = [
  ['python', ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile']],
  ['go', ['go.mod']],
  ['flutter', ['pubspec.yaml']]
];

/** Compose/Dockerfile markers — only reached when no language marker matched. */
const DOCKER_MARKERS = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml', 'Dockerfile'];

/**
 * Node entry points meaning "a process runs here". Checked BEFORE the docker
 * and static rules, and mapped to *no* classification rather than to a type: a
 * package-less repo shipping `server.mjs` is a Node app someone containerized
 * (or that also serves a page), and classifying it `docker`/`static` would
 * withdraw standardization from an app that genuinely wants it — the exact
 * false negative this predicate exists to avoid.
 *
 * The basename list is deliberately just `server`, the one name that can only
 * mean a server. `index`, `app`, and `main` are all at least as common as
 * browser scripts loaded by an `index.html`, and treating those as evidence
 * would leave real static sites unclassified (and still offered the Node
 * standardizer) — trading this rule's false negative for the very false
 * positive the issue was filed about.
 */
const SERVER_ENTRY_BASENAMES = ['server'];
const SERVER_ENTRY_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts'];

const hasNodeServerEntry = (present) =>
  // ECOSYSTEM_CONFIG_FILENAMES (below) is the one list of PM2 config names — a
  // repo carrying one is unambiguously a PM2-managed process app.
  ECOSYSTEM_CONFIG_FILENAMES.some(name => present.has(name)) ||
  SERVER_ENTRY_BASENAMES.some(base => SERVER_ENTRY_EXTENSIONS.some(ext => present.has(`${base}${ext}`)));

/** The non-Node app types `classifyNonNodeType` can emit. */
export const NON_NODE_TYPES = new Set([...LANGUAGE_MARKERS.map(([type]) => type), 'docker', 'static']);

/**
 * Classify a repo's runtime from its top-level filenames, for repos that
 * carried no Node or Apple signal. Returns `null` when nothing matched — the
 * caller keeps `unknown` rather than guessing.
 *
 * @param {string[]} files Top-level entry names (from `readdir`).
 * @returns {'python'|'go'|'docker'|'static'|null}
 */
export function classifyNonNodeType(files) {
  const present = new Set(files || []);
  for (const [type, markers] of LANGUAGE_MARKERS) {
    if (markers.some(marker => present.has(marker))) return type;
  }
  if (hasNodeServerEntry(present)) return null;
  if (DOCKER_MARKERS.some(marker => present.has(marker))) return 'docker';
  if (present.has('index.html')) return 'static';
  return null;
}

/**
 * App types the PM2 standardizer must REFUSE: the Apple types (never PM2 at
 * all) plus the non-Node runtimes above. The standardizer's prompt opens with
 * "You are analyzing a Node.js application" — on a Python/Go/Docker/static repo
 * it doesn't fail, it confidently writes a Node ecosystem config into someone
 * else's project. That is what this predicate exists to stop.
 *
 * It is a DENY list rather than an allowlist of Node types because `type` is a
 * free-form string (`appSchema` in `server/lib/appValidation.js` defaults it to
 * `express` and accepts any value) PERSISTED on the app record. Installs
 * upgrade on their own schedule, so app records in the wild carry values this
 * file has never heard of — `unknown` from before this classification existed,
 * `node`/`react`/`web` from older detection, whatever a user typed. An
 * allowlist would silently withdraw standardization from every one of them.
 * Only a type we have positively identified as non-Node is refused; anything
 * unrecognized degrades to the previous behavior (offer it, and let the user
 * decide) instead of a button that quietly disappears on upgrade.
 */
export const NON_STANDARDIZABLE_TYPES = new Set([...NON_PM2_TYPES, ...NON_NODE_TYPES, ...NON_RUNNABLE_TYPES]);

/** Whether the PM2 standardizer (which writes a NODE ecosystem config) applies. */
export const isStandardizable = (type) => !NON_STANDARDIZABLE_TYPES.has(type);

/**
 * Detect an optional native Godot launch target alongside the repo's normal
 * web-process configuration.
 *
 * Mixed repos keep their ecosystem/Vite ports as the standard browser Launch,
 * while this target opens the game through a separate autorestart-off process.
 */
export function detectGodotNativeLaunch(dirPath) {
  const launcherPath = join(dirPath, 'scripts', 'game');
  const hasLauncher = existsSync(launcherPath);
  let projectPath = null;
  if (existsSync(join(dirPath, 'project.godot'))) {
    projectPath = 'project.godot';
  } else if (hasLauncher && existsSync(join(dirPath, 'game', 'project.godot'))) {
    projectPath = join('game', 'project.godot');
  }
  if (!projectPath) return null;

  const projectDir = dirname(projectPath);
  const slug = basename(dirPath)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  return {
    label: 'Godot',
    command: hasLauncher
      ? './scripts/game run'
      : `godot --path ${projectDir === '.' ? '.' : projectDir}`,
    processName: `${slug || 'godot'}-game`
  };
}

/**
 * Ecosystem config filenames in the order they're resolved. The READER
 * (parseEcosystemFromPath) and the WRITER (writeEcosystemPortEdits) must agree on
 * this order: if a repo has both, the writer has to rewrite the same file the
 * reader derives ports from, or a port edit lands in a file detection ignores
 * and silently reverts on the next refresh. `.cjs` comes first because that is
 * the file PM2 launches (`findEcosystemFile` in pm2.js).
 */
export const ECOSYSTEM_CONFIG_FILENAMES = ['ecosystem.config.cjs', 'ecosystem.config.js'];

/**
 * Parse ecosystem.config.js/cjs to extract all processes with their ports.
 * One non-executing AST parse serves discovery and the writers' editability
 * verdict; see `discoverEcosystemConfig`.
 * @returns {{ processes: Array, pm2Home: string|null, portsEditable: boolean }}
 */
export function parseEcosystemConfig(content) {
  return discoverEcosystemConfig(content);
}

/**
 * Extract port from vite.config.js/ts content
 */
function extractVitePort(content) {
  const portMatch = content.match(/port\s*:\s*(\d+)/);
  return portMatch ? parseInt(portMatch[1], 10) : null;
}

/** vite config filenames probed inside a PM2 process's `cwd`, in probe order. */
const VITE_CONFIG_FILENAMES = ['vite.config.ts', 'vite.config.js'];

/**
 * Resolve the dev-server port for a single parsed PM2 process by reading the
 * vite config in its `cwd`, relative to the app root `dirPath`.
 *
 * Only applies to a process that runs Vite and carries no port of its own — any
 * other process resolves to `null` so callers can assign unconditionally. The
 * first config file that yields a port wins; an unreadable file is treated as
 * empty (no port) and the next candidate is probed.
 *
 * @param {string} dirPath - app root the process's `cwd` is relative to
 * @param {{ usesVite?: boolean, port?: number|null, cwd?: string }} proc
 * @returns {Promise<number|null>} the resolved port, or null when none applies
 */
export async function resolveViteConfigPortForProcess(dirPath, proc) {
  if (!proc?.usesVite || proc.port || !proc.cwd) return null;
  const cwdPath = join(dirPath, proc.cwd);
  for (const viteConfig of VITE_CONFIG_FILENAMES) {
    const viteConfigPath = join(cwdPath, viteConfig);
    if (!(await pathExists(viteConfigPath))) continue;
    const viteContent = await readFile(viteConfigPath, 'utf-8').catch(() => '');
    const port = extractVitePort(viteContent);
    if (port) return port;
  }
  return null;
}

/**
 * Parse ecosystem config from a directory path, optionally selecting the file
 * a caller just wrote. Checks vite.config files for processes that use Vite.
 * @returns {{ processes: Array, pm2Home: string|null, portsEditable?: boolean }}
 */
export async function parseEcosystemFromPath(dirPath, { ecosystemFile } = {}) {
  for (const filename of ECOSYSTEM_CONFIG_FILENAMES) {
    if (ecosystemFile && filename !== ecosystemFile) continue;
    const ecosystemPath = join(dirPath, filename);
    if (await pathExists(ecosystemPath)) {
      const content = await readFile(ecosystemPath, 'utf-8');
      const { processes, pm2Home, portsEditable } = parseEcosystemConfig(content);

      // For processes that use vite and don't have a port, check their cwd for vite.config
      for (const proc of processes) {
        const vitePort = await resolveViteConfigPortForProcess(dirPath, proc);
        if (vitePort) proc.port = vitePort;
        // Clean up internal properties before returning
        delete proc.cwd;
        delete proc.usesVite;
      }

      return { processes, pm2Home, portsEditable, hasEcosystem: true };
    }
  }
  return { processes: [], pm2Home: null, hasEcosystem: false };
}

/** Plan every requested process/label against one original snapshot, then write once. */
export async function writeEcosystemPortEdits(repoPath, edits) {
  for (const name of ECOSYSTEM_CONFIG_FILENAMES) {
    const filePath = join(repoPath, name);
    if (!existsSync(filePath)) continue;
    const content = await readFile(filePath, 'utf-8');
    const { content: updated, ...result } = planEcosystemPortEdits(content, edits);
    const changed = updated !== content;
    if (changed) await atomicWrite(filePath, updated);
    return { file: name, changed, ...result };
  }
  return { file: null, changed: false, applied: [], unapplied: edits || [] };
}

// Each detection step mutates the shared `result` and emits its own `detect:step`
// frames. A step returning `false` means the stream must stop (validate only).

async function validateStep(socket, dirPath, result, emit) {
  emit('validate', 'running', { message: 'Validating directory path...' });

  const fail = (message) => {
    emit('validate', 'error', { message });
    socket.emit('detect:complete', { success: false, error: message });
    return false;
  };

  if (!existsSync(dirPath)) return fail('Directory does not exist');
  const stats = await stat(dirPath);
  if (!stats.isDirectory()) return fail('Path is not a directory');

  emit('validate', 'done', { message: 'Valid directory' });
  result.name = basename(dirPath);
  return true;
}

/** XcodeGen `project.yml`: name, platform-derived type, and build command. */
async function applyXcodeGenProject(dirPath, result) {
  const ymlContent = await readFile(join(dirPath, 'project.yml'), 'utf-8').catch(() => '');
  const nameMatch = ymlContent.match(/^name:\s*(.+)$/m);
  if (nameMatch) result.name = nameMatch[1].trim();

  const platformMatch = ymlContent.match(/platform:\s*\[?([^\]\n]+)/);
  const platforms = platformMatch ? platformMatch[1].toLowerCase() : '';
  if (platforms.includes('ios') && !platforms.includes('macos')) result.type = 'ios-native';
  else if (platforms.includes('macos') && !platforms.includes('ios')) result.type = 'macos-native';
  else result.type = 'xcode';

  result.buildCommand = 'xcodebuild -scheme ' + result.name + ' build';
}

/** Swift/Xcode projects are recognized from directory contents alone. */
async function detectSwiftProject(dirPath, files, result) {
  const hasXcodeproj = files.some(f => f.endsWith('.xcodeproj') || f.endsWith('.xcworkspace'));
  const hasProjectYml = files.includes('project.yml');
  const hasPackageSwift = files.includes('Package.swift');
  if (!hasXcodeproj && !hasProjectYml && !hasPackageSwift) return;

  if (hasProjectYml) {
    await applyXcodeGenProject(dirPath, result);
  } else if (hasPackageSwift) {
    result.type = 'swift';
    result.buildCommand = 'swift build';
  } else {
    // .xcodeproj without project.yml
    const xcodeprojDir = files.find(f => f.endsWith('.xcodeproj'));
    const schemeName = xcodeprojDir?.replace('.xcodeproj', '') || result.name;
    result.type = 'xcode';
    result.buildCommand = 'xcodebuild -scheme ' + schemeName + ' build';
  }

  result.startCommands = [];
  result.pm2ProcessNames = [];
  result.editorCommand = process.platform === 'darwin' ? 'xed .' : 'code .';
}

/** Returns the directory entry names so later steps can reuse them. */
async function filesStep(dirPath, result, emit) {
  emit('files', 'running', { message: 'Scanning directory...' });
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const files = entries.map(e => e.name);
  emit('files', 'done', { message: `Found ${files.length} files`, files: files.slice(0, 20) });
  await detectSwiftProject(dirPath, files, result);
  return files;
}

function applyPackageJson(pkg, result) {
  result.name = pkg.name || result.name;
  result.description = pkg.description || '';

  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.nuxt) result.type = 'nuxt';
  else if (deps.vite && deps.express) result.type = 'vite+express';
  else if (deps.vite || deps.react || deps.vue) result.type = 'vite';
  else if (deps.express || deps.fastify || deps.koa) result.type = 'single-node-server';
  else if (deps.next) result.type = 'nextjs';

  const scripts = pkg.scripts || {};
  if (scripts.dev) result.startCommands.push('npm run dev');
  if (scripts.start && !scripts.dev) result.startCommands.push('npm start');
  if (scripts.build) result.buildCommand = 'npm run build';
}

const toSlug = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '') || 'app';

const VITE_ROOT_CONFIG_FILENAMES = ['vite.config.ts', 'vite.config.js', 'vite.config.mjs'];
const NUXT_CONFIG_FILENAMES = ['nuxt.config.ts', 'nuxt.config.js', 'nuxt.config.mjs'];
const SUBAPP_FALLBACK_DIRS = ['client', 'server', 'web', 'api', 'frontend', 'backend'];

function parseTcpPort(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function extractScriptPort(scriptText) {
  if (typeof scriptText !== 'string') return null;
  const match = scriptText.match(/(?:--port(?:=|\s+)|-p\s+|(?:^|\s)PORT=)(\d{1,5})\b/);
  return match ? parseTcpPort(match[1]) : null;
}

function extractNuxtDevServerPort(content) {
  const devServerMatch = content.match(/devServer\s*:\s*\{[^}]*\bport\s*:\s*(\d+)/s);
  return devServerMatch ? parseTcpPort(devServerMatch[1]) : null;
}

async function readSubDirPorts(subDirPath) {
  let envPort = null;
  let vitePort = null;
  let nuxtPort = null;
  let hasViteConfig = false;
  let hasNuxtConfig = false;

  const envPath = join(subDirPath, '.env');
  if (existsSync(envPath)) {
    const env = parseEnvContents(await readFile(envPath, 'utf-8').catch(() => ''));
    envPort = parseTcpPort(env.get('PORT'))
      ?? parseTcpPort(env.get('VITE_PORT'))
      ?? parseTcpPort(env.get('NITRO_PORT'))
      ?? parseTcpPort(env.get('NUXT_PORT'));
  }

  for (const filename of VITE_ROOT_CONFIG_FILENAMES) {
    const configPath = join(subDirPath, filename);
    if (!existsSync(configPath)) continue;
    hasViteConfig = true;
    const content = await readFile(configPath, 'utf-8').catch(() => '');
    const port = extractVitePort(content);
    if (port) {
      vitePort = port;
      break;
    }
  }

  for (const filename of NUXT_CONFIG_FILENAMES) {
    const configPath = join(subDirPath, filename);
    if (!existsSync(configPath)) continue;
    hasNuxtConfig = true;
    const content = await readFile(configPath, 'utf-8').catch(() => '');
    const port = extractNuxtDevServerPort(content);
    if (port) {
      nuxtPort = port;
      break;
    }
  }

  return { envPort, vitePort, nuxtPort, hasViteConfig, hasNuxtConfig };
}

async function inspectSubAppDir(dirPath, relDir) {
  const subDirPath = join(dirPath, relDir);
  const pkgPath = join(subDirPath, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const content = await tryReadFile(pkgPath);
  const pkg = content ? safeJSONParse(content, null) : null;
  if (!pkg || typeof pkg !== 'object') return null;

  const scripts = pkg.scripts || {};
  const scriptName = scripts.dev ? 'dev' : scripts.start ? 'start' : null;
  if (!scriptName) return null;

  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const ports = await readSubDirPorts(subDirPath);

  let framework = 'node';
  if (deps.nuxt || ports.hasNuxtConfig) framework = 'nuxt';
  else if (deps.next) framework = 'nextjs';
  else if (deps.vite || ports.hasViteConfig) framework = 'vite';
  else if (deps.express) framework = 'express';

  const subName = basename(relDir);
  const isUi = ['nuxt', 'nextjs', 'vite'].includes(framework)
    || Boolean(deps.react || deps.vue)
    || /^(client|web|ui|frontend)$/i.test(subName);

  const scriptPort = extractScriptPort(scripts[scriptName]);
  const explicitPort = ports.vitePort ?? ports.nuxtPort ?? ports.envPort ?? scriptPort;
  const defaultPort = framework === 'vite' ? 5173
    : (framework === 'nuxt' || framework === 'nextjs') ? 3000
      : null;

  return {
    subName,
    relDir,
    scriptName,
    framework,
    isUi,
    port: explicitPort ?? defaultPort,
    hasBuild: Boolean(scripts.build),
  };
}

/**
 * Scan 1-level sub-app directories (`apps/*`, or `client`/`server` fallback)
 * when the repo root has no runnable `dev`/`start` script. Populates
 * PortOS-local per-process launch metadata (`cwd`, `command`, `port`/`ports`)
 * so collaborator/monorepo apps can run without writing an in-repo ecosystem.
 */
async function scanSubApps(dirPath, files, result, hasRootPkg) {
  if (result.startCommands.length > 0 || !usesPm2(result.type)) return null;

  const appsCandidates = [];
  let hasFlutterSubApps = false;
  if (files.includes('apps')) {
    const appsDir = join(dirPath, 'apps');
    const entries = await readdir(appsDir, { withFileTypes: true }).catch(() => []);
    const subDirs = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map(entry => entry.name)
      .sort();
    for (const name of subDirs) {
      const relDir = `apps/${name}`;
      if (existsSync(join(dirPath, relDir, 'pubspec.yaml'))) hasFlutterSubApps = true;
      appsCandidates.push(relDir);
    }
  }

  let subApps = [];
  for (const relDir of appsCandidates) {
    const info = await inspectSubAppDir(dirPath, relDir);
    if (info) subApps.push(info);
  }

  if (subApps.length === 0) {
    for (const dirName of SUBAPP_FALLBACK_DIRS) {
      if (!files.includes(dirName)) continue;
      const info = await inspectSubAppDir(dirPath, dirName);
      if (info) subApps.push(info);
    }
  }

  if (subApps.length > 0) {
    const baseSlug = toSlug(result.name);
    const hasUi = subApps.some(sub => sub.isUi);
    const hasServer = subApps.some(sub => !sub.isUi);
    const usedNames = new Set();
    const processes = [];

    for (const sub of subApps) {
      const subSlug = toSlug(sub.subName);
      let procName = `${baseSlug}-${subSlug}`;
      let suffix = 2;
      while (usedNames.has(procName)) procName = `${baseSlug}-${subSlug}-${suffix++}`;
      usedNames.add(procName);

      const command = sub.scriptName === 'dev' ? 'npm run dev' : 'npm start';
      const prefixCmd = `npm --prefix ${sub.relDir} ${sub.scriptName === 'dev' ? 'run dev' : 'start'}`;
      result.startCommands.push(prefixCmd);
      if (!result.buildCommand && sub.hasBuild) {
        result.buildCommand = `npm --prefix ${sub.relDir} run build`;
      }

      const proc = { name: procName, cwd: sub.relDir, command };
      if (sub.port) {
        const label = sub.isUi ? (hasServer ? 'devUi' : 'ui') : 'api';
        proc.port = sub.port;
        proc.ports = { [label]: sub.port };
        if (label === 'api' && !result.apiPort) result.apiPort = sub.port;
        else if (label === 'devUi' && !result.devUiPort) result.devUiPort = sub.port;
        else if (label === 'ui' && !result.uiPort) result.uiPort = sub.port;
      }
      processes.push(proc);
    }

    result.processes = processes;
    result.pm2ProcessNames = processes.map(p => p.name);

    if (result.type === 'unknown') {
      if (hasUi && hasServer) {
        result.type = subApps.some(sub => sub.framework === 'express') ? 'vite+express' : 'vite+node';
      } else if (hasUi) {
        const uiFramework = subApps.find(sub => sub.isUi)?.framework;
        result.type = uiFramework && uiFramework !== 'node' ? uiFramework : 'vite';
      } else {
        result.type = 'single-node-server';
      }
    }

    return { found: 'node', count: subApps.length };
  }

  // Coordination/tooling repos with no root package.json and no runnable server:
  // e.g. multi-app Flutter workspaces or script/pytest-only automation repos.
  if (!hasRootPkg && result.type === 'unknown' && (hasFlutterSubApps || files.includes('pytest.ini'))) {
    result.type = 'tooling';
    result.startCommands = [];
    result.pm2ProcessNames = [];
    return { found: 'tooling', count: 0 };
  }

  return null;
}

async function packageStep(dirPath, files, result, emit) {
  emit('package', 'running', { message: 'Reading package.json...' });
  const pkgPath = join(dirPath, 'package.json');

  if (!existsSync(pkgPath)) {
    // No package.json ⇒ nothing Node owns this repo, so fall back to marker-file
    // classification for the common non-Node runtimes. Guarded on `unknown` so an
    // Apple type already resolved in the files step isn't overwritten.
    const nonNodeType = result.type === 'unknown' ? classifyNonNodeType(files) : null;
    if (nonNodeType) result.type = nonNodeType;
    const subAppResult = nonNodeType ? null : await scanSubApps(dirPath, files, result, false);
    const message = nonNodeType
      ? `No package.json — detected ${nonNodeType} project`
      : subAppResult?.found === 'node'
        ? `No root package.json — detected ${subAppResult.count} sub-app(s)`
        : subAppResult?.found === 'tooling'
          ? 'No package.json — detected tooling repository'
          : 'No package.json found';
    emit('package', 'done', {
      message,
      type: result.type,
      ...(result.startCommands.length > 0 ? { startCommands: result.startCommands } : {}),
      ...(result.buildCommand ? { buildCommand: result.buildCommand } : {}),
      ...(result.pm2ProcessNames.length > 0 ? { pm2ProcessNames: result.pm2ProcessNames } : {}),
      ...(result.processes.length > 0 ? { processes: result.processes } : {}),
    });
    return;
  }

  const content = await tryReadFile(pkgPath);
  if (!content) return;
  const pkg = safeJSONParse(content, null);
  if (!pkg) {
    emit('package', 'error', { message: 'Invalid package.json format' });
    return;
  }
  applyPackageJson(pkg, result);
  const subAppResult = await scanSubApps(dirPath, files, result, true);
  emit('package', 'done', {
    message: subAppResult?.found === 'node'
      ? `Found: ${result.name} (${subAppResult.count} sub-app(s))`
      : `Found: ${result.name}`,
    name: result.name,
    description: result.description,
    type: result.type,
    startCommands: result.startCommands,
    ...(result.buildCommand ? { buildCommand: result.buildCommand } : {}),
    ...(result.pm2ProcessNames.length > 0 ? { pm2ProcessNames: result.pm2ProcessNames } : {}),
    ...(result.processes.length > 0 ? { processes: result.processes } : {}),
  });
}

async function applyEnvPorts(dirPath, result, configFiles) {
  const envPath = join(dirPath, '.env');
  if (!existsSync(envPath)) return;
  const content = await readFile(envPath, 'utf-8').catch(() => '');
  const env = parseEnvContents(content);
  const readTcpPort = (key) => parseTcpPort(env.get(key));
  const apiPort = readTcpPort('PORT');
  if (apiPort !== null) result.apiPort = apiPort;
  const devUiPort = readTcpPort('VITE_PORT');
  if (devUiPort !== null) result.devUiPort = devUiPort;
  const nuxtPort = readTcpPort('NITRO_PORT') ?? readTcpPort('NUXT_PORT');
  if (nuxtPort !== null && result.uiPort === null && result.devUiPort === null) {
    result.devUiPort = nuxtPort;
  }
  configFiles.push('.env');
}

async function applyViteConfigPorts(dirPath, result, configFiles) {
  for (const viteConfig of VITE_ROOT_CONFIG_FILENAMES) {
    const configPath = join(dirPath, viteConfig);
    if (!existsSync(configPath)) continue;
    const content = await readFile(configPath, 'utf-8').catch(() => '');
    const port = extractVitePort(content);
    if (port) result.devUiPort = port;
    configFiles.push(viteConfig);
  }
}

async function applyNuxtConfigPorts(dirPath, result, configFiles) {
  for (const nuxtConfig of NUXT_CONFIG_FILENAMES) {
    const configPath = join(dirPath, nuxtConfig);
    if (!existsSync(configPath)) continue;
    const content = await readFile(configPath, 'utf-8').catch(() => '');
    const port = extractNuxtDevServerPort(content);
    if (port) result.devUiPort = port;
    configFiles.push(nuxtConfig);
  }
}

/** Fold the parsed ecosystem processes into `result`, deriving any unset ports. */
async function applyParsedProcesses(dirPath, parsedProcesses, result) {
  // For processes that use vite and don't have a port, check their cwd for vite.config
  for (const proc of parsedProcesses) {
    const vitePort = await resolveViteConfigPortForProcess(dirPath, proc);
    if (vitePort) proc.port = vitePort;
    // Clean up internal properties
    delete proc.cwd;
    delete proc.usesVite;
  }

  result.processes = parsedProcesses;
  result.pm2ProcessNames = parsedProcesses.map(p => p.name);

  const apiProc = parsedProcesses.find(p => p.ports?.api);
  if (apiProc && !result.apiPort) result.apiPort = apiProc.ports.api;
  const uiProc = parsedProcesses.find(p => p.ports?.ui);
  if (uiProc && !result.uiPort) result.uiPort = uiProc.ports.ui;
  const devUiProc = parsedProcesses.find(p => p.ports?.devUi);
  if (devUiProc && !result.devUiPort) result.devUiPort = devUiProc.ports.devUi;
  // When app has API + Vite dev but no dedicated UI port,
  // the prod UI is served by the API server
  if (!result.uiPort && result.apiPort && result.devUiPort) result.uiPort = result.apiPort;
}

async function applyEcosystemConfig(dirPath, result, configFiles) {
  for (const ecosystemFile of ECOSYSTEM_CONFIG_FILENAMES) {
    const ecosystemPath = join(dirPath, ecosystemFile);
    if (!existsSync(ecosystemPath)) continue;
    const content = await readFile(ecosystemPath, 'utf-8').catch(() => '');
    if (!content) continue;

    const { processes: parsedProcesses, pm2Home } = parseEcosystemConfig(content);
    if (pm2Home) result.pm2Home = pm2Home;
    if (parsedProcesses.length > 0) await applyParsedProcesses(dirPath, parsedProcesses, result);

    // Extract UI port from CLIENT_URL (still needed as it's not in process configs)
    const clientUrlMatch = content.match(/CLIENT_URL\s*:\s*['"]https?:\/\/[^:]+:(\d+)/);
    if (clientUrlMatch && !result.uiPort) result.uiPort = parseInt(clientUrlMatch[1], 10);

    configFiles.push(ecosystemFile);
    break; // Only the winning file: PM2 never reads the shadowed one.
  }
}

async function configStep(dirPath, result, emit) {
  emit('config', 'running', { message: 'Checking configuration files...' });
  const configFiles = [];

  await applyEnvPorts(dirPath, result, configFiles);
  await applyViteConfigPorts(dirPath, result, configFiles);
  await applyNuxtConfigPorts(dirPath, result, configFiles);
  await applyEcosystemConfig(dirPath, result, configFiles);

  // Framework default ports when no explicit port was configured in .env,
  // framework config, sub-apps, or ecosystem config.
  if (!result.uiPort && !result.devUiPort && !result.apiPort) {
    if (result.type === 'nuxt' || result.type === 'nextjs') {
      result.uiPort = 3000;
    } else if (result.type === 'vite' && configFiles.some(f => f.startsWith('vite.config.'))) {
      result.devUiPort = 5173;
    }
  }

  // When config-file heuristics found a Vite/Nuxt dev port but no dedicated uiPort,
  // derive uiPort: API serves prod UI if present, otherwise devUiPort is the only UI
  if (!result.uiPort && result.devUiPort) {
    result.uiPort = result.apiPort ?? result.devUiPort;
  }

  emit('config', 'done', {
    message: configFiles.length ? `Found: ${configFiles.join(', ')}` : 'No config files found',
    uiPort: result.uiPort,
    devUiPort: result.devUiPort,
    apiPort: result.apiPort,
    pm2ProcessNames: result.pm2ProcessNames.length > 0 ? result.pm2ProcessNames : undefined,
    processes: result.processes.length > 0 ? result.processes : undefined,
    configFiles
  });
}

/** Generate PM2 process names only when the ecosystem config supplied none. */
function defaultPm2ProcessNames(result) {
  const baseName = result.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
  return result.type === 'vite+express' ? [`${baseName}-ui`, `${baseName}-api`] : [baseName];
}

async function pm2Step(result, emit) {
  if (!usesPm2(result.type)) {
    emit('pm2', 'skipped', { message: `Not applicable for ${result.type} apps` });
    return;
  }

  emit('pm2', 'running', { message: 'Checking PM2 processes...' });
  // `listProcessesStrict()` returns `null` when the read itself FAILED (vs
  // `[]` for a successful read with no processes) — the absent-vs-empty
  // contract from issue #968, now the one non-test owner of raw `pm2 jlist`
  // execution/parsing alongside `autofixer/shared.js` (#8164). Use custom
  // PM2_HOME if detected from ecosystem config.
  const pm2Processes = await listProcessesStrict(result.pm2Home || null);

  if (pm2Processes === null) {
    // A failed read must not be reported as "no matching processes" — that
    // would silently drop the pm2ProcessNames the ecosystem config already
    // found. Leave result.pm2Status/pm2ProcessNames as already derived and
    // surface the read failure on its own stage.
    emit('pm2', 'error', { message: 'PM2 process read failed — status is unavailable' });
    return;
  }

  // Look for processes that might be this app
  const possibleNames = [
    result.name,
    result.name.toLowerCase(),
    result.name.toLowerCase().replace(/[^a-z0-9]/g, '-'),
    `${result.name}-ui`,
    `${result.name}-api`
  ];
  const matchingProcesses = pm2Processes.filter(p =>
    possibleNames.some(name => p.name.includes(name) || name.includes(p.name))
  );

  if (matchingProcesses.length === 0) {
    emit('pm2', 'done', { message: 'No matching PM2 processes found' });
    if (result.pm2ProcessNames.length === 0) result.pm2ProcessNames = defaultPm2ProcessNames(result);
    return;
  }

  result.pm2Status = matchingProcesses.map(p => ({ name: p.name, status: p.status, pid: p.pid }));
  // Use actual found PM2 process names
  result.pm2ProcessNames = matchingProcesses.map(p => p.name);
  emit('pm2', 'done', {
    message: `Found ${matchingProcesses.length} running process(es)`,
    pm2Status: result.pm2Status,
    pm2ProcessNames: result.pm2ProcessNames
  });
}

/** Fast, no-AI description: the first non-heading, non-image README line. */
async function readmeStep(dirPath, result, emit) {
  if (result.description) {
    emit('readme', 'skipped', { message: 'Description already found in package.json' });
    return;
  }

  emit('readme', 'running', { message: 'Reading README.md...' });
  for (const readmeFile of ['README.md', 'readme.md', 'Readme.md']) {
    const readmePath = join(dirPath, readmeFile);
    if (!existsSync(readmePath)) continue;
    const content = await readFile(readmePath, 'utf-8').catch(() => '');
    if (!content) continue;
    const lines = content.split('\n').filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('!'));
    if (lines.length > 0) result.description = lines[0].trim().substring(0, 200);
    emit('readme', 'done', { message: `Found: ${readmeFile}`, description: result.description });
    return;
  }
  emit('readme', 'done', { message: 'No README found' });
}

async function iconStep(dirPath, result, emit) {
  emit('icon', 'running', { message: 'Looking for app icon...' });
  const detectedIcon = await detectAppIcon(dirPath, result.type);
  if (!detectedIcon) {
    emit('icon', 'done', { message: 'No app icon found' });
    return;
  }
  result.appIconPath = detectedIcon;
  emit('icon', 'done', { message: `Found: ${basename(detectedIcon)}`, appIconPath: detectedIcon });
}

/**
 * Stream detection results to a socket as each step completes
 */
export async function streamDetection(socket, dirPath) {
  const emit = (step, status, data = {}) => {
    socket.emit('detect:step', { step, status, data, timestamp: Date.now() });
  };

  const result = {
    name: '',
    description: '',
    uiPort: null,
    devUiPort: null,
    apiPort: null,
    buildCommand: null,
    startCommands: [],
    pm2ProcessNames: [],
    pm2Status: null,
    processes: [],
    pm2Home: null,
    type: 'unknown',
    nativeLaunch: null,
    appIconPath: null
  };

  if (!await validateStep(socket, dirPath, result, emit)) return;

  const files = await filesStep(dirPath, result, emit);
  const godotNativeLaunch = detectGodotNativeLaunch(dirPath);
  await packageStep(dirPath, files, result, emit);
  // Native game launch is additive: web ports/processes remain the standard
  // managed app while the game gets its own explicit action.
  if (godotNativeLaunch) result.nativeLaunch = godotNativeLaunch;

  await configStep(dirPath, result, emit);
  await pm2Step(result, emit);
  await readmeStep(dirPath, result, emit);
  await iconStep(dirPath, result, emit);

  socket.emit('detect:complete', { success: true, result });
}
