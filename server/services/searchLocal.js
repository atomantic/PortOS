import { threadRefUrl } from '../lib/threadRefKinds.js';
import { readScriptText } from './writersRoom/search/scriptText.js';

const RESULT_LIMIT = 5;
const WRITERS_ROOM_BATCH_SIZE = 4;
// The workbench keeps a version chain per idea; bound the scan to the newest drafts.
const DRAFT_LIMIT = 200;

const matchesQuery = (value, lower) => typeof value === 'string' && value.toLowerCase().includes(lower);

async function evaluateWritersRoomWork(work, lower, loadWorkSearchLogline) {
  const titleMatched = matchesQuery(work.title, lower);
  const formattedKind = work.kind?.replaceAll('-', ' ');
  const kindMatched = matchesQuery(formattedKind, lower);
  // Work manifests have a format (kind). Loglines live in saved evaluations.
  const logline = await loadWorkSearchLogline(work.id).catch(() => null);
  // Logline and formatted kind outrank script body for snippet selection, so matching either skips readScriptText.
  if (matchesQuery(logline, lower) || kindMatched) {
    return { ...work, logline, bodyText: '' };
  }
  if (work.kind === 'screenplay') {
    // Screenplays are found by their script (dialogue, headings, shot prompts); an unreadable draft stays title-searchable.
    const bodyText = await readScriptText(work).catch(() => '');
    if (titleMatched || matchesQuery(bodyText, lower)) {
      return { ...work, logline, bodyText };
    }
    return null;
  }
  return titleMatched ? { ...work, logline, bodyText: '' } : null;
}

// Lazily evaluate Writers Room works in updatedAt DESC, id ASC order using bounded parallel batches
// and stop once RESULT_LIMIT matches are collected, preserving exact snippet priority without
// serializing rare/no-match scans.
async function loadWritersRoomMatches(lower) {
  const { writersRoomStore } = await import('./writersRoom/store.js');
  const { loadWorkSearchLogline } = await import('./writersRoom/analysisSnapshots.js');
  const works = [...await writersRoomStore().listWorkSummaries()];
  works.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.id.localeCompare(b.id));
  const records = [];
  for (let i = 0; i < works.length && records.length < RESULT_LIMIT; ) {
    const remaining = RESULT_LIMIT - records.length;
    const batch = [];
    let guaranteed = 0;
    while (i < works.length && batch.length < WRITERS_ROOM_BATCH_SIZE && guaranteed < remaining) {
      const work = works[i++];
      if (matchesQuery(work.title, lower) || matchesQuery(work.kind?.replaceAll('-', ' '), lower)) {
        guaranteed += 1;
      }
      batch.push(work);
    }
    const evaluated = await Promise.all(
      batch.map((work) => evaluateWritersRoomWork(work, lower, loadWorkSearchLogline))
    );
    for (const record of evaluated) {
      if (!record) continue;
      records.push(record);
      if (records.length === RESULT_LIMIT) break;
    }
  }
  return { records };
}

function matchingLine(text, lower) {
  return text.split('\n').find((line) => line.toLowerCase().includes(lower))?.trim() || text;
}

const SOURCES = [
  {
    id: 'writersRoom', label: 'Writers Room', icon: 'PenLine', type: 'work',
    load: (query) => loadWritersRoomMatches(query),
    title: (r) => r.title,
    fields: (r) => [r.logline, r.kind?.replaceAll('-', ' '), r.bodyText],
    // A script is long: show the line that matched, not its first characters.
    focus: matchingLine,
    // Screenplays are authored and filmed in Film; every other kind lives in the Writers Room.
    url: (r) => r.kind === 'screenplay'
      ? `/film/${encodeURIComponent(r.id)}`
      : `/writers-room/works/${encodeURIComponent(r.id)}`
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
      const { listBoardSearchRows } = await import('./moodBoard/db.js');
      return { records: await listBoardSearchRows() };
    },
    title: (r) => r.name,
    fields: (r) => [r.description],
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
      const { listRoundSummaries } = await import('./rounds.js');
      return { records: await listRoundSummaries() };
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
    id: 'blenderModels', label: 'Blender Models', icon: 'Box', type: 'blender-model',
    load: async () => {
      const { listModels } = await import('./blenderModels/store.js');
      return { records: await listModels({ summary: true }) };
    },
    title: (r) => r.name,
    fields: (r) => [r.description],
    url: (r) => `/3d/blender/${encodeURIComponent(r.id)}`
  },
  {
    id: 'worldProjects', label: 'World Builder', icon: 'Boxes', type: 'world-project',
    load: async () => {
      const { listWorldProjects } = await import('./worldBuilder/store.js');
      return { records: await listWorldProjects() };
    },
    title: (r) => r.name,
    fields: (r) => [r.description],
    url: (r) => `/world-builder/${encodeURIComponent(r.id)}`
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
    id: 'pipelineIssues', label: 'Pipeline Issues', icon: 'Ticket', type: 'issue',
    load: async () => {
      const { listAllIssues } = await import('./pipeline/issueCrud.js');
      const issues = await listAllIssues({ withHistory: false });
      return { records: issues.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.id.localeCompare(b.id)) };
    },
    title: (r) => r.title,
    fields: () => [],
    url: (r) => threadRefUrl('issue', r.id)
  },
  {
    id: 'tracks', label: 'Tracks', icon: 'Music', type: 'track',
    load: async () => {
      const { listTrackSearchRows } = await import('./tracks/index.js');
      const tracks = await listTrackSearchRows();
      return { records: tracks.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || a.id.localeCompare(b.id)) };
    },
    title: (r) => r.title,
    fields: (r) => [r.artist, r.lyrics],
    // A lyric sheet is long: show the line that matched, not its first characters.
    focus: matchingLine,
    url: (r) => `/music/tracks/${encodeURIComponent(r.id)}`
  },
  {
    id: 'creativeDirector', label: 'Creative Director', icon: 'Video', type: 'creative-director',
    load: async () => {
      const { listProjectNames } = await import('./creativeDirector/local.js');
      return { records: await listProjectNames() };
    },
    title: (r) => r.name,
    fields: () => [],
    url: (r) => `/creative-director/${encodeURIComponent(r.id)}/overview`
  },
  {
    id: 'codeAnimationFilms', label: 'Code Animation Films', icon: 'FileCode2', type: 'code-animation-film',
    load: async (query) => {
      const { searchFilmProjects } = await import('./codeAnimation/projects.js');
      return { records: await searchFilmProjects(query, RESULT_LIMIT) };
    },
    title: (r) => r.title,
    fields: () => [],
    url: (r) => `/code-animation/production/films/${encodeURIComponent(r.id)}/shots`
  },
  {
    id: 'storyBuilder', label: 'Story Builder', icon: 'Wand2', type: 'story-builder',
    load: async () => {
      const { listStorySessions } = await import('./storyBuilder/crud.js');
      return { records: await listStorySessions() };
    },
    title: (r) => r.title,
    fields: () => [],
    url: (r) => `/story-builder/${encodeURIComponent(r.id)}/idea`
  },
  {
    id: 'fableLoom', label: 'FableLoom', icon: 'BookMarked', type: 'fableloom',
    load: async () => {
      const { listLoomSummaries } = await import('./fableLoom/records.js');
      return { records: await listLoomSummaries() };
    },
    title: (r) => r.name,
    fields: (r) => [r.logline],
    url: (r) => `/fableloom/${encodeURIComponent(r.id)}`
  },
  {
    id: 'videoTimeline', label: 'Video Timeline', icon: 'Clapperboard', type: 'video-timeline',
    load: async () => {
      const { listProjects } = await import('./videoTimeline/local.js');
      return { records: await listProjects() };
    },
    title: (r) => r.name,
    fields: () => [],
    url: (r) => `/media/timeline/${encodeURIComponent(r.id)}`
  },
  {
    id: 'ideaLoomLists', label: 'IdeaLoom Lists', icon: 'ListChecks', type: 'idealoom-list',
    load: async () => {
      const { listLists } = await import('./idealoomLists.js');
      return { records: await listLists() };
    },
    title: (r) => r.title,
    fields: (r) => [r.category, r.prompt, (r.ideas ?? []).join('\n')],
    // The ideas are one per line: show the line that matched, not the whole list.
    focus: matchingLine,
    url: (r) => `/brain/ideas?${new URLSearchParams({ view: 'lists', list: r.id })}`
  },
  {
    id: 'ideaWorkbench', label: 'Idea Workbench', icon: 'Lightbulb', type: 'idea-draft',
    load: async () => {
      const { listSketches } = await import('./creativeSketches/store.js');
      return { records: await listSketches({ source: 'idea', limit: DRAFT_LIMIT }) };
    },
    title: (r) => r.title,
    fields: () => [],
    url: (r) => `/brain/ideas?${new URLSearchParams({ view: 'workbench', sketch: r.id })}`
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
  return SOURCES.map(({ id, label, icon, type, load, title, fields, focus, url }) => ({
    id, label, icon,
    search: async (query) => {
      const lower = query.toLowerCase();
      const matches = (value) => matchesQuery(value, lower);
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
          snippet: extractSnippet((matchedField && focus ? focus(matchedField, lower) : matchedField) ?? extra.find((value) => typeof value === 'string' && value) ?? name, query),
          url: url(record),
          type
        });
        if (results.length === RESULT_LIMIT) break;
      }
      return { results, failedRead };
    }
  }));
}
