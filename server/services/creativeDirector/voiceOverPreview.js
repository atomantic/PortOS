// Resolve the Creative Director soundtrack and native clip audio for a dialogue audition.
import { ServerError } from '../../lib/errorHandler.js';
import { placeCuesOnTimeline } from '../pipeline/audioCuePlacement.js';
import { PATHS } from '../../lib/fileUtils.js';
import { hasAudioStream, safeUnder } from '../../lib/ffmpeg.js';
import { previewVoiceOver } from '../pipeline/voiceOverPreview.js';
import { resolveMusicTrackPath, selectPlacedVoLines, selectPlacedCues, DEFAULT_MUSIC_GAIN } from '../pipeline/audioMux.js';
import { getIssue, sanitizeAudioMode, ERR_NOT_FOUND as ISSUE_NOT_FOUND } from '../pipeline/issues.js';
import { nullIfMissing } from '../../lib/codedError.js';
import { getTrack } from '../tracks/index.js';
import { loadHistory } from '../videoGen/history.js';
import { buildTimelineClips } from './orchestrator.js';

function resolveProjectAudioChoice(project) {
  return project.videoExecution?.choices?.audio || project.videoDraft?.audio || null;
}

function resolvePreviewClips(project) {
  const steps = project.directive ? project.plan?.steps : null;
  if (steps?.length) {
    return steps
      .filter(step => step.toolName === 'media_enqueueVideoJob' && step.result?.jobId)
      .map(step => ({ clipId: step.result.jobId, outSec: step.args?.params?.durationSeconds }));
  }
  return buildTimelineClips(project);
}

async function collectNativeClipBeds(project) {
  const clips = resolvePreviewClips(project);
  if (!clips.length) return [];
  const scenes = project.treatment?.scenes || [];
  const muted = new Set(scenes.filter(scene => scene.muteAudio).map(scene => scene.renderedJobId));
  const history = await loadHistory();
  const beds = [];
  let startSec = 0;
  for (const clip of clips) {
    if (!(clip.outSec > 0)) continue;
    const entry = history.find(item => item.id === clip.clipId);
    const assetPath = entry?.filename && safeUnder(PATHS.videos, entry.filename);
    if (!muted.has(clip.clipId) && assetPath && await hasAudioStream(assetPath)) {
      beds.push({ assetPath, offsetSec: 0, startSec, durationSec: clip.outSec });
    }
    startSec += clip.outSec;
  }
  return beds;
}

async function resolveSoundtrackMaster(project, audio) {
  const track = audio.mode === 'imported' && audio.trackId ? await getTrack(audio.trackId) : null;
  const master = await resolveMusicTrackPath(track?.audioFilename || project.musicBed?.filename);
  if (!master) {
    throw new ServerError('The selected soundtrack is unavailable. Attach or generate the bed before previewing the mix.', { status: 409 });
  }
  return master;
}

async function collectLegacyMusicBeds(project, stage, durationSec) {
  const beds = [];
  const filename = stage
    ? (stage.audioMode === 'uploaded-track' && stage.music?.trackFilename)
    : project.musicBed?.filename;
  const assetPath = filename && await resolveMusicTrackPath(filename);
  if (assetPath) {
    beds.push({ assetPath, loop: true, offsetSec: 0, startSec: 0, durationSec, volume: DEFAULT_MUSIC_GAIN });
  }
  if (stage?.audioMode === 'generated') {
    const cues = selectPlacedCues(placeCuesOnTimeline(stage.cues, durationSec));
    for (const cue of cues) {
      const cueDuration = cue.endSec - cue.startSec;
      beds.push({
        assetPath: cue.path,
        loop: true,
        offsetSec: 0,
        startSec: cue.startSec,
        durationSec: cueDuration,
        volume: cue.gain ?? DEFAULT_MUSIC_GAIN,
        fadeInSec: 1.5,
        fadeOutSec: cueDuration > 1.5 ? 1.5 : 0,
      });
    }
  }
  return beds;
}

export async function previewDirectorVoices(project, options) {
  const issue = project.sourceIssueId ? await getIssue(project.sourceIssueId).catch(nullIfMissing(ISSUE_NOT_FOUND)) : null;
  const stage = issue?.stages?.audio;
  const audio = resolveProjectAudioChoice(project);
  const mode = audio?.mode;
  if (mode === 'silent') {
    throw new ServerError('Select a soundtrack or native audio to preview spoken lines.', { status: 409 });
  }
  const durationSec = project.targetDurationSeconds;
  const beds = (!audio || mode === 'native') && sanitizeAudioMode(stage?.audioMode) !== 'silent'
    ? await collectNativeClipBeds(project)
    : [];
  let master = null;
  if (mode === 'imported' || mode === 'generated') {
    master = await resolveSoundtrackMaster(project, audio);
  } else if (!audio) {
    beds.push(...await collectLegacyMusicBeds(project, stage, durationSec));
  }
  return previewVoiceOver(project, {
    ...options,
    master,
    loop: true,
    beds,
    durationSec,
    issueLines: selectPlacedVoLines(stage?.lines),
  });
}
