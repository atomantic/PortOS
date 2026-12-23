/**
 * Output-quality signals for the PortOS Metrics report: per source, how much was
 * produced, how much the user judged, how much they approved and how quickly.
 *
 * Aggregates only (the report can leave the machine): the items built here hold
 * timestamps and a verdict, never titles, prompts or text. A window counts the
 * items PRODUCED in it, and every other figure describes that same cohort.
 * METRICS.md defines produced / rated / approved for each source.
 *
 * Derived on read; nothing is persisted. Every source reads strictly and fails
 * on its own as `unavailable`, never as zero.
 */

import { asArray } from '../../lib/arrayUtils.js';
import { median } from '../../lib/borderKey.js';
import { isAgentFeedbackUpdateTarget, isFeedbackRating } from '../../lib/cos/cosAgentFeedback.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const OUTPUT_WINDOW_DAYS = Object.freeze([7, 30]);
const LONGEST_WINDOW_DAYS = Math.max(...OUTPUT_WINDOW_DAYS);
const CUT_REVIEW_STAGES = new Set(['rough-cut', 'final-cut']);

const toMs = (value) => {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The shared rollup. An item is `{ producedAt, approved, feedbackAt }` where
 * `approved` is null while unrated and `feedbackAt` is null when the source did
 * not record when the verdict was given. Rates and medians with nothing to
 * divide are null, never 0.
 */
export function summarizeOutputItems(items, now = new Date()) {
  const nowMs = toMs(now) ?? Date.now();
  const windows = {};
  for (const days of OUTPUT_WINDOW_DAYS) {
    const cohort = asArray(items).filter((item) => {
      const at = toMs(item?.producedAt);
      return at != null && at <= nowMs && nowMs - at <= days * DAY_MS;
    });
    const rated = cohort.filter((item) => typeof item.approved === 'boolean');
    const hours = rated
      .map((item) => {
        const given = toMs(item.feedbackAt);
        return given == null ? null : (given - toMs(item.producedAt)) / HOUR_MS;
      })
      .filter((value) => value != null && value >= 0);
    const medianHours = hours.length ? median(hours) : null;
    windows[`last${days}`] = {
      produced: cohort.length,
      rated: rated.length,
      approvalRatePct: rated.length
        ? Math.round((rated.filter((item) => item.approved).length / rated.length) * 100)
        : null,
      medianFeedbackHours: medianHours == null ? null : Math.round(medianHours * 10) / 10,
    };
  }
  return { status: 'ok', ...windows };
}

/**
 * CoS agent runs the user can rate (completed user-task runs). Live state is
 * freshest but keeps an archived rating it does not carry itself.
 */
export function summarizeCosAgentRuns({ archived = [], live = [], now }) {
  const byId = new Map();
  for (const run of asArray(archived)) if (run?.id) byId.set(run.id, run);
  for (const agent of asArray(live)) {
    if (!agent?.id || !isAgentFeedbackUpdateTarget(agent)) continue;
    const feedback = isFeedbackRating(agent.feedback?.rating) ? agent.feedback : byId.get(agent.id)?.feedback;
    byId.set(agent.id, { id: agent.id, completedAt: agent.completedAt, feedback });
  }
  return summarizeOutputItems([...byId.values()].map((run) => {
    const rated = isFeedbackRating(run.feedback?.rating);
    return {
      producedAt: run.completedAt,
      approved: rated ? run.feedback.rating === 'positive' : null,
      feedbackAt: rated ? run.feedback.submittedAt : null,
    };
  }), now);
}

/**
 * Layered Intelligence proposals: the user rates one by merging or closing it.
 * An `observed` outcome time is only the reconcile clock, so it dates nothing.
 */
export function summarizeCosProposals({ records = [], now }) {
  return summarizeOutputItems(asArray(records).map((record) => ({
    producedAt: record?.filedAt,
    approved: record?.outcome ? record.outcome === 'merged' : null,
    feedbackAt: record?.outcome && record.outcomeAtSource !== 'observed' ? record.outcomeAt : null,
  })), now);
}

/** Persistent Mind completed wakes plus research drafts, with the owner's thumbs. */
export function summarizePersistentMind({ events = [], drafts = [], now }) {
  const wakes = new Map();
  const wakeRatings = new Map();
  const draftRatings = new Map();
  for (const event of asArray(events)) {
    if (event?.kind === 'mind.turn.completed' && event.turnId) {
      wakes.set(event.turnId, event.at);
      continue;
    }
    const feedback = event?.kind === 'mind.annotation.accepted' ? event.data?.outputFeedback : null;
    if (!feedback || !['positive', 'negative'].includes(feedback.rating)) continue;
    const [ratings, key] = feedback.kind === 'wake' ? [wakeRatings, event.turnId] : [draftRatings, feedback.target];
    if (!key) continue;
    // Events arrive in sequence order: the latest verdict wins, the first one dates it.
    ratings.set(key, { approved: feedback.rating === 'positive', feedbackAt: ratings.get(key)?.feedbackAt ?? event.at });
  }
  const item = (producedAt, verdict) => ({
    producedAt, approved: verdict?.approved ?? null, feedbackAt: verdict?.feedbackAt ?? null,
  });
  return summarizeOutputItems([
    ...[...wakes].map(([turnId, at]) => item(at, wakeRatings.get(turnId))),
    ...asArray(drafts).map((draft) => item(draft?.timestamp, draftRatings.get(draft?.metadata?.renderId))),
  ], now);
}

const projectCutIds = (project) => [...new Set([
  ...asArray(project?.videoCutHistory).map((cut) => cut?.videoId),
  project?.videoRoughCut?.videoId,
  project?.videoFinalCut?.videoId,
  project?.finalVideoId,
].filter(Boolean))];

const reviewVerdicts = (project) => {
  const review = project?.videoReview || {};
  return [...Object.values(review.decisions || {}), ...asArray(review.feedback), ...asArray(review.revisionRequests)]
    .map((entry) => {
      if (!entry || !CUT_REVIEW_STAGES.has(entry.stage)) return null;
      const approved = entry.action === 'approve' ? true
        : entry.action === 'request-revision' ? false
          : entry.rating === 'up' ? true : entry.rating === 'down' ? false : null;
      const at = toMs(entry.at);
      return approved == null || at == null ? null : { approved, at };
    })
    .filter(Boolean)
    .sort((a, b) => a.at - b.at);
};

/**
 * Creative Director video cuts outside commissions. A review verdict belongs to
 * the newest cut that existed when it was given; a good/bad media rating on the
 * cut counts when there is no review verdict (and carries no rating time).
 */
export function summarizeCreativeDirector({ projects = [], cutTimes = new Map(), ratings = new Map(), now }) {
  const items = [];
  for (const project of asArray(projects)) {
    const cuts = projectCutIds(project)
      .map((videoId) => ({ videoId, at: toMs(cutTimes.get(`video:${videoId}`)) }))
      .filter((cut) => cut.at != null)
      .sort((a, b) => a.at - b.at);
    const verdicts = reviewVerdicts(project);
    cuts.forEach((cut, index) => {
      const until = cuts[index + 1]?.at ?? Infinity;
      const mine = verdicts.filter((verdict) => verdict.at >= cut.at && verdict.at < until);
      const rating = ratings.get(`video:${cut.videoId}`);
      items.push({
        producedAt: new Date(cut.at).toISOString(),
        approved: mine.length ? mine[mine.length - 1].approved : rating ? rating === 'good' : null,
        feedbackAt: mine.length ? new Date(mine[0].at).toISOString() : null,
      });
    });
  }
  return summarizeOutputItems(items, now);
}

/**
 * Media Gen renders with a good/bad rating. An annotation's `updatedAt` moves on
 * every star or note edit, so there is no rating time and no median.
 */
export function summarizeMediaGen({ assets = [], excluded = new Set(), ratings = new Map(), now }) {
  return summarizeOutputItems(asArray(assets)
    .filter((asset) => asset?.mediaKey && !asset.upload && !excluded.has(asset.mediaKey))
    .map((asset) => ({
      producedAt: asset.createdAt,
      approved: ratings.has(asset.mediaKey) ? ratings.get(asset.mediaKey) === 'good' : null,
      feedbackAt: null,
    })), now);
}

async function readCosAgentRuns({ since, now }) {
  const [{ scanArchivedAgents }, { loadState }] = await Promise.all([
    import('../cos/cosArchivedAgentScan.js'),
    import('../cos/cosState.js'),
  ]);
  // Date buckets are UTC completion days, so only the window's records are read.
  const sinceDay = since.toISOString().slice(0, 10);
  const [{ byId, unreadable }, state] = await Promise.all([
    scanArchivedAgents({ since: sinceDay }),
    loadState(),
  ]);
  if (unreadable) throw new Error(`${unreadable} archived run(s) unreadable`);
  const archived = [...byId.values()].filter((entry) => entry.date >= sinceDay && entry.ratable).map((entry) => entry.ratable);
  const live = Object.entries(state.agents).map(([id, agent]) => ({ ...agent, id: agent.id || id }));
  return summarizeCosAgentRuns({ archived, live, now });
}

async function readCosProposals({ now }) {
  const { outcomesStore } = await import('../layeredIntelligenceOutcomes.js');
  const { records, failedIds } = await outcomesStore().loadAllResult();
  if (failedIds.length) throw new Error(`${failedIds.length} proposal record(s) unreadable`);
  return summarizeCosProposals({ records, now });
}

async function readResearchDrafts() {
  const { getNotifications, NOTIFICATION_TYPES } = await import('../notifications.js');
  return getNotifications({ type: NOTIFICATION_TYPES.MIND_RESEARCH_READY, includeHidden: true });
}

async function readPersistentMind({ now }) {
  const { loadConfig } = await import('../cos/cosState.js');
  const config = await loadConfig();
  if (config.persistentMindProfile?.enabled !== true) return { status: 'disabled' };
  const { readPersistentMindHistory } = await import('../agent/agentRunEventLog.js');
  const [events, drafts] = await Promise.all([readPersistentMindHistory(), readResearchDrafts()]);
  return summarizePersistentMind({ events, drafts, now });
}

/** Own (this user's, this install's) good/bad ratings for the given media keys. */
async function readRatings(keys) {
  if (!keys.length) return new Map();
  const { listAnnotations } = await import('../mediaAnnotations.js');
  const annotations = await listAnnotations({ keys });
  return new Map(Object.entries(annotations)
    .filter(([, entry]) => entry.own?.rating)
    .map(([key, entry]) => [key, entry.own.rating]));
}

/**
 * The inputs both media blocks share: recent index rows, the live non-commission
 * projects, and every asset a commission produced (already counted under
 * `creativeCommissions`, deleted projects included).
 */
async function readMediaInputs({ since }) {
  const [{ listAssetStampsSince }, { listCommissions }, { listProjects }, collections] = await Promise.all([
    import('../mediaAssetIndex/db.js'),
    import('../creativeCommissions/store.js'),
    import('../creativeDirector/local.js'),
    import('../mediaCollections.js'),
  ]);
  const [assets, commissions, projects, allCollections] = await Promise.all([
    listAssetStampsSince(since),
    listCommissions({ strict: true }),
    listProjects({ includeDeleted: true }),
    collections.listCollections({ includeDeleted: true, requireComplete: true }),
  ]);
  const runProjectIds = new Set(asArray(commissions)
    .flatMap((commission) => asArray(commission?.runs).map((run) => run?.projectId))
    .filter(Boolean));
  const isCommissioned = (project) => Boolean(project.commissionId) || runProjectIds.has(project.id);
  const commissioned = projects.filter(isCommissioned);
  const collectionIds = new Set([
    ...commissioned.map((project) => project.collectionId),
    ...asArray(commissions).map((commission) => commission?.id && collections.commissionCollectionId(commission.id)),
  ].filter(Boolean));
  const commissionKeys = new Set([
    ...allCollections.filter((collection) => collectionIds.has(collection.id))
      .flatMap((collection) => asArray(collection.items).map((entry) => collections.itemKey(entry))),
    ...commissioned.flatMap((project) => [
      ...projectCutIds(project),
      ...asArray(project.treatment?.scenes).map((scene) => scene?.renderedJobId),
    ].filter(Boolean).map((id) => `video:${id}`)),
  ]);
  return {
    assets,
    commissionKeys,
    projects: projects.filter((project) => !project.deleted && !isCommissioned(project)),
  };
}

async function readCreativeDirector({ media, now }) {
  const { assets, projects } = await media;
  const cutTimes = new Map(assets.map((asset) => [asset.mediaKey, asset.createdAt]));
  const keys = projects.flatMap(projectCutIds).map((id) => `video:${id}`).filter((key) => cutTimes.has(key));
  return summarizeCreativeDirector({ projects, cutTimes, ratings: await readRatings(keys), now });
}

async function readMediaGen({ media, now }) {
  const { assets, commissionKeys, projects } = await media;
  // Cuts are judged as Creative Director output, not a second time here.
  const excluded = new Set([...commissionKeys, ...projects.flatMap(projectCutIds).map((id) => `video:${id}`)]);
  const ratings = await readRatings(assets.map((asset) => asset.mediaKey).filter((key) => !excluded.has(key)));
  return summarizeMediaGen({ assets, excluded, ratings, now });
}

const settle = (source, read) => read.catch((error) => {
  console.log(`⚠️ PortOS metrics: ${source} outputs unavailable (${error?.message || error})`);
  return { status: 'unavailable', reason: `${source}-read-failed` };
});

export async function getOutputMetrics({ now = new Date() } = {}) {
  const nowDate = new Date(now);
  const since = new Date(nowDate.getTime() - LONGEST_WINDOW_DAYS * DAY_MS);
  const media = readMediaInputs({ since });
  // Both media blocks await it; this keeps an early rejection from going unhandled.
  media.catch(() => {});
  const sources = {
    cosAgentRuns: readCosAgentRuns({ since, now: nowDate }),
    cosProposals: readCosProposals({ now: nowDate }),
    persistentMind: readPersistentMind({ now: nowDate }),
    creativeDirector: readCreativeDirector({ media, now: nowDate }),
    mediaGen: readMediaGen({ media, now: nowDate }),
  };
  const entries = await Promise.all(Object.entries(sources)
    .map(async ([source, read]) => [source, await settle(source, read)]));
  return Object.fromEntries(entries);
}
