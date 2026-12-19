/**
 * Video Gen — HuggingFace cache verify/repair engine.
 *
 * Enumerates every weight / text-encoder / IC-LoRA repo a video model needs,
 * keys them, runs shallow and deep integrity verification, and drives repair.
 * No HTTP surface: the video-gen routes are the current callers, but the media
 * job queue and maintenance scripts can reach the same answers without pulling
 * in an Express router.
 *
 * Sits beside runtimes.js / runtimeInstaller.js, which answer the same
 * "is this install ready to render" question from the Python side.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { repoForModel, getTextEncoderSpec, isHfRepoId } from '../../lib/mediaModels.js';
import { IC_LORA_WEIGHT_KEYS, icLoraSpecByKey, icLoraRepos } from '../../lib/icLoraWeights.js';
import { downloadableVideoTextEncoders, downloadableVideoTextEncoder } from '../../lib/video/videoTextEncoders.js';
import { isPinnedMiniMaxH3SpeedProfile } from '../../lib/minimaxH3SpeedProfiles.js';
import {
  inspectModelCache, verifyModelCache, repairModelCache,
  verifyCachedRepoFiles, repairCachedRepoFiles, summarizeVerify, aggregateVerifies,
  isHfCommit, isSafeHfRepoRelativePath,
} from '../../lib/hfCache.js';
import { verifyPinnedHfCache, repairPinnedHfCache } from '../hfPinnedCache.js';
// Straight from the catalog leaf so this module does not pull in the render engine.
import { listVideoModels } from './modelCatalog.js';

// One definition of "a valid `only` list" for every download target this file
// builds — model repos, their required weights, and the substitutable prompt
// conditioners. `owner` is only used to name the offender in the error, so a
// conditioner entry can pass its own registry id.
const safeOnlyList = (owner, files, label) => {
  const only = Array.isArray(files) ? files.filter((file) => typeof file === 'string' && file.length > 0) : [];
  if (only.some((file) => !isSafeHfRepoRelativePath(file))) {
    throw new ServerError(
      `${owner} has an unsafe ${label} path. Use repo-relative POSIX filenames only.`,
      { status: 500, code: 'VIDEO_MODEL_MISCONFIGURED' },
    );
  }
  return only;
};

const videoModelLabel = (model) => `Video model "${model?.id}"`;

export const speedProfileDownloadTarget = (model, profileId) => {
  const profile = model?.speedProfiles?.find((p) => p?.id === profileId);
  if (!isPinnedMiniMaxH3SpeedProfile(model, profile)) {
    throw new ServerError('This model does not offer that downloadable speed profile.', { status: 400, code: 'VIDEO_SPEED_PROFILE_UNSUPPORTED' });
  }
  const adapter = profile.adapter;
  return { repo: adapter.repo, revision: adapter.revision, only: [adapter.file, ...Object.keys(adapter.supportFiles || {})] };
};

export const modelDownloadTargets = (model, { speedProfileId } = {}) => {
  if (speedProfileId) return [speedProfileDownloadTarget(model, speedProfileId)];
  const repo = repoForModel(model);
  if (!repo) return [];
  // `repoFiles` narrows the model's OWN repo to an explicit file list, the way
  // `requiredWeights[].files` already does for a secondary repo. It is required
  // — not an optimization — whenever the model's repo is an aggregate that
  // holds more than the one component set the runner loads: MiniMax H3 ships
  // its diffusers layout, a second transformer partition and the original
  // non-diffusers layout in one ~498 GB repo, so the default whole-snapshot
  // target would pull 3.5x what the render path can use. Absent (every other
  // model) still means "snapshot the repo". Video Gen uses exact file lists
  // for scoped targets, so download, status and render verify the same set.
  const targets = [{
    repo,
    revision: model?.revision || null,
    only: safeOnlyList(videoModelLabel(model), model?.repoFiles, 'repo-file'),
  }];
  for (const dep of Array.isArray(model?.requiredWeights) ? model.requiredWeights : []) {
    if (typeof dep?.repo !== 'string') continue;
    const only = safeOnlyList(videoModelLabel(model), dep.files, 'required-weight');
    if (only.length > 0) targets.push({ repo: dep.repo, revision: dep.revision || null, only });
  }
  return targets;
};

// One download target per substitutable prompt conditioner. Each names an
// explicit file list inside a repo that holds more than the loader can use —
// quantizations and generation tails in a repack, or the language layers past
// the conditioning depth in an upstream checkpoint — so these are ALWAYS scoped
// to `only: entry.files`. A repo-wide snapshot would pull ~130 GB of unusable
// variants for the repack and ~10 GB of never-built layers for the upstream one.
export const textEncoderDownloadTarget = (entry) => ({
  repo: entry.repo,
  revision: entry.revision || null,
  only: safeOnlyList(`Text encoder "${entry.id}"`, entry.files, 'weight-file'),
});
// Paired with its entry so the status lane can project the registry fields
// (label, size) alongside the cache verdict without a second lookup.
export const textEncoderDownloadTargets = () => downloadableVideoTextEncoders()
  .map((entry) => ({ entry, target: textEncoderDownloadTarget(entry) }));

export const targetKey = (target) => `${target.repo}@${target.revision || 'latest'}::${target.only.join(',')}`;
const targetVerifyOptions = (target, deep) => ({
  deep,
  ...(target.revision ? { revision: target.revision } : {}),
});
export const verifyDownloadTarget = (target, { deep = false, verifyPinned = target.verifyPinned } = {}) => {
  if (verifyPinned && isHfCommit(target.revision)) {
    return verifyPinnedHfCache(target.repo, { revision: target.revision, only: target.only, integrity: true, deep });
  }
  return target.only.length > 0
    ? verifyCachedRepoFiles(target.repo, target.only, targetVerifyOptions(target, deep))
    : verifyModelCache(target.repo, targetVerifyOptions(target, deep));
};
export const repairDownloadTarget = (target, { deep = false } = {}) => {
  if (target.verifyPinned && isHfCommit(target.revision)) {
    return repairPinnedHfCache(target.repo, { revision: target.revision, only: target.only, deep });
  }
  return target.only.length > 0
    ? repairCachedRepoFiles(target.repo, target.only, targetVerifyOptions(target, deep))
    : repairModelCache(target.repo, targetVerifyOptions(target, deep));
};

export async function requirePinnedVideoModelCache(model) {
  const targets = modelDownloadTargets(model).filter(target => isHfCommit(target.revision));
  const checks = await Promise.all(targets.map(target => verifyDownloadTarget(target, { verifyPinned: true })));
  if (checks.some(check => !check.cached)) {
    throw new ServerError(`Finish downloading ${model.name || model.id} in Video Gen before rendering.`, {
      status: 400, code: 'VIDEO_MODEL_DOWNLOAD_REQUIRED',
    });
  }
}

// Resolve the repo set an integrity scan should cover. A specific `modelId`
// scopes to that model's repo; no modelId scans every model repo plus the
// shared text encoder.
export const reposToVerify = (modelId) => {
  const modelTargets = model => modelDownloadTargets(model).map(target => ({ ...target, verifyPinned: true }));
  if (modelId) {
    const m = listVideoModels().find((x) => x.id === modelId);
    return m ? modelTargets(m) : [];
  }
  const targets = listVideoModels().flatMap(modelTargets);
  const encoder = getTextEncoderSpec();
  if (isHfRepoId(encoder.repo)) targets.push({ ...encoder, only: [] });
  // Substitutable prompt conditioners are single pinned files the render path
  // depends on, so an unscoped scan must reach them too — a truncated one
  // otherwise only surfaces as a load failure minutes into a render.
  targets.push(...textEncoderDownloadTargets().map(({ target }) => target));
  // IC-LoRA remix weights are separate HF pulls that the render path depends
  // on, so an unscoped integrity scan must cover them too — otherwise a
  // corrupt IC weight only surfaces as a garbled render.
  targets.push(...icLoraRepos().map((repo) => ({ repo, only: [] })));
  const unique = new Map();
  for (const target of targets) {
    const key = targetKey(target);
    if (target.verifyPinned || !unique.has(key)) unique.set(key, target);
  }
  return [...unique.values()];
};

// Cache + integrity for one HF repo, in the `{ cached, sizeBytes, integrity }`
// shape every download badge consumes. The integrity check only runs for a repo
// that's actually downloaded — a not-yet-cached repo gets the Download badge,
// not a Repair banner. Shared by all three lanes of /models/status so the
// badge semantics can't drift between models, the encoder, and IC weights.
export const repoCacheStatus = async (repo, revision = null) => {
  const options = revision ? { revision } : undefined;
  const { cached, sizeBytes } = await inspectModelCache(repo, options);
  return { cached, sizeBytes, integrity: cached ? summarizeVerify(await verifyModelCache(repo, options)) : null };
};

// Per-model download status — see /api/image-gen/models/status for the
// shape contract.
export const modelCacheStatus = async (model, cache = null) => {
  const targets = modelDownloadTargets(model);
  if (targets.length === 0) return { repo: null, cached: null, sizeBytes: 0, integrity: null };
  const readTarget = (target) => {
    if (!cache) return verifyDownloadTarget(target, { verifyPinned: true });
    const key = targetKey(target);
    if (!cache.has(key)) cache.set(key, verifyDownloadTarget(target, { verifyPinned: true }));
    return cache.get(key);
  };
  const verifies = await Promise.all(targets.map(readTarget));
  const missingFileCount = verifies.reduce((sum, verify) => sum + (verify.missingFileCount || 0), 0);
  const integrity = aggregateVerifies(verifies);
  const h3Profiles = model?.speedProfiles?.filter((profile) => isPinnedMiniMaxH3SpeedProfile(model, profile)) || [];
  const speedProfiles = await Promise.all(h3Profiles.map(async (profile) => {
    const verified = await verifyDownloadTarget(speedProfileDownloadTarget(model, profile.id), { verifyPinned: true });
    return { id: profile.id, repo: profile.adapter.repo,
      cached: verified.status === 'ok', sizeBytes: verified.sizeBytes, integrity: summarizeVerify(verified),
      status: verified.status, missingFileCount: verified.missingFileCount };
  }));
  return {
    repo: targets[0].repo,
    requiredRepos: [...new Set(targets.map((target) => target.repo))],
    cached: verifies.every((verify) => verify.status === 'ok'),
    sizeBytes: verifies.reduce((sum, verify) => sum + (verify.sizeBytes || 0), 0),
    status: missingFileCount ? 'partial' : verifies.some(verify => verify.status === 'unverified') ? 'unverified' : integrity.status,
    missingFileCount,
    integrity,
    ...(speedProfiles ? { speedProfiles } : {}),
  };
};

// Weight key → IC-LoRA spec, for the download/verify/repair endpoints. Keyed by
// `icLoraWeightKey`: the PortOS remix mode ('ic-control', …) the client also puts
// in the render payload, or the registry id for a weight that is provisioned but
// is not a remix mode (the LTX-2.5 upscale adapter). This is the PROVISIONING
// lookup, so it deliberately spans the whole registry — the render path uses
// icLoraSpecForMode, which resolves remix modes only.
export const icLoraSpecFromParam = (key) => {
  const spec = icLoraSpecByKey(key);
  if (!spec) {
    throw new ServerError(
      `Unknown IC-LoRA weight: ${key} (expected one of ${IC_LORA_WEIGHT_KEYS.join(', ')})`,
      { status: 404, code: 'IC_LORA_UNKNOWN_MODE' },
    );
  }
  return spec;
};

// Registry id → substitutable prompt-conditioner entry (lib/video/videoTextEncoders.js).
export const textEncoderFromParam = (id) => {
  const entry = downloadableVideoTextEncoder(id);
  if (!entry) {
    const known = downloadableVideoTextEncoders().map((e) => e.id);
    throw new ServerError(
      `Unknown text encoder: ${id}${known.length ? ` (expected one of ${known.join(', ')})` : ''}`,
      { status: 404, code: 'VIDEO_TEXT_ENCODER_UNKNOWN' },
    );
  }
  return entry;
};
