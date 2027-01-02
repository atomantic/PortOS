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
        ['shotNumber', Number.isInteger(tag.shotNumber) && tag.shotNumber > 0 && tag.shotNumber < 100000 ? tag.shotNumber : undefined],
        ['slot', ['start', 'end'].includes(tag.slot) ? tag.slot : undefined],
        // Cast & Sets renders tag `castAndSets: { key, … }`; an older or hand-built tag may carry `castKey`.
        ['castKey', bounded(tag.castAndSets?.key) ?? bounded(tag.castKey)],
        ['tier', ['draft', 'final'].includes(tag.tier) ? tag.tier : undefined],
      ]);
    },
  },
  {
    app: 'film',
    tagKey: 'filmShot',
    build: (tag) => {
      const workId = bounded(tag.workId);
      const shotId = bounded(tag.shotId);
      return workId && shotId ? { workId, shotId } : null;
    },
  },
  {
    app: 'storyboard',
    tagKey: 'storyboardPanelRender',
    build: (tag) => {
      const storyboardId = bounded(tag.storyboardId);
      const panelId = bounded(tag.panelId);
      return storyboardId && panelId ? { storyboardId, panelId } : null;
    },
  },
  {
    app: 'mood-board',
    tagKey: 'moodBoardRender',
    build: (tag) => {
      const boardId = bounded(tag.boardId);
      const itemId = bounded(tag.itemId);
      return boardId && itemId ? { boardId, itemId } : null;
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

// True when `jobId` is this job, or one that this job replaced through Retry.
export function isJobOrItsRetry(job, jobId) {
  if (!jobId) return false;
  return job?.id === jobId || (Array.isArray(job?.params?.retryOf) && job.params.retryOf.includes(jobId));
}

// List/clear filter: a job matches when its origin carries every requested id.
export function jobMatchesOrigin(job, { projectId, sceneId, workId } = {}) {
  if (!projectId && !sceneId && !workId) return true;
  const origin = jobOrigin(job);
  if (!origin) return false;
  return (!projectId || origin.projectId === projectId)
    && (!sceneId || origin.sceneId === sceneId)
    && (!workId || origin.workId === workId);
}
