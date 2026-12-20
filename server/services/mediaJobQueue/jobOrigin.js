// Which app, project and shot a media job belongs to, read from the job's own
// params tags. Ids and enum values only: never prompt text, so the envelope is
// safe on the public projection and as a list/clear filter. One table row per
// app tag; a new app adds a row here and nowhere else.
const bounded = (value) => (typeof value === 'string' && value && value.length <= 128 ? value : undefined);
const pick = (entries) => Object.fromEntries(entries.filter(([, value]) => value !== undefined));

const ORIGIN_APPS = [
  {
    app: 'music-video',
    tagKey: 'musicVideo',
    build: (tag) => {
      const projectId = bounded(tag.projectId);
      if (!projectId) return null;
      return pick([
        ['projectId', projectId],
        ['sceneId', bounded(tag.sceneId)],
        ['slot', ['start', 'end'].includes(tag.slot) ? tag.slot : undefined],
        ['castKey', bounded(tag.castKey)],
        ['tier', ['draft', 'final'].includes(tag.tier) ? tag.tier : undefined],
      ]);
    },
  },
];

export function jobOrigin(job) {
  for (const { app, tagKey, build } of ORIGIN_APPS) {
    const tag = job?.params?.[tagKey];
    if (!tag || typeof tag !== 'object') continue;
    const fields = build(tag);
    if (fields) return { app, ...fields };
  }
  return null;
}

// List/clear filter: a job matches when its origin carries every requested id.
export function jobMatchesOrigin(job, { projectId, sceneId } = {}) {
  if (!projectId && !sceneId) return true;
  const origin = jobOrigin(job);
  if (!origin) return false;
  return (!projectId || origin.projectId === projectId) && (!sceneId || origin.sceneId === sceneId);
}
