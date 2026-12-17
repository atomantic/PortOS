/**
 * FableLoom record lifecycle — looms, episodes, scene nodes, and intent
 * transitions.
 *
 * A loom is a branching-narrative story: episodes hold a directed graph of
 * scene nodes; each node carries prose, image and single-clip video prompts,
 * camera direction, rendered media, and a list of intent-triggered transitions
 * the play LLM matches against free-text reader input. Legacy nodes without a
 * video prompt still render from scene text. All ids are server-minted. Every
 * write funnels through `mutateLoom` (per-record write queue + full re-sanitize),
 * so a malformed mutation can never persist.
 */

import { randomUUID } from 'crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { getUniverse } from '../universeBuilder.js';
import { getSeries } from '../pipeline/series.js';
import { autoSubscribeRecordToAllPeers, emitRecordDeleted, emitRecordUpdated } from '../sharing/recordEvents.js';
import { isValidLoomId, listRaw, listSummaries, queueLoomWrite, readRaw, writeRaw } from './store.js';
import { LOOM_LIMITS } from './limits.js';
import { isSafeVideoHistoryId } from '../../lib/fableLoom/fableLoomPlayback.js';
import { FABLELOOM_LEGACY_PARTICIPATION_MODE, asFableLoomAudienceConnection, asFableLoomParticipationMode } from '../../lib/fableLoom/fableLoomParticipation.js';
import { mergeFableLoomRenderSettings } from '../../lib/fableLoom/fableLoomProduction.js';
import { isStr, trimTo } from '../../lib/textUtils.js';
import { deliveryContentSignature, editorialContentSignature, isSafeImageFilename, nullableRef, sanitizeLoom, sanitizeLoomEpisodes, sanitizeLoomHeader } from './sanitize.js';

export { LOOM_LIMITS };
export { fableLoomEvolutionEvidenceRefs, sanitizeLoom } from './sanitize.js';
export { mergeLoomsFromSync, pruneTombstonedLooms } from './sync.js';

const notFound = (what = 'Loom') => new ServerError(`${what} not found`, { status: 404, code: 'NOT_FOUND' });

// Soft refs are validated at write time (against the trimmed value that will
// actually persist) so a typo'd id fails loudly here rather than silently
// producing an empty canon digest at weave time. Lives in the service — not
// the route — because createLoom/updateLoom are public barrel exports any
// non-HTTP caller can reach (games' requireApp precedent).
async function assertRefsExist({ universeId, seriesId } = {}) {
  const [universe, series] = await Promise.all([
    universeId ? getUniverse(universeId).catch(() => null) : null,
    seriesId ? getSeries(seriesId).catch(() => null) : null,
  ]);
  if (universeId && !universe) {
    throw new ServerError('Linked universe not found', { status: 400, code: 'INVALID_UNIVERSE' });
  }
  if (seriesId && !series) {
    throw new ServerError('Linked series not found', { status: 400, code: 'INVALID_SERIES' });
  }
}

const requireLoomRaw = async (id) => {
  if (!isValidLoomId(id)) throw notFound();
  const loom = sanitizeLoom(await readRaw(id));
  if (!loom || loom.deleted) throw notFound();
  return loom;
};

// Keep the established JS collation and raw timestamp string ordering.
const compareLooms = (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name);

export async function listLooms({ includeDeleted = false } = {}) {
  const records = (await listRaw()).map(sanitizeLoom).filter(Boolean);
  const visible = includeDeleted ? records : records.filter((loom) => !loom.deleted);
  return visible.sort(compareLooms);
}

/**
 * Index-page projection: everything the list UI shows, WITHOUT the episode
 * graphs — a woven episode carries up to 20k chars of prose per node, so the
 * full records would make the index multi-MB to render three counts.
 *
 * `seriesId` scopes the list to one pipeline series' linked looms. The link is
 * a soft ref, so a series that no longer exists simply matches nothing — this
 * never throws on a dangling id.
 */
export async function listLoomSummaries({ seriesId } = {}) {
  const rows = await listSummaries({ seriesId });
  return rows.flatMap(({ header, fileRecord, ...counts }) => {
    const summary = sanitizeLoomHeader(header ?? fileRecord);
    if (!summary || fileRecord?.deleted === true || (seriesId && summary.seriesId !== seriesId)) return [];
    if (!fileRecord) return [{ ...summary, ...counts }];

    const episodes = sanitizeLoomEpisodes(fileRecord.episodes, summary.participationMode);
    return [{
      ...summary,
      episodeCount: episodes.length,
      sceneCount: episodes.reduce((sum, e) => sum + e.nodes.length, 0),
      endingCount: episodes.reduce((sum, e) => sum + e.nodes.filter((n) => n.isEnding).length, 0),
    }];
  }).sort(compareLooms);
}

export async function getLoom(id, { includeDeleted = false } = {}) {
  if (!isValidLoomId(id)) return null;
  const loom = sanitizeLoom(await readRaw(id));
  return loom && (includeDeleted || !loom.deleted) ? loom : null;
}

const assertParticipationConfigured = ({ participationMode, audienceCommunicationMedium }) => {
  if (asFableLoomParticipationMode(participationMode) === 'helper'
    && !trimTo(audienceCommunicationMedium, LOOM_LIMITS.AUDIENCE_COMMUNICATION_MEDIUM_MAX)) {
    throw new ServerError('Helper stories need an audience communication medium', {
      status: 400,
      code: 'AUDIENCE_MEDIUM_REQUIRED',
    });
  }
};

export async function createLoom({
  name, logline, premise, styleNotes, format, playSettings, renderSettings, seriesPlan,
  protagonistCharacterId, protagonistWardrobeId, protagonistWardrobeLocked,
  participationMode = FABLELOOM_LEGACY_PARTICIPATION_MODE,
  audienceCommunicationMedium, universeId, seriesId,
} = {}) {
  const now = new Date().toISOString();
  assertParticipationConfigured({ participationMode, audienceCommunicationMedium });
  await assertRefsExist({ universeId: nullableRef(universeId), seriesId: nullableRef(seriesId) });
  const loom = sanitizeLoom({
    id: `loom-${randomUUID()}`,
    name,
    logline,
    premise,
    styleNotes,
    participationMode,
    audienceCommunicationMedium,
    format,
    playSettings,
    renderSettings,
    protagonistCharacterId,
    protagonistWardrobeId,
    protagonistWardrobeLocked,
    seriesPlan,
    universeId,
    seriesId,
    episodes: [],
    createdAt: now,
    updatedAt: now,
  });
  if (!loom) throw new ServerError('Loom needs a name', { status: 400, code: 'VALIDATION_ERROR' });
  await writeRaw(loom.id, loom);
  emitRecordUpdated('fableLoom', loom.id);
  autoSubscribeRecordToAllPeers('fableLoom', loom.id).catch(() => {});
  return loom;
}

/**
 * Serialized read-modify-write. `mutator(current)` returns the changed record
 * (or a falsy value to skip the write). The result is re-sanitized before
 * persisting so a mutation can never store a malformed record.
 */
export async function mutateLoom(id, mutator) {
  if (!isValidLoomId(id)) throw notFound();
  const result = await queueLoomWrite(id, async () => {
    const current = await requireLoomRaw(id);
    const currentEditorialSignature = editorialContentSignature(current);
    const currentDeliverySignature = deliveryContentSignature(current);
    const changed = await mutator(current);
    if (!changed) return { loom: current, changed: false };
    const next = sanitizeLoom({ ...changed, id, updatedAt: new Date().toISOString() });
    if (!next) throw new ServerError('Invalid loom record', { status: 400, code: 'VALIDATION_ERROR' });
    const editorialChanged = editorialContentSignature(next) !== currentEditorialSignature;
    const deliveryChanged = deliveryContentSignature(next) !== currentDeliverySignature;
    if (editorialChanged) {
      next.productionStatus.editorialApprovedAt = null;
      next.productionStatus.editorialApprovalSource = null;
      next.productionStatus.deliveryApprovedAt = null;
    } else if (deliveryChanged) {
      next.productionStatus.deliveryApprovedAt = null;
    }
    await writeRaw(id, next);
    return { loom: next, changed: true };
  });
  if (result.changed) emitRecordUpdated('fableLoom', id);
  return result.loom;
}

const PATCH_FIELDS = [
  'name', 'logline', 'premise', 'styleNotes', 'format', 'playSettings', 'renderSettings', 'seriesPlan',
  'productionStatus',
  'protagonistCharacterId', 'protagonistWardrobeId', 'protagonistWardrobeLocked',
  'participationMode', 'audienceCommunicationMedium', 'universeId', 'seriesId',
];

const RESTORABLE_FIELDS = [
  'name', 'logline', 'premise', 'styleNotes', 'format', 'playSettings', 'renderSettings', 'seriesPlan',
  'productionStatus',
  'protagonistCharacterId', 'protagonistWardrobeId', 'protagonistWardrobeLocked',
  'participationMode', 'audienceCommunicationMedium', 'episodes',
];

export async function updateLoom(id, patch = {}) {
  await assertRefsExist({
    universeId: 'universeId' in patch ? nullableRef(patch.universeId) : null,
    seriesId: 'seriesId' in patch ? nullableRef(patch.seriesId) : null,
  });
  return mutateLoom(id, (loom) => {
    const next = { ...loom };
    for (const key of PATCH_FIELDS) {
      if (key in patch) {
        next[key] = key === 'renderSettings'
          ? mergeFableLoomRenderSettings(loom.renderSettings, patch[key])
          : patch[key];
      }
    }
    assertParticipationConfigured(next);
    return next;
  });
}

/** Reapply a conflict snapshot through the normal mutation/push lifecycle. */
export function restoreLoom(id, patch = {}) {
  return mutateLoom(id, (loom) => {
    const next = { ...loom };
    for (const key of RESTORABLE_FIELDS) {
      if (key in patch) {
        next[key] = key === 'renderSettings'
          ? mergeFableLoomRenderSettings(loom.renderSettings, patch[key])
          : patch[key];
      }
    }
    assertParticipationConfigured(next);
    return next;
  });
}

export async function deleteLoom(id) {
  if (!isValidLoomId(id)) throw notFound();
  await queueLoomWrite(id, async () => {
    const current = await requireLoomRaw(id);
    const now = new Date().toISOString();
    await writeRaw(id, sanitizeLoom({
      ...current,
      deleted: true,
      deletedAt: now,
      updatedAt: now,
    }));
  });
  emitRecordDeleted('fableLoom', id);
}

// --- Episodes ---------------------------------------------------------------

export const findEpisode = (loom, episodeId) => {
  const episode = loom.episodes.find((e) => e.id === episodeId);
  if (!episode) throw notFound('Episode');
  return episode;
};

export const findNode = (episode, nodeId) => {
  const node = episode.nodes.find((n) => n.id === nodeId);
  if (!node) throw notFound('Scene');
  return node;
};

export const findTransition = (node, transitionId) => {
  const transition = (node.transitions || []).find((t) => t.id === transitionId);
  if (!transition) throw notFound('Path');
  return transition;
};

export function addEpisode(loomId, { title, synopsis } = {}) {
  return mutateLoom(loomId, (loom) => {
    if (loom.episodes.length >= LOOM_LIMITS.EPISODES_MAX) {
      throw new ServerError('Episode limit reached', { status: 400, code: 'LIMIT_REACHED' });
    }
    const now = new Date().toISOString();
    const number = loom.episodes.reduce((max, e) => Math.max(max, e.number), 0) + 1;
    loom.episodes.push({
      id: `ep-${randomUUID()}`,
      number,
      title,
      synopsis,
      startNodeId: null,
      nodes: [],
      createdAt: now,
      updatedAt: now,
    });
    return loom;
  });
}

export function updateEpisode(loomId, episodeId, patch = {}) {
  return mutateLoom(loomId, (loom) => {
    const episode = findEpisode(loom, episodeId);
    for (const key of ['title', 'synopsis', 'number', 'startNodeId']) {
      if (key in patch) episode[key] = patch[key];
    }
    if ('storyOutline' in patch) {
      episode.storyOutline = patch.storyOutline
        ? { ...patch.storyOutline, validation: { status: 'draft', issues: [] } }
        : null;
    } else if (('title' in patch || 'synopsis' in patch) && episode.storyOutline) {
      // A changed synopsis or title can change the dramatic contract the
      // outline was validated against, so expansion must pass through the
      // outline validation step again.
      episode.storyOutline.validation = { status: 'draft', issues: [] };
    }
    episode.updatedAt = new Date().toISOString();
    return loom;
  });
}

export function deleteEpisode(loomId, episodeId) {
  return mutateLoom(loomId, (loom) => {
    findEpisode(loom, episodeId);
    loom.episodes = loom.episodes.filter((e) => e.id !== episodeId);
    return loom;
  });
}

// --- Nodes & transitions ----------------------------------------------------

const NODE_PATCH_FIELDS = [
  'shot',
  'title', 'prose', 'plotPointId', 'challengePhase', 'imagePrompt', 'videoPrompt', 'cameraMovement', 'playbackMode',
  'audienceConnection', 'protagonistPresence', 'visualCanon', 'videoHistoryId', 'playbackAssets', 'interactionWindow',
  'isEnding', 'endingLabel', 'pos', 'transitions',
];

export function addNode(loomId, episodeId, fields = {}) {
  return mutateLoom(loomId, (loom) => {
    const episode = findEpisode(loom, episodeId);
    if (episode.nodes.length >= LOOM_LIMITS.NODES_MAX) {
      throw new ServerError('Scene limit reached', { status: 400, code: 'LIMIT_REACHED' });
    }
    const node = { id: `node-${randomUUID()}`, ...fields };
    if (asFableLoomParticipationMode(loom.participationMode) === 'helper'
      && asFableLoomAudienceConnection(fields.audienceConnection) !== 'connected'
      && !('playbackMode' in fields)) {
      node.playbackMode = 'cut';
    }
    episode.nodes.push(node);
    if (!episode.startNodeId) episode.startNodeId = node.id;
    // Optionally wire the new node in as a branch of an existing one. The
    // sanitizer mints the transition id and fills triggers/description.
    if (isStr(fields.fromNodeId)) {
      const from = episode.nodes.find((n) => n.id === fields.fromNodeId);
      if (from) {
        from.transitions = [...(from.transitions || []), { targetNodeId: node.id, intent: fields.fromIntent }];
      }
    }
    episode.updatedAt = new Date().toISOString();
    return loom;
  });
}

export function updateNode(loomId, episodeId, nodeId, patch = {}) {
  return mutateLoom(loomId, (loom) => {
    const episode = findEpisode(loom, episodeId);
    const node = findNode(episode, nodeId);
    for (const key of NODE_PATCH_FIELDS) {
      if (key in patch) node[key] = patch[key];
    }
    episode.updatedAt = new Date().toISOString();
    return loom;
  });
}

export function deleteNode(loomId, episodeId, nodeId) {
  return mutateLoom(loomId, (loom) => {
    const episode = findEpisode(loom, episodeId);
    if (!episode.nodes.some((n) => n.id === nodeId)) throw notFound('Scene');
    episode.nodes = episode.nodes.filter((n) => n.id !== nodeId);
    // Strip inbound edges so deleting a scene never leaves dangling paths.
    for (const node of episode.nodes) {
      node.transitions = (node.transitions || []).filter((t) => t.targetNodeId !== nodeId);
    }
    if (episode.startNodeId === nodeId) episode.startNodeId = episode.nodes[0]?.id ?? null;
    episode.updatedAt = new Date().toISOString();
    return loom;
  });
}

// --- Transitions as sub-resources -------------------------------------------
//
// The whole-array `transitions` key on the node PATCH still works (the
// sanitizer owns it, and an older client or a peer on a previous version keeps
// using it). These three add/edit/drop ONE edge, so a second writer — a voice
// action, a CoS agent, the AI branch lane — no longer has to replay the whole
// array off a snapshot that may already be stale.

const TRANSITION_PATCH_FIELDS = ['targetNodeId', 'intent', 'triggers', 'description'];

// The sanitizer re-runs on every write, so the row that comes back out is the
// one that actually persisted (id, trimmed fields, capped triggers) — not the
// input echoed back.
const readTransition = (loom, episodeId, nodeId, transitionId) =>
  loom.episodes.find((e) => e.id === episodeId)
    ?.nodes.find((n) => n.id === nodeId)
    ?.transitions.find((t) => t.id === transitionId) ?? null;

/**
 * Add one path out of a scene. The id is minted here rather than inside the
 * sanitizer so the caller can read the stored row back out by it — that is the
 * whole point of the sub-resource: the client knows the id at create time and
 * never has to reconcile server-minted ids into locally-added rows.
 */
export async function addNodeTransition(loomId, episodeId, nodeId, fields = {}) {
  const id = `tr-${randomUUID()}`;
  const loom = await mutateLoom(loomId, (record) => {
    const episode = findEpisode(record, episodeId);
    const node = findNode(episode, nodeId);
    if ((node.transitions || []).length >= LOOM_LIMITS.TRANSITIONS_MAX) {
      throw new ServerError('Path limit reached', { status: 400, code: 'LIMIT_REACHED' });
    }
    node.transitions = [...(node.transitions || []), { ...fields, id }];
    episode.updatedAt = new Date().toISOString();
    return record;
  });
  return { loom, transition: readTransition(loom, episodeId, nodeId, id) };
}

export function updateNodeTransition(loomId, episodeId, nodeId, transitionId, patch = {}) {
  return mutateLoom(loomId, (record) => {
    const episode = findEpisode(record, episodeId);
    const transition = findTransition(findNode(episode, nodeId), transitionId);
    for (const key of TRANSITION_PATCH_FIELDS) {
      if (key in patch) transition[key] = patch[key];
    }
    episode.updatedAt = new Date().toISOString();
    return record;
  });
}

export function deleteNodeTransition(loomId, episodeId, nodeId, transitionId) {
  return mutateLoom(loomId, (record) => {
    const episode = findEpisode(record, episodeId);
    const node = findNode(episode, nodeId);
    findTransition(node, transitionId);
    node.transitions = node.transitions.filter((t) => t.id !== transitionId);
    episode.updatedAt = new Date().toISOString();
    return record;
  });
}

/**
 * Durable image attach for the media-job completion hook: files a finished
 * render onto its node, even when the editor unmounted mid-render. Returns the
 * updated node (or null when the loom/episode/node has since been deleted —
 * the hook logs and moves on rather than erroring).
 */
export async function attachNodeImage(loomId, episodeId, nodeId, { filename, jobId, visualConditioning = null }) {
  if (!isValidLoomId(loomId) || !isSafeImageFilename(filename)) return null;
  const updated = await mutateLoom(loomId, (loom) => {
    const episode = loom.episodes.find((e) => e.id === episodeId);
    const node = episode?.nodes.find((n) => n.id === nodeId);
    if (!node) return null;
    node.image = filename;
    node.imageJobId = isStr(jobId) ? jobId : null;
    node.visualConditioning = visualConditioning;
    const retainedConditioning = Object.fromEntries(Object.entries(
      node.playbackAssets?.visualConditioningByAsset || {},
    ).filter(([, manifest]) => manifest?.capability?.kind !== 'image'));
    if (node.playbackAssets) {
      node.playbackAssets = {
        ...node.playbackAssets,
        ...(Object.keys(retainedConditioning).length
          ? { visualConditioningByAsset: retainedConditioning }
          : {}),
      };
      if (!Object.keys(retainedConditioning).length) delete node.playbackAssets.visualConditioningByAsset;
    }
    if (visualConditioning && isSafeVideoHistoryId(visualConditioning.assetId)) {
      node.playbackAssets = {
        ...(node.playbackAssets || {}),
        visualConditioningByAsset: {
          ...(node.playbackAssets?.visualConditioningByAsset || {}),
          [visualConditioning.assetId]: visualConditioning,
        },
      };
    }
    if (node.visualCanon) node.visualCanon.storyboardImageApproved = false;
    episode.updatedAt = new Date().toISOString();
    return loom;
  }).catch(() => null);
  return updated?.episodes.find((e) => e.id === episodeId)?.nodes.find((n) => n.id === nodeId) ?? null;
}

/**
 * Durable video attach for the media-job completion hook. Video history ids
 * are also the generated filenames under data/videos, but are kept as ids so
 * the node can use the same history/media conventions as other video surfaces.
 */
export async function attachNodeVideo(loomId, episodeId, nodeId, { videoHistoryId, visualConditioning = null }) {
  if (!isValidLoomId(loomId) || !isSafeVideoHistoryId(videoHistoryId)) return null;
  const updated = await mutateLoom(loomId, (loom) => {
    const episode = loom.episodes.find((e) => e.id === episodeId);
    const node = episode?.nodes.find((n) => n.id === nodeId);
    if (!node) return null;
    node.videoHistoryId = videoHistoryId;
    node.visualConditioning = visualConditioning;
    episode.updatedAt = new Date().toISOString();
    return loom;
  }).catch(() => null);
  return updated?.episodes.find((e) => e.id === episodeId)?.nodes.find((n) => n.id === nodeId) ?? null;
}

/**
 * Attach a typed playback asset (entry clip, hold loop, or transition exit) onto
 * a node with optional audio occupancy manifest and provenance.
 */
export async function attachNodePlaybackAsset(loomId, episodeId, nodeId, {
  role = 'entry',
  videoHistoryId,
  transitionId = null,
  audioOccupancy = null,
  provenance = null,
  visualConditioning = null,
} = {}) {
  if (!isValidLoomId(loomId) || !isSafeVideoHistoryId(videoHistoryId)) return null;
  const updated = await mutateLoom(loomId, (loom) => {
    const episode = loom.episodes.find((e) => e.id === episodeId);
    const node = episode?.nodes.find((n) => n.id === nodeId);
    if (!node) return null;

    const currentAssets = node.playbackAssets || {
      entryVideoHistoryId: null,
      holdLoopVideoHistoryIds: [],
      exitByTransition: {},
      audioOccupancy: {},
    };

    const nextAssets = {
      ...currentAssets,
      exitByTransition: { ...(currentAssets.exitByTransition || {}) },
      audioOccupancy: { ...(currentAssets.audioOccupancy || {}) },
      holdLoopVideoHistoryIds: [...(currentAssets.holdLoopVideoHistoryIds || [])],
      visualConditioningByAsset: { ...(currentAssets.visualConditioningByAsset || {}) },
    };

    if (role === 'entry') {
      nextAssets.entryVideoHistoryId = videoHistoryId;
      node.videoHistoryId = videoHistoryId;
    } else if (role === 'hold') {
      if (!nextAssets.holdLoopVideoHistoryIds.includes(videoHistoryId)) {
        nextAssets.holdLoopVideoHistoryIds.push(videoHistoryId);
      }
      if (!node.videoHistoryId) node.videoHistoryId = videoHistoryId;
    } else if (role === 'exit' && isStr(transitionId)) {
      nextAssets.exitByTransition[transitionId] = videoHistoryId;
    }

    if (audioOccupancy) {
      nextAssets.audioOccupancy[videoHistoryId] = audioOccupancy;
    }
    if (provenance) {
      nextAssets.provenance = provenance;
    }
    if (visualConditioning) {
      nextAssets.visualConditioningByAsset[videoHistoryId] = visualConditioning;
      node.visualConditioning = visualConditioning;
    }

    node.playbackAssets = nextAssets;
    episode.updatedAt = new Date().toISOString();
    return loom;
  }).catch(() => null);

  return updated?.episodes.find((e) => e.id === episodeId)?.nodes.find((n) => n.id === nodeId) ?? null;
}
