/**
 * The clips a FableLoom scene plays: the one reader and the one writer of its entry, hold and exit clips.
 *
 * Play, hosted sessions, exports, the readiness list and the production batch all ask
 * `resolveSceneClips` which clip a scene uses and `sceneClipSlots` which clips it needs, so what the
 * story plays is what the plan counts.
 *
 * A scene's main clip is stored twice: `videoHistoryId`, and `playbackAssets.entryVideoHistoryId` once
 * the scene has production clips. Peers on older versions play the second field first, so
 * `withMainClip` and `withPlaybackClip` always write both.
 */

/** A cut moves on by itself and an ending has nowhere to go. Every other scene waits for a choice. */
export const sceneTakesChoice = (node) => !node?.isEnding && node?.playbackMode !== 'cut';

/**
 * `{ entry, holds, exits }`: the main clip, the loops played while the viewer decides, and the clip
 * after each choice by transition id. Cuts and endings play their main clip only.
 *
 * Records written before the two main-clip fields had one writer can disagree. `videoHistoryId` is
 * then the later choice, unless a batch put a hold loop there while the main clip was still missing.
 */
export function resolveSceneClips(node) {
  const { entryVideoHistoryId = null, holdLoopVideoHistoryIds, exitByTransition } = node?.playbackAssets || {};
  const holds = holdLoopVideoHistoryIds || [];
  const main = node?.videoHistoryId || null;
  return {
    entry: main && !holds.includes(main) ? main : entryVideoHistoryId,
    holds: sceneTakesChoice(node) ? holds : [],
    exits: (sceneTakesChoice(node) && exitByTransition) || {},
  };
}

/** Every clip the scene needs, each with the clip it has now or null. */
export function sceneClipSlots(node) {
  const { entry, holds, exits } = resolveSceneClips(node);
  return [
    { role: 'entry', videoHistoryId: entry },
    ...(sceneTakesChoice(node) ? [
      { role: 'hold', videoHistoryId: holds[0] || null },
      ...(node.transitions || []).map((transition) => ({
        role: 'exit', transition, videoHistoryId: exits[transition.id] || null,
      })),
    ] : []),
  ];
}

/**
 * What a scene has now where one render belongs: an image or clip, null when it is still missing, or
 * undefined when the scene has no such place, because it or its path was deleted or it became a cut.
 */
export function sceneRender(node, { role, transitionId = null }) {
  if (role === 'image') return node && (node.image || null);
  return node && sceneClipSlots(node)
    .find((slot) => slot.role === role && (slot.transition?.id || null) === transitionId)?.videoHistoryId;
}

/** True when the scene got another image or clip after a render was planned to go where `replaces` was. */
export function sceneRenderChanged(node, { role, transitionId, replaces }) {
  const current = sceneRender(node, { role, transitionId });
  if (!current || current === replaces) return false;
  return !(role === 'hold' && resolveSceneClips(node).holds.includes(replaces));
}

/** The playback phase a scene opens in. */
export function initialPlaybackPhase(node) {
  if (!node || node.isEnding) return 'ended';
  const { entry, holds } = resolveSceneClips(node);
  if (!entry) return 'hold';
  // A decision scene whose only clip came from a scene button repeats it from the start.
  const loopsMainClip = sceneTakesChoice(node) && !holds.length && !node.playbackAssets?.entryVideoHistoryId;
  return loopsMainClip ? 'hold' : 'entry';
}

const clipIds = ({ videoHistoryId, playbackAssets }) => [
  videoHistoryId,
  playbackAssets?.entryVideoHistoryId,
  ...(playbackAssets?.holdLoopVideoHistoryIds || []),
  ...Object.values(playbackAssets?.exitByTransition || {}),
].filter(Boolean);

const ASSET_ID_SUFFIX = Object.freeze({ image: 'still', entry: 'video-entry', hold: 'video-hold-0', exit: 'video-exit' });

/** The plan's id for one image or clip of a scene. A media job that makes it gives the same id from its tag. */
export const productionAssetId = ({ nodeId, role, transitionId = null }) => (
  `asset-${nodeId}-${ASSET_ID_SUFFIX[role]}${transitionId ? `-${transitionId}` : ''}`
);

/**
 * `node` with its latest render record also filed under the image or clip it describes, so the next render
 * can take the `visualConditioning` slot. A clip record with an `assetId` is from a batch, which filed it
 * already and may have made a hold loop or an exit clip. So may any clip record once the main clip has its own.
 */
export function withFiledRenderRecord(node) {
  const record = node.visualConditioning;
  const filed = node.playbackAssets?.visualConditioningByAsset || {};
  const kind = record?.capability?.kind;
  let key = null;
  if (kind === 'image') key = record.assetId || productionAssetId({ nodeId: node.id, role: 'image' });
  else if (kind === 'video' && !record.assetId) key = resolveSceneClips(node).entry;
  if (!key || (kind === 'video' && filed[key])) return node;
  return { ...node, playbackAssets: { ...node.playbackAssets, visualConditioningByAsset: { ...filed, [key]: record } } };
}

/** `next` without the records of clips that `node` played and `next` does not. */
function withoutReplacedClipRecords(node, next) {
  const playing = new Set(clipIds(next));
  const replaced = new Set(clipIds(node).filter((id) => !playing.has(id)));
  if (!next.playbackAssets || !replaced.size) return next;
  const kept = (records) => Object.fromEntries(Object.entries(records || {}).filter(([id]) => !replaced.has(id)));
  const { audioOccupancy, visualConditioningByAsset } = next.playbackAssets;
  return {
    ...next,
    playbackAssets: {
      ...next.playbackAssets,
      audioOccupancy: kept(audioOccupancy),
      visualConditioningByAsset: kept(visualConditioningByAsset),
    },
  };
}

/**
 * `node` with one production clip in its slot. A clip that no slot plays any more takes its records with it.
 * A hold loop goes where `replaces`, the loop it was planned from, is now, or else after the other loops.
 */
export function withPlaybackClip(node, {
  role, videoHistoryId, transitionId = null, replaces = null, audioOccupancy = null, visualConditioning = null,
}) {
  const filed = withFiledRenderRecord(node);
  const current = filed.playbackAssets || {};
  const assets = {
    ...current,
    entryVideoHistoryId: current.entryVideoHistoryId || null,
    holdLoopVideoHistoryIds: [...(current.holdLoopVideoHistoryIds || [])],
    exitByTransition: { ...current.exitByTransition },
    audioOccupancy: { ...current.audioOccupancy },
    visualConditioningByAsset: { ...current.visualConditioningByAsset },
  };
  const next = { ...filed, playbackAssets: assets };
  // A new main clip without a record must not leave the old clip's record in the slot.
  if (visualConditioning || role === 'entry') next.visualConditioning = visualConditioning;
  if (role === 'entry') {
    next.videoHistoryId = videoHistoryId;
    assets.entryVideoHistoryId = videoHistoryId;
  } else if (role === 'hold') {
    const holds = assets.holdLoopVideoHistoryIds;
    if (holds.includes(replaces)) holds[holds.indexOf(replaces)] = videoHistoryId;
    else if (!holds.includes(videoHistoryId)) holds.push(videoHistoryId);
  } else if (role === 'exit' && transitionId) {
    assets.exitByTransition[transitionId] = videoHistoryId;
  }
  if (audioOccupancy) assets.audioOccupancy[videoHistoryId] = audioOccupancy;
  if (visualConditioning) assets.visualConditioningByAsset[videoHistoryId] = visualConditioning;
  return withoutReplacedClipRecords(node, next);
}

/** `node` with `videoHistoryId` as its main clip, or with none when it is null. */
export function withMainClip(node, videoHistoryId, visualConditioning = null) {
  const { entryVideoHistoryId, holdLoopVideoHistoryIds } = node.playbackAssets || {};
  if (entryVideoHistoryId || holdLoopVideoHistoryIds?.length) {
    return withPlaybackClip(node, { role: 'entry', videoHistoryId, visualConditioning });
  }
  return withoutReplacedClipRecords(node, { ...withFiledRenderRecord(node), videoHistoryId, visualConditioning });
}

/**
 * `node` with both main-clip fields on the clip it plays. A record from before they had one writer can name
 * two clips, or a hold loop as the main clip, and a machine on an older version reads only one of them.
 */
export function withSettledMainClip(node) {
  const { entry } = resolveSceneClips(node);
  const production = node.playbackAssets?.entryVideoHistoryId;
  if ((node.videoHistoryId || null) === entry && (!production || production === entry)) return node;
  return { ...withMainClip(node, entry), visualConditioning: node.visualConditioning };
}
