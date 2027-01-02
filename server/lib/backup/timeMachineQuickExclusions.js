/** Inspect and add Time Machine exclusions for regenerable folders, and undo a wrong one, without elevated privileges. */
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { VIDEO_THUMBNAILS_DIR } from '../../../scripts/lib/timeMachineExclude.js';
import { createMutex } from '../asyncMutex.js';
import { ServerError } from '../errorHandler.js';
import { isPathInsideDir } from '../pathSafety.js';
import { runCliBounded } from '../runCliBounded.js';

const TMUTIL = '/usr/bin/tmutil';
export const TIME_MACHINE_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Time-Machine-Settings.extension';
const withWriteLock = createMutex();

function cacheCandidates({ installRoot, home, env }) {
  const specs = [
    [installRoot, 'data/cache', 'PortOS cache'],
    [installRoot, 'data/image-thumbnails', 'Image thumbnails'],
    [installRoot, 'data/image-covers', 'Image covers'],
    [installRoot, 'data/video-poster-thumbnails', 'Video poster thumbnails'],
    [installRoot, 'data/dev-artifact-previews', 'Development file previews'],
    [installRoot, 'data/video-thumbnails/film-previews', 'Film shot previews'],
    [installRoot, 'node_modules', 'PortOS dependencies'],
    [installRoot, 'client/node_modules', 'Client dependencies'],
    [installRoot, 'server/node_modules', 'Server dependencies'],
  ].map(([root, subpath, label]) => ({ root, path: join(root, subpath), label }));

  // Never return a harness home, sessions, state, config, plugin source or
  // worktree: only installed plugin copies or the dedicated cache tree.
  for (const [defaultDir, override, subpath, label] of [
    ['.codex', env.CODEX_HOME, 'plugins/cache', 'Codex plugin cache'],
    ['.claude', env.CLAUDE_CONFIG_DIR, 'plugins/cache', 'Claude Code plugin cache'],
    ['.cache', env.XDG_CACHE_HOME, 'opencode', 'OpenCode cache'],
  ]) {
    for (const base of new Set([join(home, defaultDir), override].filter(Boolean))) {
      if (!isAbsolute(base) || !isPathInsideDir(home, base)) continue;
      specs.push({ root: home, path: join(base, subpath), label });
    }
  }
  return specs;
}

async function identifyFolder({ root, path, label }) {
  if (!isPathInsideDir(root, path) || /[\r\n\u0000]/.test(path)) return null;
  try {
    const [anchor, canonical, stat] = await Promise.all([realpath(root), realpath(path), lstat(path, { bigint: true })]);
    // Don't follow symlinks within the chosen root, including a linked leaf.
    // IDs bind to the inode as well as the path so a recreated directory must be rechecked.
    if (!stat.isDirectory() || resolve(anchor, relative(root, path)) !== canonical) return null;
    const id = createHash('sha256').update(`${canonical}\0${stat.dev}\0${stat.ino}\0${stat.birthtimeNs}`).digest('hex');
    return { id, label, path: canonical };
  } catch {
    return null;
  }
}

async function readFolders(config) {
  const entries = await Promise.all(cacheCandidates(config).map(identifyFolder));
  return [...new Map(entries.filter(Boolean).map(entry => [entry.id, entry])).values()];
}

async function statusOf(path, run) {
  const { code, stdout } = await run(TMUTIL, ['isexcluded', path], { timeoutMs: 5_000 });
  if (code !== 0) return 'unknown';
  if (/^\[Excluded\]\s/m.test(stdout)) return 'excluded';
  if (/^\[Included\]\s/m.test(stdout)) return 'included';
  return 'unknown';
}

const withStatus = (folders, run) => Promise.all(folders.map(async folder => ({ ...folder, status: await statusOf(folder.path, run) })));

/** Holds files nothing can rebuild: never a candidate, reported only when it may be left out of backups. */
const identifyKeptFolder = ({ installRoot }) => identifyFolder({
  root: installRoot, path: join(installRoot, VIDEO_THUMBNAILS_DIR), label: 'Cover art and posters',
});

async function runCheck(config, run) {
  const kept = await identifyKeptFolder(config);
  const [folders, [shouldBackUp]] = await Promise.all([
    readFolders(config).then(entries => withStatus(entries, run)),
    withStatus(kept ? [kept] : [], run),
  ]);
  return {
    supported: true,
    settingsUrl: TIME_MACHINE_SETTINGS_URL,
    folders,
    shouldBackUp: shouldBackUp && shouldBackUp.status !== 'included' ? shouldBackUp : null,
  };
}

function assertMacOS(platform) {
  if (platform !== 'darwin') {
    throw new ServerError('Time Machine is only available on macOS', { status: 400, code: 'TIME_MACHINE_UNSUPPORTED' });
  }
}

export async function checkTimeMachineExclusions({ installRoot, home = homedir(), env = process.env,
  platform = process.platform, run = runCliBounded }) {
  if (platform !== 'darwin') return { supported: false, folders: [] };
  return runCheck({ installRoot, home, env }, run);
}

export async function addTimeMachineExclusions(ids, { installRoot, home = homedir(), env = process.env,
  platform = process.platform, run = runCliBounded }) {
  assertMacOS(platform);
  return withWriteLock(async () => {
    const config = { installRoot, home, env };
    const folders = await readFolders(config);
    const selected = [...new Set(ids)].map(id => folders.find(folder => folder.id === id));
    const stale = () => new ServerError('The selected folders changed. Check Time Machine again before adding exclusions.', {
      status: 409, code: 'TIME_MACHINE_SELECTION_CHANGED',
    });
    if (selected.some(folder => !folder)) throw stale();
    const included = (await withStatus(selected, run)).filter(folder => folder.status === 'included');
    if (included.length > 0) {
      const current = new Set((await readFolders(config)).map(folder => folder.id));
      if (included.some(folder => !current.has(folder.id))) throw stale();
      // No -p, -v, sudo or shell: use macOS's ordinary folder-attached exclusion.
      // Even a nonzero exit can mean partial success. Verify each folder below.
      await run(TMUTIL, ['addexclusion', ...included.map(folder => folder.path)], { timeoutMs: 25_000 });
    }
    return runCheck(config, run);
  });
}

export async function includeInTimeMachine(id, { installRoot, home = homedir(), env = process.env,
  platform = process.platform, run = runCliBounded }) {
  assertMacOS(platform);
  return withWriteLock(async () => {
    const config = { installRoot, home, env };
    const folder = await identifyKeptFolder(config);
    if (folder?.id !== id) {
      throw new ServerError('That folder cannot be included. Check Time Machine again.', {
        status: 409, code: 'TIME_MACHINE_SELECTION_CHANGED',
      });
    }
    // No -p or sudo: removes the folder-attached kind only. The check reports a fixed-path one.
    await run(TMUTIL, ['removeexclusion', folder.path], { timeoutMs: 25_000 });
    return runCheck(config, run);
  });
}
