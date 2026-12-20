// Separate a Music Video project's vocals with shared Demucs and attach them for conditioning.

import { ServerError } from '../../lib/errorHandler.js';
import { trackedRenderMap } from '../renderActivity.js';
import { startStemSeparation } from '../stemSeparation/index.js';
import { createProjectJobRunner } from './projects/projectJobRunner.js';
import { getProject } from './projects/projects.js';

export { _pickDemucsDevice } from '../stemSeparation/demucs.js';

const audioSourceKey = (project) => `${project?.trackId ?? ''}\u0000${project?.uploadedAudioFilename ?? ''}`;

const runner = createProjectJobRunner({
  label: 'Vocal separation',
  onBusy: 'reuse',
  active: trackedRenderMap('vocal-separation', { noun: 'vocal separation', link: (projectId) => `/music-video/${encodeURIComponent(projectId)}` }),
});

export const attachVocalSeparationSseClient = runner.attachClient;
export const getActiveVocalSeparationJobId = runner.activeJobId;
export const cancelVocalSeparation = runner.cancel;

const canceledRun = () => Object.assign(new Error('cancelled'), { canceled: true });

/** Start a detached separation, or re-attach to the job already running for this project. */
export async function startVocalSeparation(projectId, { deps = {}, onProgress = null, isCancelled } = {}) {
  const d = {
    getProject,
    attachLibraryVocalStem: async (...args) => (await import('./vocalStem.js')).attachLibraryVocalStem(...args),
    resolveMaster: async (project) => (await import('./masterAudioPath.js')).resolveMasterAudioPath(project),
    ...deps,
  };
  const project = await d.getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const running = getActiveVocalSeparationJobId(projectId);
  if (running) return { jobId: running, reused: true };
  const audioPath = await d.resolveMaster(project);
  const { jobId, reused } = await startStemSeparation({
    audioPath, mode: 'vocals-2', ownerKey: projectId, runner, deps, onProgress, isCancelled,
    onBeforePublish: async () => {
      const current = await d.getProject(projectId);
      if (!current || audioSourceKey(current) !== audioSourceKey(project)
        || await d.resolveMaster(current).catch(() => null) !== audioPath) {
        throw new ServerError('The project\'s song changed while the vocals were separating. Run Separate vocals again.', { status: 409, code: 'MUSIC_VIDEO_AUDIO_CHANGED' });
      }
    },
    onComplete: async (stems, progress) => {
      progress({ stage: 'attaching', percent: 100 });
      return { project: await d.attachLibraryVocalStem(projectId, { filename: stems.vocals, sourcePath: audioPath }) };
    },
  });
  return reused ? { jobId, reused: true } : { jobId };
}

/** Await the existing separation job; consent is checked by the alignment caller. */
export async function separateProjectVocals(projectId, { onProgress = () => {}, isCancelled = () => false, deps } = {}) {
  const { jobId, reused } = await startVocalSeparation(projectId, { onProgress, isCancelled, deps });
  const job = runner.jobs.get(jobId);
  if (reused) job.observers.add(onProgress);
  let cancelTimer;
  try {
    const result = await Promise.race([
      job.completion,
      new Promise((resolve) => {
        cancelTimer = setInterval(() => {
          try {
            if (isCancelled()) resolve({ error: canceledRun() });
          } catch (error) { resolve({ error }); }
        }, 1000);
      }),
    ]);
    if (result.error) throw result.canceled ? canceledRun() : result.error;
    return result.value.project;
  } finally {
    clearInterval(cancelTimer);
    job.observers.delete(onProgress);
  }
}
