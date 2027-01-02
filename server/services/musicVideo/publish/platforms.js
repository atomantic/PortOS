/**
 * Music Video publishing (#9287): WHERE the director posts, and what they
 * learned from posting there.
 *
 * Every platform is opt-in (`settings.musicVideoPublishing.platforms[target]
 * = { enabled, account }`), off until the director turns it on, so the Publish
 * stage never offers to post everywhere. `account` optionally names the
 * handle they post as; adapters that can read the signed-in account refuse a
 * mismatch. Each post they make (or record by hand) can carry a reception
 * rating and notes; `publishHistory` rolls those up across every project so
 * the director, and the copy prompt, can see what landed.
 */
import { hasPublishReceipt } from '../../../lib/musicVideo/musicVideoPublishExports.js';
import { MUSIC_VIDEO_PUBLISH_TARGETS } from '../../../lib/musicVideo/musicVideoValidation.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { getSettings, getSettingsWithStatus, updateSettingsWith } from '../../settings.js';
import { listProjectFields, getProjectsBackendName } from '../projects/projects.js';
import { DISTROKID_REMEMBERED_OPTIONS } from '../../../lib/distrokidGenres.js';
import { mergeCarriedLinks } from '../../../lib/musicVideo/musicVideoCrossLinks.js';

const SETTINGS_KEY = 'musicVideoPublishing';
const RECEPTIONS = ['good', 'mixed', 'poor'];
const RECENT_NOTES = 5;

const cleanAccount = (v) => (typeof v === 'string' ? v.trim().replace(/^@/, '').slice(0, 100) : '') || null;

// Release answers that repeat on every project, kept with the platform so any device refills them.
const REMEMBERED = { distrokid: DISTROKID_REMEMBERED_OPTIONS };
const SONGWRITER_ROLES = ['music', 'lyrics', 'both'];
function cleanDefaults(target, stored) {
  const keys = REMEMBERED[target] || [];
  const source = stored && typeof stored === 'object' ? stored : {};
  const out = {};
  for (const key of keys) {
    const v = typeof source[key] === 'string' ? source[key].trim().slice(0, 100) : '';
    if (!v || (key === 'songwriterRole' && !SONGWRITER_ROLES.includes(v))) continue;
    out[key] = v;
  }
  return out;
}

/** Every target's `{ enabled, account }` (plus `defaults` where answers repeat), defaulting to off. */
function normalizePlatforms(stored) {
  const source = stored && typeof stored === 'object' ? stored : {};
  return Object.fromEntries(MUSIC_VIDEO_PUBLISH_TARGETS.map((target) => {
    const entry = source[target] && typeof source[target] === 'object' ? source[target] : {};
    const platform = { enabled: entry.enabled === true, account: cleanAccount(entry.account) };
    if (target === 'distrokid') platform.fillMandatoryChecks = entry.fillMandatoryChecks === true;
    if (REMEMBERED[target]) platform.defaults = cleanDefaults(target, entry.defaults);
    return [target, platform];
  }));
}

export async function getPublishPlatforms() {
  const settings = await getSettings().catch(() => ({}));
  return normalizePlatforms(settings?.[SETTINGS_KEY]?.platforms);
}

/** Strict snapshot for status summaries: a corrupt read must not mean zero destinations. */
export async function getPublishPlatformsSnapshot() {
  const snapshot = await getSettingsWithStatus().catch(() => null);
  return !snapshot || snapshot.corrupt ? null : normalizePlatforms(snapshot.settings?.[SETTINGS_KEY]?.platforms);
}

/** Merge `{ [target]: { enabled?, account?, defaults? } }` into the saved platforms; resolves the full set. */
export async function updatePublishPlatforms(patch = {}) {
  let next = null;
  await updateSettingsWith((current) => {
    const section = current?.[SETTINGS_KEY] && typeof current[SETTINGS_KEY] === 'object' ? current[SETTINGS_KEY] : {};
    const platforms = normalizePlatforms(section.platforms);
    for (const [target, change] of Object.entries(patch || {})) {
      if (!platforms[target] || !change || typeof change !== 'object') continue;
      if (typeof change.enabled === 'boolean') platforms[target].enabled = change.enabled;
      if (target === 'distrokid' && typeof change.fillMandatoryChecks === 'boolean') {
        platforms[target].fillMandatoryChecks = change.fillMandatoryChecks;
      }
      if ('account' in change) platforms[target].account = cleanAccount(change.account);
      // Per key: a value saves it, an empty one forgets it.
      if (REMEMBERED[target] && change.defaults && typeof change.defaults === 'object') {
        const merged = { ...platforms[target].defaults };
        for (const [key, value] of Object.entries(change.defaults)) {
          if (!REMEMBERED[target].includes(key)) continue;
          if (value == null || value === '') delete merged[key];
          else merged[key] = value;
        }
        platforms[target].defaults = cleanDefaults(target, merged);
      }
    }
    next = platforms;
    return { ...current, [SETTINGS_KEY]: { ...section, platforms } };
  });
  return next;
}

/** Refuse a platform the director has not turned on. */
export function assertPlatformEnabled(platforms, target) {
  if (!platforms?.[target]?.enabled) {
    throw new ServerError(`${target} is not one of your publishing platforms — turn it on under "Release destinations" first`, { status: 409, code: 'PUBLISH_PLATFORM_DISABLED', context: { target } });
  }
}

/** Refuse a draft filled while signed in as someone other than the configured account. */
export function assertAccount(platforms, target, detected) {
  const want = platforms?.[target]?.account;
  const have = cleanAccount(detected);
  if (want && have && want.toLowerCase() !== have.toLowerCase()) {
    throw new ServerError(`The PortOS Browser is signed in to ${target} as @${have}, not @${want} — switch accounts and fill again`, {
      status: 409, code: 'PUBLISH_WRONG_ACCOUNT', context: { target, expected: want, signedInAs: have },
    });
  }
}

/** A post record with only the known fields, or null when `input` names nothing. */
export function normalizePost(existing = {}, input = {}) {
  const post = { ...(existing && typeof existing === 'object' ? existing : {}) };
  if ('url' in input) post.url = typeof input.url === 'string' && input.url.trim() ? input.url.trim() : null;
  if ('reception' in input) post.reception = RECEPTIONS.includes(input.reception) ? input.reception : null;
  // The release's other posts this one links to (cross-links).
  if (Array.isArray(input.links)) post.links = mergeCarriedLinks([], input.links);
  if ('notes' in input) post.notes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim().slice(0, 2000) : null;
  if (!post.postedAt && (post.url || input.posted === true)) post.postedAt = new Date().toISOString();
  if ('reception' in input || 'notes' in input) post.ratedAt = new Date().toISOString();
  return post;
}

/**
 * Per platform, across every project: how many posts, how they were received,
 * and the most recent notes (newest first). Pure over `projects`.
 */
function summarizePublishHistory(projects = []) {
  const history = Object.fromEntries(MUSIC_VIDEO_PUBLISH_TARGETS.map((t) => [t, { posts: 0, good: 0, mixed: 0, poor: 0, notes: [] }]));
  for (const project of projects) {
    const posts = project?.publishKit?.posts;
    if (!posts || typeof posts !== 'object') continue;
    for (const [target, post] of Object.entries(posts)) {
      const h = history[target];
      if (!h || !hasPublishReceipt(post)) continue;
      h.posts += 1;
      if (RECEPTIONS.includes(post.reception)) h[post.reception] += 1;
      if (post.notes || post.reception) h.notes.push({ project: project.name || 'Untitled', reception: post.reception || null, notes: post.notes || '', at: post.ratedAt || post.postedAt || null });
    }
  }
  for (const h of Object.values(history)) {
    h.notes.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    h.notes = h.notes.slice(0, RECENT_NOTES);
  }
  return history;
}

/** Post history per platform across every project (or across `projects` when given). */
export async function publishHistory(projects = null) {
  if (projects) return summarizePublishHistory(projects);
  const videos = await listProjectFields('publishPosts').catch(() => []);
  if (getProjectsBackendName() !== 'postgres') return summarizePublishHistory(videos);
  const { query } = await import('../../../lib/db.js');
  const { rows } = await query(`SELECT id, data->>'name' AS name, data#>'{publishKit,posts}' AS posts,
    data->'versionHistory' AS versions, data->>'inheritedReceiptFrom' AS inherited, data#>'{publishKit,postHistory}' AS history
    FROM media_releases WHERE data#>'{publishKit,posts}' IS NOT NULL OR data ? 'versionHistory'`);
  return summarizePublishHistory([...videos, ...uniqueReleaseReceipts(rows)]);
}

// Pure normalization of release-version snapshots and inherited legacy receipts.
export function uniqueReleaseReceipts(rows) {
  const receipts = new Map();
  for (const row of rows) {
    const versions = [row, ...(row.versions || []).map(version => ({
      name: version.name, posts: version.publishKit?.posts, history: version.publishKit?.postHistory, inherited: version.inheritedReceiptFrom, id: row.id,
    }))];
    for (const { name, posts, history, inherited, id } of versions) for (const [target, post] of [...Object.entries(posts || {}), ...(history || []).map(item => [item.target, item.receipt])]) {
      // Copies of one legacy receipt count once. Prefer the latest rating,
      // then the explicitly inherited copy over its immutable original.
      const key = JSON.stringify([inherited || id, target, post.url ?? null, post.postedAt ?? null]);
      const previous = receipts.get(key);
      const rank = [post.ratedAt || '', inherited ? '1' : '0', id, name || ''].join('|');
      if (!previous || rank > previous.rank) receipts.set(key, { rank, name, publishKit: { posts: { [target]: post } } });
    }
  }
  return [...receipts.values()];
}
