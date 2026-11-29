// Resolve the Creative Director soundtrack and native clip audio for a dialogue audition.
import { ServerError } from '../../lib/errorHandler.js';
import { placeCuesOnTimeline } from '../pipeline/audioCuePlacement.js';
import { PATHS } from '../../lib/fileUtils.js';
import { hasAudioStream, safeUnder } from '../../lib/ffmpeg.js';
import { previewVoiceOver } from '../pipeline/voiceOverPreview.js';
import { resolveMusicTrackPath, selectPlacedVoLines, selectPlacedCues, DEFAULT_MUSIC_GAIN } from '../pipeline/audioMux.js';
import { getIssue, sanitizeAudioMode } from '../pipeline/issues.js';
import { getTrack } from '../tracks/index.js';
import { loadHistory } from '../videoGen/history.js';
import { buildTimelineClips } from './orchestrator.js';

export async function previewDirectorVoices(project, options) {
  const issue = project.sourceIssueId && await getIssue(project.sourceIssueId);
  const stage = issue?.stages?.audio;
  const audio = project.videoExecution?.choices?.audio || project.videoDraft?.audio;
  const track = audio?.mode === 'imported' && audio.trackId ? await getTrack(audio.trackId) : null;
  if (audio?.mode === 'silent') throw new ServerError('Select a soundtrack or native audio to preview spoken lines.', { status: 409 });
  const native = !audio || audio.mode === 'native';
  const durationSec = project.targetDurationSeconds;
  const beds = [];
  if (native && sanitizeAudioMode(stage?.audioMode) !== 'silent') {
    const clips = project.directive && project.plan?.steps?.length
      ? project.plan.steps.filter(step => step.toolName === 'media_enqueueVideoJob' && step.result?.jobId)
        .map(step => ({ clipId: step.result.jobId, outSec: step.args?.params?.durationSeconds }))
      : buildTimelineClips(project);
    const muted = new Set((project.treatment?.scenes || []).filter(scene => scene.muteAudio).map(scene => scene.renderedJobId));
    const history = clips.length ? await loadHistory() : [];
    let startSec = 0;
    for (const clip of clips) {
      const entry = history.find(item => item.id === clip.clipId);
      const assetPath = entry?.filename && safeUnder(PATHS.videos, entry.filename);
      if (!(clip.outSec > 0)) continue;
      if (!muted.has(clip.clipId) && assetPath && await hasAudioStream(assetPath)) beds.push({ assetPath, offsetSec: 0, startSec, durationSec: clip.outSec });
      startSec += clip.outSec;
    }
  }
  let master = null;
  if (audio?.mode === 'imported' || audio?.mode === 'generated') {
    master = await resolveMusicTrackPath(track?.audioFilename || project.musicBed?.filename);
    if (!master) throw new ServerError('The selected soundtrack is unavailable. Attach or generate the bed before previewing the mix.', { status: 409 });
  } else if (!audio) {
    const filename = stage ? (stage.audioMode === 'uploaded-track' && stage.music?.trackFilename) : project.musicBed?.filename;
    const assetPath = filename && await resolveMusicTrackPath(filename);
    if (assetPath) beds.push({ assetPath, loop: true, offsetSec: 0, startSec: 0, durationSec, volume: DEFAULT_MUSIC_GAIN });
    if (stage?.audioMode === 'generated') {
      const cues = selectPlacedCues(placeCuesOnTimeline(stage.cues, durationSec));
      for (const cue of cues) beds.push({ assetPath: cue.path, loop: true, offsetSec: 0, startSec: cue.startSec,
        durationSec: cue.endSec - cue.startSec, volume: cue.gain ?? DEFAULT_MUSIC_GAIN, fadeInSec: 1.5,
        fadeOutSec: cue.endSec - cue.startSec > 1.5 ? 1.5 : 0 });
    }
  }
  return previewVoiceOver(project, { ...options, master, loop: true, beds, durationSec, issueLines: selectPlacedVoLines(stage?.lines) });
}
