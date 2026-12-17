/**
 * Cross-version peer-sync preservation (schema v3-v13). A sender on an older
 * schema round-trips a loom through a sanitizer that cannot represent newer
 * fields, so an absent field there means "cannot represent" rather than "the
 * author deleted it". These helpers restore the receiver's local values for
 * such fields when merging an incoming record.
 */

import { isDeepStrictEqual } from 'node:util';
import { preserveLegacyRenderPins } from '../../lib/schemaVersions/creativeMedia.js';
import { sanitizeVisualConditioning } from '../../lib/fableLoom/fableLoomPlayback.js';
import { FABLELOOM_RENDER_PREFERENCE_KEYS } from '../../lib/fableLoom/fableLoomProduction.js';


// Episode beat outlines arrived with schema v4, alongside the series delivery
// plan. A <=v3 sender round-trips the record through an outline-unaware
// sanitizer, so an absent outline there means "cannot represent" rather than
// "the author deleted it" — restore the local one whole. A v4 sender knows the
// outline but not the v5 plot-point/challenge mapping on its scenes, so its
// outline wins except for those two per-scene fields.
const preserveLegacyStoryOutline = (episode, localEpisode, senderVersion) => {
  if (!episode.storyOutline) {
    return senderVersion < 4 && localEpisode?.storyOutline
      ? { storyOutline: localEpisode.storyOutline }
      : {};
  }
  if (senderVersion >= 5) return {};
  const localScenes = new Map((localEpisode?.storyOutline?.scenes || [])
    .map((scene) => [scene.key, scene]));
  return {
    storyOutline: {
      ...episode.storyOutline,
      scenes: episode.storyOutline.scenes.map((scene) => ({
        ...scene,
        ...(localScenes.has(scene.key) ? {
          plotPointId: localScenes.get(scene.key).plotPointId,
          challengePhase: localScenes.get(scene.key).challengePhase,
        } : {}),
      })),
    },
  };
};

// The series delivery plan (overnight voicemails, inter-episode voicemails, and
// the next-season teaser) also arrived with v4. `sanitizeSeriesPlan` omits the
// three keys entirely when a record predates the feature, so a <=v3 sender that
// omits them means "cannot represent" and the local plan must survive. A v4+
// sender that omits them describes a record with genuinely no delivery plan.
const preserveLegacyDeliveryPlan = (remotePlan, localPlan, senderVersion) => (
  senderVersion < 4
    && localPlan
    && Object.hasOwn(localPlan, 'deliveryOptions')
    && !Object.hasOwn(remotePlan || {}, 'deliveryOptions')
    ? {
      deliveryOptions: localPlan.deliveryOptions,
      interEpisodeVoicemails: localPlan.interEpisodeVoicemails,
      nextSeasonTeaser: localPlan.nextSeasonTeaser,
    }
    : {}
);

// The per-character evolution lens (#6440) arrived with v8. `sanitizeSeriesPlan`
// omits the key entirely when a plan has none, so a <=v7 sender that omits it
// means "cannot represent" and the local lenses must survive; a v8+ sender that
// omits it describes a plan whose lenses were genuinely cleared. Same shape as
// preserveLegacyDeliveryPlan above — without it, one sync from a not-yet-
// upgraded peer silently drops every authored lens and LWWs the loss back.
const preserveLegacyCharacterEvolutions = (remotePlan, localPlan, senderVersion) => (
  senderVersion < 8
    && localPlan
    && Object.hasOwn(localPlan, 'characterEvolutions')
    && !Object.hasOwn(remotePlan || {}, 'characterEvolutions')
    ? { characterEvolutions: localPlan.characterEvolutions }
    : {}
);

// The shared author-owned series brief arrived with v9. A pre-v9 sender's
// omission means it cannot represent the field; a v9 sender's omission is the
// wholesale series-plan PATCH clear used by the local editor.
const preserveLegacySeriesDesign = (remotePlan, localPlan, senderVersion) => (
  senderVersion < 9
    && localPlan
    && Object.hasOwn(localPlan, 'seriesDesign')
    && !Object.hasOwn(remotePlan || {}, 'seriesDesign')
    ? { seriesDesign: localPlan.seriesDesign }
    : {}
);

// Everything an older sender cannot represent inside `seriesPlan`, in one
// place: the v4 delivery plan, the v5 plot-point kinds, the v8 evolution
// lenses, and the v9 series design. Returns `remote` BY REFERENCE when there is
// nothing to restore, so the common merge allocates no copy.
const preserveLegacySeriesPlan = (remote, local, senderVersion) => {
  const evolutions = preserveLegacyCharacterEvolutions(remote, local, senderVersion);
  const seriesDesign = preserveLegacySeriesDesign(remote, local, senderVersion);
  if (senderVersion >= 5) {
    return evolutions.characterEvolutions || seriesDesign.seriesDesign !== undefined
      ? { ...remote, ...evolutions, ...seriesDesign }
      : remote;
  }
  const localPlotPoints = new Map((local?.plotPoints || []).map((item) => [item.id, item]));
  return {
    ...remote,
    ...preserveLegacyDeliveryPlan(remote, local, senderVersion),
    plotPoints: (remote?.plotPoints || []).map((item) => ({
      ...item,
      ...(localPlotPoints.has(item.id) ? { kind: localPlotPoints.get(item.id).kind } : {}),
    })),
    // Last, so the key lands where `sanitizeSeriesPlan` puts it — this merge
    // result is persisted without a re-sanitize.
    ...evolutions,
    ...seriesDesign,
  };
};

// What a `fableLoom` sync peer at `senderVersion` can represent of a manifest.
const peerVisualProjection = (manifest, senderVersion) => sanitizeVisualConditioning(manifest, { asSchemaVersion: senderVersion });

// An older peer cannot represent newer scene production fields. When that
// peer wins whole-record LWW after an unrelated edit, retain the local fields
// on nodes that still exist instead of letting its unaware sanitizer clear
// them. A sender at the current schema version's present null remains an
// intentional clear.
export const preserveLegacyVisualProduction = (incoming, local, senderVersion) => {
  if (!local) return incoming;
  // Pre-v6 senders lack preference fields entirely and restore those below.
  const renderSettings = senderVersion >= 6
    ? preserveLegacyRenderPins('fableLoom', senderVersion, incoming.renderSettings, local.renderSettings)
    : incoming.renderSettings;
  const remote = renderSettings === incoming.renderSettings ? incoming : { ...incoming, renderSettings };
  if (senderVersion >= 9) return remote;
  const seriesPlan = preserveLegacySeriesPlan(remote.seriesPlan, local.seriesPlan, senderVersion);
  // Only pre-v7 senders need to rebuild the episode graph.
  if (senderVersion >= 7) {
    return seriesPlan === remote.seriesPlan ? remote : { ...remote, seriesPlan };
  }
  const localEpisodes = new Map(local.episodes.map((episode) => [episode.id, episode]));
  return {
    ...remote,
    ...(senderVersion < 6 ? {
      // v5 peers understand the aspect-ratio format but would strip the
      // provider/model preferences added in v6 during an unrelated update.
      renderSettings: senderVersion < 5 ? local.renderSettings : {
        ...remote.renderSettings,
        ...Object.fromEntries(FABLELOOM_RENDER_PREFERENCE_KEYS
          .filter((key) => Object.hasOwn(local.renderSettings, key))
          .map((key) => [key, local.renderSettings[key]])),
      },
    } : {}),
    ...(senderVersion < 5 ? {
      productionStatus: local.productionStatus,
    } : {}),
    seriesPlan,
    ...(senderVersion < 4 ? {
      protagonistCharacterId: local.protagonistCharacterId,
      protagonistWardrobeId: local.protagonistWardrobeId,
      protagonistWardrobeLocked: local.protagonistWardrobeLocked,
    } : {}),
    episodes: remote.episodes.map((episode) => {
      const localEpisode = localEpisodes.get(episode.id);
      const localNodes = new Map((localEpisode?.nodes || []).map((node) => [node.id, node]));
      return {
        ...episode,
        ...preserveLegacyStoryOutline(episode, localEpisode, senderVersion),
        nodes: episode.nodes.map((node) => {
          const localNode = localNodes.get(node.id);
          return localNode ? {
            ...node,
            ...(senderVersion < 7 ? {
              ...(localNode.shot ? { shot: localNode.shot } : {}),
              ...(senderVersion >= 3 && node.visualCanon ? {
                visualCanon: {
                  ...node.visualCanon,
                  characterAppearances: node.visualCanon.characterAppearances.map((appearance) => {
                    const previous = localNode.visualCanon?.characterAppearances.find((item) => item.characterId === appearance.characterId);
                    return previous?.referenceImage ? { ...appearance, referenceImage: previous.referenceImage } : appearance;
                  }),
                },
              } : {}),
            } : {}),
            ...(senderVersion < 5 ? {
              plotPointId: localNode.plotPointId,
              challengePhase: localNode.challengePhase,
            } : {}),
            ...(senderVersion < 4 ? { protagonistPresence: localNode.protagonistPresence } : {}),
            ...(senderVersion < 3 ? {
              visualCanon: localNode.visualCanon,
            } : {}),
          } : node;
        }),
      };
    }),
  };
};

// An older peer can edit the story but cannot represent v12 request replay
// evidence or v13 canon image fingerprints. Reuse that evidence only for the
// same render and a manifest unchanged in everything the sender represents.
const samePeerManifest = (local, remote, senderVersion) => Boolean(local && remote
  && isDeepStrictEqual(peerVisualProjection(local, senderVersion), remote));
const sameImage = (local, remote) => Boolean(local.image && local.image === remote.image
  && local.imageJobId && local.imageJobId === remote.imageJobId);
const referencesVideo = (node, key) => node.videoHistoryId === key || node.playbackAssets?.entryVideoHistoryId === key
  || node.playbackAssets?.holdLoopVideoHistoryIds?.includes(key) || Object.values(node.playbackAssets?.exitByTransition || {}).includes(key);
const sameNodeRender = (local, remote, senderVersion) => {
  if (local.visualConditioning?.capability?.kind !== 'video') return sameImage(local, remote);
  const localMap = local.playbackAssets?.visualConditioningByAsset || {};
  const remoteMap = remote.playbackAssets?.visualConditioningByAsset || {};
  const matchingKeys = Object.keys(localMap).filter(key => samePeerManifest(local.visualConditioning, peerVisualProjection(localMap[key], senderVersion), senderVersion));
  if (matchingKeys.length) return matchingKeys.some(key => referencesVideo(local, key) && referencesVideo(remote, key)
    && (senderVersion < 3 || samePeerManifest(localMap[key], remoteMap[key], senderVersion)));
  return Boolean(local.videoHistoryId && local.videoHistoryId === remote.videoHistoryId);
};

export const preserveLegacyReplayEvidence = (merged, local, senderVersion, incoming) => {
  if (!local || local.deleted || incoming.deleted || senderVersion >= 13) return merged;
  const localEpisodes = new Map(local.episodes.map(episode => [episode.id, episode]));
  const incomingEpisodes = new Map(incoming.episodes.map(episode => [episode.id, episode]));
  return { ...merged, episodes: merged.episodes.map(episode => {
    const localNodes = new Map((localEpisodes.get(episode.id)?.nodes || []).map(node => [node.id, node]));
    const incomingNodes = new Map((incomingEpisodes.get(episode.id)?.nodes || []).map(node => [node.id, node]));
    return { ...episode, nodes: episode.nodes.map(node => {
      const prior = localNodes.get(node.id);
      const received = incomingNodes.get(node.id);
      if (!prior || !received) return node;
      const priorMap = prior.playbackAssets?.visualConditioningByAsset || {};
      const receivedMap = received.playbackAssets?.visualConditioningByAsset || {};
      const currentMap = node.playbackAssets?.visualConditioningByAsset || {};
      // Before v3 peers could not send a per-asset map. An unchanged image
      // generation or video history id is the evidence for retaining it.
      const peerMap = senderVersion < 3 ? priorMap : receivedMap;
      const sameLatestManifest = senderVersion < 2 || samePeerManifest(prior.visualConditioning, received.visualConditioning, senderVersion);
      const preserved = Object.fromEntries(Object.entries(peerMap).flatMap(([key, manifest]) => {
        const old = priorMap[key];
        const sameRender = old?.capability?.kind === 'image' ? sameImage(prior, received) : referencesVideo(prior, key) && referencesVideo(received, key);
        const isLatest = samePeerManifest(prior.visualConditioning, peerVisualProjection(old, senderVersion), senderVersion);
        const sameManifest = senderVersion < 3 ? (!isLatest || sameLatestManifest) : samePeerManifest(old, manifest, senderVersion);
        return sameRender && sameManifest ? [[key, old]] : [];
      }));
      return {
        ...node,
        ...(sameNodeRender(prior, received, senderVersion) && sameLatestManifest
          ? { visualConditioning: prior.visualConditioning } : {}),
        ...(Object.keys(preserved).length ? {
          playbackAssets: { ...node.playbackAssets, visualConditioningByAsset: { ...currentMap, ...preserved } },
        } : {}),
      };
    }) };
  }) };
};

