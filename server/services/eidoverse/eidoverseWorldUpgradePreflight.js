import { lstat, open, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { parseCommandArgs } from '../../lib/commandSecurity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { dataPath } from '../../lib/fileUtils.js';

const WORLD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const GENESIS_PEEK_BYTES = 64 * 1024;

const ignoreMissing = (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

async function configuredWorldDirectories(app, inherited) {
  const args = parseCommandArgs(app.startCommands?.[0] || '');
  const envFiles = args.flatMap((arg, i) => arg === '--env-file'
    ? [args[i + 1]]
    : arg.startsWith('--env-file=') ? [arg.slice('--env-file='.length)] : []);
  // Bun gives exported variables precedence. Check the file's selection too:
  // an existing PM2 entry can keep a different environment across a restart.
  // The managed launcher supplies .env.portos; allow Bun's default .env when
  // an operator doesn't pass a file.
  const configPaths = envFiles.length ? envFiles : ['.env'];
  const configured = await Promise.all(configPaths.map(async (path) => {
    if (!path) throw new Error('Missing Bun environment file path');
    const contents = await readFile(resolve(app.repoPath, path), 'utf8').catch(ignoreMissing);
    const dir = contents === null ? null : parseEnv(contents).WORLDS_DIR;
    // Bun expands env variables in env files. Refuse an ambiguous selection
    // rather than probing a literal path and incorrectly calling it empty.
    if (dir?.includes('$')) throw new Error('Use a literal WORLDS_DIR in the Eidoverse environment file');
    return dir;
  }));
  const dirs = [inherited, ...configured].filter(dir => dir !== undefined && dir !== null);
  return [...new Set((dirs.length ? dirs : ['worlds']).map(dir => resolve(app.repoPath, dir)))];
}

async function hasCurrentGenesis(path) {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(GENESIS_PEEK_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const newline = bytes.subarray(0, bytesRead).indexOf(10);
    if (newline < 0) return false;
    const genesis = JSON.parse(bytes.toString('utf8', 0, newline));
    return genesis?.kind === 'genesis' && genesis.body?.dialect === 'eidoverse-log' && genesis.body?.v === 4;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally {
    await handle.close();
  }
}

async function inspectWorld(path) {
  const [legacy, current, swap] = await Promise.all([
    lstat(join(path, 'log.jsonl')).catch(ignoreMissing),
    lstat(join(path, 'world.jsonl')).catch(ignoreMissing),
    lstat(join(path, 'translation.lock')).catch(ignoreMissing),
  ]);
  if (swap) return 'interrupted conversion';
  if ((legacy && !legacy.isFile()) || (current && !current.isFile())) return 'non-regular world log';
  if (current) return await hasCurrentGenesis(join(path, 'world.jsonl')) ? null : 'unrecognized world.jsonl';
  return legacy ? 'legacy log.jsonl' : null;
}

async function readSelectedWorld(stateFile) {
  const content = await readFile(stateFile, 'utf8').catch(ignoreMissing);
  if (content === null) return null;
  const raw = JSON.parse(content)?.world;
  const world = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return WORLD_NAME.test(world) ? world : null;
}

const describeFindings = (findings) => findings.slice(0, 5).join(', ')
  + (findings.length > 5 ? ` and ${findings.length - 5} more` : '');

/**
 * Eidoverse can answer HTTP while refusing to open a v1 or interrupted save.
 * This read-only marker check never runs the importer, claims ownership, or
 * treats a recognizable genesis as proof that every entry can be replayed.
 */
export async function assertEidoverseWorldUpdateReady(app, {
  inheritedWorldDir = process.env.WORLDS_DIR,
  stateFile = dataPath('eidoverse', 'portos-world.json'),
} = {}) {
  const blocked = [];
  const inactive = [];
  try {
    const selected = await readSelectedWorld(stateFile);
    for (const root of await configuredWorldDirectories(app, inheritedWorldDir)) {
      const entries = await readdir(root, { withFileTypes: true }).catch(ignoreMissing) || [];
      // Only downgrade other saves when PortOS's saved selection actually
      // exists in this root. A missing/stale selector must not hide a problem.
      const hasSelected = selected && entries.some(entry => entry.name === selected && entry.isDirectory());
      for (const entry of entries) {
        if (!WORLD_NAME.test(entry.name)) continue;
        const reason = entry.isSymbolicLink() ? 'linked world directory'
          : entry.isDirectory() ? await inspectWorld(join(root, entry.name)) : null;
        if (reason) (hasSelected && entry.name !== selected ? inactive : blocked).push(`${entry.name} (${reason})`);
      }
    }
  } catch (error) {
    throw new ServerError(
      'Could not inspect Eidoverse saves before the update. Check WORLDS_DIR, PortOS world settings, and permissions; no migration was attempted.',
      { status: 409, code: 'EIDOVERSE_WORLD_CHECK_FAILED', context: { filesystemCode: error.code } },
    );
  }
  if (blocked.length) {
    throw new ServerError(
      `Eidoverse update paused: ${describeFindings(blocked)}. Back up WORLDS_DIR and use the reviewed migration or recovery procedure in docs/EIDOVERSE_WORLD_UPGRADE.md. PortOS did not migrate any saves or change ownership.`,
      { status: 409, code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED' },
    );
  }
  return { inactiveWarning: inactive.length
    ? `Other Eidoverse saves may not open after this update: ${describeFindings(inactive)}. No saves were changed.`
    : null };
}
