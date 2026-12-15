import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { parseCommandArgs } from '../../lib/commandSecurity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { dataPath } from '../../lib/fileUtils.js';
import { eidoverseRecoveryHeld, hasEidoverseRecoveryHold } from './eidoverseRecoveryFence.js';

const WORLD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const GENESIS_PEEK_BYTES = 64 * 1024;
const FINDING_LIMIT = 5;
const WORLD_ISSUE_LABEL = {
  'linked-world': 'linked world directory',
  'interrupted-conversion': 'interrupted conversion',
  'non-regular-log': 'non-regular world log',
  'unknown-world-log': 'unrecognized world.jsonl',
  'legacy-world-log': 'legacy log.jsonl',
};

const ignoreMissing = (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

export async function configuredEidoverseDirectories(app, inherited, variable, fallback) {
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
    const dir = contents === null ? null : parseEnv(contents)[variable];
    // Bun expands env variables in env files. Refuse an ambiguous selection
    // rather than probing a literal path and incorrectly calling it empty.
    if (dir?.includes('$')) throw new Error(`Use a literal ${variable} in the Eidoverse environment file`);
    return dir;
  }));
  const dirs = [inherited, ...configured].filter(dir => dir !== undefined && dir !== null);
  return [...new Set((dirs.length ? dirs : [fallback]).map(dir => resolve(app.repoPath, dir)))];
}

async function hasCurrentGenesis(path) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await handle.stat()).isFile()) return false;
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

async function inspectWorld(path, hasStage) {
  if (hasStage) return 'interrupted-conversion';
  const [legacy, current, swap, original, identities] = await Promise.all([
    lstat(join(path, 'log.jsonl')).catch(ignoreMissing),
    lstat(join(path, 'world.jsonl')).catch(ignoreMissing),
    lstat(join(path, 'translation.lock')).catch(ignoreMissing),
    lstat(join(path, 'log.original.jsonl')).catch(ignoreMissing),
    lstat(join(path, '.identities.json')).catch(ignoreMissing),
  ]);
  if (swap || identities || (current && legacy) || (original && !current)) return 'interrupted-conversion';
  if (!current) {
    const remnants = await Promise.all(['snapshot.original.json', 'poses.original.json', 'translation.json']
      .map(name => lstat(join(path, name)).catch(ignoreMissing)));
    if (remnants.some(Boolean)) return 'interrupted-conversion';
  }
  if ((legacy && !legacy.isFile()) || (current && !current.isFile())) return 'non-regular-log';
  if (current) return await hasCurrentGenesis(join(path, 'world.jsonl')) ? null : 'unknown-world-log';
  return legacy ? 'legacy-world-log' : null;
}

export async function readSelectedEidoverseWorld(stateFile = dataPath('eidoverse', 'portos-world.json')) {
  const content = await readFile(stateFile, 'utf8').catch(ignoreMissing);
  if (content === null) return null;
  const raw = JSON.parse(content)?.world;
  const world = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return WORLD_NAME.test(world) ? world : null;
}

const describeFindings = (findings) => findings.slice(0, FINDING_LIMIT)
  .map(({ world, kind }) => `${world} (${WORLD_ISSUE_LABEL[kind]})`).join(', ')
  + (findings.length > FINDING_LIMIT ? ` and ${findings.length - FINDING_LIMIT} more` : '');

async function rehearsalSelection(roots, blocked, selectedWorld) {
  if (!blocked.length) return { status: 'not-needed' };
  if (roots.length !== 1 || !selectedWorld || blocked.length !== 1 || !blocked[0].selected) {
    return { status: 'ambiguous-selection' };
  }
  if (blocked[0].kind !== 'legacy-world-log') return { status: 'unsupported-save' };

  const root = roots[0];
  if (!(await lstat(root)).isDirectory()) {
    // The ordinary update check can still inspect a configured link. Do not
    // make that relative alias the source of an automated migration.
    return { status: 'linked-root' };
  }
  const worldsRoot = await realpath(root);
  const sourceDir = join(worldsRoot, selectedWorld);
  if (await realpath(sourceDir) !== sourceDir) return { status: 'linked-root' };
  // This is a candidate, NOT a backup, verified legacy format, or permission
  // to run the importer. The caller must re-open/recheck it under its fence.
  return { status: 'legacy-candidate', worldsRoot, world: selectedWorld };
}

async function inspectWorldRoot(root, selectedWorld, blocked, inactive) {
  const entries = await readdir(root, { withFileTypes: true }).catch(ignoreMissing) || [];
  // Only downgrade other saves when PortOS's saved selection actually exists
  // in this root. A missing/stale selector must not hide a problem.
  const hasSelected = selectedWorld && entries.some(entry => entry.name === selectedWorld && entry.isDirectory());
  const staged = new Set(entries.map(entry => /^\.translating-([a-z0-9][a-z0-9_-]{0,63})-[a-f0-9]{8}$/i.exec(entry.name)?.[1]).filter(Boolean));
  const names = new Set(entries.map(entry => entry.name));
  for (const world of staged) {
    if (!names.has(world)) {
      const selected = world === selectedWorld;
      (hasSelected && !selected ? inactive : blocked).push({ world, selected, kind: 'interrupted-conversion' });
    }
  }
  for (const entry of entries) {
    if (!WORLD_NAME.test(entry.name)) continue;
    const kind = entry.isSymbolicLink() ? 'linked-world'
      : entry.isDirectory() ? await inspectWorld(join(root, entry.name), staged.has(entry.name)) : null;
    if (!kind) continue;
    const selected = entry.name === selectedWorld;
    (hasSelected && !selected ? inactive : blocked).push({ world: entry.name, kind, selected });
  }
}

export async function assertNoEidoverseRecoveryHold(app, roots) {
  const directories = roots ?? await configuredEidoverseDirectories(app, process.env.WORLDS_DIR, 'WORLDS_DIR', 'worlds');
  if ((await Promise.all(directories.map(hasEidoverseRecoveryHold))).some(Boolean)) throw eidoverseRecoveryHeld();
}

/**
 * Server-only inspection, shared by the update guard and migration preparation.
 * A rehearsal candidate identifies a root to recheck, not a durable selection
 * receipt; neither this inspection nor its public summary starts a converter.
 */
export async function inspectEidoverseWorldSaves(app, {
  inheritedWorldDir = process.env.WORLDS_DIR,
  stateFile = dataPath('eidoverse', 'portos-world.json'),
} = {}) {
  const blocked = [];
  const inactive = [];
  try {
    const selectedWorld = await readSelectedEidoverseWorld(stateFile);
    const roots = await configuredEidoverseDirectories(app, inheritedWorldDir, 'WORLDS_DIR', 'worlds');
    await assertNoEidoverseRecoveryHold(app, roots);
    for (const root of roots) {
      await inspectWorldRoot(root, selectedWorld, blocked, inactive);
    }
    const rehearsal = await rehearsalSelection(roots, blocked, selectedWorld);
    return { selectedWorld, blocked, inactive, rehearsal };
  } catch (error) {
    if (error instanceof ServerError) throw error;
    throw new ServerError(
      'Could not inspect Eidoverse saves before the update. Check WORLDS_DIR, PortOS world settings, and permissions; no migration was attempted.',
      { status: 409, code: 'EIDOVERSE_WORLD_CHECK_FAILED', context: { filesystemCode: error.code } },
    );
  }
}

/**
 * Eidoverse can answer HTTP while refusing to open a v1 or interrupted save.
 * Preserve the fail-closed gate and omit raw configured paths from the error.
 */
export async function assertEidoverseWorldUpdateReady(app, options) {
  const { selectedWorld, blocked, inactive, rehearsal } = await inspectEidoverseWorldSaves(app, options);
  let managedRecovery;
  if (blocked.length) {
    const recovery = rehearsal.status === 'legacy-candidate' && options?.prepareRehearsal
      ? await options.prepareRehearsal(rehearsal, () => inspectEidoverseWorldSaves(app, options))
      : null;
    if (recovery?.status === 'ready' && recovery.plan) managedRecovery = recovery.plan;
    else {
      const guidance = recovery?.message || ({
        'ambiguous-selection': 'Confirm one selected world and its configured save root before rehearsal.',
        'linked-root': 'Resolve the linked save root before rehearsal.',
        'unsupported-save': 'Inspect the save markers and recover interrupted or unrecognized files before rehearsal.',
      }[rehearsal.status] ?? 'Back up WORLDS_DIR and use the reviewed migration procedure.');
      throw new ServerError(
        `Eidoverse update paused: ${describeFindings(blocked)}. ${guidance} See docs/features/eidoverse.md#updating-eidoverse-with-older-world-saves.`,
        {
          status: 409,
          code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
          context: {
            worldUpgrade: {
              selectedWorld,
              rehearsalStatus: rehearsal.status,
              ...(recovery && { reason: recovery.reason, targetCommit: recovery.targetCommit }),
              blocked: blocked.slice(0, FINDING_LIMIT),
              blockedCount: blocked.length,
            },
          },
        },
      );
    }
  }
  return { ...(managedRecovery && { managedRecovery }), inactiveWarning: inactive.length
    ? `Other Eidoverse saves may not open after this update: ${describeFindings(inactive)}. ${managedRecovery ? 'They will not be changed.' : 'No saves were changed.'}`
    : null };
}
