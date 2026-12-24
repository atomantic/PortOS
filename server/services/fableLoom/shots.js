/** Draft/review timed shots; only apply a complete valid plan to the episode. */
import { createHash, randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { shotGroupsSchema } from '../../lib/fableLoom/fableLoomValidation.js';
import { analyzeEpisodeShots, estimatedShotSeconds } from '../../lib/fableLoom/fableLoomShots.js';
import { analyzeEpisodeGraph } from '../../lib/fableLoom/fableLoomGraph.js';
import { sceneTakesChoice } from '../../lib/fableLoom/fableLoomClips.js';
import { inheritsProtagonistPresence, resolveFableLoomProtagonistPresence } from '../../lib/fableLoom/fableLoomPlayback.js';
import { analyzeEpisodeOutline, outlineFromScenes } from '../../lib/fableLoom/fableLoomOutline.js';
import { findLoomUniverse } from './linkedRecords.js';
import { runStagedLLM, resolveStageRoute } from '../stageRunner.js';
import { getLoom, findEpisode, mutateLoom } from './records.js';
import { editorialEpisodeContent } from './sanitize.js';
import { createLoomAiStatus } from './weaveShared.js';

// Authored content only: a render that lands or a scene moved on the canvas does not make a plan stale.
const fingerprint = (loom, episode) => createHash('sha256').update(JSON.stringify({ episode: editorialEpisodeContent(episode), seriesPlan: loom.seriesPlan, protagonist: loom.protagonistCharacterId })).digest('hex');
const requireSource = async (id, episodeId) => {
  const loom = await getLoom(id);
  if (!loom) throw new ServerError('Story not found', { status: 404 });
  const episode = findEpisode(loom, episodeId);
  if (!episode.nodes.length) throw new ServerError('Write the dramatic scenes before splitting them into shots.', { status: 409 });
  return { loom, episode };
};
// An ending's mode has no meaning, so the planner is told it cuts: it must not get a silent loop.
const plannerPlayback = ({ isEnding, playbackMode }) => ({ isEnding, playbackMode: isEnding ? 'cut' : playbackMode });
const script = (shot) => [shot.action, ...shot.dialogue.map((line) => `${line.speaker.toUpperCase()}\n${line.text.replace(/\s+/g, ' ').trim()}`)].join('\n\n');

function compile(loom, episode, groups) {
  const parsed = shotGroupsSchema.parse(groups).map((group) => ({ ...group, shots: group.shots.map((shot) => ({
    ...shot, durationSeconds: Math.max(shot.durationSeconds, Math.min(10, Math.ceil(estimatedShotSeconds(script(shot))))),
  })) }));
  const byId = new Map(parsed.map((group) => [group.sceneId, group]));
  if (byId.size !== parsed.length || byId.size !== episode.nodes.length || episode.nodes.some((node) => !byId.has(node.id))) {
    throw new ServerError('Every existing scene must have exactly one shot group.', { status: 422 });
  }
  const ids = new Map(episode.nodes.map((node) => [node.id, byId.get(node.id).shots.map((_, i) => i === 0 ? node.id : `node-${randomUUID()}`)]));
  const nodes = episode.nodes.flatMap((scene) => byId.get(scene.id).shots.map((shot, index, all) => {
    const last = index === all.length - 1;
    const decision = sceneTakesChoice(scene);
    const appearances = scene.visualCanon?.characterAppearances || [];
    if (shot.visibleCharacterIds?.some((id) => !appearances.some((appearance) => appearance.characterId === id))) throw new ServerError('A shot names a character outside its source scene cast.', { status: 422 });
    return {
      ...scene, id: ids.get(scene.id)[index], title: shot.title, prose: script(shot),
      shot: { dramaticSceneId: scene.shot?.dramaticSceneId || scene.id, dramaticSceneTitle: scene.shot?.dramaticSceneTitle || scene.title, durationSeconds: shot.durationSeconds, framing: shot.framing },
      imagePrompt: shot.imagePrompt, videoPrompt: `One continuous shot. ${shot.videoPrompt}`, cameraMovement: 'static',
      image: null, imageJobId: null, videoHistoryId: null, visualConditioning: null, playbackAssets: {}, pos: null,
      protagonistPresence: shot.protagonistPresence || scene.protagonistPresence,
      visualCanon: scene.visualCanon ? { ...scene.visualCanon, characterAppearances: shot.visibleCharacterIds ? appearances.filter((appearance) => shot.visibleCharacterIds.includes(appearance.characterId)) : appearances, storyboardImageApproved: false,
        // The paths into a scene lead into its first shot, from the last shot of the scene before.
        continuitySourceNodeId: (index === 0 && ids.get(scene.visualCanon.continuitySourceNodeId)?.at(-1)) || null } : null,
      playbackMode: last ? scene.playbackMode : 'cut', isEnding: last && scene.isEnding,
      endingLabel: last ? scene.endingLabel : '',
      // The viewer talks over a decision's hold loop, and only the last shot has one.
      interactionWindow: last && sceneTakesChoice(scene) ? scene.interactionWindow : null,
      // Preparatory dialogue for a decision belongs to setup, not the loop.
      challengePhase: decision && !last ? 'setup' : scene.challengePhase,
      transitions: last ? scene.transitions.map((t) => ({ ...t, id: `tr-${randomUUID()}`, targetNodeId: ids.get(t.targetNodeId)?.[0] || t.targetNodeId }))
        : [{ id: `tr-${randomUUID()}`, targetNodeId: ids.get(scene.id)[index + 1], intent: 'continue', triggers: [], description: '' }],
    };
  }));
  if (nodes.length > 200) throw new ServerError('The shot plan exceeds the episode limit of 200 nodes.', { status: 422 });
  const proposed = { ...episode, nodes, startNodeId: ids.get(episode.startNodeId)[0] };
  const timing = analyzeEpisodeShots(proposed);
  const graph = analyzeEpisodeGraph(proposed, { participationMode: loom.participationMode });
  // A log-line describes the whole scene, so each of its shots gets its own words instead.
  const outline = outlineFromScenes(proposed, { participationMode: loom.participationMode, logLines: new Map() });
  const outlineCheck = analyzeEpisodeOutline(loom, proposed, outline);
  const issues = [...timing.issues, ...graph.issues.filter((issue) => issue.severity === 'error'), ...outlineCheck.issues.filter((issue) => issue.severity === 'error')];
  proposed.storyOutline = { ...outline, validation: { status: issues.length ? 'invalid' : 'valid', issues, validatedAt: new Date().toISOString() } };
  return { groups: parsed, proposed, validation: { issues, stats: { ...timing.stats, ready: !issues.length } } };
}

export async function applyEpisodeShots(id, episodeId, { sourceFingerprint, groups }, { isCanceled = () => false } = {}) {
  const { loom, episode } = await requireSource(id, episodeId);
  if (fingerprint(loom, episode) !== sourceFingerprint) throw new ServerError('The episode changed. Preview a fresh shot plan before applying.', { status: 409, code: 'SHOT_PLAN_STALE' });
  const { proposed, validation } = compile(loom, episode, groups);
  if (validation.issues.length) throw new ServerError(validation.issues.map((i) => i.message).join('\n'), { status: 422, code: 'SHOT_PLAN_INVALID' });
  const updated = await mutateLoom(id, (current) => {
    const target = findEpisode(current, episodeId);
    if (fingerprint(current, target) !== sourceFingerprint) throw new ServerError('The episode changed during shot planning.', { status: 409, code: 'SHOT_PLAN_STALE' });
    if (isCanceled()) throw new ServerError('Shot planning canceled; completed steps preserved.', { status: 409, code: 'SHOT_PLAN_CANCELED' });
    Object.assign(target, proposed, { updatedAt: new Date().toISOString() });
    current.productionStatus.editorialApprovedAt = null;
    current.productionStatus.editorialApprovalSource = null;
    return current;
  });
  return { loom: updated, validation };
}

/** Checkpoints are supplied only by the local run service, never by HTTP callers. */
export async function runEpisodeShotAutopilot(id, episodeId, options = {}) {
  const status = createLoomAiStatus(options, { action: 'shots', label: 'Planning timed shots' });
  return planEpisodeShotAttempt(id, episodeId, options, status).then(result => {
    status?.complete(options.apply ? 'Timed shots applied' : 'Shot plan ready to preview', { shellReady: false });
    return result;
  }).catch(error => {
    status?.error(error.message);
    throw error;
  });
}

async function planEpisodeShotAttempt(id, episodeId, {
  providerId, model, effort, guidance = '', maxRounds = 3, apply = false,
  checkpoint = {}, saveCheckpoint = async () => {}, isCanceled = () => false,
} = {}, status = null) {
  const { loom, episode } = await requireSource(id, episodeId);
  const sourceFingerprint = fingerprint(loom, episode);
  if (checkpoint.sourceFingerprint && checkpoint.sourceFingerprint !== sourceFingerprint) {
    throw new ServerError('The episode changed. Start a fresh shot plan.', { status: 409, code: 'SHOT_PLAN_STALE' });
  }
  checkpoint.sourceFingerprint = sourceFingerprint;
  checkpoint.scenes ||= {};
  checkpoint.consistency ||= [];
  const universe = await findLoomUniverse(loom);
  const cast = (universe?.characters || []).map(({ id, name, physicalDescription }) => ({ id, name, physicalDescription }));
  // The rest of the episode supplies graph context, never another scene's teleplay.
  const context = { cast, synopsis: episode.synopsis, startNodeId: episode.startNodeId,
    sceneDigest: episode.nodes.map(({ id, title, transitions, ...node }) => ({ id, title, ...plannerPlayback(node), transitions: transitions.map(({ targetNodeId, intent }) => ({ targetNodeId, intent })) })) };
  const route = { returnsJson: true, ...(providerId ? { providerOverride: providerId } : {}), ...(model ? { modelOverride: model } : {}), ...(effort ? { effortOverride: effort } : {}) };
  const checkCanceled = () => {
    if (isCanceled()) throw new ServerError('Shot planning canceled; completed steps preserved.', { status: 409, code: 'SHOT_PLAN_CANCELED' });
  };
  const persist = async () => { await saveCheckpoint(checkpoint); checkCanceled(); };
  const execute = async (stage, variables, round, sceneId) => {
    checkCanceled();
    const resolved = await resolveStageRoute(stage, route);
    const selectedProvider = resolved.provider;
    const inputCharacters = Object.values(variables).reduce((total, value) => total + String(value).length, 0);
    checkpoint.current = { stage, round, sceneId, providerId: selectedProvider.id,
      inputCharacters, providerTimeoutMs: selectedProvider.timeout,
      warning: inputCharacters > 12000
        ? 'Large shot-planning input; check the effective stage/provider timeout. Completed steps will be preserved on failure.' : null };

    await persist();
    return runStagedLLM(stage, variables, { ...route, source: stage,
      onRunCreated: (runId) => status?.update('running', 'Planning and checking short shots…', { runId }),
      onRunReady: (meta) => status?.update('ready', 'Shot autopilot is running', meta),
    }).catch((error) => {
      const message = `${stage} round ${round}${sceneId ? ` scene ${sceneId}` : ''} on provider ${selectedProvider.id}: ${error.message}`;
      throw new ServerError(message, { status: error.status || 502, code: error.code || 'SHOT_STAGE_FAILED' });
    });
  };
  const validReview = (review) => Array.isArray(review?.risks) && review.risks.every((risk) => typeof risk === 'string') && typeof review?.summary === 'string' && review.summary.trim();
  const groups = [];
  for (const node of episode.nodes) {
    const state = checkpoint.scenes[node.id] ||= { rounds: [] };
    const { id: sceneId, title, prose, shot, imagePrompt, videoPrompt,
      cameraMovement, image: referenceImage, visualCanon, challengePhase } = node;
    const source = JSON.stringify({ ...context, scope: 'Only scenes are in scope for this call; sceneDigest supplies context, not additional source scenes to plan or review.', scenes: [{ id: sceneId, title, prose, ...plannerPlayback(node), shot, imagePrompt, videoPrompt,
      cameraMovement, referenceImage, visualCanon, challengePhase,
      protagonistPresence: resolveFableLoomProtagonistPresence(node, loom),
      ...(inheritsProtagonistPresence(node, loom) ? { protagonistPresenceInherited: true } : {}),
      visibleCharacterIds: (visualCanon?.characterAppearances || []).map((appearance) => appearance.characterId),
      transitions: context.sceneDigest.find((scene) => scene.id === node.id).transitions }] });
    for (let round = Math.max(1, state.rounds.length + (state.rounds.at(-1)?.feedback ? 1 : 0)); !state.group && round <= maxRounds; round += 1) {
      checkCanceled();
      const entry = state.rounds[round - 1] ||= {};
      const feedback = state.rounds[round - 2]?.feedback || '';
      if (!entry.draft) {
        const draft = await execute('fableloom-plan-shots', { source, guidance, feedback }, round, node.id);
        entry.draft = draft.content;
        await persist();
      }
      const parsed = shotGroupsSchema.safeParse(entry.draft?.groups);
      if (!parsed.success || parsed.data.length !== 1 || parsed.data[0].sceneId !== node.id) {
        entry.feedback = 'Return exactly one valid group for the supplied scene id.';
        await persist();
        continue;
      }
      // Timing can be checked locally; full graph/outline validation runs on the assembled plan.
      const group = parsed.data[0];
      const timing = analyzeEpisodeShots({ nodes: group.shots.map((shot, index, all) => {
        const last = index === all.length - 1;
        return { id: String(index), title: shot.title, playbackMode: last ? node.playbackMode : 'cut', isEnding: last && node.isEnding, prose: script(shot), shot: { ...shot, durationSeconds: Math.max(shot.durationSeconds, Math.min(10, Math.ceil(estimatedShotSeconds(script(shot))))) } };
      }) });
      const sceneCast = (node.visualCanon?.characterAppearances || []).map((appearance) => appearance.characterId);
      const invalidCast = group.shots.some((shot) => shot.visibleCharacterIds?.some((id) => !sceneCast.includes(id)));
      if (timing.issues.length || invalidCast) {
        entry.feedback = [...timing.issues.map((issue) => issue.message), ...(invalidCast ? ['A shot names a character outside its source scene cast.'] : [])].join('\n');
        await persist();
        continue;
      }
      if (!entry.review) {
        const review = await execute('fableloom-review-shots', { source, shots: JSON.stringify([group]) }, round, node.id);
        entry.review = review.content;
        await persist();
      }
      if (!validReview(entry.review) || entry.review.risks.length) {
        entry.feedback = validReview(entry.review) ? entry.review.risks.join('\n') : 'The reviewer returned no explicit verdict.';
      } else {
        state.group = group;
      }
      await persist();
    }
    if (!state.group) throw new ServerError(`Shot planning exhausted ${maxRounds} rounds for scene ${node.id}. Completed steps preserved.\n${state.rounds.at(-1)?.feedback || ''}`, { status: 422, code: 'SHOT_PLAN_INVALID' });
    groups.push(state.group);
  }
  const compiled = compile(loom, episode, groups);
  if (compiled.validation.issues.length) throw new ServerError(compiled.validation.issues.map((i) => i.message).join('\n'), { status: 422, code: 'SHOT_PLAN_INVALID' });
  // One whole-plan review, without the episode teleplay. It checks connections
  // between the scene plans already reviewed against their full dramatic source.
  const consistencyPlan = compiled.groups.map(({ sceneId, shots }) => ({
    sceneId,
    shots: shots.map(({ title, action, dialogue, durationSeconds, protagonistPresence, visibleCharacterIds }) => ({ title, action, dialogue, durationSeconds, protagonistPresence, visibleCharacterIds })),
    entryComposition: { framing: shots[0].framing, imagePrompt: shots[0].imagePrompt },
    ...(shots.length > 1 ? { exitComposition: { framing: shots.at(-1).framing, imagePrompt: shots.at(-1).imagePrompt } } : {}),
  }));
  const planHash = createHash('sha256').update(JSON.stringify(compiled.groups)).digest('hex');
  let review = checkpoint.consistency.findLast((entry) => entry.planHash === planHash)?.review;
  if (!review) {
    const result = await execute('fableloom-review-shots', { source: JSON.stringify({ ...context, scope: 'Whole-plan narrative and boundary-continuity check. Each full shot group already passed source, filmability and within-group visual review. Check the combined actions/dialogue and graph, with entry/exit compositions at group boundaries (a single-shot group exits in its entry composition). Do not request the teleplay or intermediate render prompts.', scenes: context.sceneDigest }), shots: JSON.stringify(consistencyPlan) }, checkpoint.consistency.length + 1, null);
    review = result.content;
    checkpoint.consistency.push({ planHash, review });
    await persist();
  }
  if (!validReview(review) || review.risks.length) {
    const feedback = validReview(review) ? review.risks.join('\n') : 'The consistency reviewer returned no explicit verdict.';
    if (checkpoint.consistency.length < maxRounds && Object.values(checkpoint.scenes).every((scene) => scene.rounds.length < maxRounds)) {
      // Cross-scene findings need a coordinated repair, using each scene's
      // full source again while preserving the rejected drafts and verdict.
      for (const scene of Object.values(checkpoint.scenes)) {
        scene.rounds.at(-1).feedback = feedback;
        delete scene.group;
      }
      await persist();
      return planEpisodeShotAttempt(id, episodeId, { providerId, model, effort, guidance, maxRounds, apply, checkpoint, saveCheckpoint, isCanceled }, status);
    }
    throw new ServerError(`Shot consistency review needs revision. Completed steps preserved.\n${feedback}`, { status: 422, code: 'SHOT_PLAN_INVALID' });
  }
  const result = { sourceFingerprint, groups: compiled.groups, validation: compiled.validation, review, attempt: Math.max(...Object.values(checkpoint.scenes).map((scene) => scene.rounds.length)) };
  checkCanceled();
  const applied = apply ? await applyEpisodeShots(id, episodeId, result, { isCanceled }) : {};
  return { ...result, ...applied };
}
