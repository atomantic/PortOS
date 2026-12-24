import { describe, it, expect, vi, beforeEach } from 'vitest'
import EventEmitter from 'events'

// Mock all dependencies. Brain search runs through the REAL brainSearchIndex
// (issue #3506), so the seam mocked here is brainStorage's disk reader.
vi.mock('./brain/brainStorage.js', () => ({
  brainEvents: new EventEmitter(),
  getAll: vi.fn().mockResolvedValue([]),
  memoryRecencyMs: (record) => Date.parse(record?.updatedAt ?? '') || 0
}))

vi.mock('./memory/memoryBM25.js', () => ({
  searchBM25: vi.fn().mockResolvedValue([])
}))

vi.mock('./memory/memoryBackend.js', () => ({
  getMemories: vi.fn().mockResolvedValue({ memories: [] }),
  ensureBackend: vi.fn().mockResolvedValue('file'),
  hybridSearchMemories: vi.fn().mockResolvedValue({ memories: [] })
}))

vi.mock('./apps.js', () => ({
  getAllApps: vi.fn().mockResolvedValue([])
}))

vi.mock('./history.js', () => ({
  getHistory: vi.fn().mockResolvedValue({ entries: [] })
}))

// Only the search projection is exported: a full-record read would fail as a missing export.
vi.mock('./musicVideo/projects/projects.js', () => ({
  listProjectSearchRows: vi.fn().mockResolvedValue([])
}))

const local = vi.hoisted(() => Object.fromEntries(
  ['works', 'universes', 'series', 'goals', 'people', 'notes', 'analysis', 'callProvider',
   'boards', 'storyboards', 'decks', 'sprites', 'rounds', 'collections', 'models', 'issues', 'tracks', 'directors', 'films', 'stories',
   'boardRows', 'looms', 'timelines', 'blenders', 'worlds', 'lists', 'drafts', 'draftBody'].map((key) => [key, vi.fn()])
));
vi.mock('./writersRoom/store.js', () => ({ writersRoomStore: () => ({ listWorkSummaries: local.works }) }));
vi.mock('./writersRoom/workManifest.js', () => ({ readDraftFile: local.draftBody }));
vi.mock('./writersRoom/analysisSnapshots.js', () => ({ loadWorkSearchLogline: local.analysis }));
vi.mock('./universeBuilder/crud.js', () => ({ listUniverseSummaries: local.universes }));
vi.mock('./moodBoard/db.js', () => ({ listBoardNames: local.boards, listBoardSearchRows: local.boardRows }));
vi.mock('./fableLoom/records.js', () => ({ listLoomSummaries: local.looms }));
vi.mock('./videoTimeline/local.js', () => ({ listProjects: local.timelines }));
vi.mock('./blenderModels/store.js', () => ({ listModels: local.blenders }));
vi.mock('./worldBuilder/store.js', () => ({ listWorldProjects: local.worlds }));
vi.mock('./idealoomLists.js', () => ({ listLists: local.lists }));
vi.mock('./creativeSketches/store.js', () => ({ listSketches: local.drafts }));
vi.mock('./storyboards/index.js', () => ({ listStoryboards: local.storyboards }));
vi.mock('./decks.js', () => ({ listDeckNames: local.decks }));
vi.mock('./sprites/records.js', () => ({ listRecords: local.sprites }));
vi.mock('./rounds.js', () => ({ listRoundSummaries: local.rounds }));
vi.mock('./mediaCollections/collectionStore.js', () => ({ listCollections: local.collections }));
vi.mock('./threejsModels/index.js', () => ({ listModels: local.models }));
vi.mock('./pipeline/series.js', () => ({ listSeriesSummaries: local.series }));
vi.mock('./pipeline/issueCrud.js', () => ({ listAllIssues: local.issues }));
vi.mock('./tracks/index.js', () => ({ listTrackSearchRows: local.tracks }));
vi.mock('./storyBuilder/crud.js', () => ({ listStorySessions: local.stories }));
vi.mock('./creativeDirector/local.js', () => ({ listProjectNames: local.directors }));
vi.mock('./codeAnimation/projects.js', () => ({ listProductionProjects: local.films }));
vi.mock('./identity/store.js', () => ({ DEFAULT_GOALS: { goals: [] }, GOALS_FILE: 'goals.json', loadJSON: local.goals }));
vi.mock('./tribe.js', () => ({ searchPeople: local.people }));
vi.mock('./obsidian.js', () => ({ searchVaultMetadata: local.notes }));
vi.mock('./aiProvider.js', () => ({ callProviderAISimple: local.callProvider }));

import { fanOutSearch } from './search.js'
import { getAll } from './brain/brainStorage.js'
import { __resetBrainSearchIndex, BRAIN_SEARCH_TYPES } from './brain/brainSearchIndex.js'
import { searchBM25 } from './memory/memoryBM25.js'
import { getMemories, ensureBackend, hybridSearchMemories } from './memory/memoryBackend.js'
import { getAllApps } from './apps.js'
import { getHistory } from './history.js'
import { listProjectSearchRows as listMusicVideoProjects } from './musicVideo/projects/projects.js'

// Per-type record fixtures the mocked brainStorage.getAll serves.
let brainRecords = {}
const setBrainRecords = (type, records) => { brainRecords[type] = records }

describe('search service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const mock of Object.values(local)) mock.mockReset().mockResolvedValue([]);
    local.goals.mockResolvedValue({ goals: [] });
    local.notes.mockResolvedValue({ records: [] });
    local.analysis.mockResolvedValue(null);
    local.films.mockResolvedValue({ items: [], nextCursor: null });
    brainRecords = {}
    __resetBrainSearchIndex()
    getAll.mockImplementation(async (type) => brainRecords[type] ?? [])
    ensureBackend.mockResolvedValue('file')
    searchBM25.mockResolvedValue([])
    getMemories.mockResolvedValue({ memories: [] })
    hybridSearchMemories.mockResolvedValue({ memories: [] })
    getAllApps.mockResolvedValue([])
    getHistory.mockResolvedValue({ entries: [] })
    listMusicVideoProjects.mockResolvedValue([])
  })

  describe('fanOutSearch', () => {
    it('omits healthy sources with no matches', async () => {
      expect(await fanOutSearch('nonexistent')).toEqual({ sources: [], unavailableSources: [] })
    })

    it('logs query length and counts, never the query text', async () => {
      setBrainRecords('inbox', [{ id: 'i1', capturedText: 'alice example note' }])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const { sources: results } = await fanOutSearch('alice example')
        expect(results.length).toBeGreaterThan(0)
        const lines = logSpy.mock.calls.map((args) => args.join(' '))
        expect(lines.some((l) => l.includes('alice example'))).toBe(false)
        expect(lines.some((l) => l.includes('13 chars'))).toBe(true)
        expect(lines.some((l) => /: \d+ results across \d+ sources/.test(l))).toBe(true)
      } finally {
        logSpy.mockRestore()
      }
    })

    it('matches creative and life records on their saved fields and opens their detail routes', async () => {
      local.works.mockResolvedValue([
        { id: 'work-1', title: 'Example play', kind: 'screenplay' },
        { id: 'work-2', title: 'Example story', kind: 'short-story' },
      ]);
      local.analysis.mockImplementation(async (id) => id === 'work-1' ? 'A GARDEN heist' : null);
      local.universes.mockResolvedValue([{ id: 'u #1', name: 'Example world', premise: 'Floating garden' }]);
      local.series.mockResolvedValue([{ id: 's1', name: 'Example series', logline: 'A garden mystery' }]);
      local.goals.mockResolvedValue({ goals: [{ id: 'g1', title: 'Example goal', category: 'garden' }] });
      local.people.mockResolvedValue([{ id: 'p&1', name: 'Example person', notes: 'Works at the garden' }]);
      local.notes.mockResolvedValue({ records: [
        { id: 'v1-note', vaultId: 'vault&1', title: 'Example note', path: 'wiki/One #1.md', folder: 'wiki', headings: ['Garden'] },
        { id: 'v2-note', vaultId: 'vault-2', title: 'Other note', path: 'garden/One.md', folder: 'garden', headings: [] },
      ] });

      const { sources } = await fanOutSearch('GaRdEn');
      expect(sources.map(({ id, icon, results }) => [id, icon, results.map((r) => [r.url, r.snippet])])).toEqual([
        ['writersRoom', 'PenLine', [['/film/work-1', 'A GARDEN heist']]],
        ['universes', 'Globe', [['/universes/u%20%231', 'Floating garden']]],
        ['pipeline', 'Layers', [['/pipeline/series/s1', 'A garden mystery']]],
        ['goals', 'Target', [['/goals/list/g1', 'garden']]],
        ['tribe', 'Users', [['/tribe?person=p%261', 'Works at the garden']]],
        ['notes', 'BookOpen', [
          ['/wiki/browse?vault=vault%261&note=wiki%2FOne+%231.md', 'Garden'],
          ['/brain/notes?vault=vault-2&note=garden%2FOne.md', 'garden/One.md'],
        ]],
      ]);
      expect(local.universes).toHaveBeenCalledWith({ includePremise: true });
      expect(local.people).toHaveBeenCalledWith('garden', 5);
      expect(local.notes).toHaveBeenCalledWith('garden', 5);
      expect(local.callProvider).not.toHaveBeenCalled();
      expect((await fanOutSearch('short story')).sources[0].results[0].url).toBe('/writers-room/works/work-2');
    });

    it('finds creative library records by name and opens their detail routes', async () => {
      local.boardRows.mockResolvedValue([{ id: 'b #1', name: 'Quartz mood', description: '' }, { id: 'b2', name: 'Other', description: 'misc' }]);
      local.storyboards.mockResolvedValue([{ id: 'sb1', name: 'Quartz board', logline: 'x' }]);
      local.decks.mockResolvedValue([{ id: 'd1', name: 'Quartz deck', description: '' }]);
      local.sprites.mockResolvedValue([{ id: 'quartz-hero', name: 'Quartz hero' }]);
      local.rounds.mockResolvedValue([{ id: 'r1', title: 'Quartz Round', artist: 'Anon' }]);
      local.collections.mockResolvedValue([{ id: 'c1', name: 'Quartz set', description: 'misc' }]);
      local.models.mockResolvedValue([{ id: 'threejs-1', name: 'Quartz crystal' }]);

      const { sources, unavailableSources } = await fanOutSearch('quartz');
      expect(unavailableSources).toEqual([]);
      expect(sources.map(({ id, icon, results }) => [id, icon, results.map((r) => r.url)])).toEqual([
        ['moodBoards', 'Palette', ['/mood-boards/b%20%231']],
        ['storyboards', 'Clapperboard', ['/storyboards/sb1']],
        ['decks', 'Spade', ['/decks/d1']],
        ['sprites', 'Gamepad2', ['/sprites/quartz-hero']],
        ['rounds', 'ListMusic', ['/rounds/r1']],
        ['collections', 'FolderOpen', ['/media/collections/c1']],
        ['threejsModels', 'Box', ['/3d/threejs/threejs-1']],
      ]);
    });

    it('matches a mood board by its description', async () => {
      local.boardRows.mockResolvedValue([{ id: 'b1', name: 'Plain name', description: 'Foggy harbor at dawn' }]);
      const { sources } = await fanOutSearch('foggy harbor');
      expect(sources.map(({ id, results }) => [id, results.map((r) => [r.url, r.snippet])])).toEqual([
        ['moodBoards', [['/mood-boards/b1', 'Foggy harbor at dawn']]],
      ]);
    });

    it('finds FableLoom, Video Timeline, Blender, IdeaLoom list and Idea Workbench records and opens their pages', async () => {
      local.looms.mockResolvedValue([{ id: 'l #1', name: 'Ember tale', logline: '' }, { id: 'l2', name: 'Other', logline: 'An ember story' }]);
      local.timelines.mockResolvedValue([{ id: 'tl-1', name: 'Ember cut', segments: [] }]);
      local.blenders.mockResolvedValue([{ id: 'bmodel-1', name: 'Anvil', description: 'Glowing ember anvil' }]);
      local.lists.mockResolvedValue([
        { id: 'li-1', title: 'Camp ideas', category: 'travel', prompt: 'p', ideas: ['tent', 'Ember lantern', 'stove'] },
        { id: 'li-2', title: 'Ember list', category: '', prompt: '', ideas: [] },
      ]);
      local.drafts.mockResolvedValue([{ id: 'd #1', title: 'Ember draft', status: 'ready' }]);

      const { sources, unavailableSources } = await fanOutSearch('ember');
      expect(unavailableSources).toEqual([]);
      expect(sources.map(({ id, icon, results }) => [id, icon, results.map((r) => [r.url, r.snippet])])).toEqual([
        ['blenderModels', 'Box', [['/3d/blender/bmodel-1', 'Glowing ember anvil']]],
        ['fableLoom', 'BookMarked', [['/fableloom/l%20%231', 'Ember tale'], ['/fableloom/l2', 'An ember story']]],
        ['videoTimeline', 'Clapperboard', [['/media/timeline/tl-1', 'Ember cut']]],
        ['ideaLoomLists', 'ListChecks', [
          ['/brain/ideas?view=lists&list=li-1', 'Ember lantern'],
          ['/brain/ideas?view=lists&list=li-2', 'Ember list'],
        ]],
        ['ideaWorkbench', 'Lightbulb', [['/brain/ideas?view=workbench&sketch=d+%231', 'Ember draft']]],
      ]);
    });

    it('finds World Builder projects by name or description and opens the project', async () => {
      local.worlds.mockResolvedValue([
        { id: 'world #1', name: 'Reading room', description: 'A quiet library' },
        { id: 'world-2', name: 'Attic', description: 'Books by the reading lamp' },
        { id: 'world-3', name: 'Harbor', description: '' },
      ]);

      const { sources, unavailableSources } = await fanOutSearch('READING');
      expect(unavailableSources).toEqual([]);
      expect(sources.map(({ id, label, icon, results }) => [id, label, icon, results.map((r) => [r.url, r.snippet])])).toEqual([
        ['worldProjects', 'World Builder', 'Boxes', [
          ['/world-builder/world%20%231', 'A quiet library'],
          ['/world-builder/world-2', 'Books by the reading lamp'],
        ]],
      ]);
    });

    it('opens screenplays in Film and every other work kind in the Writers Room', async () => {
      local.works.mockResolvedValue([
        { id: 'work #1', title: 'Harbor script', kind: 'screenplay' },
        { id: 'work-2', title: 'Harbor story', kind: 'short-story' },
      ]);
      const { sources } = await fanOutSearch('harbor');
      expect(sources[0].results.map((r) => [r.title, r.url])).toEqual([
        ['Harbor script', '/film/work%20%231'],
        ['Harbor story', '/writers-room/works/work-2'],
      ]);
    });

    it('finds tracks, Creative Director projects, Pipeline issues, Code Animation films and Story Builder stories and opens their pages', async () => {
      local.stories.mockResolvedValue([{ id: 'st-1', title: 'Lantern story', updatedAt: '2026-01-01T00:00:00.000Z' }]);
      local.tracks.mockResolvedValue([
        { id: 't #1', title: 'Lantern theme', artist: 'Anon', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 't2', title: 'Other', artist: 'Anon', createdAt: '2026-01-02T00:00:00.000Z' },
      ]);
      local.directors.mockResolvedValue([{ id: 'cd-1', name: 'Lantern trailer' }, { id: 'cd-2', name: null }]);
      local.issues.mockResolvedValue([{ id: 'iss-1', title: 'Lantern festival', updatedAt: '2026-01-01T00:00:00.000Z' }]);
      local.films.mockResolvedValue({
        items: [{ id: 'f #1', title: 'Lantern short', kind: 'film' }, { id: 'p1', title: 'Lantern package', kind: 'package' }],
        nextCursor: null,
      });

      const { sources, unavailableSources } = await fanOutSearch('lantern');
      expect(unavailableSources).toEqual([]);
      expect(sources.map(({ id, icon, results }) => [id, icon, results.map((r) => [r.title, r.url])])).toEqual([
        ['pipelineIssues', 'Ticket', [['Lantern festival', '/pipeline/issues/iss-1/concept']]],
        ['tracks', 'Music', [['Lantern theme', '/music/tracks/t%20%231']]],
        ['creativeDirector', 'Video', [['Lantern trailer', '/creative-director/cd-1/overview']]],
        ['codeAnimationFilms', 'FileCode2', [['Lantern short', '/code-animation/production/films/f%20%231/shots']]],
        ['storyBuilder', 'Wand2', [['Lantern story', '/story-builder/st-1/idea']]],
      ]);
    });

    it('walks every Code Animation page so older films stay searchable', async () => {
      local.films
        .mockResolvedValueOnce({ items: [{ id: 'f1', title: 'Newer cut', kind: 'film' }], nextCursor: 'next' })
        .mockResolvedValueOnce({ items: [{ id: 'f2', title: 'Older cut', kind: 'film' }], nextCursor: null });
      const { sources } = await fanOutSearch('cut');
      expect(sources[0].results.map((r) => r.id)).toEqual(['f1', 'f2']);
      expect(local.films).toHaveBeenLastCalledWith({ limit: 100, cursor: 'next' });
    });

    it('reports a failing creative library as unavailable without blanking the others', async () => {
      local.decks.mockRejectedValue(Object.assign(new Error('boom'), { code: 'EIO' }));
      local.sprites.mockResolvedValue([{ id: 's1', name: 'Quartz hero' }]);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { sources, unavailableSources } = await fanOutSearch('quartz');
        expect(unavailableSources).toEqual([{ source: 'decks', label: 'Decks', partial: false }]);
        expect(sources.map((source) => source.id)).toEqual(['sprites']);
      } finally {
        error.mockRestore();
      }
    });

    it('keeps the other sources when a new adapter fails and caps matches at five', async () => {
      local.universes.mockRejectedValue(Object.assign(new Error('synthetic private message'), { code: 'EIO' }));
      local.series.mockResolvedValue(Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, name: 'Synthetic private query' })));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { sources, unavailableSources } = await fanOutSearch('synthetic private query');
        expect(unavailableSources).toEqual([{ source: 'universes', label: 'Universes', partial: false }]);
        expect(error.mock.calls).toEqual([['❌ Search source universes failed: EIO']]);
        expect(sources.map((source) => source.id)).toEqual(['pipeline']);
        expect(sources[0].results.map((result) => result.id)).toEqual(['s0', 's1', 's2', 's3', 's4']);
        expect([...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].flat().join(' ')).not.toMatch(/synthetic private (query|message)/);
      } finally {
        log.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }
    });

    it('should search across brain inbox entries', async () => {
      setBrainRecords('inbox', [
        { id: 'i1', capturedText: 'Hello world from inbox' },
        { id: 'i2', capturedText: 'Another thought' }
      ])

      const { sources: results } = await fanOutSearch('hello')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'i1', type: 'inbox', title: 'Hello world from inbox', url: '/brain/inbox' }]
      })
    })

    it.each(['followUps', 'tags'])('matches people by %s', async (field) => {
      setBrainRecords('people', [{ id: 'p1', name: 'Example Person', [field]: ['Call Tomorrow'] }])

      const { sources } = await fanOutSearch('call tomorrow')
      expect(sources.find(s => s.id === 'brain').results.map(r => r.id)).toEqual(['p1'])
    })

    it('excludes a filed inbox capture while returning its destination', async () => {
      setBrainRecords('inbox', [{ id: 'i1', status: 'filed', capturedText: 'Example filing' }])
      setBrainRecords('memories', [{ id: 'm1', title: 'Example filing' }])

      const { sources } = await fanOutSearch('example filing')
      expect(sources.find(s => s.id === 'brain').results.map(r => r.id)).toEqual(['m1'])
    })

    it('should search across people', async () => {
      setBrainRecords('people', [
        { id: 'person? #1', name: 'John Doe', context: 'Friend from school' },
        { id: 'p2', name: 'Jane Smith', context: 'Colleague at work' }
      ])

      const { sources: results } = await fanOutSearch('john')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'person? #1', type: 'person', title: 'John Doe', url: '/brain/memory/people/person%3F%20%231' }]
      })
    })

    it('finds SongBook songs by title, artist, tags and description and opens the viewer', async () => {
      setBrainRecords('songs', [
        { id: 'song #1', title: 'Harbor Lights', artist: 'Example Band', tags: ['folk'], description: 'Slow waltz' },
        { id: 'song-2', title: 'Archived', artist: 'Example Band', archived: true },
        { id: 'song-3', title: 'Unrelated', artist: 'Nobody' },
      ])

      for (const query of ['harbor', 'example band', 'folk', 'waltz']) {
        const { sources } = await fanOutSearch(query)
        expect(sources.find(s => s.id === 'brain').results).toEqual([
          { id: 'song #1', type: 'song', title: 'Harbor Lights', snippet: 'Example Band', url: '/songbook/song%20%231' }
        ])
      }
    })

    it('should search across projects', async () => {
      setBrainRecords('projects', [
        { id: 'pr1', name: 'PortOS', notes: 'Personal operating system' }
      ])

      const { sources: results } = await fanOutSearch('portos')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'pr1', type: 'project', title: 'PortOS', url: '/brain/memory/projects/pr1' }]
      })
    })

    it('should search across ideas', async () => {
      setBrainRecords('ideas', [
        { id: 'id1', title: 'AI assistant', oneLiner: 'Build a smart agent', notes: 'Use LLMs' }
      ])

      const { sources: results } = await fanOutSearch('agent')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'id1', type: 'idea', title: 'AI assistant', url: '/brain/memory/ideas/id1' }]
      })
    })

    it('should search across links', async () => {
      setBrainRecords('links', [
        { id: 'l1', title: 'GitHub', url: 'https://github.com', description: 'Code hosting platform' }
      ])

      const { sources: results } = await fanOutSearch('github')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'l1', type: 'link', title: 'GitHub', url: '/brain/links' }]
      })
    })

    it('should search across threads and deep-link the record drawer', async () => {
      setBrainRecords('threads', [
        { id: 'th1', title: 'Renew the domain', nextAction: 'Log into the registrar', notes: 'Expires soon' },
        { id: 'th2', title: 'Unrelated', nextAction: 'Nothing here', notes: '' }
      ])

      const { sources: results } = await fanOutSearch('registrar')
      const brainSource = results.find(s => s.id === 'brain')
      expect(brainSource.results.map(r => r.id)).toEqual(['th1'])
      expect(brainSource.results[0]).toMatchObject({
        type: 'thread',
        title: 'Renew the domain',
        url: '/brain/threads?thread=th1'
      })
    })

    it('should search across admin items', async () => {
      setBrainRecords('admin', [
        { id: 'ad1', title: 'Renew registration', notes: 'Due next month', nextAction: 'Book appointment' }
      ])

      const { sources: results } = await fanOutSearch('renew')
      expect(results.find(s => s.id === 'brain')).toMatchObject({
        label: 'Brain',
        icon: 'Brain',
        results: [{ id: 'ad1', type: 'admin', title: 'Renew registration', url: '/brain/memory/admin/ad1' }]
      })
    })

    it('should search across memory entries, newest first', async () => {
      setBrainRecords('memories', [
        { id: 'me-old', title: 'Trip notes', content: 'older recollection', updatedAt: '2020-01-01T00:00:00.000Z' },
        { id: 'me-new', title: 'Trip recap', content: 'newer recollection', updatedAt: '2026-01-01T00:00:00.000Z' }
      ])

      const { sources: results } = await fanOutSearch('recollection')
      const brainSource = results.find(s => s.id === 'brain')
      const memoryEntries = brainSource.results.filter(r => r.type === 'memory-entry')
      expect(memoryEntries.map(r => r.id)).toEqual(['me-new', 'me-old'])
    })

    it('should read each brain store from disk only once across repeated queries', async () => {
      setBrainRecords('people', [{ id: 'p1', name: 'Ada Placeholder', context: 'colleague' }])

      await fanOutSearch('ada')
      const afterFirst = getAll.mock.calls.length
      await fanOutSearch('ada')
      await fanOutSearch('placeholder')

      // One scan per brain source on the first query; every later keystroke is
      // served from the in-memory projection (issue #3506).
      expect(afterFirst).toBe(BRAIN_SEARCH_TYPES.length)
      expect(getAll).toHaveBeenCalledTimes(BRAIN_SEARCH_TYPES.length)
    })

    it('should not re-scan a brain store that is legitimately empty', async () => {
      await fanOutSearch('anything')
      await fanOutSearch('anything else')

      expect(getAll).toHaveBeenCalledTimes(BRAIN_SEARCH_TYPES.length)
    })

    it('should search apps', async () => {
      getAllApps.mockResolvedValue([
        { id: 'a1', name: 'MortalLoom', description: 'Longevity tracker app' },
        { id: 'a2', name: 'PortOS', description: 'Personal OS' }
      ])

      const { sources: results } = await fanOutSearch('mortal')
      expect(results.find(s => s.id === 'apps')).toMatchObject({
        label: 'Apps',
        icon: 'Package',
        results: [{ id: 'a1', type: 'app', title: 'MortalLoom', url: '/apps/a1' }]
      })
    })

    it('should search history', async () => {
      getHistory.mockResolvedValue({
        entries: [
          { id: 'h1', targetName: 'deploy', action: 'deployed app to production' },
          { id: 'h2', targetName: 'test', action: 'ran test suite' }
        ]
      })

      const { sources: results } = await fanOutSearch('deploy')
      expect(results.find(s => s.id === 'history')).toMatchObject({
        label: 'History',
        icon: 'History',
        results: [{ id: 'h1', type: 'history', title: 'deploy', url: '/devtools/history' }]
      })
    })

    it('should search health metrics', async () => {
      const { sources: results } = await fanOutSearch('heart')
      const healthSource = results.find(s => s.id === 'health')
      expect(healthSource).toMatchObject({ label: 'Health', icon: 'HeartPulse' })
      expect(healthSource.results[0]).toMatchObject({ id: 'heart_rate', type: 'health-metric', title: 'Heart Rate', url: '/meatspace/health' })
    })

    it('should match health metrics by display name', async () => {
      const { sources: results } = await fanOutSearch('steps')
      const healthSource = results.find(s => s.id === 'health')
      expect(healthSource).toMatchObject({ label: 'Health', icon: 'HeartPulse' })
      expect(healthSource.results.find(r => r.id === 'step_count')).toMatchObject({ id: 'step_count', type: 'health-metric', title: 'Steps', url: '/meatspace/health' })
    })

    it('should match health metrics by key name', async () => {
      const { sources: results } = await fanOutSearch('hrv')
      const healthSource = results.find(s => s.id === 'health')
      expect(healthSource).toMatchObject({ label: 'Health', icon: 'HeartPulse' })
      expect(healthSource.results.find(r => r.id === 'hrv')).toMatchObject({ id: 'hrv', type: 'health-metric', title: 'HRV', url: '/meatspace/health' })
    })

    it('should use BM25 search for file-based memory backend', async () => {
      ensureBackend.mockResolvedValue('file')
      searchBM25.mockResolvedValue([
        { id: 'mem1', score: 1.5 }
      ])
      getMemories.mockResolvedValue({
        memories: [
          { id: 'mem1', summary: 'Test memory about coding' }
        ]
      })

      const { sources: results } = await fanOutSearch('coding')
      expect(results.find(s => s.id === 'memory')).toMatchObject({
        label: 'Memory',
        icon: 'Cpu',
        results: [{ id: 'mem1', type: 'memory', title: 'Test memory about coding', url: '/brain/memory/memories/mem1?source=cos' }]
      })
    })

    it('should use hybrid search for postgres backend', async () => {
      ensureBackend.mockResolvedValue('postgres')
      hybridSearchMemories.mockResolvedValue({
        memories: [
          { id: 'pgm1', summary: 'Postgres memory result' }
        ]
      })

      const { sources: results } = await fanOutSearch('postgres')
      expect(results.find(s => s.id === 'memory')).toMatchObject({
        label: 'Memory',
        icon: 'Cpu',
        results: [{ id: 'pgm1', type: 'memory', title: 'Postgres memory result', url: '/brain/memory/memories/pgm1?source=cos' }]
      })
      expect(hybridSearchMemories).toHaveBeenCalledWith('postgres', null, { limit: 10 })
    })

    it('reports each failed adapter once while keeping healthy matches', async () => {
      getAll.mockRejectedValue(new Error('DB error'));
      searchBM25.mockRejectedValueOnce(new Error('Index error'));
      getAllApps.mockRejectedValueOnce(new Error('App error'));
      getHistory.mockRejectedValueOnce(new Error('History error'));
      listMusicVideoProjects.mockRejectedValueOnce(new Error('Project error'));

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { sources, unavailableSources } = await fanOutSearch('heart');
        expect(sources).toMatchObject([{ id: 'health', results: [{ id: 'heart_rate' }] }]);
        expect(unavailableSources).toEqual([
          { source: 'brain', label: 'Brain', partial: false },
          { source: 'memory', label: 'Memory', partial: false },
          { source: 'apps', label: 'Apps', partial: false },
          { source: 'history', label: 'History', partial: false },
          { source: 'musicVideo', label: 'Music Video', partial: false },
        ]);
        expect(error.mock.calls).toEqual(unavailableSources.map(({ source }) => [`❌ Search source ${source} failed: Error`]));
      } finally {
        error.mockRestore();
      }
    });

    it('returns matches from available Brain stores and vaults', async () => {
      setBrainRecords('people', [{ id: 'p1', name: 'Garden keeper' }]);
      getAll.mockImplementation(async (type) => {
        if (type === 'inbox') throw Object.assign(new Error('Storage error'), { code: 'EIO' });
        return brainRecords[type] ?? [];
      });
      local.notes.mockResolvedValue({
        records: [{ id: 'note', vaultId: 'vault', title: 'Garden plan', path: 'plan.md', folder: '', headings: [] }],
        failedRead: { reason: Object.assign(new Error('Missing vault'), { code: 'ENOENT' }) }
      });

      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { sources, unavailableSources } = await fanOutSearch('garden');
        expect(sources).toMatchObject([
          { id: 'brain', results: [{ id: 'p1' }] },
          { id: 'notes', results: [{ id: 'note' }] },
        ]);
        expect(unavailableSources).toEqual([
          { source: 'brain', label: 'Brain', partial: true },
          { source: 'notes', label: 'Vault Notes', partial: true },
        ]);
        expect(error.mock.calls).toEqual([
          ['❌ Search source brain failed: EIO'],
          ['❌ Search source notes failed: ENOENT'],
        ]);
      } finally {
        error.mockRestore();
      }
    });

    it('keeps curated matches ahead of inbox captures within the eight-result limit', async () => {
      setBrainRecords('people', [{ id: 'p1', name: 'Test Person' }])
      setBrainRecords('inbox', Array.from({ length: 9 }, (_, i) => ({
        id: `inbox-${i}`,
        capturedText: `test entry ${i}`
      })))

      const { sources: results } = await fanOutSearch('test')
      const brainSource = results.find(s => s.id === 'brain')
      expect(brainSource.results.map(r => r.id)).toEqual(['p1', ...Array.from({ length: 7 }, (_, i) => `inbox-${i}`)])
    })

    it('should only return non-empty sources', async () => {
      // Only apps have results
      getAllApps.mockResolvedValue([
        { id: 'a1', name: 'TestApp', description: 'A test app' }
      ])

      const { sources: results } = await fanOutSearch('testapp')
      expect(results).toMatchObject([{ id: 'apps', results: [{ id: 'a1', title: 'TestApp' }] }])
    })

    it('should be case-insensitive', async () => {
      getAllApps.mockResolvedValue([
        { id: 'a1', name: 'PortOS', description: 'Personal OS' }
      ])

      const { sources: results } = await fanOutSearch('PORTOS')
      expect(results.find(s => s.id === 'apps')).toMatchObject({
        label: 'Apps',
        icon: 'Package',
        results: [{ id: 'a1', type: 'app', title: 'PortOS', url: '/apps/a1' }]
      })
    })

    const mvRow = (id, name, extra = {}) => ({ id, name, conceptPrompt: '', conceptStyle: '', description: '', ...extra })

    it('should search across music-video projects', async () => {
      listMusicVideoProjects.mockResolvedValue([
        mvRow('mv-1', 'Cyberpunk Odyssey', { conceptPrompt: 'Sci-fi cyberpunk music video' }),
        mvRow('mv-2', 'Acoustic Sunset', { conceptPrompt: 'Serene folk ballad' })
      ])

      const { sources: results } = await fanOutSearch('cyberpunk')
      expect(results.find(s => s.id === 'musicVideo')).toMatchObject({
        label: 'Music Video',
        icon: 'Video',
        results: [{ id: 'mv-1', type: 'music-video', title: 'Cyberpunk Odyssey', url: '/music-video/mv-1' }]
      })
    })

    it('finds a music-video by its concept prompt, style or description with a snippet from that field', async () => {
      listMusicVideoProjects.mockResolvedValue([
        mvRow('mv-1', 'Midnight Drive', { conceptPrompt: 'Skaters circle a roller rink under neon' }),
        mvRow('mv-2', 'Harbor Lights', { conceptStyle: 'Warm roller-disco palette' }),
        mvRow('mv-3', 'Quiet Fields', { description: 'A roller coaster of feeling' }),
        mvRow('mv-4', 'Unrelated', { conceptPrompt: 'Mountains' })
      ])

      const { sources } = await fanOutSearch('roller')
      expect(sources.find(s => s.id === 'musicVideo').results.map(r => [r.id, r.snippet])).toEqual([
        ['mv-1', 'Skaters circle a roller rink under neon'],
        ['mv-2', 'Warm roller-disco palette'],
        ['mv-3', 'A roller coaster of feeling']
      ])
    })

    it('ranks music-video name matches before concept matches', async () => {
      listMusicVideoProjects.mockResolvedValue([
        mvRow('mv-1', 'Midnight Drive', { conceptPrompt: 'A roller rink' }),
        mvRow('mv-2', 'Roller Dreams', { conceptPrompt: 'Slow motion' })
      ])

      const { sources } = await fanOutSearch('roller')
      expect(sources.find(s => s.id === 'musicVideo').results.map(r => r.id)).toEqual(['mv-2', 'mv-1'])
    })

    it('finds a track by a lyric word and shows that line', async () => {
      local.tracks.mockResolvedValue([
        { id: 't1', title: 'Harbor theme', artist: 'Anon', lyrics: '[verse]\nWalking home at dawn\nThe lanterns hum a quiet tune\nSleep now', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 't2', title: 'Other', artist: 'Anon', lyrics: 'nothing relevant', createdAt: '2026-01-02T00:00:00.000Z' }
      ])

      const { sources } = await fanOutSearch('lanterns')
      expect(sources.find(s => s.id === 'tracks').results).toMatchObject([
        { id: 't1', title: 'Harbor theme', snippet: 'The lanterns hum a quiet tune' }
      ])
    })

    it('finds a music-video by a lyric line stored on the project and shows that line', async () => {
      listMusicVideoProjects.mockResolvedValue([
        mvRow('mv-1', 'Uploaded song', { lyricsText: 'First verse\nThe lanterns hum a quiet tune\nLast line' }),
        mvRow('mv-2', 'Other', { conceptPrompt: 'Mountains' })
      ])

      const { sources } = await fanOutSearch('lanterns')
      expect(sources.find(s => s.id === 'musicVideo').results).toMatchObject([
        { id: 'mv-1', url: '/music-video/mv-1', snippet: 'The lanterns hum a quiet tune' }
      ])
    })

    it('finds a film by dialogue only in its script, opens /film/:id, and reads an unchanged draft once', async () => {
      const film = { id: 'work-9', title: 'Quiet harbor', kind: 'screenplay', activeDraftVersionId: 'd-9', updatedAt: '2026-03-01T00:00:00.000Z' }
      local.works.mockResolvedValue([film, { id: 'work-8', title: 'Essay', kind: 'essay', activeDraftVersionId: 'd-8', updatedAt: '2026-03-01T00:00:00.000Z' }])
      local.analysis.mockResolvedValue(null)
      local.draftBody.mockResolvedValue('INT. QUAY - DAWN\nMARA\nThe zeppelin never docks here.\n')

      const first = await fanOutSearch('zeppelin')
      expect(first.sources.find(s => s.id === 'writersRoom').results).toMatchObject([
        { id: 'work-9', url: '/film/work-9', snippet: 'The zeppelin never docks here.' }
      ])
      await fanOutSearch('zeppelin')
      // Only the screenplay's body is read, and only once while it is unchanged.
      expect(local.draftBody.mock.calls.filter(([id]) => id === 'work-9')).toHaveLength(1)
      expect(local.draftBody.mock.calls.some(([id]) => id === 'work-8')).toBe(false)
    })

    it('should cap music-video results at five', async () => {
      listMusicVideoProjects.mockResolvedValue(
        Array.from({ length: 7 }, (_, i) => mvRow(`mv-${i}`, `Example ${i}`, { conceptPrompt: `Concept ${i}` }))
      )

      const { sources: results } = await fanOutSearch('example')
      const mvSource = results.find(s => s.id === 'musicVideo')
      expect(mvSource.results).toHaveLength(5)
      expect(mvSource.results.map(r => r.snippet)).toEqual(['Concept 0', 'Concept 1', 'Concept 2', 'Concept 3', 'Concept 4'])
    })
  })
})
