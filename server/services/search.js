/**
 * Unified Search Service
 *
 * Fan-out search engine that queries all PortOS data sources in parallel.
 * Uses Promise.allSettled for fault isolation — a failing adapter never
 * blocks results from the other sources.
 *
 * Sources: Brain (inbox/people/projects/ideas/admin/memories/links/threads, served from
 *          the in-memory projections in brainSearchIndex.js), CoS Memory
 *          (BM25/hybrid), Apps, History, Health, and local creative/life stores
 */

import { getBrainProjections } from './brain/brainSearchIndex.js';
import { findConversationMatches } from './brain/conversationText.js';
import { searchBM25 } from './memory/memoryBM25.js';
import { getMemories, ensureBackend, hybridSearchMemories } from './memory/memoryBackend.js';
import { getAllApps } from './apps.js';
import { getHistory } from './history.js';
import { listProjectSearchRows as listMusicVideoProjectSearchRows } from './musicVideo/projects/projects.js';
import { localSearchAdapters } from './searchLocal.js';

// =============================================================================
// SNIPPET HELPER
// =============================================================================

/**
 * Extract a ~100-char window around the first keyword match in text.
 * Prepends/appends '...' when the excerpt is not at the text boundary.
 */
function extractSnippet(text, query, maxLen = 100) {
  if (!text) return '';
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx === -1) {
    return text.substring(0, maxLen);
  }
  const start = Math.max(0, idx - 30);
  const end = Math.min(text.length, start + maxLen);
  const excerpt = text.substring(start, end);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return prefix + excerpt + suffix;
}

// =============================================================================
// SOURCE ADAPTERS
// =============================================================================

// Deep link into the Brain memory view for the id-addressed entity types.
const brainMemoryUrl = (type) => (record) => `/brain/memory/${encodeURIComponent(type)}/${encodeURIComponent(record.id)}`;

const cosMemoryUrl = (record) => `${brainMemoryUrl('memories')(record)}?source=cos`;

// Brain sources in result order, with raw captures after curated records.
const BRAIN_SOURCES = Object.freeze([
  {
    type: 'people',
    detail: true,
    resultType: 'person',
    title: (r) => r.name,
    snippet: (r) => r.context,
    url: brainMemoryUrl('people')
  },
  {
    type: 'projects',
    detail: true,
    resultType: 'project',
    title: (r) => r.name,
    snippet: (r) => r.notes,
    url: brainMemoryUrl('projects')
  },
  {
    type: 'ideas',
    detail: true,
    resultType: 'idea',
    title: (r) => r.title,
    snippet: (r) => r.oneLiner || r.notes,
    url: brainMemoryUrl('ideas')
  },
  {
    type: 'admin',
    detail: true,
    resultType: 'admin',
    title: (r) => r.title,
    snippet: (r) => r.notes || r.nextAction,
    url: brainMemoryUrl('admin')
  },
  {
    type: 'memories',
    detail: true,
    resultType: 'memory-entry',
    title: (r) => r.title,
    snippet: (r) => r.content,
    url: brainMemoryUrl('memories')
  },
  {
    type: 'links',
    resultType: 'link',
    title: (r) => r.title || r.url,
    snippet: (r) => r.description || r.url,
    url: () => '/brain/links'
  },
  {
    // A tracked open loop (#7664), not a message thread. `?thread=` opens the
    // record's drawer on the Threads tab — the same deep-link the widget uses.
    type: 'threads',
    resultType: 'thread',
    title: (r) => r.title,
    snippet: (r) => r.nextAction || r.waitingOn || r.notes,
    url: (r) => `/brain/threads?thread=${encodeURIComponent(r.id)}`
  },
  {
    type: 'songs',
    detail: true,
    resultType: 'song',
    title: (r) => r.title,
    snippet: (r) => r.artist || r.notes,
    url: (r) => `/songbook/${encodeURIComponent(r.id)}`
  },
  {
    type: 'inbox',
    resultType: 'inbox',
    title: (r) => (r.capturedText ?? '').substring(0, 60),
    snippet: (r) => r.capturedText,
    url: () => '/brain/inbox'
  },
]);

const brainResult = (source, record, query) => ({
  id: record.id,
  title: source.title(record),
  snippet: extractSnippet(source.snippet(record), query),
  url: source.url(record),
  type: source.resultType
});

const MEMORY_SOURCE = BRAIN_SOURCES.find((source) => source.type === 'memories');
const CONVERSATION_MATCH_LIMIT = 5;

/**
 * Adds imported conversations that match by their whole archived text, of which the memory holds only the
 * beginning, and points every such result at the first matching message, or gives the reader of a large
 * conversation the words to find it by. `memories` is newest first.
 */
async function withConversationMatches(results, memories, query) {
  const matches = await findConversationMatches(query);
  if (!matches?.names.size) return results;
  const archiveOf = new Map(memories.map((record) => [record.id, record.sourceRef]));
  const isMemory = (result) => result.type === MEMORY_SOURCE.resultType;
  const shown = new Set(results.filter(isMemory).map((result) => result.id));
  const added = memories
    .filter((record) => !record.archived && !shown.has(record.id) && matches.names.has(record.sourceRef))
    .slice(0, CONVERSATION_MATCH_LIMIT)
    .map((record) => brainResult(MEMORY_SOURCE, record, query));
  const lastMemory = results.findLastIndex(isMemory);
  const merged = results.toSpliced(lastMemory < 0 ? results.length : lastMemory + 1, 0, ...added);

  return Promise.all(merged.map(async (result) => {
    const name = isMemory(result) ? archiveOf.get(result.id) : null;
    const match = matches.names.has(name) ? await matches.locate(name) : null;
    if (!match) return result;
    // A large conversation was not read: it keeps its preview snippet, and its reader finds the message.
    const [snippet, link] = match.messageId
      ? [match.snippet, `message=${encodeURIComponent(match.messageId)}`]
      : [result.snippet, `find=${encodeURIComponent(match.find)}`];
    return { ...result, snippet, url: `${result.url}?${link}` };
  }));
}

/**
 * Search the brain entity stores.
 *
 * Reads field projections from `brainSearchIndex` rather than
 * `brainStorage.getAll()`, so a keystroke costs an in-memory scan instead of a
 * full stat+read+parse of every record file across eight collection dirs
 * (issue #3506). The index also removes the old `limit: 200` cap on inbox
 * entries — that cap existed only to bound the per-query disk cost.
 */
async function searchBrain(query) {
  const q = query.toLowerCase();
  // allSettled per source: one unreadable store never blanks the others.
  const settled = await Promise.allSettled(BRAIN_SOURCES.map((s) => getBrainProjections(s.type)));
  let failedRead = settled.find((outcome) => outcome.status === 'rejected');
  if (failedRead && settled.every((outcome) => outcome.status === 'rejected')) throw failedRead.reason;

  const results = BRAIN_SOURCES.flatMap((source, i) => {
    const outcome = settled[i];
    if (outcome.status !== 'fulfilled') return [];
    return (outcome.value ?? [])
      .filter((r) => (!source.detail || !r.archived)
        && (source.type !== 'inbox' || r.status !== 'filed')
        && r.searchText.includes(q))
      .map((r) => brainResult(source, r, query));
  }).slice(0, 8);

  const memories = settled[BRAIN_SOURCES.indexOf(MEMORY_SOURCE)].value ?? [];
  const withConversations = await withConversationMatches(results, memories, query).catch((reason) => {
    failedRead ??= { reason };
    return results;
  });

  return { results: withConversations, failedRead };
}

async function searchMemory(query) {
  const activeBackend = await ensureBackend();

  // Postgres backend: use hybrid search (tsvector full-text, no embedding needed)
  if (activeBackend === 'postgres') {
    const searchResult = await hybridSearchMemories(query, null, { limit: 10 });
    const results = (searchResult?.memories ?? [])
      .map(mem => {
        const summary = mem.summary ?? '';
        return {
          id: mem.id,
          title: summary.substring(0, 60),
          snippet: summary,
          url: cosMemoryUrl(mem),
          type: 'memory'
        };
      })
      .slice(0, 5);
    return { results };
  }

  // File backend: use BM25 index + getMemories for metadata
  const [hits, memoryResult] = await Promise.all([
    searchBM25(query, { limit: 10, threshold: 0.1 }),
    getMemories()
  ]);
  const memoryMap = new Map((memoryResult?.memories ?? []).map(m => [m.id, m]));

  const results = (hits ?? [])
    .map(hit => {
      const mem = memoryMap.get(hit.id);
      if (!mem) return null;
      const summary = mem.summary ?? mem.content?.substring(0, 150) ?? '';
      return {
        id: mem.id,
        title: summary.substring(0, 60),
        snippet: summary,
        url: cosMemoryUrl(mem),
        type: 'memory'
      };
    })
    .filter(Boolean)
    .slice(0, 5);

  return { results };
}

async function searchApps(query) {
  const q = query.toLowerCase();
  const apps = await getAllApps({ includeArchived: false });
  const results = (apps ?? [])
    .filter(a => a.name?.toLowerCase().includes(q) || a.description?.toLowerCase().includes(q))
    .map(a => ({
      id: a.id,
      title: a.name,
      snippet: extractSnippet(a.description, query),
      url: `/apps/${encodeURIComponent(a.id)}`,
      type: 'app'
    }))
    .slice(0, 5);

  return { results };
}

async function searchHistory(query) {
  const q = query.toLowerCase();
  const { entries } = await getHistory({ limit: 500 });
  const results = (entries ?? [])
    .filter(e => e.targetName?.toLowerCase().includes(q) || e.action?.toLowerCase().includes(q))
    .map(e => ({
      id: e.id,
      title: e.targetName || e.action,
      snippet: extractSnippet((e.action ?? '') + ' ' + (e.targetName ?? ''), query),
      url: '/devtools/history',
      type: 'history'
    }))
    .slice(0, 5);

  return { results };
}

const HEALTH_METRICS = [
  'step_count',
  'heart_rate',
  'sleep_analysis',
  'hrv',
  'blood_pressure',
  'body_mass',
  'respiratory_rate',
  'blood_glucose',
  'body_temperature'
];

const HEALTH_DISPLAY_NAMES = {
  step_count: 'Steps',
  heart_rate: 'Heart Rate',
  sleep_analysis: 'Sleep',
  hrv: 'HRV',
  blood_pressure: 'Blood Pressure',
  body_mass: 'Body Mass',
  respiratory_rate: 'Respiratory Rate',
  blood_glucose: 'Blood Glucose',
  body_temperature: 'Body Temperature'
};

function searchHealth(query) {
  const q = query.toLowerCase();
  const results = HEALTH_METRICS
    .filter(key => {
      const displayName = HEALTH_DISPLAY_NAMES[key] ?? key;
      return key.toLowerCase().includes(q) || displayName.toLowerCase().includes(q);
    })
    .map(key => {
      const displayName = HEALTH_DISPLAY_NAMES[key] ?? key;
      return {
        id: key,
        title: displayName,
        snippet: `${displayName} health metric data`,
        url: '/meatspace/health',
        type: 'health-metric'
      };
    });

  return { results };
}

// Name matches rank first, then the searchable text fields in the order a creator remembers them.
const MUSIC_VIDEO_TEXT_FIELDS = ['conceptPrompt', 'conceptStyle', 'description', 'lyricsText'];

async function searchMusicVideo(query) {
  const q = query.toLowerCase();
  const has = (value) => typeof value === 'string' && value.toLowerCase().includes(q);
  const rows = (await listMusicVideoProjectSearchRows()) ?? [];
  const named = [];
  const described = [];
  for (const row of rows) {
    if (has(row.name)) named.push({ row, text: row.conceptPrompt || row.conceptStyle || row.description || row.name });
    else {
      const field = MUSIC_VIDEO_TEXT_FIELDS.find((key) => has(row[key]));
      // Lyrics are one cue per line: show the cue that matched, not the first characters of the song.
      if (field) described.push({ row, text: field === 'lyricsText' ? row[field].split('\n').find(has) : row[field] });
    }
  }
  const results = [...named, ...described]
    .slice(0, 5)
    .map(({ row, text }) => ({
      id: row.id,
      title: row.name,
      snippet: extractSnippet(text, query),
      url: `/music-video/${row.id}`,
      type: 'music-video'
    }));

  return { results };
}

// =============================================================================
// FAN-OUT ENGINE
// =============================================================================

const ADAPTERS = [
  { id: 'brain', label: 'Brain', icon: 'Brain', search: searchBrain },
  { id: 'memory', label: 'Memory', icon: 'Cpu', search: searchMemory },
  { id: 'apps', label: 'Apps', icon: 'Package', search: searchApps },
  { id: 'history', label: 'History', icon: 'History', search: searchHistory },
  { id: 'health', label: 'Health', icon: 'HeartPulse', search: searchHealth },
  { id: 'musicVideo', label: 'Music Video', icon: 'Video', search: searchMusicVideo },
  ...localSearchAdapters(extractSnippet)
];

/**
 * Fan out a keyword query to all PortOS data sources in parallel.
 * Report non-empty results and unavailable sources independently.
 */
export async function fanOutSearch(query) {
  // Queries are typed text (people, conditions, journal topics) and must not reach PM2 logs.
  console.log(`🔍 Search fan-out for ${query.length} chars across ${ADAPTERS.length} sources`);

  const settled = await Promise.allSettled(ADAPTERS.map(async ({ search }) => search(query)));
  const sources = [];
  const unavailableSources = [];

  settled.forEach((outcome, index) => {
    const { id, label, icon } = ADAPTERS[index];
    const partial = outcome.status === 'fulfilled';
    if (partial && outcome.value.results.length) {
      sources.push({ id, label, icon, results: outcome.value.results });
    }

    const failure = partial ? outcome.value.failedRead : outcome;
    if (failure) {
      unavailableSources.push({ source: id, label, partial });
      // Keep diagnostic metadata only. Messages can include queries or private paths.
      const code = failure.reason?.code ?? failure.reason?.name;
      const safeCode = typeof code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(code) ? code : 'UnknownError';
      console.error(`❌ Search source ${id} failed: ${safeCode}`);
    }
  });

  const totalResults = sources.reduce((sum, s) => sum + s.results.length, 0);
  console.log(`✅ Search complete for ${query.length} chars: ${totalResults} results across ${sources.length} sources`);

  return { sources, unavailableSources };
}
