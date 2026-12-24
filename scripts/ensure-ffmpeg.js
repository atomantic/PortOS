#!/usr/bin/env node
/**
 * Installs ffmpeg through the platform package manager when it is missing.
 *
 * ffmpeg is a runtime dependency of the media/video features (camera-device
 * enumeration, video generation, thumbnailing, audio mux): server/lib/ffmpeg.js
 * shells out to the `ffmpeg` binary, and without it those paths fail at runtime
 * with `spawn ffmpeg ENOENT`. It is not an npm package, so setup and update both
 * call this one helper (scripts/setup.js, update.sh, update.ps1).
 *
 * Always exits 0: PortOS boots without ffmpeg and only the media paths degrade,
 * so a failed install must never fail a setup or an unattended update.
 *
 * `--non-interactive` is for callers with no TTY (the update scripts): a Linux
 * install then uses `sudo -n` and gives up with a manual hint when passwordless
 * sudo is unavailable, instead of blocking on a password prompt nobody can answer.
 * Windows installs through winget (Gyan.FFmpeg) with every prompt and
 * agreement answered, so a spawned child never waits on a person.
 *
 * Node builtins only: scripts/setup.js runs this on a clone with no node_modules.
 */
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';

/** True when `name` resolves to an executable file on PATH (PATHEXT-aware on win32). */
export function commandExists(name, { platform = process.platform, env = process.env } = {}) {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const extensions = platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== 'win32') accessSync(candidate, constants.X_OK);
        return true;
      } catch { /* not here; keep looking */ }
    }
  }
  return false;
}

/**
 * Where a winget install of ffmpeg lands: the Links alias directory (user and machine scope), or, when winget
 * could not create the alias, the package's own versioned bin directory. A server started before the install
 * has neither on PATH, so discovery looks here too (server/lib/ffmpeg/discovery.js).
 */
export function wingetFfmpegCandidates(env = process.env) {
  const roots = [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet'), env.ProgramFiles && join(env.ProgramFiles, 'WinGet')].filter(Boolean);
  const candidates = roots.map((root) => join(root, 'Links', 'ffmpeg.exe'));
  for (const root of roots) {
    const packages = join(root, 'Packages');
    const listDirs = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { return []; } };
    for (const pkg of listDirs(packages).filter((name) => name.startsWith(`${FFMPEG_WINGET_ID}_`))) {
      for (const build of listDirs(join(packages, pkg))) candidates.push(join(packages, pkg, build, 'bin', 'ffmpeg.exe'));
    }
  }
  return candidates;
}

/** Runs `[command, ...args]` with the parent's stdio; true on exit 0. */
function runCommand([command, ...args]) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  return result.status === 0;
}

/** The winget package and the flags that keep winget from waiting on a prompt nobody can answer. */
export const FFMPEG_WINGET_ID = 'Gyan.FFmpeg';
export const WINGET_FFMPEG_INSTALL = Object.freeze(['winget', 'install', '--id', FFMPEG_WINGET_ID, '--exact',
  '--disable-interactivity', '--accept-source-agreements', '--accept-package-agreements']);

const MANUAL_HINTS = {
  win32: 'winget (App Installer from the Microsoft Store) is not installed, so ffmpeg cannot be installed automatically.',
  darwin: 'Install Homebrew (https://brew.sh) then run: brew install ffmpeg',
  other: 'Unrecognized platform — install ffmpeg manually so media/video features work.'
};

/** Linux package managers in preference order; each is the full command list to run. */
const LINUX_MANAGERS = [
  { bin: 'apt-get', commands: (sudo) => [[...sudo, 'apt-get', 'update'], [...sudo, 'apt-get', 'install', '-y', 'ffmpeg']] },
  { bin: 'dnf', commands: (sudo) => [[...sudo, 'dnf', 'install', '-y', 'ffmpeg']] },
  { bin: 'pacman', commands: (sudo) => [[...sudo, 'pacman', '-S', '--noconfirm', 'ffmpeg']] }
];

/**
 * The Linux ffmpeg install plan: `{ manager, sudo, commands }`, or `{ blocked }`
 * when privileges are missing, or `{}` with no known package manager. Shared with
 * scripts/setup-motion.js so both installers agree on root/sudo handling.
 */
export function linuxFfmpegPlan({
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
  has = (name) => commandExists(name),
  nonInteractive = false,
  canSudoNonInteractive = () => runCommand(['sudo', '-n', 'true'])
} = {}) {
  // A root container (e.g. the Docker image) has no sudo binary, so prefixing
  // unconditionally would fail to install even with apt-get present.
  let sudo = [];
  if (!isRoot) {
    if (!has('sudo')) {
      return { blocked: 'Not root and sudo unavailable — install ffmpeg manually (e.g. sudo apt-get install ffmpeg).' };
    }
    if (nonInteractive) {
      if (!canSudoNonInteractive()) {
        return { blocked: 'ffmpeg missing and passwordless sudo unavailable — install manually: sudo apt-get install ffmpeg (or your distro\'s equivalent).' };
      }
      sudo = ['sudo', '-n'];
    } else {
      sudo = ['sudo'];
    }
  }
  const manager = LINUX_MANAGERS.find(({ bin }) => has(bin));
  return manager ? { manager, sudo, commands: manager.commands(sudo) } : {};
}

/**
 * Returns 'present', 'installed' or 'unavailable'. Every collaborator is
 * injectable so each platform branch is testable without a package manager.
 */
export function ensureFfmpeg({
  nonInteractive = false,
  platform = process.platform,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
  has = (name) => commandExists(name, { platform }),
  run = runCommand,
  canSudoNonInteractive = () => runCommand(['sudo', '-n', 'true']),
  log = console.log,
  // winget links the binary into a directory a PATH inherited from before the install lacks.
  wingetInstalled = () => wingetFfmpegCandidates().some((candidate) => existsSync(candidate))
} = {}) {
  if (has('ffmpeg') || (platform === 'win32' && wingetInstalled())) return 'present';
  log('🎞️  ffmpeg not found — required for camera devices, video generation, and thumbnails.');

  if (platform === 'darwin') {
    if (has('brew')) {
      log('📦 Installing ffmpeg via Homebrew...');
      if (!run(['brew', 'install', 'ffmpeg'])) log('⚠️  brew install ffmpeg failed — install manually: brew install ffmpeg');
    } else {
      log(`⚠️  Homebrew not found. ${MANUAL_HINTS.darwin}`);
    }
  } else if (platform === 'linux') {
    const plan = linuxFfmpegPlan({ isRoot, has, nonInteractive, canSudoNonInteractive });
    if (plan.blocked) {
      log(`⚠️  ${plan.blocked}`);
    } else if (!plan.manager) {
      log('⚠️  No known package manager (apt-get/dnf/pacman). Install ffmpeg manually so media/video features work.');
    } else {
      const { manager, sudo } = plan;
      log(`📦 Installing ffmpeg via ${manager.bin}${sudo.length && !nonInteractive ? ' (may prompt for sudo)' : ''}...`);
      const installed = plan.commands.every((command) => run(command));
      if (!installed) log(`⚠️  ${manager.bin} install ffmpeg failed — install manually: ${isRoot ? '' : 'sudo '}${manager.bin} install ffmpeg`);
    }
  } else if (platform === 'win32' && has('winget')) {
    log('📦 Installing ffmpeg via winget...');
    if (!run(WINGET_FFMPEG_INSTALL)) log('⚠️  winget install of ffmpeg failed');
    if (wingetInstalled()) return 'installed';
  } else {
    log(`⚠️  ${MANUAL_HINTS[platform] ?? MANUAL_HINTS.other}`);
  }

  return has('ffmpeg') ? 'installed' : 'unavailable';
}

if (isDirectlyInvoked(import.meta.url)) {
  try {
    const status = ensureFfmpeg({ nonInteractive: process.argv.includes('--non-interactive') });
    console.log(`🎞️  ffmpeg: ${status}`);
  } catch (err) {
    console.log(`⚠️  ffmpeg check failed: ${err.message ?? err} — continuing without it`);
  }
  process.exitCode = 0;
}
