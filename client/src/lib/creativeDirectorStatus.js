/**
 * `describeCreativeDirectorStatus` derives the one status line for a Creative Director project:
 * headline, tone, facts and the user's next action.
 *
 * `describeCreativeDirectorStatus(project, { activeAgents, activeTab })` → `{ headline, tone, facts,
 * next }` — the one "where it stands, what's next" status line for a CD project (stage in words,
 * whether it waits on the user, a single `start`/`resume`/`edit-draft`/`goto`/`open-final` next
 * action). Pure; rendered by `components/ui/RecordStatusLine`.
 *
 * "Where does this Creative Director project stand, and what is the user's next
 * move" — the one status line under the project title (#9949), derived from the
 * project record alone so it can be tested without rendering the page.
 *
 * Returns `{ headline, tone, facts, next }`. `tone` is `warn` while the project
 * waits on the user, `error` when it failed, `ok` when done, else `muted`
 * (the director is working). `next` is `{ id, label, reason, tab? }` or null:
 * `start` / `resume` run the project, `edit-draft` opens the video draft,
 * `goto` opens `tab`, `open-final` opens the delivered video. A `goto` into the
 * tab already on screen is dropped — the work is already in front of the user.
 */

import { isHeldScene, resumeBlockedByHeldScenes } from '../../../server/lib/creative/creativeDirectorHeldScenes.js';
import { pluralize } from './textUtils.js';
import { isCloudVideoMode, modeLabel, normalizeRenderPinValue } from './imageGenModes.js';

// Project modelId belongs to the local renderer, even when a hosted backend
// is requested. Neither saved field is a receipt for the job that ran.
export function creativeDirectorVideoConfiguration(project) {
  const pin = project.renderBackend?.video;
  const mode = normalizeRenderPinValue(pin?.mode);
  if (isCloudVideoMode(mode)) {
    const value = modeLabel(mode);
    return { label: 'Requested video backend', value, summary: `${value} (requested)` };
  }
  const value = (mode === 'local' ? normalizeRenderPinValue(pin?.modelId) : null) || project.modelId;
  return { label: 'Local video model', value };
}

const sceneProgress = (project) => {
  const scenes = project.treatment?.scenes || [];
  if (!scenes.length) return null;
  return `${scenes.filter((scene) => scene.status === 'accepted').length} of ${pluralize(scenes.length, 'scene')} accepted`;
};

const videoNext = (project, { cut, activeTab }) => {
  const { status } = project;
  if (status === 'draft') return { id: 'edit-draft', label: 'Edit draft', reason: 'Review the brief and production limits, then start from the Overview' };
  if (status === 'paused' || status === 'failed') return { id: 'edit-draft', label: 'Edit production settings', reason: 'Adjust the saved choices before restarting' };
  if (status === 'complete') return null;
  if (status === 'stitching' && project.videoDraft?.composition && project.videoComposition?.readyBasis
    && !project.videoComposition.accepted && activeTab !== 'composition') {
    return { id: 'goto', tab: 'composition', label: 'Open Composition', reason: 'Generate or review the finishing pass' };
  }
  if (cut?.filename && activeTab !== 'review') return { id: 'goto', tab: 'review', label: 'Review the cut', reason: 'Approve or request changes to the assembled cut' };
  return null;
};

const standardNext = (project) => {
  switch (project.status) {
    case 'draft': return { id: 'start', label: 'Start', reason: 'Start the director on this project' };
    case 'paused':
      if (resumeBlockedByHeldScenes(project)) return { id: 'goto', tab: 'segments', label: 'Open Segments', reason: 'Render again, or skip, each scene that waits for you' };
      return { id: 'resume', label: 'Resume', reason: 'Continue where the director paused' };
    case 'failed': return { id: 'start', label: 'Retry', reason: 'Start the director again from the saved state' };
    case 'complete': return project.finalVideoId ? { id: 'open-final', label: 'Open final video', reason: 'View the delivered video in Media History' } : null;
    default: return null;
  }
};

export function describeCreativeDirectorStatus(project, { activeAgents = 0, activeTab = null } = {}) {
  if (!project) return null;
  const isVideo = project.workspace === 'video';
  const cut = project.videoFinalCut || project.videoRoughCut;
  const hasCut = Boolean(cut?.filename || project.hasVideoCut);
  const cutAwaitingReview = isVideo && hasCut && !['draft', 'failed', 'complete'].includes(project.status);
  const hasComposition = Boolean(project.videoDraft?.composition || project.hasVideoComposition);
  const compositionAccepted = Boolean(project.videoComposition?.accepted || project.videoCompositionAccepted);
  const compositionRunning = Boolean(project.videoComposition?.running || project.videoCompositionRunning);
  const progress = sceneProgress(project);

  let headline;
  let tone = 'muted';
  switch (project.status) {
    case 'draft': headline = 'Draft · waiting for you to start'; tone = 'warn'; break;
    case 'planning': headline = 'Planning · the director is writing the treatment and plan'; break;
    case 'rendering': headline = progress ? `Rendering · ${progress}` : 'Rendering · the director is generating scenes'; break;
    case 'stitching':
      headline = hasComposition && !compositionAccepted
        ? (compositionRunning ? 'Composition · preparing preview' : 'Composition · ready for finishing')
        : 'Stitching · assembling the final video';
      break;
    case 'paused': {
      const held = isVideo ? 0 : (project.treatment?.scenes || []).filter(isHeldScene).length;
      headline = held ? `Paused · ${pluralize(held, 'scene')} ${held === 1 ? 'needs' : 'need'} your decision` : 'Paused · waiting for you to resume';
      tone = 'warn';
      break;
    }
    case 'failed': headline = `Failed${project.failureReason ? ` · ${project.failureReason}` : ''}`; tone = 'error'; break;
    case 'complete': headline = 'Complete · final video ready'; tone = 'ok'; break;
    default: headline = `Status: ${project.status}`;
  }
  if (cutAwaitingReview) {
    headline = 'Cut ready · waiting for your review';
    tone = 'warn';
  }

  const facts = [];
  if (activeAgents > 0) facts.push({ id: 'agents', label: `${activeAgents} ${activeAgents === 1 ? 'agent' : 'agents'} working`, tone: 'muted' });
  if (progress && project.status !== 'rendering') facts.push({ id: 'scenes', label: progress, tone: 'muted' });

  let next = isVideo ? videoNext(project, { cut, activeTab }) : standardNext(project);
  if (next?.id === 'goto' && next.tab === activeTab) next = null;
  return { headline, tone, facts, next };
}
