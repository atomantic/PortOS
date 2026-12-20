// Music Video job lifecycle with shared cancellation on project deletion.
import { createSseJobRunner } from '../../../lib/realtime/sseJobRunner.js';
import { musicVideoEvents } from '../events.js';

export { terminal } from '../../../lib/realtime/sseJobRunner.js';

// One 'project-deleted' listener for every runner (a listener per runner would pass the emitter's
// default cap): each runner registers a handler that cancels its own jobs for the deleted project.
const deletedProjectHandlers = new Set();
let listeningForDeletedProjects = false;
const listenForDeletedProjects = () => {
  if (listeningForDeletedProjects) return;
  listeningForDeletedProjects = true;
  musicVideoEvents.on('project-deleted', ({ projectId }) => {
    for (const handler of deletedProjectHandlers) {
      try { handler(projectId); } catch (err) { console.error(`❌ canceling jobs of a deleted project failed: ${err?.message || err}`); }
    }
  });
};

function subscribeToOwnerDeletion(handler) {
  deletedProjectHandlers.add(handler);
  listenForDeletedProjects();
}

export const createProjectJobRunner = (options) => createSseJobRunner({ ...options, subscribeToOwnerDeletion });
