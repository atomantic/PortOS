/** Resolve FableLoom play turns and convert episode scenes between prose and teleplay. */

import { ServerError } from '../../lib/errorHandler.js';
import { resolveStageRoute, runStagedLLM } from '../stageRunner.js';
import { resolveLlmRoutePin } from '../../lib/llmRoutePin.js';
import { resolveFableLoomProtagonistPresence } from '../../lib/fableLoom/fableLoomPlayback.js';
import { asFableLoomAudienceConnection, audienceCanParticipate } from '../../lib/fableLoom/fableLoomParticipation.js';
import { findEpisode, findNode, getLoom, mutateLoom } from './records.js';
import {
  asLoomFormat,
  loomFormatLabel,
  narrationFormatContract,
  sceneFormatContract,
  sceneNeedsReformat,
} from '../../lib/fableLoom/fableLoomFormats.js';
import { isStr, trimTo } from '../../lib/textUtils.js';
import { aiShapeError, requireLoom, llmOptions, createLoomAiStatus, runLoomAi } from './weaveShared.js';
import { buildCanonDigest, storyContext } from './weaveContext.js';

const TRANSCRIPT_TURNS_MAX = 12;

/**
 * Routing for a play turn: an explicit per-call pick beats the loom's saved
 * play settings, which beat the stage pin. The loom's settings use the HARD
 * overrides deliberately — the author chose this narrator for this story, so
 * it outranks a global stage pin the same way a per-call pick does.
 *
 * The never-cross-providers rule (a pinned model/effort is inherited only
 * while the effective provider still matches) comes from the shared resolver
 * in `server/lib/llmRoutePin.js`.
 */
const playRouting = (loom, perCall) => resolveLlmRoutePin(loom.playSettings, perCall);

/** Resolve narrator eligibility without a provider call, using play's exact pins. */
export const resolvePlayRoute = (loom, { callerPolicy } = {}) => resolveStageRoute(
  'fableloom-play-turn', { ...llmOptions(playRouting(loom), 'fableloom-play'), callerPolicy },
);

/** Reader-facing scene shape — trigger phrases stay server-side. */
export const publicNode = (node, loom = null) => ({
  id: node.id,
  title: node.title,
  prose: node.prose,
  ...(node.shot ? { shot: node.shot } : {}),
  image: node.image,
  videoHistoryId: node.videoHistoryId,
  playbackAssets: node.playbackAssets || null,
  interactionWindow: node.interactionWindow || null,
  protagonistPresence: resolveFableLoomProtagonistPresence(node, loom),
  playbackMode: node.playbackMode,
  audienceConnection: asFableLoomAudienceConnection(node.audienceConnection),
  isEnding: node.isEnding,
  endingLabel: node.endingLabel,
  choices: (node.transitions || []).map((t) => ({ id: t.id, intent: t.intent })),
});

const transcriptDigest = (transcript) =>
  (Array.isArray(transcript) ? transcript : [])
    .filter((t) => t && typeof t === 'object' && isStr(t.text))
    .slice(-TRANSCRIPT_TURNS_MAX)
    .map((t) => `${t.role === 'reader' ? 'Reader' : 'Narrator'}: ${trimTo(t.text, 500)}`)
    .join('\n');

/**
 * Advance one play turn.
 *
 * Two lanes, and the cheap one is the default: when the reader TAPPED a path
 * (`transitionId`), there is no intent to map, so the move resolves straight
 * off the graph — no provider call, no latency, no spend. Free text goes
 * through the play stage, which either matches a path or answers in-world.
 *
 * `signal` lets a caller whose turn can be torn down mid-flight (the hosted QR
 * session, #5786) stop the turn from SPENDING on a reader nobody is listening
 * to any more. The stage runner has no mid-call cancellation, so this is a
 * boundary guard, not a mid-flight abort: the record load above is a real await,
 * and an abort landing inside it means the provider call is never made.
 */
export async function playTurn(loomId, episodeId, {
  nodeId, message, transitionId, transcript = [], providerId, model, effort, signal, callerPolicy,
} = {}) {
  const loom = await requireLoom(loomId);
  const episode = findEpisode(loom, episodeId);
  const node = findNode(episode, nodeId);
  if (node.isEnding || !(node.transitions || []).length) {
    return { action: 'stay', narration: '', node: publicNode(node, loom), ended: true, resolvedBy: 'graph' };
  }

  if (transitionId) {
    const interactive = audienceCanParticipate(loom, node);
    const taken = interactive
      ? node.transitions.find((t) => t.id === transitionId)
      : node.transitions[0];
    if (!taken) {
      throw new ServerError('That path is not on this scene', { status: 400, code: 'INVALID_TRANSITION' });
    }
    return moveResult(episode, node, taken, {
      narration: '',
      resolvedBy: interactive ? 'choice' : 'graph',
      loom,
    });
  }

  if (!audienceCanParticipate(loom, node)) {
    throw new ServerError('The audience communication channel is not connected in this scene', {
      status: 409,
      code: 'AUDIENCE_DISCONNECTED',
    });
  }

  const choicesDigest = node.transitions.map((t) => [
    `- id: ${t.id}`,
    `  intent: ${t.intent}`,
    t.triggers.length ? `  example phrasings: ${t.triggers.join('; ')}` : null,
    t.description ? `  leads to: ${t.description}` : null,
  ].filter(Boolean).join('\n')).join('\n');

  if (signal?.aborted) {
    throw new ServerError('Play turn was cancelled before the provider call', {
      status: 499,
      code: 'TURN_ABORTED',
    });
  }

  const { content, runId } = await runStagedLLM('fableloom-play-turn', {
    storyContext: storyContext(loom, episode),
    sceneProse: node.prose || node.title || '',
    choicesDigest,
    transcriptDigest: transcriptDigest(transcript) || '(start of the read-through)',
    readerMessage: isStr(message) && message.length <= 1000 ? message : trimTo(message, 1000),
    narrationFormatContract: narrationFormatContract(loom.format),
  }, { ...llmOptions(playRouting(loom, { providerId, model, effort }), 'fableloom-play'), callerPolicy });

  const narration = trimTo(content?.narration, 4000);
  const chosen = content?.action === 'move'
    ? node.transitions.find((t) => t.id === content?.transitionId)
    : null;
  // No usable choice — including a dangling edge whose target was deleted —
  // stays in place rather than crashing the read.
  if (!chosen) {
    return { action: 'stay', narration, node: publicNode(node, loom), ended: false, resolvedBy: 'llm', runId };
  }
  return moveResult(episode, node, chosen, { narration, resolvedBy: 'llm', runId, loom });
}

/**
 * Resolve a chosen transition to its target scene. A dangling edge (target
 * deleted since the graph was woven) keeps the reader where they are rather
 * than ending the read-through on a crash.
 */
function moveResult(episode, node, transition, { narration = '', resolvedBy, runId, loom = null } = {}) {
  const next = episode.nodes.find((n) => n.id === transition.targetNodeId);
  const common = { narration, resolvedBy, ...(runId ? { runId } : {}) };
  return next
    ? { action: 'move', transitionId: transition.id, node: publicNode(next, loom), ended: next.isEnding === true, ...common }
    : { action: 'stay', node: publicNode(node, loom), ended: false, ...common };
}

// --- Reformat: rewrite existing scenes into another format ------------------

// Scenes per LLM call. Small enough that one refusal or truncation costs a
// handful of scenes rather than the episode, large enough that a 13-scene
// episode is three calls, not thirteen.
const REFORMAT_CHUNK = 5;
// Hard ceiling on provider calls per request: 20 scenes. Enough that an
// ordinary episode is one round trip, few enough that a 200-scene episode (the
// record's own cap) can't hold a connection open for the 40 sequential calls it
// would otherwise take. A run that stops here says so with `capped`, and the
// caller simply asks again: each scene is stamped with the format it was written
// in as it lands, so the next pass picks up exactly where this one stopped
// instead of re-sending converted scenes and stalling in the same place forever.
const REFORMAT_CHUNKS_MAX = 4;

/** Scenes across the WHOLE loom still waiting to be rewritten into `target`. */
const unconvertedSceneCount = (loom, target) => loom.episodes.reduce(
  (total, ep) => total + ep.nodes.filter((n) => sceneNeedsReformat(n, target)).length, 0,
);

/**
 * Rewrite one episode's scenes into `format` (prose ⇄ teleplay), and pin the
 * loom to that format once — and only once — every episode is converted.
 *
 * Episode-scoped on purpose: rewriting a whole loom in one request meant tens
 * of sequential provider calls behind a single held connection, long enough for
 * a proxy or fetch timeout to kill the response while the server kept writing
 * (#4794). The client walks the episodes and shows which one is in flight; each
 * request is bounded by one episode's scenes.
 *
 * Each chunk is persisted as it lands: a provider failure halfway through
 * leaves the already-rewritten scenes rewritten, and re-running finishes the
 * job rather than starting over. The format pin is written LAST and only once
 * EVERY scene in the loom is converted — a loom still holding unconverted
 * scenes must not claim a format its story isn't in, or every later
 * weave/branch/play generates against a contract that story doesn't follow.
 * Keeping that check on the server rather than in the client's loop means a
 * browser closed mid-walk can't leave the loom pinned to a format half its
 * scenes are not in.
 */
export async function reformatEpisodeScenes(loomId, episodeId, { format, providerId, model, effort, operationId } = {}) {
  const target = asLoomFormat(format);
  const loom = await requireLoom(loomId);
  const episode = findEpisode(loom, episodeId);
  const canonDigest = await buildCanonDigest(loom);
  const runIds = [];
  const nodes = episode.nodes.filter((n) => sceneNeedsReformat(n, target));
  const status = createLoomAiStatus(
    { operationId, providerId, model, effort },
    { action: 'reformat-scenes', label: 'Reformatting scenes' },
  );
  let rewritten = 0;
  let returned = 0;
  let chunks = 0;

  for (let i = 0; i < nodes.length && chunks < REFORMAT_CHUNKS_MAX; i += REFORMAT_CHUNK) {
    const batch = nodes.slice(i, i + REFORMAT_CHUNK);
    chunks += 1;
    const { content, runId } = await runLoomAi('fableloom-reformat-scenes', {
      // The TARGET format, not the loom's current one: the pin is written
      // last, so passing `loom` would assert the source format as fact in
      // the same prompt that asks for the target — and would render
      // differently on a resumed run than on the first one.
      storyContext: storyContext({ ...loom, format: target }, episode),
      canonDigest: canonDigest || '(none)',
      formatLabel: loomFormatLabel(target),
      sceneFormatContract: sceneFormatContract(target),
      scenesJson: JSON.stringify(batch.map((n) => ({ id: n.id, title: n.title, prose: n.prose })), null, 2),
    }, { providerId, model, effort, operationId }, {
      action: 'reformat-scenes', label: 'Reformatting scenes', source: 'fableloom-reformat', status, complete: false,
    });
    if (runId) runIds.push(runId);

    // Only ids from THIS batch count. A model that invents an id, echoes a
    // typo, or names a scene from another episode writes nothing — counting
    // those would report scenes as rewritten that still hold their old prose
    // and would satisfy the no-response guard below on a total miss.
    const batchIds = new Set(batch.map((n) => n.id));
    const byId = new Map((Array.isArray(content?.scenes) ? content.scenes : [])
      .filter((sc) => sc && typeof sc === 'object' && isStr(sc.id) && batchIds.has(sc.id)
        && isStr(sc.prose) && sc.prose.trim())
      .map((sc) => [sc.id, sc]));
    if (!byId.size) continue;
    returned += byId.size;
    const readById = new Map(batch.map((n) => [n.id, n]));
    await mutateLoom(loomId, (current) => {
      const ep = findEpisode(current, episode.id);
      for (const sceneNode of ep.nodes) {
        const rewrite = byId.get(sceneNode.id);
        if (!rewrite) continue;
        // Saved while the model was working: the rewrite is of the older text,
        // so the scene stays unconverted and is offered again.
        const read = readById.get(sceneNode.id);
        if (sceneNode.prose !== read.prose || sceneNode.title !== read.title) continue;
        rewritten += 1;
        sceneNode.prose = rewrite.prose;
        sceneNode.format = target;
        if (isStr(rewrite.title) && rewrite.title.trim()) sceneNode.title = rewrite.title;
      }
      ep.updatedAt = new Date().toISOString();
      return current;
    });
  }

  status?.complete('AI response ready', { runId: runIds.at(-1), shellReady: false });

  // An episode with nothing to rewrite is a no-op, not a failure — the client
  // walks every episode, and the pin below is still the point. Only an episode
  // that HAD scenes and got none back is a bad response.
  if (nodes.length && !returned) throw aiShapeError('The model returned no rewritten scenes');

  // Counted off the RECORD rather than accumulated in the loop, because scenes
  // go unconverted for two unrelated reasons: the per-request ceiling stopped
  // early, or the model simply didn't return them (it can drop 2 of a 5-scene
  // batch). Tracking only the first would report a partial rewrite as complete
  // and pin the loom to a format some of its scenes are not in.
  const after = await getLoom(loomId);
  const episodeRemaining = findEpisode(after, episodeId).nodes.filter((n) => sceneNeedsReformat(n, target)).length;
  const remaining = unconvertedSceneCount(after, target);
  // `capped` separates the two reasons an episode can come back unfinished: this
  // run hit its ceiling with scenes it never SENT (ask again and it continues
  // from there), or scenes it sent were left as they were (dropped by the
  // model, or saved meanwhile). Only the first earns an automatic follow-up
  // request, which re-sends whatever is still unconverted.
  const capped = nodes.length > chunks * REFORMAT_CHUNK;
  // Only a fully-converted loom gets the pin.
  const updated = remaining
    ? after
    : await mutateLoom(loomId, (current) => ({ ...current, format: target }));
  return { loom: updated, format: target, rewritten, episodeRemaining, remaining, capped, runIds };
}
