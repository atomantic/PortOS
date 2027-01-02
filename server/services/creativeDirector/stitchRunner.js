/**
 * Creative Director — server-side stitch (final cut) orchestrator.
 *
 * The stitch step is purely mechanical: build a video-timeline project with
 * the accepted scenes' clips, kick off the timeline render, wait for the
 * resulting mp4 to land in `data/video-history.json` (the timeline service
 * appends to it on success), and update the CD project with the final
 * video id + status='complete'.
 *
 * No agent/LLM cognition needed at this stage — there's no decision to
 * make. We removed the previous `stitch` agent task entirely.
 */

import {
  createProject as createTimelineProject,
  updateProject as updateTimelineProject,
  renderProject as renderTimelineProject,
  getProject as getTimelineProject,
  getRenderJobStatus,
} from '../videoTimeline/local.js';
import { loadHistory } from '../videoGen/history.js';
import { addItem as addCollectionItem } from '../mediaCollections.js';
import { buildTimelineClips } from './orchestrator.js';
import { getProject, updateProject } from './local.js';
import { getIssue, sanitizeAudioMode, ERR_NOT_FOUND as ISSUE_NOT_FOUND } from '../pipeline/issues.js';
import { muxMusicBed, muxVoLines, muxCueBed, muxStripAudio, resolveMusicTrackPath, selectPlacedVoLines, selectPlacedCues } from '../pipeline/audioMux.js';
import { placeCuesOnTimeline } from '../pipeline/audioCuePlacement.js';
import { nullIfMissing } from '../../lib/codedError.js';
import { PATHS } from '../../lib/fileUtils.js';
import { probeVideoDuration, safeUnder } from '../../lib/ffmpeg.js';
import { historySourceDuration, resolveClipSpan } from '../../lib/video/videoTimelineSourceSpans.js';
import {
  ensureTimelineProject,
  publishVideoToCollection,
  TIMELINE_RENDER_TIMEOUT_MS,
  waitForTimelineRenderJob,
} from './timelineRender.js';

const FINAL_RENDER_POLL_MS = 3000;

/** Make the voices of the lines that start within the joined clips, and say where they go. Throws when a line has none. */
async function prepareProjectLines(project, clips) {
  if (!project.voiceOverLines?.length) return [];
  const history = new Map((await loadHistory()).map((entry) => [entry.id, entry]));
  const endSec = clips.reduce((sum, clip) => sum + resolveClipSpan(clip, historySourceDuration(history.get(clip.clipId))).duration, 0);
  const lines = project.voiceOverLines.filter((line) => line.startSec < endSec);
  const { placedProjectVoices, prepareProjectVoices } = await import('../pipeline/projectVoiceOver.js');
  await prepareProjectVoices(lines, { endSec });
  return placedProjectVoices(lines);
}

// The clips as segments of a reused timeline. Each keeps the placement of its take there, or else of its scene, so that
// what the user attached to a scene stays with it.
function stitchSegments(clips, saved = []) {
  const left = [...saved];
  const take = (index) => (index in left ? left.splice(index, 1, null)[0]?.placementId : undefined);
  const byTake = clips.map(({ clipId }) => take(left.findIndex((segment) => segment?.clipId === clipId)));
  return clips.map((clip, index) => {
    const placementId = byTake[index] ?? take(index);
    return { type: 'clip', ...clip, ...(placementId ? { placementId } : {}) };
  });
}

export async function runStitch(projectId) {
  const project = await getProject(projectId);
  if (!project) {
    console.log(`⚠️ CD stitch: project ${projectId} not found`);
    return;
  }
  if (project.workspace === 'video') {
    const { runVideoAssembly } = await import('./videoAssembly.js');
    return runVideoAssembly(projectId);
  }
  const clips = buildTimelineClips(project);
  if (!clips.length) {
    console.log(`⚠️ CD stitch: project ${projectId} has no accepted scenes — marking failed`);
    await updateProject(projectId, { status: 'failed', failureReason: 'No accepted scenes to stitch' }).catch(() => {});
    return;
  }

  await updateProject(projectId, { status: 'stitching', failureReason: null });
  console.log(`🎬 CD stitch starting: ${projectId} (${clips.length} clips)`);

  try {
    const projectLines = await prepareProjectLines(project, clips);
    // Reuse the previously-created timeline project if one exists so recovery
    // does not leak orphaned entries into video-projects.json. We still
    // rewrite the clips list (scenes may have been re-rendered between attempts).
    const { timelineProject, created } = await ensureTimelineProject(
      project,
      { getProject: getTimelineProject, createProject: createTimelineProject },
      { logLabel: 'CD stitch' },
    );
    if (created) {
      await updateProject(projectId, { timelineProjectId: timelineProject.id });
    }
    // Send the v2 video lane, not the legacy `clips` mirror: a reused timeline
    // the user has since layered (a still, a fade, a clip volume) refuses a
    // clips-only save with SCHEMA_TOO_NEW, which would fail the whole retry.
    // The accepted scenes ARE the cut, so the lane is replaced wholesale — but
    // as clip segments, which can carry those fields. `null` takes the size and rate from these scenes, not from an earlier stitch.
    await updateTimelineProject(timelineProject.id, { segments: stitchSegments(clips, timelineProject.segments), canvas: null, fps: null });

    const { jobId } = await renderTimelineProject(timelineProject.id);
    const outcome = await waitForTimelineRenderJob(jobId, {
      timeline: { getRenderJobStatus },
      loadHistory,
      pollMs: FINAL_RENDER_POLL_MS,
      timeoutMs: TIMELINE_RENDER_TIMEOUT_MS,
      ignoreHistoryErrors: true,
    });
    if (outcome.status === 'failed') {
      const { status, error } = outcome.jobStatus;
      const reason = error ?? `Render ${status}`;
      console.error(`❌ CD stitch: timeline render ${status} for ${timelineProject.id}: ${reason}`);
      await updateProject(projectId, { status: 'failed', failureReason: reason });
      return;
    }
    if (outcome.status === 'timeout') {
      const reason = 'Timeline render timed out';
      console.log(`⚠️ CD stitch: ${reason} for ${timelineProject.id}`);
      await updateProject(projectId, { status: 'failed', failureReason: reason });
      return;
    }

    const finalEntry = outcome.entry;
    // Best-effort music-bed overlay (Phase 4d) — must not block the stitch.
    const audioWarning = await maybeMuxPipelineAudio(project, finalEntry, projectLines);

    await updateProject(projectId, {
      finalVideoId: finalEntry.id,
      status: 'complete',
      failureReason: audioWarning,
    });
    // Best-effort: append the final cut to the project's collection so it sits
    // alongside the segment renders.
    await publishVideoToCollection(project.collectionId, finalEntry.id, {
      addItem: addCollectionItem,
      logPrefix: 'CD stitch addCollectionItem failed',
    });
    console.log(`✅ CD stitch complete: ${projectId} → ${finalEntry.id.slice(0, 8)}`);
  } catch (err) {
    const reason = err?.message ?? String(err);
    if (err?.code === 'VOICE_OVER_UNAVAILABLE') {
      // Paused, not failed: Resume goes straight back to the stitch, while Retry renders failed scenes again.
      console.log(`⏸️ CD stitch: ${projectId} paused: ${reason}`);
      await updateProject(projectId, { status: 'paused', failureReason: reason }).catch(() => {});
      return;
    }
    console.error(`❌ CD stitch error for ${projectId}: ${reason}`);
    await updateProject(projectId, { status: 'failed', failureReason: reason }).catch(() => {});
  }
}

async function muxStandaloneProjectVoices(project, videoPath, projectLines, timing) {
  if (!projectLines.length) return;
  const result = await muxVoLines(videoPath, {
    voLines: projectLines,
    musicPath: await resolveMusicTrackPath(project.musicBed?.filename),
    ...timing,
  });
  if (!result.ok) throw new Error(`Could not mix project voice-over: ${result.reason}`);
}

/**
 * 'generated' — assemble arc-driven cues[] onto the timeline, deriving cue
 * timing from the rendered episode duration. Falls back to VO-only if no cue
 * bed lands.
 */
async function muxGeneratedCues({ audioStage, videoPath, filename, voLines, timing }) {
  const cues = Array.isArray(audioStage?.cues) ? audioStage.cues : [];
  if (cues.some((c) => c?.trackFilename)) {
    const totalSec = await probeVideoDuration(videoPath);
    // Place the FULL ordered cue list first so each cue keeps its own arc slot,
    // THEN drop the un-rendered ones (selectPlacedCues filters on trackFilename).
    // Placing only the rendered subset would collapse the timeline onto it — a
    // single rendered "climax" cue would stretch across the whole episode
    // instead of staying in its slot, leaving the un-rendered slots as silence.
    const placed = selectPlacedCues(placeCuesOnTimeline(cues, totalSec));
    if (placed.length) {
      console.log(`🎼 CD stitch mux: laying ${placed.length} generated cue(s)${voLines.length ? ` + ${voLines.length} VO line(s)` : ''} onto ${filename}`);
      const result = await muxCueBed(videoPath, { cues: placed, voLines, ...timing });
      if (result.ok) {
        console.log(`✅ CD stitch mux: cue bed applied to ${filename} (${result.cueCount} cue(s)${result.ducked ? ', VO ducked' : ''}${result.clipAudio ? ', clip audio preserved' : ''})`);
        return;
      }
      console.log(`⚠️ CD stitch mux: cue bed skipped (${result.reason}) — keeping clip audio`);
    } else {
      console.log(`⚠️ CD stitch mux: generated mode but no placeable cues (episode duration unknown?) — keeping clip audio`);
    }
  } else {
    console.log(`⚠️ CD stitch mux: generated mode but no rendered cues — keeping clip audio`);
  }
  // No cue bed landed. If VO lines are placed, still overlay them (no music
  // bed) so dialogue isn't lost; otherwise leave the clip audio as-is.
  if (voLines.length) {
    const result = await muxVoLines(videoPath, { voLines, musicPath: null, ...timing });
    if (result.ok) console.log(`✅ CD stitch mux: VO-only overlay applied to ${filename}`);
  }
}

/**
 * 'silent' — strip the clip's own soundtrack, then overlay any placed VO over
 * the now-silent video ("ducked over silence").
 */
async function muxSilentMode({ videoPath, filename, voLines, timing }) {
  console.log(`🔇 CD stitch mux: silent mode — stripping clip audio${voLines.length ? ` + overlaying ${voLines.length} VO line(s)` : ''} on ${filename}`);
  const stripped = await muxStripAudio(videoPath);
  if (!stripped.ok) {
    console.log(`⚠️ CD stitch mux: silent strip skipped (${stripped.reason}) — keeping output`);
    return;
  }
  if (!voLines.length) {
    console.log(`✅ CD stitch mux: silent episode (clip audio stripped) for ${filename}`);
    return;
  }
  const result = await muxVoLines(videoPath, { voLines, musicPath: null, ...timing });
  if (result.ok) console.log(`✅ CD stitch mux: VO applied over silence to ${filename}`);
  else console.log(`⚠️ CD stitch mux: VO skipped (${result.reason}) — silent video kept`);
}

/**
 * 'per-clip' — preserve each stitched clip's own soundtrack; never lay an
 * episode-level bed, even if a stale music pointer exists.
 */
async function muxPerClipMode({ videoPath, filename, voLines, timing }) {
  if (!voLines.length) return;
  console.log(`🎙️ CD stitch mux: per-clip mode — overlaying ${voLines.length} VO line(s) (no bed) onto ${filename}`);
  const result = await muxVoLines(videoPath, { voLines, musicPath: null, ...timing });
  if (result.ok) console.log(`✅ CD stitch mux: VO applied (per-clip) to ${filename}${result.clipAudio ? ', clip audio preserved' : ''}`);
  else console.log(`⚠️ CD stitch mux: VO skipped (${result.reason}) — keeping clip audio`);
}

/**
 * 'uploaded-track' — loop the single music pointer under the whole episode,
 * ducking under dialogue when VO lines are placed.
 */
async function muxUploadedTrackMode({ audioStage, videoPath, filename, voLines, timing }) {
  const musicFilename = audioStage?.music?.trackFilename;
  const musicPath = await resolveMusicTrackPath(musicFilename);
  // Nothing to overlay — no placed VO and no music. Leave the stitch as-is.
  if (!voLines.length && !musicPath) return;

  if (voLines.length) {
    console.log(`🎙️ CD stitch mux: overlaying ${voLines.length} VO line(s)${musicPath ? ' + ducked music bed' : ''} onto ${filename}`);
    const result = await muxVoLines(videoPath, { voLines, musicPath, ...timing });
    if (result.ok) {
      console.log(`✅ CD stitch mux: VO mux applied to ${filename} (${result.lineCount} line(s)${result.ducked ? ', music ducked' : ''}${result.clipAudio ? ', clip audio preserved' : ''})`);
      return;
    }
    // VO mux failed — fall through to a plain music bed if we have one, so a
    // graph error doesn't strip the music too.
    console.log(`⚠️ CD stitch mux: VO mux skipped (${result.reason})${musicPath ? ' — falling back to music bed' : ''}`);
  }

  if (!musicPath) return;
  console.log(`🎵 CD stitch mux: overlaying ${musicFilename} onto ${filename}`);
  const result = await muxMusicBed(videoPath, { musicPath });
  if (result.ok) {
    console.log(`✅ CD stitch mux: music bed applied to ${filename}`);
  } else {
    console.log(`⚠️ CD stitch mux: music bed skipped (${result.reason}) — keeping silent output`);
  }
}

const PIPELINE_AUDIO_MUXERS = {
  generated: muxGeneratedCues,
  silent: muxSilentMode,
  'per-clip': muxPerClipMode,
  'uploaded-track': muxUploadedTrackMode,
};

// Returns null, or what the final cut's audio pass has to warn about.
// A failed read is not a deleted issue: mixing on would pass off a cut without
// the issue's dialogue as complete, and failing the stitch would lose the video.
async function maybeMuxPipelineAudio(project, finalEntry, projectLines) {
  if (!project.sourceIssueId && !projectLines.length) return null;
  let issue = null;
  if (project.sourceIssueId) {
    try {
      issue = await getIssue(project.sourceIssueId).catch(nullIfMissing(ISSUE_NOT_FOUND));
    } catch (err) {
      console.error(`❌ CD stitch mux: source issue read failed for ${project.id}, audio pass skipped: ${err.message}`);
      return `Final cut saved without its audio mix or dialogue: the source issue could not be read (${err.message})`;
    }
  }
  const videoPath = safeUnder(PATHS.videos, finalEntry.filename);
  if (!videoPath) throw new Error('Invalid stitched video filename.');
  const duration = projectLines.length ? await probeVideoDuration(videoPath) : null;
  const timing = duration > 0 ? { targetSamples: Math.round(duration * 48000) } : {};
  if (!issue) {
    await muxStandaloneProjectVoices(project, videoPath, projectLines, timing);
    return null;
  }
  // Whole-episode audio strategy (issue #863). Absent / unknown audioMode reads
  // as 'per-clip' (the sanitizer already defaults it), so existing issues keep
  // today's behavior. Placed VO lines are muxable in every non-silent mode.
  const audioStage = issue.stages?.audio;
  const audioMode = sanitizeAudioMode(audioStage?.audioMode);
  const voLines = [...selectPlacedVoLines(audioStage?.lines), ...projectLines];
  const mux = PIPELINE_AUDIO_MUXERS[audioMode] ?? muxUploadedTrackMode;
  await mux({ audioStage, videoPath, filename: finalEntry.filename, voLines, timing });
  const { outdatedVoiceLineWarning } = await import('../pipeline/voiceLineFreshness.js');
  return outdatedVoiceLineWarning(issue);
}
