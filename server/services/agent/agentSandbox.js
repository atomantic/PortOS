/**
 * Applies an app's sandbox setting to one agent launch.
 *
 * The agent still runs on this machine. What moves into Docker is the repository's own code: installs, tests and
 * builds. Three things carry that: the host's installed packages are unlinked from the checkout, the launch
 * environment stops package scripts and git hooks on the host, and the prompt says how to run a step contained.
 */

import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { execGitSafe } from '../../lib/execGit.js';
import { isAppSandboxed } from '../../lib/apps/sandboxRules.js';
import { CONTAINED_RUN_SCRIPT, sandboxGuardEnv } from '../../lib/agentGuard/sandbox.js';
import { expandHome } from '../../lib/paths.js';
import { emitLog } from '../cos/cosEvents.js';
import { prepareAppSandbox } from '../appSandbox.js';
import { unlinkWorktreeDependencies } from '../worktree/dependencies.js';
import { getAppDataForTask } from './agentAppWorkspace.js';

const GUIDANCE = `## This app runs its code in Docker

The operator set this app to run its installs, tests and builds in a container, because other people's code runs in those steps. This section overrides any other instruction in this prompt about running them on the host.

Run from the checkout you are working in:
- install: \`node "${CONTAINED_RUN_SCRIPT}" --phase install -- <install command>\`. Only package registries are reachable. Add \`--apply-patch\` to bring lockfile changes back.
- lint, typecheck, test and build: \`node "${CONTAINED_RUN_SCRIPT}" --phase validate -- "<command>"\`. There is no network, and it uses the packages the last install left in the container.

Never run this repository's code on the host. That includes package scripts, \`npx\` or \`bun\` commands that load its files, \`node\`, \`python\` and \`make\`. Reading and editing files, \`git\` and the forge CLI are fine on the host. Package scripts are blocked there and git hooks are off, so run the checks a hook would have run yourself.

The container has Node and its package managers only. When it refuses (exit 2), or the repository needs something it does not have, finish the code and say in the pull request and your summary which checks did not run and why. Never run them on the host instead, and never report a check that did not run as passing.`;

/** The unlinked packages, in the shape `formatClaimDependencyStatus` reads. */
const SANDBOXED_DEPENDENCIES = Object.freeze([Object.freeze({ path: 'node_modules', status: 'sandboxed' })]);

const realOrSelf = (path) => realpath(path).catch(() => path);

async function sharedGitDir(workspacePath) {
  const { stdout, exitCode } = await execGitSafe(['rev-parse', '--git-common-dir'], workspacePath);
  const dir = String(stdout ?? '').trim();
  return exitCode === 0 && dir ? realOrSelf(resolve(workspacePath, dir)) : null;
}

/**
 * @returns {Promise<{ guidance: string, dependencies: object[], env: (baseEnv?: object) => object }|null>}
 *   null when the task's app runs on this machine
 */
export async function prepareAgentSandbox({ task, agentId, prep }) {
  // A task can name its app instead of using its id; the workspace step leaves `resolvedApp` empty for those.
  const app = prep.resolvedApp ?? await getAppDataForTask(task);
  if (!isAppSandboxed(app)) return null;
  const { workspacePath } = prep;
  const [root, gitDir] = await Promise.all([realOrSelf(workspacePath), sharedGitDir(workspacePath)]);
  const source = app.repoPath ? await realOrSelf(expandHome(app.repoPath)) : null;
  if (source && source !== root) {
    await unlinkWorktreeDependencies(source, workspacePath)
      .catch((err) => emitLog('warn', `⚠️ Could not unlink the host's packages from ${workspacePath}: ${err.message}`, { agentId, taskId: task.id }));
  }
  // Starting Docker and pulling the image can take minutes. A contained run waits for the same work, so this does not.
  prepareAppSandbox({ worktree: root })
    .then((status) => { if (!status.ready) emitLog('warn', `🐳 Docker is not ready for agent ${agentId}: ${status.message}`, { agentId, taskId: task.id }); })
    .catch((err) => emitLog('warn', `🐳 Could not prepare Docker for agent ${agentId}: ${err.message}`, { agentId, taskId: task.id }));
  emitLog('info', `🐳 Agent ${agentId} runs this app's installs and tests in Docker`, { agentId, taskId: task.id });
  return {
    guidance: GUIDANCE,
    dependencies: SANDBOXED_DEPENDENCIES,
    env: (baseEnv) => sandboxGuardEnv({ root, gitDir }, baseEnv),
  };
}
