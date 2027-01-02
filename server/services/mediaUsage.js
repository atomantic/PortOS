/**
 * Where each gallery image and video is used: music video shots, Film takes,
 * storyboards, Casting / Environments / Objects records, universes, mood boards and every
 * other creative record that names a media file.
 *
 * The index is keyed like Media History cards (`image:<filename>`,
 * `video:<historyId>`). Each record's JSON is walked for strings that name a
 * media file (a bare filename, an app path such as `/data/images/<file>`, a
 * `<kind>:<ref>` media key or a video history id), so a new field holding a
 * file is covered without registering it here. Snapshot and pool fields
 * (unused takes, revisions, histories) are not uses and are skipped; a record
 * that names its chosen take with `selectedTakeId` (a storyboard panel) still
 * counts that one take. Those other takes are the index's `candidates` instead
 * (mediaUsageCandidates.js): what a record holds in a place where it now uses
 * something else. A usage row that is only such a take carries `spare: true`.
 *
 * Built on demand and cached until a source table or file changes (a cheap
 * count/updated_at fingerprint), so repeat reads cost one small query. A Writers
 * Room draft body write also drops the Film rows (a synced text lands after its row), and a saved analysis the
 * storyboard scene pictures (analysis files move no row), and a saved Development library the Film scene studies.
 */
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { query } from '../lib/db.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { isFileBackend } from '../lib/pgFileFacade.js';
import { PATHS } from '../lib/fileUtils.js';
import { ServerError } from '../lib/errorHandler.js';
import { threadRefUrl } from '../lib/threadRefKinds.js';
import { canonicalIngredientMapping } from './catalogDB/identitySql.js';
import { writersRoomEvents } from './writersRoomEvents.js';
import { registerDbRestoreCacheReset } from './backup/dbRestoreCacheResets.js';
import { filmCandidates, musicVideoCandidates, spareCatalogRows, storyboardCandidates } from './mediaUsageCandidates.js';
import { musicVideoGuideReferenceId, musicVideoLinkedReferenceId } from '../lib/musicVideo/musicVideoConditioning.js';

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|heic)$/i;
// Fields that hold candidates, snapshots or logs rather than what a record uses
// now: a music video's take pool and asset marks, revision and history arrays.
const SKIP_KEYS = new Set(['takes', 'assetMarks', 'revisions', 'songRevisionHistory', 'audioTimingRevisions',
  'history', 'removedItems', 'rejected', 'rejectedTakes', 'previous', 'undo', 'redo',
  // A music video's last-render inputs and review evidence describe a past render, not the board.
  'renderDependencies', 'renderResume', 'productionReview']);
const MAX_DEPTH = 40;
const MAX_STRING = 1024;

const enc = encodeURIComponent;
const urlFor = (kind, path) => (id) => threadRefUrl(kind, id) || path;

const scenesShot = (path, data, id) => {
  if (path[0] !== 'scenes' || typeof path[1] !== 'number') return null;
  const scene = data.scenes?.[path[1]];
  const sceneId = typeof scene?.sceneId === 'string' ? scene.sceneId : null;
  return { role: `Shot ${path[1] + 1}`, href: sceneId ? `/music-video/${enc(id)}/scene/${enc(sceneId)}` : null };
};

const storyboardPanel = (path, data, id) => {
  if (path[0] !== 'beats' || path[2] !== 'panels' || typeof path[3] !== 'number') return null;
  const panel = data.beats?.[path[1]]?.panels?.[path[3]];
  const n = (data.beats || []).slice(0, path[1]).reduce((sum, beat) => sum + (beat?.panels?.length || 0), 0) + path[3] + 1;
  return { role: `Panel ${n}`, href: typeof panel?.id === 'string' ? `/storyboards/${enc(id)}/panel/${enc(panel.id)}` : null };
};

const musicVideoRole = (path, data, id) => {
  if (path[0] === 'renderHistoryId' || path[0] === 'renderPartialFilename') return { role: 'Final render' };
  if (path[0] === 'publishKit') return { role: 'Publish kit' };
  if (path[0] === 'castAndSets') return { role: 'Cast & sets' };
  if (path[0] === 'makingOfStory') return { role: 'Making of', href: `/music-video/${enc(id)}/making-of` };
  return scenesShot(path, data, id);
};

// The historical master identity and published receipt are evidence, not a
// request to retain an executable MP4. Keep every other reference (for example
// artwork and actual current delivery assets) in the ordinary usage index.
const HISTORICAL_FILM_RENDER_ROLE = 'Historical Film render metadata';
const masterIdentityPath = path => (path.length === 1 && path[0] === 'renderHistoryId')
  || (path.length === 2 && path[0] === 'source' && path[1] === 'filename');
function releaseMediaRole(path, data, _id, historicalRelease = false) {
  if (data.source?.kind === 'film' && data.source.workId) {
    const archived = path[0] === 'versionHistory' && typeof path[1] === 'number';
    const fields = archived ? path.slice(2) : path;
    const historicalNative = archived && fields[0] === 'nativeRenders' && typeof fields[1] === 'number' && masterIdentityPath(fields.slice(2));
    const receipt = fields[0] === 'publishKit' && (
      (fields[1] === 'posts' && fields[3] === 'preparedRender' && masterIdentityPath(fields.slice(4)))
      || (fields[1] === 'postHistory' && typeof fields[2] === 'number' && fields[3] === 'receipt'
        && fields[4] === 'preparedRender' && masterIdentityPath(fields.slice(5)))
    );
    const selection = fields.length === 4 && fields[0] === 'publishKit' && fields[1] === 'postOptions' && fields[3] === 'releaseRenderId';
    // A stale target selection must prompt review, not keep an unbound old
    // MP4 forever. Actual bound source/native slots remain ordinary uses.
    const selected = selection && data.publishKit?.postOptions?.[fields[2]]?.releaseRenderId;
    const historicalSelection = selection && (archived || historicalRelease || (selected !== data.renderHistoryId
      && !(data.nativeRenders || []).some(render => render.renderHistoryId === selected)));
    if (((archived || historicalRelease) && masterIdentityPath(fields)) || historicalNative || receipt || historicalSelection) return { role: HISTORICAL_FILM_RENDER_ROLE };
  }
  return { role: path[0] === 'publishKit' ? 'Publishing kit' : 'Master render' };
}

const filmTakeRole = (path, data, id) => {
  if (path[0] === 'posterFile') return { role: 'Poster' };
  const shot = path[0] === 'shots' && path[2] === 'file' ? data.shots?.[path[1]] : null;
  if (typeof shot?.shotId !== 'string') return null;
  const name = shot.credits ? `Credits ${shot.credits}` : `Shot ${shot.shotId} take`;
  const role = `${name}${shot.earlier ? ' (earlier version)' : ''}`;
  // An earlier version's shot may no longer exist in the active script, so it links to the film.
  return { role, href: shot.earlier ? null : `/film/${enc(id)}/shot/${enc(shot.shotId)}`, ...(shot.spare ? { spare: true } : {}) };
};

/**
 * Postgres sources: `sql` returns `{ id, title, data }` for live rows; `fingerprint`
 * returns one text that changes whenever a live row is added, changed or removed.
 * A source whose records live outside those tables supplies `load()` (same row
 * shape) instead of `sql`, and still names a SQL `fingerprint`.
 */
const table = (name, { titleSql = 'name', dataSql = 'data', liveSql = 'deleted = FALSE', updatedSql = 'updated_at' } = {}) => ({
  sql: `SELECT id::text AS id, ${titleSql} AS title, ${dataSql} AS data FROM ${name} WHERE ${liveSql}`,
  fingerprint: `SELECT count(*) || ':' || COALESCE(max(${updatedSql})::text, '') FROM ${name} WHERE ${liveSql}`,
});

// A project store writes `updated_at` from the record, and a change kept to this machine (Cast & sets, a run) leaves that
// clock alone, so the revision of every live row is the stamp.
const projectTable = (name, columns) => ({
  ...table(name, columns),
  fingerprint: `SELECT count(*) || ':' || COALESCE(md5(string_agg(id || ':' || xmin::text, ',' ORDER BY id)), '') FROM ${name} WHERE deleted = FALSE`,
});

const USAGE_SOURCES = Object.freeze([
  { source: 'music-video', label: 'Music video', ...projectTable('music_video_projects', { titleSql: "NULLIF(data->>'name', '')" }),
    href: (id) => `/music-video/${enc(id)}`, locate: musicVideoRole, candidates: musicVideoCandidates },
  { source: 'media-release', label: 'Media release', ...table('media_releases', { titleSql: "NULLIF(data->>'name', '')", liveSql: 'TRUE' }),
    href: (id) => `/media/publish/${enc(id)}`, locate: releaseMediaRole },
  { source: 'storyboard', label: 'Storyboard', ...table('storyboards'), href: urlFor('storyboard', '/storyboards'), locate: storyboardPanel, candidates: storyboardCandidates },
  { source: 'universe', label: 'Universe', ...table('universes'), href: urlFor('universe', '/universes') },
  { source: 'mood-board', label: 'Mood board', ...table('mood_boards'), href: (id) => `/mood-boards/${enc(id)}` },
  { source: 'fableloom', label: 'FableLoom', ...table('fableloom_stories'), href: urlFor('fableloom', '/fableloom') },
  { source: 'creative-director', label: 'Creative Director', ...projectTable('creative_director_projects', { titleSql: "NULLIF(data->>'title', '')" }),
    href: urlFor('creative-director', '/creative-director') },
  { source: 'series', label: 'Series', ...table('pipeline_series'), href: urlFor('series', '/pipeline') },
  { source: 'issue', label: 'Issue', ...table('pipeline_issues', { titleSql: "NULLIF(data->>'title', '')" }), href: urlFor('issue', '/pipeline') },
  { source: 'sprite', label: 'Sprite', ...table('sprite_records', { titleSql: "NULLIF(data->>'name', '')" }), href: (id) => `/sprites/${enc(id)}` },
  { source: 'code-animation', label: 'Code animation', ...table('code_animation_projects', { titleSql: 'title', liveSql: 'TRUE' }),
    href: (id) => `/code-animation/production/${enc(id)}` },
  // Card art lives on each deck_cards row, so a card edit must move the fingerprint too.
  { source: 'tabletop', label: 'Board game', ...table('tabletop_games', { liveSql: 'TRUE' }),
    href: (id) => `/tabletop/${enc(id)}/components`,
    locate: (path) => (path[0] === 'components' ? { role: 'Component art' } : null) },
  { source: 'deck', label: 'Deck', ...table('decks', {
    dataSql: "jsonb_build_object('deck', definition, 'cards', (SELECT COALESCE(jsonb_agg(c.definition ORDER BY c.position), '[]'::jsonb) FROM deck_cards c WHERE c.deck_id = decks.id))",
  }),
  fingerprint: `SELECT (SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM decks WHERE deleted = FALSE)
    || '|' || (SELECT count(*) || ':' || COALESCE(max(c.updated_at)::text, '') FROM deck_cards c JOIN decks d ON d.id = c.deck_id WHERE d.deleted = FALSE)`,
  href: (id) => `/decks/${enc(id)}` },
  { source: 'creative-commission', label: 'Commission', ...table('creative_commissions'), href: (id) => `/creative-commission/${enc(id)}` },
  { source: 'x-draft', label: 'X draft',
    sql: `SELECT id::text AS id, LEFT(body, 80) AS title, jsonb_build_object('accountId', account_id, 'attachments', attachments) AS data FROM x_drafts WHERE jsonb_array_length(attachments) > 0`,
    fingerprint: `SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM x_drafts WHERE jsonb_array_length(attachments) > 0`,
    href: () => '/x',
    locate: (_path, data) => (data?.accountId ? { href: `/x/${enc(data.accountId)}/drafts` } : null) },
  // A Film take is a `[[TAKE <file>]]` note in a Writers Room draft body (files), so rows come from
  // `load()`. A take filed by the hook saves the draft, which moves the work row's updated_at.
  { source: 'film', label: 'Film', load: async () => (await import('./writersRoom/filmTakeUsage.js')).listFilmTakeUsageRows(),
    fingerprint: `SELECT (SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM writers_room_works WHERE deleted = FALSE)
      || '|' || (SELECT count(*) || ':' || COALESCE(md5(string_agg(v.id || ':' || COALESCE(v.content_hash, ''), ',' ORDER BY v.id)), '')
        FROM writers_room_draft_versions v JOIN writers_room_works w ON w.id = v.work_id WHERE w.deleted = FALSE)`,
    href: (id) => `/film/${enc(id)}`, locate: filmTakeRole, candidates: filmCandidates },
  // Scene pictures sit in each work's analysis files; the `work-changed` listener below covers a change to those.
  { source: 'writers-room-scene', label: 'Writers Room storyboard',
    load: async () => (await import('./writersRoom/sceneImageUsage.js')).listSceneImageUsageRows(),
    fingerprint: `SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM writers_room_works WHERE deleted = FALSE`,
    href: (id) => `/writers-room/works/${enc(id)}`, locate: () => ({ role: 'Scene picture' }) },
  // Scene studies sit in each work's Development library; the `film-development` listener below covers a change to those.
  { source: 'film-scene-study', label: 'Film scene study',
    load: async () => (await import('./writersRoom/filmSceneStudyUsage.js')).listSceneStudyUsageRows(),
    fingerprint: `SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM writers_room_works WHERE deleted = FALSE`,
    href: (id) => `/film/${enc(id)}`, locate: (path) => ({ role: path[0] === 'frames' ? 'Study frame' : 'Study clip' }) },
  { source: 'album', label: 'Album', ...table('albums', { titleSql: 'title' }), href: (id) => `/music/albums/${enc(id)}` },
  { source: 'artist', label: 'Artist', ...table('artists'), href: (id) => `/music/artists/${enc(id)}` },
  { source: 'author', label: 'Author', ...table('authors'), href: (id) => `/authors/${enc(id)}` },
  { source: 'track', label: 'Track', ...table('tracks', { titleSql: 'title' }), href: urlFor('track', '/music') },
  { source: 'game', label: 'Game', ...table('games', { liveSql: 'TRUE' }), href: (id) => `/game/${enc(id)}` },
  { source: 'world', label: 'World', ...table('world_projects'), href: (id) => `/world-builder/${enc(id)}` },
  { source: 'image-to-3d', label: '3D model', ...table('image_to_3d_models'), href: (id) => `/3d/${enc(id)}` },
  { source: 'blender-model', label: 'Blender model', ...table('blender_models'), href: (id) => `/3d/blender/${enc(id)}` },
  { source: 'threejs-model', label: '3D model', ...table('threejs_models'), href: (id) => `/3d/threejs/${enc(id)}` },
  { source: 'lora-training', label: 'LoRA training', ...table('lora_training_runs', { titleSql: "NULLIF(data->>'name', '')", liveSql: 'TRUE' }), href: () => '/models/loras' },
  { source: 'story-builder', label: 'Story Builder', ...table('story_builder_sessions', { titleSql: "NULLIF(data->>'title', '')" }), href: urlFor('story-builder', '/story-builder') },
  // Continuity stills have no clock of their own, so the text of the rows is the stamp.
  { source: 'continuity', label: 'Continuity bible', sql: "SELECT id::text AS id, NULLIF(data->>'name', '') AS title, jsonb_build_object('scopeKind', scope_kind, 'scopeId', scope_id, 'entity', data) AS data FROM continuity_entities",
    fingerprint: `SELECT count(*) || ':' || COALESCE(md5(string_agg(md5(data::text), ',' ORDER BY id)), '') FROM continuity_entities`,
    href: () => null, locate: (_path, data) => ({ href: threadRefUrl(data.scopeKind === 'film' ? 'work' : data.scopeKind, data.scopeId, { workKind: 'screenplay' }) }) },
  { source: 'sketch', label: 'Sketch', ...table('creative_sketches', {
    titleSql: 'title', dataSql: "jsonb_build_object('mediaKey', media_key, 'seed', seed, 'request', request)",
    liveSql: "status NOT IN ('failed', 'superseded', 'deleted') AND rating IS DISTINCT FROM 'bad'" }), href: urlFor('creative.sketch', '/creative-commission') },
  { source: 'storyboard-recipe', label: 'Storyboard recipe', ...table('storyboard_recipes'), href: () => '/storyboards' },
  { source: 'catalog', label: 'Catalog', ...table('catalog_ingredients', { titleSql: 'name', dataSql: "jsonb_build_object('type', type, 'payload', payload)" }),
    href: () => null, catalog: true },
  // Its own source, not part of `music-video`: a caller that vets boards itself still learns of a cut.
  // Cuts never change, so ids and the project names shown with them are the whole fingerprint.
  { source: 'music-video-cut', label: 'Music video cut',
    sql: `SELECT c.id, COALESCE(NULLIF(p.name, '') || ' · ', '') || c.label AS title, jsonb_build_object('projectId', c.project_id, 'edit', c.data) AS data
      FROM music_video_cuts c JOIN music_video_projects p ON p.id = c.project_id WHERE p.deleted = FALSE`,
    fingerprint: `SELECT count(*) || ':' || COALESCE(md5(string_agg(c.id || ':' || COALESCE(p.name, ''), ',' ORDER BY c.id)), '')
      FROM music_video_cuts c JOIN music_video_projects p ON p.id = c.project_id WHERE p.deleted = FALSE`,
    href: () => null, locate: (path, data) => ({
      href: `/music-video/${enc(data.projectId)}/setup?mvPanel=project`,
      role: path[1] === 'renderHistoryId' ? 'Final render' : path[1] === 'scenes' && typeof path[2] === 'number' ? `Shot ${path[2] + 1}` : null,
    }) },
]);

// The character sheet picked for a built-in style lives in settings, so it has no SQL fingerprint.
const STYLE_SOURCE = Object.freeze({ source: 'music-video-style', label: 'Music Video character style',
  href: () => '/music-video', locate: () => ({ role: 'Character sheet' }) });
const styleRows = async () => (await import('./musicVideo/characterStyles.js')).listCharacterStyleUsageRows();

const CATALOG_LIBRARIES = { character: ['/casting', 'Casting'], place: ['/environments', 'Environment'], object: ['/objects', 'Object'] };

/** A catalog media row's tab on its record page and the role shown for it. */
function catalogMediaPlace(type, kind, role) {
  const r = typeof role === 'string' ? role : '';
  if (r.startsWith('sheet:')) return { tab: 'sheets', role: 'Sheet' };
  if (r.startsWith('look:')) return { tab: 'looks', role: 'Look' };
  if (r === 'plate') return { tab: 'plates', role: 'Plate' };
  if (r.startsWith('design:')) return { tab: 'design', role: 'Design take' };
  if (r.startsWith('greybox-shot:')) return { tab: 'greybox', role: 'Greybox shot' };
  if (r.startsWith('photoreal:')) return { tab: 'photoreal', role: 'Photoreal render' };
  if (r.startsWith('map:')) return { tab: '3d', role: 'Surface map' };
  if (kind === 'portrait') return { tab: null, role: 'Portrait' };
  return { tab: type === 'object' ? 'images' : 'references', role: kind === 'video' ? 'Video' : 'Reference' };
}

function catalogHref(type, id, tab) {
  const lib = CATALOG_LIBRARIES[type];
  if (!lib) return `/catalog/${enc(type || 'idea')}/${enc(id)}`;
  return `${lib[0]}/${enc(id)}${tab ? `/${tab}` : ''}`;
}

const catalogLabel = (type) => CATALOG_LIBRARIES[type]?.[1] || 'Catalog';

/**
 * The media key a string names, or null: `image:<file>` for an image filename or
 * app path, `video:<id>` for a video history id, filename, app path or key.
 * Thumbnails and outside URLs are not the file itself.
 */
export function mediaKeyOf(value, videos) {
  if (typeof value !== 'string' || !value || value.length > MAX_STRING || /\s/.test(value)) return null;
  const keyed = /^(image|video):([^/:]+)$/.exec(value);
  if (keyed) {
    if (keyed[1] === 'image') return IMAGE_EXT.test(keyed[2]) ? value : null;
    const id = videos.ids.has(keyed[2]) ? keyed[2] : videos.byFilename.get(keyed[2]);
    return id ? `video:${id}` : null;
  }
  if (videos.ids.has(value)) return `video:${value}`;
  let path = value.split(/[?#]/)[0];
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    const at = path.search(/\/data\/(images|videos)\//);
    if (at < 0) return null;
    path = path.slice(at);
  }
  if (/thumbnail/i.test(path)) return null;
  let base = path.slice(path.lastIndexOf('/') + 1);
  try { base = decodeURIComponent(base); } catch { return null; }
  if (!base || base.startsWith('.')) return null;
  const videoId = videos.byFilename.get(base);
  if (videoId) return `video:${videoId}`;
  return IMAGE_EXT.test(base) ? `image:${base}` : null;
}

/** Every media key a record's JSON names, with the path it was found at. `onText` sees each string as well. */
export function collectMediaRefs(data, videos, onText) {
  const found = [];
  const walk = (value, path) => {
    if (path.length > MAX_DEPTH || value == null) return;
    if (typeof value === 'string') {
      onText?.(value);
      const key = mediaKeyOf(value, videos);
      if (key) found.push({ key, path });
      return;
    }
    if (typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((child, i) => walk(child, [...path, i]));
      return;
    }
    for (const [k, child] of Object.entries(value)) {
      if (!SKIP_KEYS.has(k)) walk(child, [...path, k]);
    }
    if (Array.isArray(value.takes) && typeof value.selectedTakeId === 'string') {
      const at = value.takes.findIndex((take) => take?.id === value.selectedTakeId);
      if (at >= 0) walk(value.takes[at], [...path, 'takes', at]);
    }
  };
  walk(data, []);
  return found;
}

/** `{ ids, byFilename }` over video history, the `videos` argument of `mediaKeyOf`. */
export async function videoLookup() {
  const { loadHistory } = await import('./videoGen/history.js');
  const history = await loadHistory();
  const ids = new Set();
  const byFilename = new Map();
  for (const entry of Array.isArray(history) ? history : []) {
    if (typeof entry?.id !== 'string' || !entry.id) continue;
    ids.add(entry.id);
    if (typeof entry.filename === 'string' && entry.filename) byFilename.set(entry.filename, entry.id);
  }
  return { ids, byFilename };
}

const parseData = (data) => {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { return null; }
};

const fileStamp = (file) => stat(file).then((s) => `${s.size}:${s.mtimeMs}`, () => 'none');
const VIDEO_HISTORY_FILE = () => join(PATHS.data, 'video-history.json');
const VIDEO_PROJECTS_FILE = () => join(PATHS.data, 'video-projects.json');
const CATALOG_MEDIA_FINGERPRINT = `SELECT count(*) || ':' || COALESCE(max(updated_at)::text, '') FROM catalog_ingredient_media WHERE deleted = FALSE`;
const CATALOG_MEDIA_KEY = 'catalog-media';
const VIDEO_TIMELINE_KEY = 'video-timeline';
// Kept well below the 20-connection DB pool limit in server/lib/db.js so parallel
// index refreshes cannot starve concurrent API requests.
const SOURCE_CONCURRENCY = 5;

const dedupeKey = (key, usage) => JSON.stringify([key, usage.source, usage.id, usage.role || '']);

function addUsage(index, seen, key, usage) {
  const dedupe = dedupeKey(key, usage);
  if (seen.has(dedupe)) return;
  seen.add(dedupe);
  (index[key] ||= []).push(usage);
}

function addSliceEntry(entries, seen, key, usage) {
  const dedupe = dedupeKey(key, usage);
  if (seen.has(dedupe)) return;
  seen.add(dedupe);
  entries.push({ key, usage });
}

// A shot's pick of a catalog image names it by a hashed reference id, not by its file.
const CATALOG_PICK = /^mvr-(?:linked|guide)-/;
const PICKS_CATALOG = ['music-video', 'music-video-cut'];

function extractUsageSourceEntries(spec, rows, videos) {
  const entries = [];
  const candidates = [];
  const catalogPicks = new Set();
  const seen = new Set();
  // A different full-film row is provably read-only only after a single
  // explicit canonical owner exists. Ambiguous/unmarked legacy records hold.
  const canonicalByWork = new Map();
  if (spec.source === 'media-release') for (const row of rows) {
    const data = parseData(row.data);
    if (data?.source?.kind !== 'film' || !data.source.workId || data.source.chapterId !== null || data.filmCanonical !== true) continue;
    const owners = canonicalByWork.get(data.source.workId) || [];
    owners.push(row.id);
    canonicalByWork.set(data.source.workId, owners);
  }
  const onText = PICKS_CATALOG.includes(spec.source) ? (value) => { if (CATALOG_PICK.test(value)) catalogPicks.add(value); } : undefined;
  for (const row of rows) {
    const data = parseData(row.data);
    if (!data || typeof data !== 'object') continue;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null;
    const canonical = spec.source === 'media-release' && data.source?.kind === 'film' && data.source.chapterId === null
      ? canonicalByWork.get(data.source.workId) : null;
    const historicalRelease = canonical?.length === 1 && canonical[0] !== row.id;
    const placeAt = (path) => spec.locate?.(path, data, row.id, historicalRelease) || {};
    for (const { ref, kind, by, state, role = null, href } of spec.candidates?.(data, placeAt) || []) {
      const key = mediaKeyOf(ref, videos);
      // A picture's name is never a clip's: the slot says which kind the take is.
      if (!key || (kind && !key.startsWith(`${kind}:`))) continue;
      candidates.push({ key, place: { ref, source: spec.source, label: spec.label, id: row.id, title, role, href: href || spec.href(row.id), state, by: mediaKeyOf(by, videos) } });
    }
    for (const { key, path } of collectMediaRefs(data, videos, onText)) {
      if (spec.catalog) {
        addSliceEntry(entries, seen, key, { source: 'catalog', label: catalogLabel(data.type), id: row.id, title, role: null, href: catalogHref(data.type, row.id, null) });
        continue;
      }
      const place = placeAt(path);
      addSliceEntry(entries, seen, key, {
        source: spec.source, label: spec.label, id: row.id, title,
        role: place.role || null, href: place.href || spec.href(row.id), ...(place.spare ? { spare: true } : {}),
      });
    }
  }
  return { entries, candidates, catalogPicks };
}

async function fetchCatalogMediaRows() {
  // Attached Casting / Environments / Objects media, reported on the canonical
  // (merged) record so a merge never shows the same person twice.
  const identity = canonicalIngredientMapping('m.ingredient_id');
  const { rows } = await query(`SELECT m.media_key, m.kind, m.role, m.library, m.created_at, i.id, i.name, i.type
    FROM catalog_ingredient_media m
    ${identity.joins}
    JOIN catalog_ingredients i ON i.id = ${identity.id}
    WHERE m.deleted = FALSE AND i.deleted = FALSE`);
  return rows;
}

function extractCatalogMediaEntries(rows, videos) {
  const entries = [];
  const candidates = [];
  const seen = new Set();
  const spares = spareCatalogRows(rows);
  for (const row of rows) {
    const key = mediaKeyOf(row.media_key, videos);
    if (!key) continue;
    const place = catalogMediaPlace(row.type, row.kind, row.role);
    const usage = {
      source: 'catalog', label: catalogLabel(row.type), id: row.id, title: row.name || null,
      role: place.role, href: catalogHref(row.type, row.id, place.tab),
    };
    const spare = spares.get(row);
    // `ref` and `mediaKind` name the row to take off the record when its file is deleted.
    if (spare) candidates.push({ key, place: { ...usage, ref: row.media_key, state: spare.state, by: mediaKeyOf(spare.by, videos), mediaKind: row.kind } });
    addSliceEntry(entries, seen, key, spare ? { ...usage, spare: true } : usage);
  }
  return { entries, candidates };
}

async function fetchVideoTimelineRows() {
  const { listProjects } = await import('./videoTimeline/local.js');
  return listProjects();
}

function extractVideoTimelineEntries(projects, videos) {
  const entries = [];
  const seen = new Set();
  for (const project of projects) {
    if (typeof project?.id !== 'string') continue;
    for (const { key } of collectMediaRefs(project, videos)) {
      addSliceEntry(entries, seen, key, {
        source: 'video-timeline', label: 'Timeline', id: project.id, title: project.name || null,
        role: null, href: `/media/timeline/${enc(project.id)}`,
      });
    }
  }
  return { entries };
}

// Merge order matches the original sequential buildIndex: USAGE_SOURCES, then
// catalog_ingredient_media, then video-timeline; the settings-held styles last.
const ALL_SOURCES = Object.freeze([
  ...USAGE_SOURCES.map((spec) => ({
    key: spec.source,
    fetch: () => (spec.load ? spec.load() : query(spec.sql).then((res) => res.rows)),
    extract: (rows, videos) => extractUsageSourceEntries(spec, rows, videos),
  })),
  { key: CATALOG_MEDIA_KEY, fetch: fetchCatalogMediaRows, extract: extractCatalogMediaEntries },
  { key: VIDEO_TIMELINE_KEY, fetch: fetchVideoTimelineRows, extract: extractVideoTimelineEntries },
  { key: STYLE_SOURCE.source, fetch: styleRows, extract: (rows, videos) => extractUsageSourceEntries(STYLE_SOURCE, rows, videos) },
]);

async function fingerprint() {
  const sql = [...USAGE_SOURCES.map((s) => s.fingerprint), CATALOG_MEDIA_FINGERPRINT]
    .map((q, i) => `SELECT ${i} AS i, (${q}) AS f`).join(' UNION ALL ');
  const [{ rows }, videoHistory, videoProjects, styles] = await Promise.all([
    query(sql),
    fileStamp(VIDEO_HISTORY_FILE()),
    fileStamp(VIDEO_PROJECTS_FILE()),
    styleRows(),
  ]);
  // The picks themselves, not the settings file's size and time: a cleared pick always reads as a change.
  const styleStamp = styles.some((row) => row.unreadable) ? null : JSON.stringify(styles);
  const byIndex = new Map();
  for (const row of rows) byIndex.set(Number(row.i), row.f ?? null);
  const sources = new Map();
  USAGE_SOURCES.forEach((spec, i) => {
    sources.set(spec.source, byIndex.has(i) ? byIndex.get(i) : null);
  });
  sources.set(CATALOG_MEDIA_KEY, byIndex.has(USAGE_SOURCES.length) ? byIndex.get(USAGE_SOURCES.length) : null);
  sources.set(VIDEO_TIMELINE_KEY, videoProjects);
  sources.set(STYLE_SOURCE.source, styleStamp);
  const overall = JSON.stringify([
    rows.slice().sort((a, b) => a.i - b.i).map((r) => r.f),
    videoHistory,
    videoProjects,
    styleStamp,
  ]);
  return { overall, videoHistory, sources };
}

/** One source's change stamp, for another reader that keeps its rows until that source changes. */
export async function usageSourceStamp(source) {
  const { rows: [row] } = await query(`SELECT (${USAGE_SOURCES.find((spec) => spec.source === source).fingerprint}) AS f`);
  return row.f;
}

function mergeSlices(slicesByKey) {
  const index = {};
  const candidates = {};
  const seen = new Set();
  const picks = new Set(PICKS_CATALOG.flatMap((source) => [...(slicesByKey.get(source)?.catalogPicks || [])]));
  const picked = (key) => {
    const file = key.slice(key.indexOf(':') + 1);
    return picks.has(musicVideoLinkedReferenceId(file)) || picks.has(musicVideoGuideReferenceId(file));
  };
  for (const source of ALL_SOURCES) {
    const slice = slicesByKey.get(source.key);
    if (!slice) continue;
    for (const { key, usage } of slice.entries) {
      addUsage(index, seen, key, usage);
    }
    for (const { key, place } of slice.candidates || []) {
      // A sheet a shot picked stays, even with a newer sheet on the record.
      (candidates[key] ||= []).push(source.key === CATALOG_MEDIA_KEY && picked(key) ? { ...place, state: 'kept' } : place);
    }
  }
  return { index, candidates };
}

async function buildIndex(fp, snapshot) {
  const needsFullRebuild = !snapshot.videos || snapshot.videoHistoryStamp !== fp.videoHistory;
  const sourcesToRefresh = needsFullRebuild
    ? ALL_SOURCES
    : ALL_SOURCES.filter((source) => {
      const nextStamp = fp.sources.get(source.key);
      const prev = snapshot.slices.get(source.key);
      // A file that could not be read may be repaired without moving its stamp.
      return !prev || nextStamp == null || prev.stamp !== nextStamp || prev.unreadable.length > 0;
    });

  let videos;
  let fetchedRows;
  if (needsFullRebuild) {
    [videos, fetchedRows] = await Promise.all([
      videoLookup(),
      mapWithConcurrency(sourcesToRefresh, SOURCE_CONCURRENCY, (source) => source.fetch()),
    ]);
  } else {
    videos = snapshot.videos;
    fetchedRows = await mapWithConcurrency(sourcesToRefresh, SOURCE_CONCURRENCY, (source) => source.fetch());
  }

  const nextSlices = needsFullRebuild ? new Map() : new Map(snapshot.slices);
  sourcesToRefresh.forEach((source, i) => {
    nextSlices.set(source.key, {
      stamp: fp.sources.get(source.key),
      ...source.extract(fetchedRows[i], videos),
      // Titles of records whose files are not all known yet (Film: a synced script still on its way).
      pending: fetchedRows[i].filter((row) => row.textPending).map((row) => row.title),
      unread: fetchedRows[i].filter((row) => row.textPending || row.earlierTextPending).map((row) => row.title),
      // Titles of records with a file that cannot be read, so what they use is not known.
      unreadable: fetchedRows[i].filter((row) => row.unreadable).map((row) => row.title),
    });
  });

  return {
    ...mergeSlices(nextSlices),
    pendingFilmTitles: nextSlices.get('film')?.pending ?? [],
    unreadFilmTitles: nextSlices.get('film')?.unread ?? [],
    unreadableFilmTitles: nextSlices.get('film')?.unreadable ?? [],
    unreadableTitles: [...nextSlices.values()].flatMap((slice) => slice.unreadable),
    videos,
    videoHistoryStamp: fp.videoHistory,
    slices: nextSlices,
  };
}

let cached = null;
let cachedVideos = null;
let cachedVideoHistoryStamp = null;
let sourceCache = new Map();
let building = null;
// Bumped by invalidateMediaUsageCache so a build that started before a database
// restore cannot publish its pre-restore index or source slices afterwards.
let generation = 0;
let buildSeq = 0;
let latestPublishedSeq = 0;

/** Drop the cached index, per-source slices, and orphan any in-flight build (live database restore). */
export function invalidateMediaUsageCache() {
  generation += 1;
  cached = null;
  cachedVideos = null;
  cachedVideoHistoryStamp = null;
  sourceCache.clear();
  building = null;
}
registerDbRestoreCacheReset(invalidateMediaUsageCache);

// A synced script's text lands after its row, and analysis files and Development libraries have no row, so no fingerprint
// moves for any of them. Other sources keep their slices; a build in flight may have read the old files, so it is orphaned.
function dropSource(source) {
  generation += 1;
  cached = null;
  sourceCache.delete(source);
  building = null;
}
const SOURCE_BY_PART = { body: 'film', all: 'film', analysis: 'writers-room-scene' };
writersRoomEvents.on('work-changed', ({ part }) => {
  if (Object.hasOwn(SOURCE_BY_PART, part)) dropSource(SOURCE_BY_PART[part]);
});
writersRoomEvents.on('film-development', () => dropSource('film-scene-study'));

/** `{ '<kind>:<ref>': [{ source, label, id, title, role, href }] }` for every used media file. */
export async function getMediaUsageIndex() {
  return (await readUsage()).index;
}

/**
 * The index, `candidates` (`{ key: [{ ref, source, label, id, title, role, href, state, by }] }`, see mediaUsageCandidates.js) and
 * `pendingFilmTitles` (the active text is not on this machine yet), `unreadFilmTitles` (any saved version's is not) and
 * `unreadableTitles` (a file naming its media cannot be read), all from the same build.
 * `unreadableFilmTitles` identifies unreadable Film drafts for the single-file deletion guard.
 */
export async function readUsage() {
  // The file backend and test runners have no Postgres to scan (the same
  // escape hatch as mediaAssetIndex), so nothing reads as used there.
  if (isFileBackend()) return { index: {}, candidates: {}, pendingFilmTitles: [], unreadFilmTitles: [], unreadableFilmTitles: [], unreadableTitles: [] };
  const fp = await fingerprint();
  if (cached?.stamp === fp.overall && !cached.unreadableTitles.length) return cached;
  if (building?.stamp === fp.overall) return building.promise;
  const builtGeneration = generation;
  const seq = ++buildSeq;
  const snapshot = {
    videos: cachedVideos,
    videoHistoryStamp: cachedVideoHistoryStamp,
    slices: new Map(sourceCache),
  };
  const promise = buildIndex(fp, snapshot).then((result) => {
    if (builtGeneration === generation && seq >= latestPublishedSeq) {
      latestPublishedSeq = seq;
      cached = { stamp: fp.overall, index: result.index, candidates: result.candidates, pendingFilmTitles: result.pendingFilmTitles, unreadFilmTitles: result.unreadFilmTitles, unreadableFilmTitles: result.unreadableFilmTitles, unreadableTitles: result.unreadableTitles };
      cachedVideos = result.videos;
      cachedVideoHistoryStamp = result.videoHistoryStamp;
      sourceCache = result.slices;
    }
    return result;
  }).finally(() => {
    if (building?.promise === promise) building = null;
  });
  building = { stamp: fp.overall, promise };
  return promise;
}

/** Changes when a record that can use media changes; null when that cannot be told. Deleting a video alone leaves it as it was. */
export async function usageStamp() {
  const stamps = [...(await fingerprint()).sources.values()];
  // `generation` moves for the announced changes no fingerprint sees.
  return stamps.includes(null) ? null : JSON.stringify([generation, ...stamps]);
}

const describe = (u) => [u.title ? `${u.label} "${u.title}"` : u.label, u.role].filter(Boolean).join(' ');

/**
 * Refuse to delete files something still uses, unless the caller overrides.
 * 409 `MEDIA_IN_USE` carries the usages so the UI can list them. `ignoreSources`
 * skips users the caller already vets itself (the asset manager checks music videos).
 * `ignoreSpare` lets go of a file that records only hold as an earlier take (media cleanup).
 * A file with no known use is refused too, with empty `usages`, while a script's
 * active text is pending or a saved Film draft cannot be read.
 */
export async function assertMediaKeysDeletable(keys, { force = false, ignoreSources = [], ignoreSpare = false, ignoreHistoricalFilmRenders = false } = {}) {
  if (force) return;
  const { index, pendingFilmTitles, unreadableFilmTitles } = await readUsage();
  const usages = [...new Set(keys)].flatMap((key) => index[key] || []).filter((u) => !ignoreSources.includes(u.source) && !(ignoreSpare && u.spare)
    && !(ignoreHistoricalFilmRenders && u.source === 'media-release' && u.role === HISTORICAL_FILM_RENDER_ROLE));
  if (!usages.length) {
    if (ignoreSources.includes('film')) return;
    if (unreadableFilmTitles.length) {
      const [title] = unreadableFilmTitles;
      throw new ServerError(`A saved draft of "${title || 'Untitled'}" cannot be read, so PortOS cannot tell whether it uses this file.`, {
        status: 409, code: 'MEDIA_IN_USE', context: { usages },
      });
    }
    if (!pendingFilmTitles.length) return;
    const others = pendingFilmTitles.length > 1 ? ` and ${pendingFilmTitles.length - 1} more` : '';
    throw new ServerError(`The latest text of "${pendingFilmTitles[0] || 'Untitled'}"${others} is not on this machine yet, so PortOS cannot tell whether it uses this file.`, {
      status: 409, code: 'MEDIA_IN_USE', context: { usages },
    });
  }
  const named = usages.slice(0, 3).map(describe).join(', ');
  const more = usages.length > 3 ? ` and ${usages.length - 3} more` : '';
  throw new ServerError(`In use by ${named}${more}. Swap it out there first, or use Delete anyway.`, {
    status: 409, code: 'MEDIA_IN_USE', context: { usages },
  });
}

export const assertMediaDeletable = (key, options) => assertMediaKeysDeletable([key], options);
