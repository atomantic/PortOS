/** Video final-cut contract on the existing Timeline renderer and media history. */
import { join } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { safeUnder, verifyVideoPlayable, probeVideoDuration, probeVideoStreamInfo, hasAudioStream } from '../../lib/ffmpeg.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { ServerError } from '../../lib/errorHandler.js';
import { nullIfMissing } from '../../lib/codedError.js';
import { ensureTimelineProject, publishVideoToCollection, waitForTimelineRenderJob } from './timelineRender.js';

const inFlight = new Set();
const fail = message => new ServerError(message, { status: 409, code: 'VIDEO_ASSEMBLY_BLOCKED' });

/** Check actual files, not render status or metadata claims. */
export async function validateVideoCut(project, entry) {
  if (!entry?.filename || !safeUnder(PATHS.videos, entry.filename)) throw fail('The assembled video file is missing. Open Timeline and render the cut again.');
  const path = join(PATHS.videos, entry.filename);
  const playable = await verifyVideoPlayable(path);
  if (!playable.ok) throw fail(`The assembled video is not playable: ${playable.reason}. Open Timeline to repair it.`);
  const [durationSeconds, stream, audio] = await Promise.all([probeVideoDuration(path), probeVideoStreamInfo(path), hasAudioStream(path)]);
  if (!(durationSeconds > 0 && stream.fps > 0 && stream.width > 0 && stream.height > 0)) throw fail('The final video stream could not be verified. Install working ffmpeg and ffprobe before retrying assembly.');
  const range = project.videoDraft.durationRange;
  const tolerance = 1 / stream.fps + 1e-6;
  if (durationSeconds < range.min - tolerance || durationSeconds > range.max + tolerance) throw fail(`The assembled duration (${durationSeconds.toFixed(2)} seconds) is outside the requested ${range.min}–${range.max} seconds. Revise shot timing or the requested range.`);
  if (Math.abs(durationSeconds - project.targetDurationSeconds) > tolerance) throw fail('The assembled cut does not match the saved exact duration target. Revise the shot timing before resuming.');
  const audioMode = project.videoExecution.choices.audio.mode || 'native';
  if (audioMode === 'silent' ? audio : !audio) throw fail(audioMode === 'silent' ? 'The silent cut still contains an audio stream.' : 'The final cut is missing its requested audio stream. Choose a soundtrack or a renderer that supplies native audio.');
  return { videoId: entry.id, filename: entry.filename, durationSeconds, fps: stream.fps, audioMode };
}

export async function prepareVideoClips(project, history) {
  const requested = project.directive && project.plan?.steps?.length
    ? project.plan.steps.map(step => {
      if (step.status !== 'done' || step.toolName !== 'media_enqueueVideoJob' || !step.result?.jobId) throw fail('Every planned clip must finish before assembly. Review the failed or incomplete steps.');
      return { clipId: step.result.jobId, outSec: step.args?.params?.durationSeconds };
    })
    : [...(project.treatment?.scenes || [])].sort((a, b) => a.order - b.order).map(scene => {
      if (scene.status !== 'accepted' || !scene.renderedJobId) throw fail('Every shot must be accepted before assembly. Partial clips remain available in Artifacts.');
      return { clipId: scene.renderedJobId, outSec: scene.durationSeconds, muteAudio: Boolean(scene.muteAudio) };
    });
  if (!requested.length) throw fail('No completed clips are available to assemble.');
  const segments = [];
  let remaining = project.targetDurationSeconds;
  for (const clip of requested) {
    const entry = history.find(row => row.id === clip.clipId);
    if (!entry?.filename || !safeUnder(PATHS.videos, entry.filename)) throw fail(`A required clip (${clip.clipId}) is missing from Media History.`);
    const path = join(PATHS.videos, entry.filename);
    const playable = await verifyVideoPlayable(path);
    if (!playable.ok) throw fail(`A required clip is not playable: ${playable.reason}. Revise or render that shot again.`);
    const [duration, stream, audio] = await Promise.all([probeVideoDuration(path), probeVideoStreamInfo(path), hasAudioStream(path)]);
    if (!(duration > 0 && stream.fps > 0)) throw fail('A source clip duration could not be verified. Check ffprobe and the source file.');
    if (project.videoExecution.choices.audio.mode === 'native' && !clip.muteAudio && !audio) throw fail('A source clip has no native audio. Select silent or a soundtrack before resuming.');
    if (!(clip.outSec > 0) || clip.outSec > duration + 1 / stream.fps + 1e-6) throw fail('A rendered clip is shorter than its planned shot. Revise the timing or render the shot again.');
    if (remaining <= 0) throw fail('The planned shots exceed the exact target before the last shot. Revise their timing so every shot fits the final cut.');
    const outSec = Math.min(clip.outSec, duration, remaining);
    const fadeSec = project.videoDraft.transition === 'fade' ? Math.min(0.25, outSec / 2) : 0;
    segments.push({ type: 'clip', clipId: clip.clipId, inSec: 0, outSec, fadeInSec: fadeSec, fadeOutSec: fadeSec, ...(clip.muteAudio ? { volume: 0 } : {}) });
    remaining -= outSec;
  }
  if (!segments.length) throw fail('The requested cut has no playable duration.');
  return segments;
}

function projectMatchesAssembly(current, baseline, videoConfigurationRevision) {
  if (!current?.videoExecution?.authorized) return false;
  if (!['rendering', 'stitching'].includes(current.status)) return false;
  if ((current.videoWorkRevision || 0) !== (baseline?.videoWorkRevision || 0)) return false;
  return current.videoExecution.inputRevision === videoConfigurationRevision(current);
}

function createAssemblySession(projectId, project, { getProject, mutateVideoProject, videoConfigurationRevision }) {
  const matches = current => projectMatchesAssembly(current, project, videoConfigurationRevision);
  const isCurrent = async () => matches(await getProject(projectId));
  const mutateIfCurrent = buildNext => mutateVideoProject(projectId, current => matches(current)
    ? { project: buildNext(current), result: true }
    : { project: current, result: false, skipPersist: true });
  const save = patch => mutateIfCurrent(current => ({ ...current, ...patch, updatedAt: new Date().toISOString() }));
  return { isCurrent, mutateIfCurrent, save };
}

function selectPosterBeat(project, segments) {
  // Use the actual trimmed segment offsets, not the requested shot lengths.
  let offset = 0;
  const scenes = project.directive && project.plan?.steps?.length
    ? []
    : [...(project.treatment?.scenes || [])].sort((a, b) => a.order - b.order);
  const beats = segments.map((segment, index) => {
    const duration = segment.outSec - segment.inSec;
    const beat = { atSec: offset + duration / 2, duration, score: scenes[index]?.evaluation?.score };
    offset += duration;
    return beat;
  });
  const scored = beats.filter(beat => Number.isFinite(beat.score));
  const candidates = scored.length ? scored : beats;
  return candidates.reduce((best, beat) => {
    if (!best) return beat;
    const better = scored.length ? beat.score > best.score : beat.duration > best.duration;
    return better ? beat : best;
  }, null);
}

async function loadIssueDialogueLines(project) {
  if (!project.sourceIssueId || project.videoExecution.choices.audio.mode === 'silent') return [];
  const { getIssue, ERR_NOT_FOUND } = await import('../pipeline/issues.js');
  const { selectPlacedVoLines } = await import('../pipeline/audioMux.js');
  const issue = await getIssue(project.sourceIssueId).catch(nullIfMissing(ERR_NOT_FOUND));
  return selectPlacedVoLines(issue?.stages?.audio?.lines);
}

// A warning on the finished cut, read last so a line re-rendered meanwhile is not named.
async function issueDialogueWarning(project) {
  if (!project.sourceIssueId || project.videoExecution.choices.audio.mode === 'silent') return null;
  const { getIssue, ERR_NOT_FOUND } = await import('../pipeline/issues.js');
  const issue = await getIssue(project.sourceIssueId).catch(nullIfMissing(ERR_NOT_FOUND));
  if (!issue) return null;
  const { outdatedVoiceLineWarning } = await import('../pipeline/voiceLineFreshness.js');
  return outdatedVoiceLineWarning(issue);
}

function computeAssemblyContentRevision(project, segments, issueLines) {
  return canonicalSnapshotChecksum({
    segments,
    ...(issueLines.length ? { issueLines } : {}),
    audio: project.videoExecution.choices.audio,
    input: project.videoExecution.inputRevision,
    revision: project.videoWorkRevision || 0,
    ...(project.videoDraft.composition ? { composition: project.videoComposition?.accepted?.version } : {}),
  });
}

async function resolveCompositionEntry(project, session) {
  const { compositionBasis, publishVideoComposition } = await import('./videoComposition.js');
  const basis = compositionBasis(project);
  const accepted = project.videoComposition?.accepted;
  if (accepted?.basis !== basis) {
    if (project.status !== 'stitching' || project.videoComposition?.readyBasis !== basis) {
      await session.save({ status: 'stitching', failureReason: null, videoComposition: { readyBasis: basis } });
    }
    return null;
  }
  return publishVideoComposition(project, accepted, session.isCurrent);
}

async function buildSoundtrackTracks(soundtrack, segments) {
  if (!soundtrack) return [];
  const { resolveMusicTrackPath } = await import('../pipeline/audioMux.js');
  const audioPath = await resolveMusicTrackPath(soundtrack.filename);
  const duration = audioPath && await probeVideoDuration(audioPath);
  if (!(duration > 0) || !await hasAudioStream(audioPath)) {
    throw fail('The soundtrack is not playable. Repair it in Music before resuming.');
  }
  const total = segments.reduce((sum, clip) => sum + clip.outSec - clip.inSec, 0);
  const { getVideoAudioTrackLimit } = await import('../videoTimeline/audioTrackLimit.js');
  if (Math.ceil(total / duration) > await getVideoAudioTrackLimit()) {
    throw fail('The soundtrack is too short for this cut. Choose a longer track before resuming.');
  }
  const tracks = [];
  for (let startSec = 0; startSec < total; startSec += duration) {
    tracks.push({
      assetKind: 'music',
      assetFile: soundtrack.filename,
      startSec,
      offsetSec: 0,
      durationSec: Math.min(duration, total - startSec),
      volume: 1,
    });
  }
  return tracks;
}

function resolveReusableRenderJob(project, history, contentRevision, hasDialogue) {
  const prior = project.videoExecution.assembly;
  // A completed timeline job may already contain a voice pass after a restart.
  // Rebuild the clean bed unless the saved rough cut itself was verified.
  let jobId = prior?.contentRevision === contentRevision ? prior.jobId : null;
  if (hasDialogue && history.some(row => row.id === jobId)) jobId = null;
  const entry = jobId ? history.find(row => row.id === jobId) : null;
  return { jobId, entry };
}

async function applyAssemblyPostAudio(project, entry, { hasDialogue, issueLines }) {
  const path = safeUnder(PATHS.videos, entry.filename) ? join(PATHS.videos, entry.filename) : null;
  if (!path) throw fail('Timeline returned an invalid output path.');
  const mode = project.videoExecution.choices.audio.mode;
  if (mode === 'silent') {
    const { muxStripAudio } = await import('../pipeline/audioMux.js');
    const muxed = await muxStripAudio(path);
    if (!muxed.ok) throw fail(`Could not apply the selected audio: ${muxed.reason}. Repair the soundtrack before resuming.`);
    return;
  }
  if (hasDialogue) {
    const { mixProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    await mixProjectVoices(path, project.voiceOverLines || [], { durationSec: project.targetDurationSeconds, issueLines });
  }
}

async function renderAssemblyTimelineCut({ project, history, segments, posterSec, issueLines, hasDialogue, contentRevision, session }) {
  await session.save({ status: 'stitching', failureReason: null });
  if (project.voiceOverLines?.length && project.videoExecution.choices.audio.mode !== 'silent') {
    const { prepareProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    await prepareProjectVoices(project.voiceOverLines, { endSec: project.targetDurationSeconds });
  }
  const { prepareVideoSoundtrack } = await import('./videoAudio.js');
  const soundtrack = await prepareVideoSoundtrack(project, session.isCurrent);
  if (!await session.isCurrent()) return null;
  const audioMode = project.videoExecution.choices.audio.mode;
  if (['imported', 'generated'].includes(audioMode) && !soundtrack) return null;

  const timeline = await import('../videoTimeline/local.js');
  const { loadHistory } = await import('../videoGen/history.js');
  const { timelineProject } = await ensureTimelineProject(project, timeline);
  if (!await session.isCurrent()) return null;
  await session.save({ timelineProjectId: timelineProject.id });

  // Replace all lanes deliberately: reused timelines must not retain unrelated overlays or beds, or the size and rate of earlier scenes.
  const tracks = await buildSoundtrackTracks(soundtrack, segments);
  await timeline.updateProject(timelineProject.id, {
    segments, overlays: [], audio: { clipVolume: audioMode === 'native' ? 1 : 0, tracks }, canvas: null, fps: null, supportsAttachments: true,
  });

  let { jobId, entry } = resolveReusableRenderJob(project, history, contentRevision, hasDialogue);
  if (!entry && !['running', 'pending'].includes(timeline.getRenderJobStatus(jobId)?.status)) {
    if (!await session.isCurrent()) return null;
    ({ jobId } = await timeline.renderProject(timelineProject.id, { posterSec }));
    await session.mutateIfCurrent(current => ({
      ...current,
      videoExecution: { ...current.videoExecution, assembly: { jobId, contentRevision, timelineProjectId: timelineProject.id } },
    }));
  }

  const outcome = await waitForTimelineRenderJob(jobId, {
    timeline,
    loadHistory,
    initialEntry: entry,
    isCurrent: session.isCurrent,
    pollMs: 1000,
    cancelOnAbort: true,
  });
  if (outcome.status === 'superseded') return null;
  if (outcome.status === 'failed') {
    const { status, error } = outcome.jobStatus;
    throw fail(`Timeline assembly ${status}: ${error || 'Open Timeline to inspect the cut.'}`);
  }
  if (outcome.status === 'timeout') {
    throw fail('Timeline assembly timed out. Partial clips remain available; inspect Timeline and Resume.');
  }
  if (!await session.isCurrent()) return null;
  await applyAssemblyPostAudio(project, outcome.entry, { hasDialogue, issueLines });
  return outcome.entry;
}

async function deliverVideoAssemblyCut(projectId, project, entry, contentRevision, session, videoReviewAllowsDispatch) {
  if (!await session.isCurrent()) return;
  const artifact = { ...await validateVideoCut(project, entry), contentRevision };
  if (!(await session.save({ videoRoughCut: artifact })).result) return;
  if (!await videoReviewAllowsDispatch(projectId, ['rough-cut'])) return;
  if (!(await session.save({ videoFinalCut: artifact })).result) return;
  if (!await videoReviewAllowsDispatch(projectId, ['final-cut'])) return;
  // Revalidate at delivery, including a resume after the file was reviewed or removed.
  await validateVideoCut(project, entry);
  if (project.collectionId) {
    const { addItem } = await import('../mediaCollections.js');
    await publishVideoToCollection(project.collectionId, entry.id, {
      addItem,
      ignoreDuplicate: true,
      logPrefix: 'CD video assembly addItem failed',
    });
  }
  await session.save({ finalVideoId: entry.id, status: 'complete', failureReason: await issueDialogueWarning(project) });
}

async function pauseFailedAssembly(session, error) {
  const { invalidateVideoCuts } = await import('./projectsLogic.js');
  await session.mutateIfCurrent(current => ({
    ...current,
    status: 'paused',
    failureReason: `${error.message} Review Artifacts, Timeline, or production settings, then Resume.`,
    ...invalidateVideoCuts(current),
    videoExecution: { ...current.videoExecution, assembly: null },
    updatedAt: new Date().toISOString(),
  }));
}

export async function runVideoAssembly(projectId) {
  if (inFlight.has(projectId)) return;
  inFlight.add(projectId);
  const { getProject, mutateVideoProject } = await import('./local.js');
  const { videoReviewAllowsDispatch } = await import('./videoReview.js');
  const { videoConfigurationRevision } = await import('./videoExecution.js');
  let session = null;
  try {
    if (!await videoReviewAllowsDispatch(projectId, ['script-shot-plan', 'references'])) return;
    const project = await getProject(projectId);
    if (!projectMatchesAssembly(project, project, videoConfigurationRevision)) return;
    session = createAssemblySession(projectId, project, { getProject, mutateVideoProject, videoConfigurationRevision });

    const { loadHistory } = await import('../videoGen/history.js');
    const history = await loadHistory();
    const segments = await prepareVideoClips(project, history);
    const best = selectPosterBeat(project, segments);
    const issueLines = await loadIssueDialogueLines(project);
    const hasDialogue = Boolean(project.voiceOverLines?.length || issueLines.length);
    const contentRevision = computeAssemblyContentRevision(project, segments, issueLines);

    let entry = project.videoRoughCut?.contentRevision === contentRevision
      ? history.find(row => row.id === project.videoRoughCut.videoId)
      : null;
    if (!entry) {
      entry = project.videoDraft.composition
        ? await resolveCompositionEntry(project, session)
        : await renderAssemblyTimelineCut({
          project, history, segments, posterSec: best?.atSec, issueLines, hasDialogue, contentRevision, session,
        });
      if (!entry) return;
    }
    await deliverVideoAssemblyCut(projectId, project, entry, contentRevision, session, videoReviewAllowsDispatch);
  } catch (error) {
    if (session) await pauseFailedAssembly(session, error);
  } finally {
    inFlight.delete(projectId);
  }
}
