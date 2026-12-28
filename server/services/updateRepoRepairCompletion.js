import { createHash } from 'node:crypto';
import { lstat, readlink, realpath, readdir } from 'node:fs/promises';
import { join, resolve, isAbsolute, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from '../lib/schema/index.js';
import { PATHS } from '../lib/fileUtils.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { execGit } from '../lib/execGit.js';
import { matchesCompletionTaskDispatch } from './agent/agentCompletionTaskHandoff.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const fileSchema = z.object({ path: z.string().min(1), blob: sha.nullable(), mode: z.string().nullable() });
const repositoryFields = {
  repoPath: z.string().min(1), origin: z.string().min(1), head: sha, files: z.array(fileSchema),
};
const childPath = z.string().min(1).refine(path => !isAbsolute(path) && !win32.isAbsolute(path)
  && !path.split(/[\\/]/).some(part => ['', '.', '..', '.git'].includes(part)));
const submoduleSchema = z.lazy(() => z.object({
  path: childPath, headGitlink: sha.nullable(),
  indexGitlinks: z.array(z.object({ commit: sha, stage: z.number().int().min(0).max(3) }).strict()),
  repository: repositorySchema,
}).strict());
const repositorySchema = z.object({ ...repositoryFields, submodules: z.array(submoduleSchema) }).strict();
const taskFields = { taskId: z.string().min(1), instanceId: z.string().min(1) };
// Retained v1 tasks keep their exact immutable shape and completion rules.
const contractSchema = z.union([
  z.object({ version: z.literal(1), ...taskFields, ...repositoryFields }).strict(),
  repositorySchema.extend({ version: z.literal(2), ...taskFields }).strict(),
]);
const git = async (dir, args) => (await execGit(args, dir, { timeout: 15000 })).stdout.trim();
const contains = async (dir, ancestor, head) => (await execGit(['merge-base', '--is-ancestor', ancestor, head], dir,
  { timeout: 15000, ignoreExitCode: true })).exitCode === 0;

/** Capture work before a repair can move it; unreadable input never becomes an empty baseline. */
export async function captureRepoRepairContract(verdict) {
  const { getInstanceId, UNKNOWN_INSTANCE_ID } = await import('./instanceIdentity.js');
  const dir = resolve(verdict.repoPath);
  if (dir !== resolve(PATHS.root)) throw new Error('Checkout repair must target this installation');
  const instanceId = await getInstanceId();
  if (!instanceId || instanceId === UNKNOWN_INSTANCE_ID) throw new Error('Checkout repair instance is unknown');
  return contractSchema.parse({ version: 2, taskId: 'pending', instanceId,
    ...await captureRepository(dir, new Set(verdict.lockfilePaths || [])) });
}

/**
 * The contract plus a digest of everything it binds and the current branch. Equal digests from two
 * reads mean the checkout has not moved between them.
 */
export async function captureRepoRepairState(verdict) {
  const contract = await captureRepoRepairContract(verdict);
  const branch = await git(contract.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const { taskId: _taskId, ...bound } = contract;
  return { contract, fingerprint: createHash('sha256').update(JSON.stringify({ ...bound, branch })).digest('hex') };
}

async function gitlinks(dir, head) {
  const tree = (await execGit(['ls-tree', '-r', '-z', head], dir)).stdout.split('\0').filter(Boolean);
  const index = (await execGit(['ls-files', '--stage', '-z'], dir)).stdout.split('\0').filter(Boolean);
  const links = new Map();
  for (const row of tree) {
    const match = /^160000 commit ([a-f0-9]{40})\t(.+)$/s.exec(row);
    if (match) links.set(match[2], { path: match[2], headGitlink: match[1], indexGitlinks: [] });
  }
  for (const row of index) {
    const match = /^160000 ([a-f0-9]{40}) ([0-3])\t(.+)$/s.exec(row);
    if (!match) continue;
    if (!links.has(match[3])) links.set(match[3], { path: match[3], headGitlink: null, indexGitlinks: [] });
    links.get(match[3]).indexGitlinks.push({ commit: match[1], stage: Number(match[2]) });
  }
  return links;
}

async function childDirectory(dir, path) {
  childPath.parse(path);
  const child = resolve(dir, path);
  // Reject symlinks in any path component, and Git falling through to the parent.
  if (await realpath(child) !== resolve(await realpath(dir), path)
    || await realpath(await git(child, ['rev-parse', '--show-toplevel'])) !== await realpath(child)) {
    throw new Error('Repair submodule is outside its captured parent');
  }
  return child;
}

async function captureRepository(dir, ignored = new Set()) {
  const { redactRemoteUrlCredentials } = await import('../lib/gitRemote.js');
  const origin = redactRemoteUrlCredentials(await git(dir, ['remote', 'get-url', 'origin']));
  const head = await git(dir, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const paths = async args => (await execGit(args, dir)).stdout.split('\0').filter(Boolean);
  const [changed, untracked, staged] = await Promise.all([
    paths(['diff', '--no-renames', '--name-only', '-z', 'HEAD']), paths(['ls-files', '--others', '--exclude-standard', '-z']),
    paths(['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD']),
  ]);
  const links = await gitlinks(dir, head);
  const { getDefaultBranch } = await import('./git/status.js');
  const defaultBranch = links.size ? await getDefaultBranch(dir, { strict: true, allowRemote: false }) : null;
  // Only pins already on the parent's published default may omit clean children.
  // A local parent commit can introduce an otherwise clean, unpublished child commit.
  const publishedTree = defaultBranch ? (await execGit(['ls-tree', '-r', '-z', `refs/remotes/origin/${defaultBranch}`], dir,
    { ignoreExitCode: true })).stdout : '';
  const publishedPins = new Set(publishedTree.split('\0'));
  const submodules = [];
  for (const link of links.values()) {
    childPath.parse(link.path);
    const info = await lstat(join(dir, link.path)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info || info.isDirectory() && (await readdir(join(dir, link.path))).length === 0) {
      // An unchanged, uninitialized child contains no local work to preserve.
      if (link.indexGitlinks.length === 1 && link.indexGitlinks[0].stage === 0
        && link.indexGitlinks[0].commit === link.headGitlink
        && publishedPins.has(`160000 commit ${link.headGitlink}\t${link.path}`)) continue;
      if (!link.indexGitlinks.length) continue; // Parent deletion is captured as a file deletion below.
      throw new Error('Repair submodule evidence is unreadable');
    }
    const child = await childDirectory(dir, link.path);
    const unchangedPin = link.indexGitlinks.length === 1 && link.indexGitlinks[0].stage === 0
      && link.indexGitlinks[0].commit === link.headGitlink && await git(child, ['rev-parse', 'HEAD']) === link.headGitlink
      && publishedPins.has(`160000 commit ${link.headGitlink}\t${link.path}`);
    if (unchangedPin && !(await execGit(['status', '--porcelain', '-z', '--ignore-submodules=none', '--untracked-files=all'], child)).stdout) continue;
    submodules.push({ ...link, repository: await captureRepository(child) });
  }
  const childPaths = new Set(submodules.filter(link => link.headGitlink && link.indexGitlinks.length).map(link => link.path));
  const files = [];
  for (const path of [...new Set([...changed, ...untracked])].filter(path => !ignored.has(path) && !childPaths.has(path))) {
    const linkEntry = links.get(path);
    if (linkEntry) {
      const commit = linkEntry.indexGitlinks.find(entry => entry.stage === 0)?.commit;
      files.push({ path, blob: commit || null, mode: commit ? '160000' : null });
      continue;
    }
    const info = await lstat(join(dir, path)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (info && !info.isFile() && !info.isSymbolicLink()) throw new Error('Repair baseline contains unsupported local work');
    const link = info?.isSymbolicLink() ? Buffer.from(await readlink(join(dir, path))) : null;
    const blob = !info ? null : link ? createHash('sha1').update(`blob ${link.length}\0`).update(link).digest('hex')
      : await git(dir, ['hash-object', `--path=${path}`, '--', path]);
    files.push({ path, blob, mode: info ? info.isSymbolicLink() ? '120000' : info.mode & 0o111 ? '100755' : '100644' : null });
  }
  // Preserve a separately staged version too, rather than silently losing it to an unstaged edit.
  for (const path of staged.filter(path => !ignored.has(path) && !childPaths.has(path))) {
    const row = (await execGit(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path], dir)).stdout;
    if (!row) files.push({ path, blob: null, mode: null });
    else for (const entry of row.split('\0').filter(Boolean)) {
      if (!/^\d+ [a-f0-9]{40} [0-3]\t/.test(entry)) throw new Error('Repair index evidence is unreadable');
      const [mode, blob] = entry.split(' ');
      files.push({ path, blob, mode });
    }
  }
  return repositorySchema.parse({ repoPath: dir, origin, head, files, submodules });
}

async function treePreservesFile(dir, head, file) {
  const rows = (await execGit(['--literal-pathspecs', 'ls-tree', '-z', head, '--', file.path], dir, { timeout: 15000 })).stdout
    .split('\0').filter(Boolean);
  return file.blob === null ? rows.length === 0
    : rows.length === 1 && rows[0] === `${file.mode} ${file.mode === '160000' ? 'commit' : 'blob'} ${file.blob}\t${file.path}`;
}

async function preservesFiles(dir, head, files) {
  for (const file of files) {
    if (!await treePreservesFile(dir, head, file)) {
      if (file.blob === null) return false;
      // Separately staged content/modes may live in an earlier preservation tree.
      const history = await git(dir, ['--literal-pathspecs', 'rev-list', '--full-history', head, '--', file.path]);
      let preserved = false;
      for (const commit of history.split('\n').filter(Boolean)) {
        if (await treePreservesFile(dir, commit, file)) { preserved = true; break; }
      }
      if (!preserved) return false;
    }
  }
  return true;
}

/**
 * A rebase drops local merges, so a fully published one may never become an ancestor of `remote`.
 * Accept it only when every commit outside `remote` is a two-parent merge whose exact tree Git
 * recreates without conflicts: a hand-edited resolution is unpublished work.
 */
async function onlyFlattenedMerges(dir, head, remote) {
  const commits = (await git(dir, ['rev-list', '--parents', head, '--not', remote])).split('\n').map(row => row.split(' '));
  if (commits.some(ids => ids.length !== 3)) return false;
  for (const [commit, ours, theirs] of commits) {
    const merged = await execGit(['merge-tree', '--write-tree', '--no-messages', ours, theirs], dir,
      { timeout: 15000, ignoreExitCode: true });
    if (merged.exitCode !== 0 || merged.stdout.trim() !== await git(dir, ['rev-parse', '--verify', `${commit}^{tree}`])) return false;
  }
  return true;
}

/** A remote ref alone is not publication: require the same-repository PR's exact structured head. */
async function preservedWork(contract, defaultBranch) {
  const dir = contract.repoPath;
  const remote = await git(dir, ['rev-parse', '--verify', `refs/remotes/origin/${defaultBranch}^{commit}`]);
  const headIntegrated = await contains(dir, contract.head, remote) || await onlyFlattenedMerges(dir, contract.head, remote);
  if (headIntegrated && await preservesFiles(dir, remote, contract.files)) return true;
  const { getOriginInfo } = await import('../lib/gitRemote.js');
  const origin = await getOriginInfo(dir);
  if (!origin.isGithub) return false;
  const refs = (await git(dir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/'])).split('\n');
  const { execGh } = await import('./github/github.js');
  for (const row of refs) {
    const [head, ref] = row.split(' ');
    const branch = ref?.slice('refs/remotes/origin/'.length);
    if (!sha.safeParse(head).success || !branch || ['HEAD', defaultBranch].includes(branch)
      || !await contains(dir, contract.head, head) || !await preservesFiles(dir, head, contract.files)) continue;
    const endpoint = `repos/${origin.fullName}/pulls?state=all&per_page=100&head=${encodeURIComponent(`${origin.owner}:${branch}`)}`;
    const pages = JSON.parse(await execGh(['api', '--hostname', origin.host, '--paginate', '--slurp', endpoint], 15000, { cwd: dir }));
    if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page))) throw new Error('Preservation PR evidence is unreadable');
    if (pages.flat().some(pr => pr.head?.sha === head && pr.head?.repo?.full_name?.toLowerCase() === origin.fullName.toLowerCase()
      && pr.base?.ref === defaultBranch && (pr.state === 'open' || pr.merged_at))) return true;
  }
  return false;
}

async function preservedSubmodules(contract, agentId) {
  const { redactRemoteUrlCredentials } = await import('../lib/gitRemote.js');
  const [{ fetchOrigin }, { getDefaultBranch }, { findActiveAgentInWorkspace }] = await Promise.all([
    import('./git/fetch.js'), import('./git/status.js'), import('./git/cleanup.js'),
  ]);
  const busy = dir => findActiveAgentInWorkspace(dir, { includePaused: true, failClosed: true, excludeAgentId: agentId });
  for (const child of contract.submodules || []) {
    const dir = await childDirectory(contract.repoPath, child.path);
    const evidence = child.repository;
    const tree = (await execGit(['--literal-pathspecs', 'ls-tree', '-z', contract.head, '--', child.path], contract.repoPath)).stdout;
    if (evidence.repoPath !== dir || tree !== (child.headGitlink ? `160000 commit ${child.headGitlink}\t${child.path}\0` : '')
      || redactRemoteUrlCredentials(await git(dir, ['remote', 'get-url', 'origin'])) !== evidence.origin || await busy(dir)) return false;
    await fetchOrigin(dir);
    const defaultBranch = await getDefaultBranch(dir, { strict: true });
    if (!defaultBranch || !await preservedWork(evidence, defaultBranch)) return false;
    // Parent HEAD/index pointers are child commits, never parent blobs. They may
    // be preserved by separate child PRs, including divergent conflict stages.
    for (const head of new Set([child.headGitlink, ...child.indexGitlinks.map(entry => entry.commit)].filter(Boolean))) {
      if (head !== evidence.head && !await preservedWork({ ...evidence, head, files: [] }, defaultBranch)) return false;
    }
    if (!await preservedSubmodules(evidence, agentId) || await busy(dir)) return false;
  }
  return true;
}

/**
 * Read one dispatch's evidence and prove `agentId` still owns it on this install; null when it does not.
 * Records are cloned so a store that mutates in place cannot make a replaced dispatch look unchanged.
 */
async function loadVerifiedRepairDispatch(task, agentId) {
  const [{ getTaskById }, { getAgentRecord }, { getInstanceId, UNKNOWN_INSTANCE_ID }, { checkUpdateRepoReadiness }] = await Promise.all([
    import('./cos/cosTaskStore.js'), import('./cos/cosAgentLifecycle.js'),
    import('./instanceIdentity.js'), import('./updateRepoReadiness.js'),
  ]);
  const [live, owner, instanceId] = await Promise.all([
    getTaskById(task.id).then(structuredClone), getAgentRecord(agentId).then(structuredClone), getInstanceId(),
  ]);
  if (!instanceId || instanceId === UNKNOWN_INSTANCE_ID) return null;
  if (live?.status !== 'in_progress' || live.metadata?.claimedBy !== instanceId) return null;
  if (owner?.id !== agentId || owner.metadata?.instanceId !== instanceId) return null;
  if (!owner.metadata.workspacePath || resolve(owner.metadata.workspacePath) !== resolve(PATHS.root)) return null;
  if (!matchesCompletionTaskDispatch(owner, task) || !matchesCompletionTaskDispatch(owner, live)) return null;
  return {
    live, owner, instanceId,
    checkReadiness: () => checkUpdateRepoReadiness({ repoPath: resolve(PATHS.root), excludeAgentId: agentId }),
    // Inspection awaits Git, the forge and the registry: never lend its proof to a replacement dispatch.
    isCurrent: async () => isDeepStrictEqual(await getTaskById(task.id), live)
      && isDeepStrictEqual(await getAgentRecord(agentId), owner),
  };
}

/** The immutable v1/v2 contract must name this task and this installation's own checkout. */
function contractTargetsCheckout(contract, task, workspacePath) {
  if (contract.taskId !== task.id || task.taskType !== 'internal' || task.metadata?.app !== PORTOS_APP_ID) return false;
  return contract.repoPath === resolve(PATHS.root) && resolve(workspacePath || '') === contract.repoPath;
}

/** Read-only completion proof; never runs the update or changes dispatch/retry accounting. */
async function verifyBoundRepoRepairCompletion(task, agentId, workspacePath) {
  const contract = contractSchema.parse(task?.metadata?.repoRepairContract);
  if (!contractTargetsCheckout(contract, task, workspacePath)) return false;
  const dispatch = await loadVerifiedRepairDispatch(task, agentId);
  if (!dispatch) return false;
  const { live, owner, instanceId } = dispatch;
  if (contract.instanceId !== instanceId) return false;
  // A repair runs in the live checkout itself, while its agent is still running.
  if (owner.status !== 'running' || owner.metadata.isWorktree) return false;
  // Neither the stored task nor the dispatch receipt may have moved the goalposts.
  if (!isDeepStrictEqual(live.metadata.repoRepairContract, contract)
    || !isDeepStrictEqual(owner.metadata.completionTaskDispatch.repoRepairContract, contract)) return false;
  const { redactRemoteUrlCredentials } = await import('../lib/gitRemote.js');
  if (redactRemoteUrlCredentials(await git(contract.repoPath, ['remote', 'get-url', 'origin'])) !== contract.origin) return false;
  // Completion requires a fresh origin read. The normal UI readiness poll may use cached refs.
  const { fetchOrigin } = await import('./git/fetch.js');
  await fetchOrigin(contract.repoPath);
  const ready = await dispatch.checkReadiness();
  if (!ready.ready || !ready.defaultBranch || ready.branch !== ready.defaultBranch) return false;
  if (ready.ahead !== 0 || ready.interrupted !== null || !Number.isFinite(ready.behind)) return false;
  if (!await preservedWork(contract, ready.defaultBranch) || !await preservedSubmodules(contract, agentId)) return false;
  return isDeepStrictEqual(await dispatch.checkReadiness(), ready) && dispatch.isCurrent();
}

export const REPO_REPAIR_TASK_DESCRIPTION = 'Restore the PortOS checkout to a clean default branch so automatic updates can run';

export function isUpdateRepoRepairTask(task) {
  // The exact legacy producer shape remains valid for retained repair attempts.
  return !!task?.metadata?.repoRepairContract || task?.taskType === 'internal' && task.description === REPO_REPAIR_TASK_DESCRIPTION
    && task.metadata?.app === PORTOS_APP_ID
    && [false, 'false'].includes(task.metadata.useWorktree);
}

/** Validate the requested checkout result, without moving Git or starting an update. */
export async function verifyUpdateRepoRepairCompletion(task, agentId, workspacePath) {
  if (task?.metadata?.repoRepairContract) return verifyBoundRepoRepairCompletion(task, agentId, workspacePath);
  if (!isUpdateRepoRepairTask(task) || !agentId || !workspacePath || resolve(workspacePath) !== resolve(PATHS.root)) return false;
  const contract = task.metadata.repoRepair;
  if (contract !== undefined && (contract?.version !== 1 || contract.repoPath !== PATHS.root)) return false;
  const dispatch = await loadVerifiedRepairDispatch(task, agentId);
  if (!dispatch || !isUpdateRepoRepairTask(dispatch.live)
    || !isDeepStrictEqual(task.metadata.repoRepair, dispatch.live.metadata.repoRepair)) return false;
  const verdict = await dispatch.checkReadiness();
  return verdict.ready && dispatch.isCurrent();
}
