/** Run the pinned Eidoverse legacy reporter on isolated input copies, without issuing migration approval. */
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { rmGuarded, sha256File, writeFileGuarded } from '../../lib/fileCore.js';
import { verifyRehearsalModels } from './eidoverseRehearsalModels.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';

const WORLD = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const REPORT_TAG = 'report-json ';
const REPORT_TIMEOUT_MS = 5 * 60_000;
const GIT_TIMEOUT_MS = 10_000;
// The upstream importer reads and folds the whole log more than once. Leave
// headroom for its JSON and state allocations rather than accepting any size.
export const MAX_LOG_BYTES = 64 * 1024 * 1024;
export const MAX_POSE_BYTES = 4 * 1024 * 1024;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pin = (bytes) => ({ size: bytes.length, sha256: sha256(bytes) });
const matchesPin = (item, expected) => item?.size === expected.size && item?.sha256 === expected.sha256;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

function snapshotInputs(world, log, poses) {
  if (typeof world !== 'string' || !WORLD.test(world)
    || !Buffer.isBuffer(log) || log.length < 1 || log.length > MAX_LOG_BYTES
    || (poses !== undefined && (!Buffer.isBuffer(poses) || poses.length < 1 || poses.length > MAX_POSE_BYTES))) return null;
  // Drop aliases to caller-owned buffers before awaiting filesystem/process work.
  const bytes = Buffer.from(log);
  const poseBytes = poses === undefined ? null : Buffer.from(poses);
  return { log: bytes, poses: poseBytes, source: pin(bytes), poseSource: poseBytes ? pin(poseBytes) : null };
}

async function scratchEnvironment(root, target) {
  const worlds = join(root, 'worlds');
  const opt = join(root, 'opt');
  const library = join(root, 'library');
  const patches = join(root, 'patches');
  const backups = join(root, 'backups');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  await Promise.all([worlds, opt, library, patches, backups, home, temp].map(path => mkdir(path, { mode: 0o700 })));
  return {
    PATH: dirname(target.git),
    HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp,
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    WORLDS_DIR: worlds, OPT_DIR: opt, EIDOVERSE_DIR: library, PATCH_DIR: patches, BACKUPS_DIR: backups,
    AGENT_TOKENS_PATH: join(root, 'no-agent-tokens.json'), SESSIONS_PATH: join(root, 'no-sessions.json'),
    BUN_INSTALL_CACHE_DIR: join(root, 'bun-cache'),
  };
}

async function verifyCheckout(target, checkout, env, signal) {
  const runGit = (args) => bufferedSpawn(target.git, [
    '-C', checkout, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${env.HOME}`, ...args,
  ], { cwd: env.HOME, env: withSpawnCwdEnv(env, env.HOME), shell: false, processGroup: true, timeoutMs: GIT_TIMEOUT_MS, signal });
  const head = await runGit(['rev-parse', '--show-toplevel', 'HEAD']);
  const [top, oid, extra] = head.stdout.trimEnd().split(/\r?\n/);
  if (!head.success || head.stderr || !top || extra !== undefined || oid !== target.commit || await realpath(top) !== checkout) return false;
  const trackedTool = await runGit(['ls-files', '--error-unmatch', '--', 'tools/world.ts']);
  if (!trackedTool.success || trackedTool.stdout.trim() !== 'tools/world.ts' || trackedTool.stderr) return false;
  const branch = await runGit(['symbolic-ref', '-q', 'HEAD']);
  if (branch.code !== 1 || branch.stdout || branch.stderr || branch.aborted || branch.timedOut) return false;
  const status = await runGit(['status', '--porcelain=v1', '--untracked-files=all']);
  return status.success && !status.stdout && !status.stderr;
}

function inspectReport(child, world, input) {
  if (child.aborted) return { status: 'unavailable', reason: 'canceled' };
  if (child.timedOut) return { status: 'unavailable', reason: 'timeout' };
  if (child.code !== 0 && child.code !== 1) return { status: 'unavailable', reason: 'importer-failed' };
  const rows = child.stdout.split(/\r?\n/).filter(row => row.startsWith(REPORT_TAG));
  // The reviewed CLI refuses an ownerless source *before* its JSON emitter.
  // Classify this narrow negative result; never present or act on the CLI's
  // suggested ownership claim, raw stderr or any stdout as authorization.
  if (!rows.length && child.code === 1 && child.stderr.split(/\r?\n/).some(line =>
    line.startsWith(`"${world}" has no owner, and every translation ends with one: translate it with --claim `))) {
    return { status: 'unavailable', reason: 'ownerless-save' };
  }
  if (rows.length !== 1) return { status: 'unavailable', reason: 'report-missing' };
  let parsed;
  try { parsed = JSON.parse(rows[0].slice(REPORT_TAG.length)); }
  catch { return { status: 'unavailable', reason: 'report-invalid' }; }
  const { report, hash } = parsed ?? {};
  const refused = typeof report?.refused === 'string' && report.refused.length > 0;
  const counts = [report?.source?.unparsedLines, report?.entries?.old, report?.entries?.new, report?.entries?.divergences];
  if (typeof hash !== 'string' || !DIGEST.test(hash) || report?.v !== 1 || report.world !== world
    || report.founderKey !== null || Object.hasOwn(report, 'claim')
    || hash !== sha256(JSON.stringify(report))
    || report.source?.file !== 'log.jsonl' || !matchesPin(report.source, input.source)
    || (input.poseSource ? !matchesPin(report.source.poses, input.poseSource) : report.source.poses !== null)
    || (child.code === 1) !== refused || !counts.every(isCount)
    || !Array.isArray(report.people) || report.people.some(person => !person || typeof person.role !== 'string'
      || (person.account !== null && typeof person.account !== 'string'))) {
    return { status: 'unavailable', reason: 'report-invalid' };
  }

  // Only expose facts, not tool output, account identities, refusal text,
  // filesystem paths, or the scratch report hash (which cannot be approved).
  return {
    status: refused ? 'refused' : 'rehearsed',
    source: input.source,
    ...(input.poseSource && { poses: input.poseSource }),
    entries: { old: counts[1], projected: counts[2], divergences: counts[3], unparsed: counts[0] },
    unmappedOwners: report.people.filter(person => person.role === 'owner' && !person.account).length,
    models: report.models,
    missingModelCount: Array.isArray(report.models?.unhashed) ? report.models.unhashed.length : null,
    founderAttested: false,
    applyAllowed: false,
  };
}

async function unchangedScratchWorld(directory, input, signal) {
  const names = await readdir(directory);
  if (names.length !== (input.poses ? 2 : 1)) return false;
  const files = [['log.jsonl', input.source]];
  if (input.poses) files.push(['poses.json', input.poseSource]);
  for (const [name, expected] of files) {
    if (!names.includes(name)) return false;
    const file = join(directory, name);
    const info = await lstat(file);
    if (!info.isFile() || info.size !== expected.size || await sha256File(file, { signal }) !== expected.sha256) return false;
  }
  return true;
}

async function runInScratch(root, checkout, importer, candidate, world, input, signal, assetApp) {
  const env = await scratchEnvironment(root, candidate);
  if (!await verifyCheckout(candidate, checkout, env, signal)) {
    return { status: 'unavailable', reason: signal?.aborted ? 'canceled' : 'target-changed' };
  }
  const destination = join(env.WORLDS_DIR, world);
  await mkdir(destination, { mode: 0o700 });
  await writeFileGuarded(join(destination, 'log.jsonl'), input.log, { flag: 'wx', mode: 0o600 });
  if (input.poses) await writeFileGuarded(join(destination, 'poses.json'), input.poses, { flag: 'wx', mode: 0o600 });
  const dryRun = async () => {
    const child = await bufferedSpawn(candidate.bun, [
      '--no-env-file', '--no-install', importer, 'translate', '--dry-run', '--no-founder-key', '--json', '--', world,
    ], { cwd: root, env: withSpawnCwdEnv(env, root), shell: false, processGroup: true, timeoutMs: REPORT_TIMEOUT_MS, signal });
    if (!await unchangedScratchWorld(destination, input, signal)) return { status: 'unavailable', reason: 'scratch-world-changed' };
    return inspectReport(child, world, input);
  };
  const initial = await dryRun();
  const result = assetApp && initial.status === 'rehearsed'
    ? await verifyRehearsalModels(assetApp, env, initial, dryRun) : initial;
  if (result.status === 'unavailable') return result;
  const { models: _privateModelPaths, ...summary } = result;
  return { ...summary, world, targetCommit: candidate.commit };
}

/**
 * Classify a copied save. The caller supplies a disposable, trusted checkout
 * and holds its exclusive lease for the run, including pinned dependencies.
 * Git checks defend against accidental branch/target drift, not an attacker
 * changing a checkout owned by the same user. Do not pass the live checkout.
 * Only a managed update may stage the verified original models. Account directories, tokens and custody stay outside scratch.
 */
export async function rehearseEidoverseLegacyWorld({ target, world, log, poses }, { signal, assetApp } = {}) {
  // The initial adapter is POSIX-only. A Windows deployment needs separately
  // verified Git/Bun startup with a narrowly admitted system environment.
  if (process.platform === 'win32') return { status: 'unavailable', reason: 'unsupported-platform' };
  const input = snapshotInputs(world, log, poses);
  if (!input) return { status: 'unavailable', reason: 'input-invalid' };
  if (!target || typeof target.commit !== 'string' || !COMMIT.test(target.commit)
    || ![target.checkout, target.bun, target.git].every(path => typeof path === 'string' && isAbsolute(path))) {
    return { status: 'unavailable', reason: 'target-invalid' };
  }
  const candidate = { checkout: target.checkout, bun: target.bun, git: target.git, commit: target.commit };
  if (signal?.aborted) return { status: 'unavailable', reason: 'canceled' };
  let root;
  let result;
  try {
    if (!(await lstat(candidate.checkout)).isDirectory()) return { status: 'unavailable', reason: 'target-invalid' };
    const checkout = await realpath(candidate.checkout);
    const importer = join(checkout, 'tools', 'world.ts');
    if (!(await lstat(importer)).isFile() || await realpath(importer) !== importer) {
      return { status: 'unavailable', reason: 'target-invalid' };
    }
    root = await realpath(await mkdtemp(join(tmpdir(), 'portos-eidoverse-rehearsal-')));
    result = await runInScratch(root, checkout, importer, candidate, world, input, signal, assetApp);
  } catch {
    // Neither external stderr nor filesystem errors with paths/inputs may
    // leak into the caller's update events or logs.
    result = { status: 'unavailable', reason: signal?.aborted ? 'canceled' : 'rehearsal-unavailable' };
  }
  if (root && !await rmGuarded(root, { recursive: true, force: true }).then(() => true, () => false)) {
    return { status: 'unavailable', reason: 'scratch-cleanup-failed' };
  }
  return result;
}
