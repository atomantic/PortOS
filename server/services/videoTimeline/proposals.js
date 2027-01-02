/**
 * AI edit proposals for a Video Timeline: asks the chosen model once, stages its answer for review, and applies an accepted one.
 *
 * A proposal is bound to one exact cut: the project's `updatedAt` and a hash of its lanes. Asking, reading and
 * dismissing never write the project. Accepting checks the proposal again and saves through the project store's own
 * compare-and-swap, so a cut that changed in between refuses it. A stale proposal is never rebased.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { sha256Text } from '../../lib/fileCore.js';
import { canonicalStringify } from '../../lib/objects.js';
import { PATHS } from '../../lib/fileUtils.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { applyTimelineOperations, settleProposedLanes, timelineLanesHash } from '../../lib/video/timelineProposal.js';
import { describeTimelineProposal } from '../../lib/video/timelineProposalDiff.js';
import { buildTimelineProposalPrompt, readTimelineProposalAnswer, TIMELINE_PROPOSAL_PROMPT_MAX } from '../../lib/video/timelineProposalPrompt.js';
import { runCancellablePrompt } from '../cancellablePrompt.js';
import { modelLifecycleEvents } from '../modelLifecycleEvents.js';
import { loadHistory } from '../videoGen/history.js';
import { getProject, updateProject } from './local.js';
import { changeTimelineProposals, readTimelineProposals } from './proposalStore.js';
import { validateSegments } from './segments.js';

const deps = {
  resolve: async (args) => (await import('../promptRunner.js')).resolveProviderAndModel(args),
  run: async (args) => (await import('../promptRunner.js')).runPromptThroughProvider(args),
  stillRecords: async (filenames) => (await (await import('../mediaAssetIndex/gallery.js'))
    .listGalleryPage({ limit: 200, mediaKeys: filenames.map((name) => `image:${name}`) })).items,
};
export const __setTimelineProposalDepsForTests = (overrides) => Object.assign(deps, overrides);

const STALE = 'The cut changed after these edits were suggested. Ask again to get edits for the cut as it is now.';
const staleError = (project) => new ServerError(STALE, { status: 409, code: 'PROPOSAL_STALE', context: { current: project?.updatedAt ?? null } });
const unusable = (problem) => new ServerError(`The model's edits cannot be used, and nothing was changed. ${problem}`, { status: 502, code: 'INVALID_PROPOSAL' });

const announce = (id) => modelLifecycleEvents.emit('video-timeline-proposals:changed', { id });
const candidateHashOf = (lanes) => sha256Text(canonicalStringify(lanes));

async function loadTimeline(projectId) {
  const project = await getProject(projectId);
  if (!project) throw new ServerError('Project not found', { status: 404, code: 'NOT_FOUND' });
  const history = new Map((await loadHistory()).map((entry) => [entry.id, entry]));
  return { project, metaFor: (clipId) => history.get(clipId) ?? null };
}

/**
 * The cut that `operations` make, as `{ items, removed, lanes: { segments, overlays, audio } }`, or the reason there is none. The
 * lanes are the ones a save of `segments` stores, attached overlays and sounds at their new times included.
 */
function candidateCut({ project, metaFor }, operations) {
  const { items, removed, refusal } = applyTimelineOperations(project.segments, operations, metaFor, project.fps);
  if (refusal) return { refusal };
  const segments = validateSegments(items.map(({ segment }) => segment));
  const settled = settleProposedLanes(project, segments, metaFor);
  return settled.refusal ? settled : { items, removed, lanes: { segments, ...settled } };
}

/** A staged proposal's candidate lanes, or null once its cut or one of its sources is no longer what was reviewed. */
function currentCandidate(proposal, timeline) {
  const { project } = timeline;
  if (project.updatedAt !== proposal.base.updatedAt || timelineLanesHash(project) !== proposal.base.lanesHash) return null;
  const { lanes } = candidateCut(timeline, proposal.operations);
  return lanes && candidateHashOf(lanes) === proposal.candidateHash ? lanes : null;
}

/** What a client reviews. The proposed `segments`, `overlays` and `audio` are there only while the proposal can be accepted. */
function reviewView({ candidateHash, ...proposal }, timeline) {
  if (proposal.status !== 'draft') return proposal;
  const lanes = currentCandidate({ ...proposal, candidateHash }, timeline);
  return { ...proposal, stale: !lanes, ...lanes };
}

const clipName = (meta) => meta?.prompt?.trim() || meta?.title?.trim() || '';

async function timelineRequest(projectId, { direction, selectedIndex, expectedUpdatedAt }) {
  const timeline = await loadTimeline(projectId);
  const { project, metaFor } = timeline;
  if (project.updatedAt !== expectedUpdatedAt) {
    throw new ServerError('The cut changed since you opened it. Reload it and ask again.', { status: 409, code: 'CONFLICT', context: { current: project.updatedAt } });
  }
  if (!project.segments.length) throw new ServerError('Add a clip to the timeline before asking for edits.', { status: 400, code: 'EMPTY_PROJECT' });
  const stillFiles = [...new Set(project.segments.filter(({ type, assetKind }) => type === 'still' && assetKind === 'images').map(({ assetFile }) => assetFile))];
  const stills = new Map((stillFiles.length ? await deps.stillRecords(stillFiles) : []).map((image) => [image.filename, image]));
  const request = buildTimelineProposalPrompt(project, {
    direction, selectedIndex, metaFor,
    nameFor: (segment) => clipName(segment.type === 'still' ? stills.get(segment.assetFile) : metaFor(segment.clipId)),
  });
  if (request.sentPrompt.length > TIMELINE_PROPOSAL_PROMPT_MAX) {
    throw new ServerError(
      `This cut is too large to send in one request: ${request.sentPrompt.length} characters, and the limit is ${TIMELINE_PROPOSAL_PROMPT_MAX}. Nothing was sent.`,
      { status: 400, code: 'PROMPT_TOO_LONG' },
    );
  }
  return { ...timeline, ...request };
}

/** The exact text a request would send now, with its labelled additions. Calls no model and saves nothing. */
export async function previewTimelineProposal(projectId, input) {
  const { sentPrompt, promptAdditions } = await timelineRequest(projectId, input);
  return { sentPrompt, promptAdditions, limit: TIMELINE_PROPOSAL_PROMPT_MAX };
}

export async function listTimelineProposals(projectId) {
  const timeline = await loadTimeline(projectId);
  return { proposals: (await readTimelineProposals(projectId)).map((proposal) => reviewView(proposal, timeline)) };
}

// One request at a time per project, so a second click cannot pay for the same edits twice.
const running = new Set();

/** One call to the provider the user chose. It never retries, repairs or falls back, and an unusable answer stages nothing. */
export async function proposeTimelineEdits(projectId, input, { signal } = {}) {
  if (running.has(projectId)) throw new ServerError('Edits for this cut are already being suggested.', { status: 409, code: 'PROPOSAL_RUNNING' });
  running.add(projectId);
  try {
    const { sentPrompt, promptAdditions, ...timeline } = await timelineRequest(projectId, input);
    const { provider, selectedModel } = await deps.resolve({ providerId: input.providerId, model: input.model || undefined });
    // Clip names are other people's text, so no caller may hand them to a model that holds tools.
    if (!isToolFreeOneShotProvider(provider)) {
      throw new ServerError(`${provider?.name || input.providerId} cannot run without tools, so it cannot suggest edits. Choose an API provider or a command-line provider that can.`, { status: 422, code: 'PROVIDER_NOT_TOOL_FREE' });
    }
    const answer = await runCancellablePrompt(deps.run, {
      provider, model: selectedModel || undefined, effort: input.effort || undefined, prompt: sentPrompt,
      source: 'video-timeline-edits', cwd: PATHS.data, toolFree: true, allowFallback: false, reportFailure: false,
    }, signal).catch((err) => {
      // A run stopped because the page went away is that cancel, not a provider failure.
      signal?.throwIfAborted();
      throw err;
    });
    const { reason, operations, problem } = readTimelineProposalAnswer(answer.text);
    if (problem) throw unusable(problem);
    const { items, removed, lanes, refusal } = candidateCut(timeline, operations);
    if (refusal) throw unusable(refusal.message);

    const { project, metaFor } = timeline;
    const proposal = {
      id: randomUUID(),
      projectId,
      status: 'draft',
      createdAt: new Date().toISOString(),
      base: { updatedAt: project.updatedAt, lanesHash: timelineLanesHash(project) },
      candidateHash: candidateHashOf(lanes),
      direction: input.direction,
      reason,
      operations,
      ...describeTimelineProposal(project, items, metaFor, lanes, removed),
      providerId: provider.id,
      model: answer.model || selectedModel || null,
      runId: answer.runId || null,
      sentPrompt,
      promptAdditions,
    };
    const view = await changeTimelineProposals(projectId, async (proposals) => {
      // The cut can change, or go, while the model answers.
      const now = await loadTimeline(projectId);
      return { proposals: [proposal, ...proposals], result: reviewView(proposal, now) };
    });
    announce(projectId);
    console.log(`✂️ Timeline edits suggested: ${projectId.slice(0, 8)} (${operations.length} edits)`);
    return view;
  } finally {
    running.delete(projectId);
  }
}

const findProposal = (proposals, id) => {
  const proposal = proposals.find((entry) => entry.id === id);
  if (!proposal) throw new ServerError('These suggested edits no longer exist.', { status: 404, code: 'NOT_FOUND' });
  return proposal;
};

/**
 * Apply a reviewed proposal once. `expectedUpdatedAt` is the revision the caller shows; it must be the proposal's own
 * base and still be the project's. Returns the saved project.
 */
export async function acceptTimelineProposal(projectId, proposalId, expectedUpdatedAt) {
  let saved = null;
  await changeTimelineProposals(projectId, async (proposals) => {
    const proposal = findProposal(proposals, proposalId);
    if (proposal.status !== 'draft') throw new ServerError('These edits were already applied.', { status: 409, code: 'PROPOSAL_ALREADY_APPLIED' });
    const timeline = await loadTimeline(projectId);
    const lanes = expectedUpdatedAt === proposal.base.updatedAt ? currentCandidate(proposal, timeline) : null;
    if (!lanes) throw staleError(timeline.project);
    // The save moves attached overlays and sounds itself, by the rules that made the reviewed lanes.
    saved = await updateProject(projectId, { segments: lanes.segments }, proposal.base.updatedAt).catch((err) => {
      throw err.code === 'CONFLICT' ? staleError({ updatedAt: err.context?.current }) : err;
    });
    return { proposals: proposals.map((entry) => (entry === proposal ? { ...proposal, status: 'accepted', acceptedAt: saved.updatedAt } : entry)) };
  }).catch((err) => {
    if (!saved) throw err;
    // The cut is saved. Its new revision already keeps this proposal from being applied again.
    console.error(`❌ Could not mark suggested edits as applied: ${err.message}`);
  });
  announce(projectId);
  console.log(`✂️ Timeline edits applied: ${projectId.slice(0, 8)}`);
  return { project: saved };
}

export async function dismissTimelineProposal(projectId, proposalId) {
  await changeTimelineProposals(projectId, async (proposals) => {
    const proposal = findProposal(proposals, proposalId);
    return { proposals: proposals.filter((entry) => entry !== proposal) };
  });
  announce(projectId);
  return { ok: true };
}
