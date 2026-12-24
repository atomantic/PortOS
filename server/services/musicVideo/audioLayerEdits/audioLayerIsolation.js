// Isolate the voice in one Music Video audio layer: a tracked Demucs job whose vocals stem replaces the layer's file, keeping the original for "Use original".

import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { probeVideoDuration } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/fileUtils.js';
import { resolveContainedRegularFile } from '../../../lib/pathSafety.js';
import { withBackupAssetPublication } from '../../../lib/backupSnapshotBoundary.js';
import { trackedRenderMap } from '../../renderActivity.js';
import { startStemSeparation } from '../../stemSeparation/index.js';
import { isolateAudioLayerFile, projectAudioLayers } from '../audioLayers.js';
import { createProjectJobRunner } from '../projects/projectJobRunner.js';
import { getProject, mutateProjectRecord } from '../projects/projects.js';

const runner = createProjectJobRunner({
  label: 'Audio layer voice isolation',
  onBusy: 'reuse',
  active: trackedRenderMap('audio-layer-isolation', { noun: 'voice isolation', link: (projectId) => `/music-video/${encodeURIComponent(projectId)}` }),
});

export const attachLayerIsolationSseClient = runner.attachClient;
export const cancelLayerIsolation = runner.cancel;
export const getActiveLayerIsolationJobId = runner.activeJobId;

const findLayer = (project, layerId) => projectAudioLayers(project).find((layer) => layer.id === layerId) || null;

const defaultResolvePath = async (filename) => {
  const path = await resolveContainedRegularFile(PATHS.music, join(PATHS.music, filename));
  if (!path) throw new ServerError('The audio layer\'s file is missing. Remove the layer or upload it again.', { status: 404, code: 'AUDIO_LAYER_MISSING' });
  return path;
};

/**
 * Start a detached voice isolation of one layer's file, or re-attach to the job already running for the
 * project. The job's terminal frame carries the project with the layer on its vocals stem. The layer keeps
 * its original file so useOriginalProjectAudioLayer can switch back; the stem lives in the shared
 * separation cache, so a second run on the same file reuses it.
 */
export async function startLayerVoiceIsolation(projectId, layerId, { deps = {}, onProgress = null, isCancelled } = {}) {
  const d = { getProject, resolvePath: defaultResolvePath, probeDuration: probeVideoDuration, ...deps };
  const project = await d.getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const layer = findLayer(project, layerId);
  if (!layer) throw new ServerError('Audio layer not found', { status: 404, code: 'NOT_FOUND' });
  if (layer.originalFilename) throw new ServerError('This layer already plays the isolated voice.', { status: 409, code: 'AUDIO_LAYER_ALREADY_ISOLATED' });
  const running = getActiveLayerIsolationJobId(projectId);
  if (running) return { jobId: running, reused: true };
  const audioPath = await d.resolvePath(layer.filename);
  const { jobId, reused } = await startStemSeparation({
    audioPath, mode: 'vocals-2', ownerKey: projectId, runner, deps, onProgress, isCancelled,
    onComplete: async (stems, progress) => {
      progress({ stage: 'attaching', percent: 100 });
      const stemSec = await d.probeDuration(await d.resolvePath(stems.vocals));
      if (!(stemSec > 0)) throw new ServerError('The isolated voice could not be read. Try again.', { status: 502, code: 'AUDIO_LAYER_STEM_UNREADABLE' });
      // The layer may have been edited, replaced or removed while the model ran: swap only a layer still on the file it was separated from.
      const swapped = await withBackupAssetPublication(() => mutateProjectRecord(projectId, (current) => {
        const now = findLayer(current, layerId);
        if (!now || now.filename !== layer.filename || now.originalFilename) {
          throw new ServerError('The audio layer changed while its voice was being isolated. Run Isolate voice again.', { status: 409, code: 'AUDIO_LAYER_CHANGED' });
        }
        return { project: { ...current, audioLayers: isolateAudioLayerFile(current.audioLayers, layerId, { stemFilename: stems.vocals, stemSec }).layers } };
      }));
      console.log(`🎙️ Audio layer voice isolated in ${projectId.slice(0, 8)}`);
      return { project: swapped.project, layer: findLayer(swapped.project, layerId) };
    },
  });
  return reused ? { jobId, reused: true } : { jobId };
}
