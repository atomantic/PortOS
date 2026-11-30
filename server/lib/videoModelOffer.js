/**
 * Shipped local video models PortOS offers only once their weights are on disk, and the picker list and default that follow from that.
 *
 * These entries stay renderable, so an install that already downloaded one keeps
 * its history, projects and picker entry. They are no longer offered for a fresh
 * download because better local options exist for the same work: LTX-2.5
 * supersedes the LTX-2.3 rows, and FastMetal is text-to-video only (no start
 * frame or references). Keyed by id AND shipped repo, so an entry the user
 * repointed at another repo is their own model and is always offered.
 *
 * A read-time rule, not a stored field: persisting it into data/media-models.json
 * would freeze today's list where no later correction could reach it.
 */

export const INSTALLED_ONLY_VIDEO_MODELS = Object.freeze({
  ltx23_unified: 'notapalindrome/ltx23-mlx-av',
  ltx23_distilled_q4: 'notapalindrome/ltx23-mlx-av-q4',
  ltx23_dgrauet_q4: 'dgrauet/ltx-2.3-mlx-q4',
  ltx23_dgrauet_q8: 'dgrauet/ltx-2.3-mlx-q8',
  fastmetal_1_3b_qad: 'FastVideo/FastMetal-1.3B-QAD',
  fastmetal_5b_qad: 'FastVideo/FastMetal-5B-QAD',
  fastmetal_14b_qad: 'FastVideo/FastMetal-14B-QAD',
});

/** Whether `model` is a shipped entry offered only when its weights are already present. */
export const isInstalledOnlyVideoModel = (model) => !!model
  && typeof model.id === 'string'
  && Object.hasOwn(INSTALLED_ONLY_VIDEO_MODELS, model.id)
  && model.repo === INSTALLED_ONLY_VIDEO_MODELS[model.id];

/**
 * The models a picker offers: every model except an installed-only one whose
 * weights are absent. `isPresent(model)` resolves true when any snapshot of the
 * model's repo exists locally, so a partial download stays visible to finish or
 * delete. A presence probe that throws counts as present: hiding a model the
 * user may own is worse than offering one they can't render.
 */
export const offeredVideoModels = async (models, isPresent) => {
  const list = Array.isArray(models) ? models : [];
  const keep = await Promise.all(list.map(async (model) => {
    if (!isInstalledOnlyVideoModel(model)) return true;
    return Promise.resolve().then(() => isPresent(model)).then(Boolean, () => true);
  }));
  return list.filter((_, i) => keep[i]);
};

/**
 * The picker default: `defaultId` unless it names a model `offered` dropped from
 * `all`, in which case the first offered model that fits this machine
 * (`isCompatible`), else the first offered model, else `defaultId`.
 */
export const offeredVideoDefault = (defaultId, all, offered, isCompatible = () => true) => {
  const hidden = all.some((model) => model.id === defaultId) && !offered.some((model) => model.id === defaultId);
  if (!hidden) return defaultId;
  return (offered.find(isCompatible) || offered[0])?.id ?? defaultId;
};
