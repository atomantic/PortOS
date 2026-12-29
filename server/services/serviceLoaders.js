/**
 * Composition root for `lib/lateBoundServices.js`: the one place that links each late-bound name to its module.
 *
 * Import it for its side effect from a process entry point only. Importing it
 * from a service would hand that service's importers every module below again.
 */
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import { registerCreativeDirectorProjectStarter } from './creativeDirector/projectStartSink.js';

export const SERVICE_LOADERS = Object.freeze({
  agentManagement: () => import('./agent/agentManagement.js'),
  agentReleasedCompletion: () => import('./agent/agentReleasedCompletion.js'),
  agentWorktreeCleanup: () => import('./agent/agentWorktreeCleanup.js'),
  cosToolRegistry: () => import('./cos/cosToolRegistry.js'),
  commissionDestination: () => import('./creativeCommissions/destinations.js'),
  commissionProduction: () => import('./creativeCommissions/production.js'),
  commissionFinishedRun: () => import('./creativeCommissions/finishedRun.js'),
  creativeFirstPassGen: () => import('./creativeDirector/firstPassGen.js'),
  creativeToolRegistry: () => import('./creative/toolRegistry.js'),
  eidoverse: () => import('./eidoverse/eidoverse.js'),
  eidoverseRuntime: () => import('./eidoverse/eidoverseRuntime.js'),
  eidoverseWorld: () => import('./eidoverse/eidoverseWorld.js'),
  greyboxRender: () => import('./greyboxRender.js'),
  managedUntrustedCredentials: () => import('./managedUntrustedCredentials.js'),
  managedVisitors: () => import('./managedVisitors.js'),
  musicGen: () => import('./pipeline/musicGen.js'),
  persistentMindAdapter: () => import('./persistent/persistentMindAdapter.js'),
});

for (const [name, load] of Object.entries(SERVICE_LOADERS)) registerLateBoundService(name, load);

// #5920: `pipeline/episodeVideo.js` starts a CD project through the sink. The starter loads the
// completion hook on first use (it pulls ~250 files), so boot stays light.
const startCreativeDirectorProjectLazily = async (projectId) => {
  const { startCreativeDirectorProject } = await import('./creativeDirector/completionHook.js');
  return startCreativeDirectorProject(projectId);
};
registerCreativeDirectorProjectStarter(startCreativeDirectorProjectLazily);
