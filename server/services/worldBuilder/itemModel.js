/** Read the published Blender build and its matching pictures and findings, independent of the last attempt. */
import { isModelStale } from '../../lib/catalog/catalogSurfaceMaps.js';

export async function itemModel(ref, jobs, media, views) {
  if (!ref.blenderModelId) return null;
  const { requireBlenderModel } = await import('../blenderModels/models.js');
  const model = await requireBlenderModel(ref.blenderModelId).catch((error) => {
    if (error.status !== 404 && error.code !== 'NOT_FOUND') throw error;
    return null;
  });
  const buildId = model?.publishedBuildId;
  if (!buildId) return null;
  const builds = (model.builds || []).filter((b) => b.status === 'complete' && b.publishable);
  const reviews = builds.length ? await import('../blenderModels/review.js') : null;
  const rendered = (await reviews?.presentBlenderModelReviews(model))?.find((r) => r.buildId === buildId);
  const job = jobs.findLast((j) => j.blenderModelId === model.id && j.publishedBuildId === buildId);
  const review = job?.attempts?.find((a) => a.buildId === buildId)?.review;
  const saved = ref.publishedBuildId === buildId ? ref.modelMediaKey : job?.modelMediaKey;
  const file = media.find((m) => m.mediaKey === saved);
  const picture = (name) => `/api/blender-models/${encodeURIComponent(model.id)}/builds/${encodeURIComponent(buildId)}/review/${encodeURIComponent(name)}?v=${encodeURIComponent(rendered.renderedAt)}`;
  return {
    id: model.id, buildId, shared: Boolean(ref.modelShared),
    renders: Object.fromEntries((rendered?.views || []).map((view) => [view, picture(`${view}-textured.png`)])),
    // One picture of everything it can do, a row for each action.
    movement: rendered?.actions?.length ? { picture: picture(reviews.ACTION_SHEET), actions: rendered.actions } : null,
    needsCopy: !ref.modelShared && ref.pendingCopy?.buildId === buildId,
    stale: !ref.modelShared && isModelStale(file, views),
    checked: Boolean(review?.verdict), findings: review?.findings || [],
    earlier: ref.modelShared ? [] : builds.filter((b) => b.id !== buildId).map((b) => ({ id: b.id, date: b.finishedAt || b.startedAt })),
  };
}
