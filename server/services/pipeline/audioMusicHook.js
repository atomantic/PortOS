/** Attach queued Pipeline music to the live audio stage inside backup publication. */
import { createMediaJobImageHook } from '../mediaJobImageHook.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { emitToOperators } from '../socketIo.js';
import { ERR_NOT_FOUND, ERR_STAGE_LOCKED, assertStageUnlocked } from './issuesShared.js';
import { updateStageWithLatest } from './issueStages.js';
import { deleteMusicTrack, MUSIC_SOURCE } from './musicLibrary.js';
import { audioStatusAfterMusicChange } from '../../lib/pipeline/pipelineIssueConfig.js';

const STALE_CUE = 'PIPELINE_AUDIO_CUE_STALE_TARGET';

const hook = createMediaJobImageHook({
  label: 'Pipeline audio',
  initLog: '🎵 Pipeline audio completion hook initialized',
  kind: 'audio',
  tagKey: 'pipelineAudio',
  identify: (tag) => typeof tag.issueId === 'string' && tag.issueId
    && (tag.cue === null || Number.isInteger(tag.cue?.index))
    ? { issueId: tag.issueId, cue: tag.cue }
    : null,
  serializeKey: ({ issueId }) => issueId,
  attach: async ({ job, issueId, cue, filename }) => {
    const gen = job.result;
    const outcome = await updateStageWithLatest(issueId, 'audio', (stage) => {
      assertStageUnlocked({ stages: { audio: stage } }, 'audio');
      if (cue === null) {
        return {
          status: audioStatusAfterMusicChange(stage),
          audioMode: 'uploaded-track',
          music: { source: MUSIC_SOURCE.GEN, trackFilename: filename, label: gen.model },
          errorMessage: '',
        };
      }
      const cues = stage.cues ?? [];
      const target = cues[cue.index];
      if (!target || target.id !== cue.id || target.label !== cue.label || target.prompt !== cue.prompt
        || stage.lastRunId !== cue.runId) {
        throw Object.assign(new Error('Cues changed while rendering'), { code: STALE_CUE });
      }
      const nextCues = [...cues];
      nextCues[cue.index] = { ...target, engine: gen.engine, trackFilename: filename, durationSec: gen.durationSec };
      return { cues: nextCues, errorMessage: '' };
    }).catch(async (error) => {
      if (![ERR_NOT_FOUND, ERR_STAGE_LOCKED, STALE_CUE].includes(error.code)) throw error;
      await deleteMusicTrack(filename);
      console.log(`🎵 Pipeline audio discarded ${filename} for ${issueId} (${error.code})`);
      return null;
    }).catch((error) => {
      maintenance.markCurrentUnsettled();
      throw error;
    });
    return outcome;
  },
  onAttached: ({ issueId, filename }) => {
    emitToOperators('pipeline-audio:attached', { id: issueId });
    console.log(`🎵 Pipeline audio ${issueId} ← ${filename}`);
  },
});

export function initPipelineAudioMusicHook() {
  hook.init();
}

export const __testing = hook.__testing;
