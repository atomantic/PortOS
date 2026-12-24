/**
 * Client-side FableLoom story-first readiness checks.
 *
 * Ordered FableLoom readiness plus the twelve-stage producer workflow spanning foundation, challenges,
 * outlines, editorial, continuity, media, and final hosting.
 *
 * Media controls apply the server's ordered beat-arc and episode-order rules
 * so a human sees the same sequence everywhere: outline every episode,
 * validate the arc, author configured handoffs, then render storyboard stills.
 * The server remains authoritative for expansion and batch preflight.
 */

import { isNonBlankStr } from './textUtils';
import { asArray } from '../../../server/lib/arrayUtils.js';
import { resolveSceneClips } from '../../../server/lib/fableLoom/fableLoomClips.js';
import { computeGraphLayers } from '../../../server/lib/fableLoom/fableLoomGraph.js';
import {
  fableLoomPlotPointKind, isStoryOutlineTeleplaySyncIssue, listMissingFableLoomHandoffs,
} from '../../../server/lib/fableLoom/fableLoomOutline.js';
import { inspectEpisodeProductionOrder } from '../../../server/lib/fableLoom/fableLoomProduction.js';

const reachableNodes = (episode) => {
  const byId = new Map(asArray(episode?.nodes).map((node) => [node.id, node]));
  return computeGraphLayers(episode).layers.flat().map((id) => byId.get(id));
};

// Play and export need only the main clip: without a hold loop it repeats, and without an exit clip the story cuts.
const nodeHasMotionDelivery = (node) => Boolean(resolveSceneClips(node).entry);

export function fableLoomEpisodeOrderReadiness(loom, episode) {
  const { ready, reason } = inspectEpisodeProductionOrder(loom, episode);
  return { ready, reason: ready ? '' : reason };
}

export function fableLoomStoryReadiness(loom) {
  const episodes = asArray(loom?.episodes);
  if (!episodes.length) {
    return { ready: false, reason: 'Add episodes and validate their ordered beat outlines before generating media.' };
  }

  const missingOutlines = episodes
    .map((episode, index) => ({ episode, number: episode?.number || index + 1 }))
    .filter(({ episode }) => episode?.storyOutline?.validation?.status !== 'valid');
  if (missingOutlines.length) {
    const labels = missingOutlines.slice(0, 3).map(({ number }) => `Episode ${number}`).join(', ');
    const suffix = missingOutlines.length > 3 ? '…' : '';
    const problem = missingOutlines.flatMap(({ episode }) => asArray(episode?.storyOutline?.validation?.issues))
      .find((issue) => issue.severity === 'error' && !isStoryOutlineTeleplaySyncIssue(issue));
    return {
      ready: false,
      reason: `Validate the complete ordered beat arc before generating media (${labels}${suffix} still needs outline review).${problem ? ` ${problem.message}` : ''}`,
    };
  }

  const [handoff] = listMissingFableLoomHandoffs(loom);
  if (handoff?.kind === 'voicemail') {
    const { fromEpisode, toEpisode, index } = handoff;
    return {
      ready: false,
      reason: `Author the overnight voicemail from Episode ${fromEpisode.number || index + 1} to Episode ${toEpisode.number || index + 2} before generating media.`,
    };
  }
  if (handoff) return { ready: false, reason: 'Author the finale next-season teaser before generating media.' };

  return { ready: true, reason: '' };
}

export function fableLoomMediaReadiness(loom, episode) {
  if (!episode?.nodes?.length) return { ready: true, reason: '' };
  const story = fableLoomStoryReadiness(loom);
  if (!story.ready) return story;
  return fableLoomEpisodeOrderReadiness(loom, episode);
}

/**
 * One producer-facing sequence shared by manual and AI-assisted work. The
 * first incomplete stage is the current action; later incomplete stages stay
 * visibly blocked while already-finished downstream work remains acknowledged.
 */
export function fableLoomProductionWorkflow(loom, episode, {
  structural = null,
  structuralByEpisode = null,
  editorialRun = null,
  continuityReview = null,
  continuityByEpisode = null,
} = {}) {
  const episodes = asArray(loom?.episodes);
  const plotPoints = asArray(loom?.seriesPlan?.plotPoints);
  const challenges = plotPoints.filter((item) => fableLoomPlotPointKind(item) === 'challenge');
  const reachable = episodes.flatMap(reachableNodes);
  const outlinesReady = episodes.length > 0
    && episodes.every((item) => item?.storyOutline?.validation?.status === 'valid');
  const teleplaysReady = episodes.length > 0 && episodes.every((item) => asArray(item?.nodes).length > 0);
  const structuralResults = episodes.map((item) => (
    structuralByEpisode?.[item.id] || (item.id === episode?.id ? structural : null)
  ));
  const structureReviewedCount = structuralResults.filter(Boolean).length;
  const structurePassedCount = structuralResults.filter((result) => result?.stats?.errorCount === 0).length;
  const structureReady = teleplaysReady && episodes.length > 0
    && structurePassedCount === episodes.length;
  const planReady = challenges.length > 0 && plotPoints.every((item) => (
    isNonBlankStr(item?.title) && isNonBlankStr(item?.description) && isNonBlankStr(item?.episodeId)
  ));
  const imagesReady = reachable.length > 0 && reachable.every((node) => isNonBlankStr(node?.image));
  const motionReady = reachable.length > 0 && reachable.every(nodeHasMotionDelivery)
    && structuralResults.every((result) => result?.productionReadiness?.ready !== false);
  const handoffsReady = listMissingFableLoomHandoffs(loom).length === 0;
  const continuityResults = episodes.map((item) => (
    continuityByEpisode?.[item.id] || (item.id === episode?.id ? continuityReview : null)
  ));
  const continuityReviewedCount = continuityResults.filter(Boolean).length;
  const continuityPassedCount = continuityResults.filter((result) => result?.passed === true).length;
  const continuityReady = episodes.length > 0 && continuityPassedCount === episodes.length;
  // The saved approval alone decides. A finished autopilot may have reviewed only the plan, or an older text.
  const editorialIsCurrent = isNonBlankStr(loom?.productionStatus?.editorialApprovedAt);
  const deliveryApproved = isNonBlankStr(loom?.productionStatus?.deliveryApprovedAt);

  const stages = [
    {
      id: 'foundation', label: 'Story foundation', action: 'settings',
      complete: isNonBlankStr(loom?.name) && (isNonBlankStr(loom?.premise) || isNonBlankStr(loom?.logline)),
      detail: 'Lock the format, premise, protagonist, and audience participation mode.',
    },
    {
      id: 'series-arc', label: 'Series arc', action: 'series-arc',
      complete: isNonBlankStr(loom?.seriesPlan?.storyArc),
      detail: 'Define the beginning-to-end dramatic movement before expanding episodes.',
    },
    {
      id: 'challenges', label: 'Plot points & playable challenges', action: 'challenges',
      complete: planReady,
      detail: challenges.length
        ? `${challenges.length} playable challenge${challenges.length === 1 ? '' : 's'} mapped to episodes; every plot point needs an assignment.`
        : 'Add at least one playable challenge, then map every tentpole and challenge to an episode; each challenge needs setup, a choice loop, success, failure, and recovery.',
    },
    {
      id: 'outlines', label: 'Episode beat outlines', action: 'episode-setup',
      complete: outlinesReady,
      detail: `${episodes.filter((item) => item?.storyOutline?.validation?.status === 'valid').length}/${episodes.length} episode outlines validated.`,
    },
    {
      id: 'teleplays', label: 'Expand teleplay scenes', action: 'episode-setup',
      complete: teleplaysReady,
      detail: `${episodes.filter((item) => asArray(item?.nodes).length > 0).length}/${episodes.length} episodes expanded into scene graphs.`,
    },
    {
      id: 'structure', label: 'Structure & path checks', action: 'story-review',
      complete: structureReady,
      detail: structureReviewedCount
        ? `${structurePassedCount}/${episodes.length} episode graphs pass every path and reachable-ending check.`
        : 'Validate every episode graph, choice, and reachable ending.',
    },
    {
      id: 'editorial', label: 'Editorial review', action: 'editorial',
      complete: editorialIsCurrent,
      detail: editorialRun?.status
        ? `Latest autopilot: ${editorialRun.status}${editorialRun.stepIndex ? ` · step ${editorialRun.stepIndex}/${editorialRun.stepCount}` : ''}.`
        : 'Review manually or let autopilot repair the series and exercise every path until the gates pass.',
    },
    {
      id: 'continuity', label: 'Continuity & canon', action: 'continuity',
      complete: continuityReady,
      detail: continuityReviewedCount
        ? `${continuityPassedCount}/${episodes.length} episodes pass character, wardrobe, voice, playback, and convergence continuity.`
        : 'Check every episode for character, wardrobe, voice, pronunciation, playback, and convergence continuity.',
    },
    {
      id: 'handoffs', label: 'Viewer handoffs', action: 'handoffs',
      complete: handoffsReady,
      detail: handoffsReady
        ? 'Every enabled between-episode voicemail and finale teaser is authored.'
        : 'Author each enabled overnight voicemail and the finale teaser.',
    },
    {
      id: 'storyboards', label: 'Storyboard images', action: 'render',
      complete: imagesReady,
      detail: `${reachable.filter((node) => isNonBlankStr(node?.image)).length}/${reachable.length} reachable scenes have storyboard images.`,
    },
    {
      id: 'motion', label: 'Motion & live voice assets', action: 'render',
      complete: motionReady,
      detail: `${reachable.filter(nodeHasMotionDelivery).length}/${reachable.length} reachable scenes have a main clip. Hold and exit clips are optional.`,
    },
    {
      id: 'delivery', label: 'Final playthrough & host', action: 'play',
      complete: deliveryApproved,
      detail: deliveryApproved
        ? 'The end-to-end audience experience is approved for the hosted demo.'
        : 'Run the audience experience end to end, then approve the final route for the hosted demo.',
    },
  ];
  const currentIndex = stages.findIndex((stage) => !stage.complete);
  return {
    currentIndex,
    currentStep: currentIndex < 0 ? stages.length : currentIndex + 1,
    totalSteps: stages.length,
    completedCount: currentIndex < 0 ? stages.length : currentIndex,
    stages: stages.map((stage, index) => ({
      ...stage,
      number: index + 1,
      status: stage.complete ? 'complete' : index === currentIndex ? 'current' : 'blocked',
    })),
  };
}
