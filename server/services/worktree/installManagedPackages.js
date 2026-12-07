/** Run a user-requested frozen install in each independently locked managed package. */

import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { worktreeDependencyPaths } from './dependencyPaths.js';
import { pathsEqual } from './paths.js';
import { withDependencyAdmission } from './managedDependencyAdmission.js';
import { managedDependencyCheckout, readManagedDependencyState } from './managedDependencyState.js';
import { frozenInstalls, LOCKFILES, receiptFiles } from '../claimDependencyLock.js';
import { readClaimOwnershipAgents } from '../cos/cosClaimOwnershipState.js';

export async function installManagedPackages(app, emit, runCommand) {
  const directory = managedDependencyCheckout(app);
  if (!directory) throw new Error('Select a managed app checkout to install packages.');
  const root = await realpath(directory);
  return withDependencyAdmission(root, true, async () => {
    const agents = await readClaimOwnershipAgents();
    if (!agents) throw new Error('Cannot verify whether an agent holds this checkout. Retry once agent status is available.');
    const agentHoldsRoot = agent => agent.status !== 'completed' && [
      agent.workspacePath,
      agent.metadata?.workspacePath,
      agent.sourceWorkspace,
      agent.metadata?.sourceWorkspace,
    ].some(p => p && pathsEqual(p, root));
    if (agents.some(agentHoldsRoot)) {
      throw new Error('An active agent holds this checkout. Retry after its run finishes.');
    }
    const state = await readManagedDependencyState(app);
    const steps = [];
    const modulePaths = await worktreeDependencyPaths(root, root);
    for (const { path, manager, status } of state) {
      if (status === 'matching') continue;
      const dir = join(root, path);
      const cmd = frozenInstalls[manager];
      if (!cmd) throw new Error(`Declare the package manager for ${path} before installing.`);
      if (await realpath(dir) !== dir) throw new Error(`Package directory changed: ${path}`);
      // npm ci removes the old install. Never follow a dependency or manifest
      // link, even if an earlier package's lifecycle script replaced it.
      for (const file of ['package.json', LOCKFILES[manager]]) {
        if (!(await lstat(join(dir, file))).isFile()) throw new Error(`Unsafe package path: ${path}/${file}`);
      }
      // A root install may also clean a workspace child's node_modules.
      for (const file of [...modulePaths.map(relative => join(root, relative)), join(dir, 'node_modules/.pnpm'), join(dir, receiptFiles[manager])]) {
        const info = await lstat(file).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (info?.isSymbolicLink()) throw new Error('Package installation requires local dependency directories and receipts.');
      }
      const step = `install:${path}`;
      emit(step, 'running', `Running ${cmd.join(' ')} in ${path}`);
      await runCommand(cmd[0], cmd.slice(1), dir);
      emit(step, 'done', `Installed packages in ${path}`);
      steps.push({ step, success: true });
    }
    return { success: true, steps };
  });
}
