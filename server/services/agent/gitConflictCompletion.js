/** Bind and verify the shared checkout targeted by a pre-task Git conflict resolver. */

import { createHash } from 'node:crypto';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DONE_SENTINEL_NAME, doneSentinelName } from '../../lib/agent/agentSentinel.js';
import { execGit } from '../../lib/execGit.js';
import { isSafeGitRef } from '../../lib/gitArgs.js';
import { redactRemoteUrlCredentials } from '../../lib/gitRemote.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { isTruthyMeta } from '../../lib/metadataFlags.js';
import { z } from '../../lib/schema/index.js';
import { SEQUENCER_STATE } from '../git/checkoutMutation.js';
import { matchesCompletionTaskDispatch } from './agentCompletionTaskHandoff.js';

const branchName = z.string().refine(branch => branch !== 'HEAD' && isSafeGitRef(branch));
const targetSchema = z.object({
  version: z.literal(1),
  repoPath: z.string().min(1),
  gitDir: z.string().min(1),
  originFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  branch: branchName,
  instanceId: z.string().min(1),
}).strict();
const contractSchema = targetSchema.extend({ taskId: z.string().min(1) });

const git = async (dir, args, options) => (await execGit(args, dir, { timeout: 15000, ...options })).stdout.replace(/\r?\n$/, '');
// Git can leave REBASE_HEAD after a successful rebase --skip. The rebase
// directories in SEQUENCER_STATE identify operations that are still active.
const operationMarkers = new Set([...SEQUENCER_STATE.map(([marker]) => marker),
  'MERGE_HEAD', 'BISECT_LOG', 'sequencer']);

async function checkoutIdentity(dir) {
  const [root, gitDir, origin] = await Promise.all([
    git(dir, ['rev-parse', '--show-toplevel']).then(realpath),
    git(dir, ['rev-parse', '--absolute-git-dir']).then(realpath),
    git(dir, ['remote', 'get-url', 'origin']),
  ]);
  if (!origin) throw new Error('Checkout origin is missing');
  const originFingerprint = createHash('sha256').update(redactRemoteUrlCredentials(origin)).digest('hex');
  return { repoPath: root, gitDir, originFingerprint };
}

async function rebaseBranch(gitDir) {
  const heads = await Promise.all(['rebase-merge', 'rebase-apply'].map(backend =>
    readFile(join(gitDir, backend, 'head-name'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    })));
  const present = heads.filter(head => head !== null);
  const prefix = 'refs/heads/';
  if (present.length !== 1 || !present[0].startsWith(prefix)) throw new Error('Rebase branch is unknown');
  return present[0].trimEnd().slice(prefix.length);
}

/** Pin the actual target of ensureLatest, which syncs against origin's same-named branch. */
export async function captureGitConflictTarget(dir, pullBranch) {
  const { getInstanceId, UNKNOWN_INSTANCE_ID } = await import('../instanceIdentity.js');
  const [identity, instanceId] = await Promise.all([checkoutIdentity(dir), getInstanceId()]);
  if (!instanceId || instanceId === UNKNOWN_INSTANCE_ID) throw new Error('Checkout instance is unknown');
  const branch = branchName.parse(pullBranch === null || pullBranch === 'HEAD'
    ? await rebaseBranch(identity.gitDir) : pullBranch);
  await git(identity.repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  return targetSchema.parse({ version: 1, ...identity, branch, instanceId });
}

export function isGitConflictResolutionTask(task) {
  return task?.taskType === 'internal'
    && (isTruthyMeta(task.metadata?.gitConflictResolution) || !!task.metadata?.gitConflictTarget);
}

async function alignedCheckout(target, workspacePath, agentId) {
  const { repoPath, gitDir, originFingerprint, branch } = target;
  const expected = { repoPath, gitDir, originFingerprint };
  if (!isDeepStrictEqual(await checkoutIdentity(repoPath), expected)) return false;
  const ref = `refs/heads/${branch}`;
  // A local tracking ref can be stale. Query the live ref without fetching or
  // changing any shared refs, worktrees, or index entries.
  const remote = await git(repoPath, ['ls-remote', '--exit-code', '--refs', 'origin', ref], {
    env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' },
  });
  const [tip] = remote.split('\t');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip) || remote !== `${tip}\t${ref}`) return false;
  if (!isDeepStrictEqual(await checkoutIdentity(repoPath), expected)) return false;
  // Managed repositories may show the resolver's own untracked completion file.
  // A tracked file at that path or any other untracked file is still evidence of dirt.
  const name = doneSentinelName(agentId);
  const workspace = workspacePath ? await realpath(workspacePath).catch(() => null) : null;
  const ownSentinel = workspace && name !== DONE_SENTINEL_NAME
    ? `? ${relative(repoPath, join(workspace, name)).split(sep).join('/')}` : null;
  const status = await git(repoPath, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch',
    '--untracked-files=all', '--ignore-submodules=none']);
  const rows = status.split('\0').filter(Boolean);
  return rows.includes(`# branch.head ${branch}`) && rows.includes(`# branch.oid ${tip}`)
    && rows.every(row => row.startsWith('# ') || row === ownSentinel)
    && !(await readdir(gitDir)).some(marker => operationMarkers.has(marker));
}

/** Verify the producer's checkout, regardless of where the resolver was spawned. */
export async function verifyGitConflictCompletion(task, agentId) {
  const parsed = contractSchema.safeParse(task.metadata?.gitConflictTarget);
  if (!parsed.success || parsed.data.taskId !== task.id || !agentId) return false;
  const target = parsed.data;
  const [{ getTaskById }, { getAgentRecord }, { getInstanceId }] = await Promise.all([
    import('../cos/cosTaskStore.js'), import('../cos/cosAgentLifecycle.js'), import('../instanceIdentity.js'),
  ]);
  if (await getInstanceId() !== target.instanceId) return false;
  const readDispatchOwner = async () => {
    const [live, owner] = await Promise.all([getTaskById(task.id), getAgentRecord(agentId)]);
    return live?.status === 'in_progress' && live.metadata?.claimedBy === target.instanceId
      && owner?.id === agentId && owner.status === 'running' && owner.metadata?.instanceId === target.instanceId
      && matchesCompletionTaskDispatch(owner, task) && matchesCompletionTaskDispatch(owner, live)
      && isDeepStrictEqual(live.metadata.gitConflictTarget, target)
      && isDeepStrictEqual(owner.metadata.completionTaskDispatch.gitConflictTarget, target) ? owner : null;
  };
  const owner = await readDispatchOwner();
  if (!owner) return false;
  const workspacePath = owner.metadata.workspacePath;
  if (!await alignedCheckout(target, workspacePath, agentId)) return false;
  const current = await readDispatchOwner();
  return !!current && current.metadata.workspacePath === workspacePath;
}
