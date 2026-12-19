/** Per-model image weight download and structural integrity status, shared by Image Gen and the Setup guide. */
import { usesMossSwift } from '../../lib/image/imageRuntimeRemedies.js';
import { mossModelCacheStatus } from './mossWeights.js';
import { requiredRepoSpecsForModel, imageModelDownloadTargets } from '../../lib/mediaModels.js';
import { inspectModelCache, verifyModelCache, aggregateVerifies, verifyCachedRepoFiles } from '../../lib/hfCache.js';

// Per-model download status. Returns `[{ id, repo, cached, sizeBytes }]` so
// the form can show an inline "Available" or "Download" badge next to the
// model picker — without waiting until a render to discover a multi-GB HF
// download. Models without a known HF repo (typically third-party custom
// entries with `runner: 'mflux'` and a non-default name) report
// `cached: null` so the UI can render "unknown" rather than a misleading
// "not downloaded" state. Lazy generation still works regardless of badge.
// A model pinned to exact files in aggregate repos is checked file by file at
// its pinned revision; a whole-repo inspection would call a partial snapshot of
// the repo's other layouts "cached".
export const verifyPinnedTargets = (targets, deep = false) =>
  Promise.all(targets.map((t) => verifyCachedRepoFiles(t.repo, t.only, { deep, revision: t.revision })));

export const imageModelCacheStatus = async (m) => {
  if (usesMossSwift(m)) return mossModelCacheStatus(m.id);
  const targets = imageModelDownloadTargets(m);
  if (targets) {
    const verifies = await verifyPinnedTargets(targets);
    const requiredRepos = targets.map((t) => t.repo);
    const cached = verifies.every((v) => v.status === 'ok');
    return {
      id: m.id, repo: requiredRepos[0], cached, requiredRepos,
      sizeBytes: verifies.reduce((sum, v) => sum + (v.sizeBytes || 0), 0),
      pendingRepos: requiredRepos.filter((_, i) => verifies[i].status !== 'ok'),
      integrity: cached ? aggregateVerifies(verifies) : null,
    };
  }
  const required = requiredRepoSpecsForModel(m);
  if (!required) return { id: m.id, repo: null, cached: null, sizeBytes: 0 };
  const inspections = await Promise.all(required.map(({ repo, revision }) => inspectModelCache(repo, { revision })));
  const cached = inspections.every((i) => i.cached);
  const sizeBytes = inspections.reduce((sum, i) => sum + (i.sizeBytes || 0), 0);
  const requiredRepos = required.map(({ repo }) => repo);
  const pendingRepos = requiredRepos.filter((_, i) => !inspections[i].cached);
  // Integrity is only meaningful for repos that finished downloading — run
  // the cheap structural check across every cached required repo and report
  // the worst result, so a corrupt aux encoder still surfaces a Repair state.
  const integrity = cached ? aggregateVerifies(await Promise.all(required.map(({ repo, revision }) => verifyModelCache(repo, { revision })))) : null;
  return { id: m.id, repo: requiredRepos[0], cached, sizeBytes, requiredRepos, pendingRepos, integrity };
};
