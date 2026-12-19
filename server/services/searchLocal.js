import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';

const RESULT_LIMIT = 5;

async function loadWorks() {
  const { writersRoomStore } = await import('./writersRoom/store.js');
  const { loadWorkSearchLogline } = await import('./writersRoom/analysisSnapshots.js');
  const works = await writersRoomStore().listWorkSummaries();
  works.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.id.localeCompare(b.id));
  // Work manifests have a format (kind). Loglines live in saved evaluations.
  return mapWithConcurrency(works, 4, async (work) => ({
    ...work,
    logline: await loadWorkSearchLogline(work.id).catch(() => null)
  }));
}

const SOURCES = [
  {
    id: 'writersRoom', label: 'Writers Room', icon: 'PenLine', type: 'work',
    load: async () => ({ records: await loadWorks() }),
    title: (r) => r.title,
    fields: (r) => [r.logline, r.kind?.replaceAll('-', ' ')],
    url: (r) => `/writers-room/works/${encodeURIComponent(r.id)}`
  },
  {
    id: 'universes', label: 'Universes', icon: 'Globe', type: 'universe',
    load: async () => {
      const { listUniverseSummaries } = await import('./universeBuilder/crud.js');
      return { records: await listUniverseSummaries({ includePremise: true }) };
    },
    title: (r) => r.name,
    fields: (r) => [r.premise, r.logline],
    url: (r) => `/universes/${encodeURIComponent(r.id)}`
  },
  {
    id: 'moodBoards', label: 'Mood Boards', icon: 'Palette', type: 'mood-board',
    load: async () => {
      const { listBoardNames } = await import('./moodBoard/db.js');
      return { records: await listBoardNames() };
    },
    title: (r) => r.name,
    fields: () => [],
    url: (r) => `/mood-boards/${encodeURIComponent(r.id)}`
  },
  {
    id: 'storyboards', label: 'Storyboards', icon: 'Clapperboard', type: 'storyboard',
    load: async () => {
      const { listStoryboards } = await import('./storyboards/index.js');
      return { records: await listStoryboards() };
    },
    title: (r) => r.name,
    fields: (r) => [r.logline],
    url: (r) => `/storyboards/${encodeURIComponent(r.id)}`
  },
  {
    id: 'decks', label: 'Decks', icon: 'Spade', type: 'deck',
    load: async () => {
      const { listDeckNames } = await import('./decks.js');
      return { records: await listDeckNames() };
    },
    title: (r) => r.name,
    fields: (r) => [r.description],
    url: (r) => `/decks/${encodeURIComponent(r.id)}`
  },
  {
    id: 'sprites', label: 'Sprites', icon: 'Gamepad2', type: 'sprite',
    load: async () => {
      const { listRecords } = await import('./sprites/records.js');
      return { records: await listRecords() };
    },
    title: (r) => r.name,
    fields: () => [],
    url: (r) => `/sprites/${encodeURIComponent(r.id)}`
  },
  {
    id: 'rounds', label: 'Rounds', icon: 'ListMusic', type: 'round',
    load: async () => {
      const { listRounds } = await import('./rounds.js');
      return { records: await listRounds() };
    },
    title: (r) => r.title,
    fields: (r) => [r.artist],
    url: (r) => `/rounds/${encodeURIComponent(r.id)}`
  },
  {
    id: 'collections', label: 'Collections', icon: 'FolderOpen', type: 'collection',
    load: async () => {
      const { listCollections } = await import('./mediaCollections/collectionStore.js');
      return { records: await listCollections() };
    },
    title: (r) => r.name,
    fields: (r) => [r.description],
    url: (r) => `/media/collections/${encodeURIComponent(r.id)}`
  },
  {
    id: 'threejsModels', label: '3D Models', icon: 'Box', type: 'threejs-model',
    load: async () => {
      const { listModels } = await import('./threejsModels/index.js');
      return { records: await listModels({ summary: true }) };
    },
    title: (r) => r.name,
    fields: () => [],
    url: (r) => `/3d/threejs/${encodeURIComponent(r.id)}`
  },
  {
    id: 'pipeline', label: 'Series Pipeline', icon: 'Layers', type: 'series',
    load: async () => {
      const { listSeriesSummaries } = await import('./pipeline/series.js');
      return { records: await listSeriesSummaries() };
    },
    title: (r) => r.name,
    fields: (r) => [r.logline],
    url: (r) => `/pipeline/series/${encodeURIComponent(r.id)}`
  },
  {
    id: 'goals', label: 'Goals', icon: 'Target', type: 'goal',
    load: async () => {
      const { DEFAULT_GOALS, GOALS_FILE, loadJSON } = await import('./identity/store.js');
      const { goals } = await loadJSON(GOALS_FILE, DEFAULT_GOALS, { strict: true });
      return { records: goals };
    },
    title: (r) => r.title,
    fields: (r) => [r.description, r.category],
    url: (r) => `/goals/list/${encodeURIComponent(r.id)}`
  },
  {
    id: 'tribe', label: 'Tribe', icon: 'Users', type: 'contact',
    load: async (query) => {
      const { searchPeople } = await import('./tribe.js');
      return { records: await searchPeople(query, RESULT_LIMIT) };
    },
    title: (r) => r.name,
    fields: (r) => [r.relationship, r.notes],
    url: (r) => `/tribe?person=${encodeURIComponent(r.id)}`
  },
  {
    id: 'notes', label: 'Vault Notes', icon: 'BookOpen', type: 'note',
    load: async (query) => (await import('./obsidian.js')).searchVaultMetadata(query, RESULT_LIMIT),
    title: (r) => r.title,
    fields: (r) => [r.path, ...r.headings],
    url: (r) => {
      const route = r.folder.startsWith('wiki') ? '/wiki/browse' : '/brain/notes';
      const params = new URLSearchParams({ vault: r.vaultId, note: r.path });
      return `${route}?${params}`;
    }
  }
];

export function localSearchAdapters(extractSnippet) {
  return SOURCES.map(({ id, label, icon, type, load, title, fields, url }) => ({
    id, label, icon,
    search: async (query) => {
      const lower = query.toLowerCase();
      const matches = (value) => typeof value === 'string' && value.toLowerCase().includes(lower);
      const { records, failedRead } = await load(lower);
      const results = [];
      for (const record of records) {
        const name = title(record);
        const extra = fields(record);
        const matchedField = extra.find(matches);
        if (!matches(name) && !matchedField) continue;
        results.push({
          id: record.id,
          title: name,
          snippet: extractSnippet(matchedField ?? extra.find((value) => typeof value === 'string' && value) ?? name, query),
          url: url(record),
          type
        });
        if (results.length === RESULT_LIMIT) break;
      }
      return { results, failedRead };
    }
  }));
}
