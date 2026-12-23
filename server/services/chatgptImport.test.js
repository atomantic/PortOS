import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// Each test gets its own temp dir; the actual mocks are installed via
// vi.doMock + vi.resetModules in beforeEach so PATHS.brain points at a
// fresh per-test TMP before chatgptImport.js is (re-)loaded.
let TMP;
let createMemoryEntryMock;
let updateMemoryEntryMock;
let queryMock;
let memoryStore;

let parseExport;
let importConversations;
let extractMessages;
let formatTranscript;
let readArchivedConversation;

describe('chatgptImport service', () => {
  beforeEach(async () => {
    TMP = await mkdtemp(join(tmpdir(), 'portos-chatgpt-'));
    // Re-require the module so it picks up the new TMP
    vi.resetModules();
    vi.doMock('../lib/fileUtils.js', async () => {
      const actual = await vi.importActual('../lib/fileUtils.js');
      return { ...actual, PATHS: { ...actual.PATHS, brain: TMP } };
    });
    // In-memory `memories` collection backing create/update/query, so
    // `importConversations`' upsert-by-sourceRef lookup sees prior calls in the
    // same test the way the real store would.
    memoryStore = new Map();
    vi.doMock('./brain/brainStorage.js', () => ({
      createMemoryEntry: vi.fn(async (data) => {
        const id = `mem-${Math.random().toString(36).slice(2, 8)}`;
        const record = { id, ...data };
        memoryStore.set(id, record);
        return record;
      }),
      updateMemoryEntry: vi.fn(async (id, data) => {
        const record = { ...memoryStore.get(id), ...data, id };
        memoryStore.set(id, record);
        return record;
      }),
      query: vi.fn(async (_type, filters = {}) => [...memoryStore.values()].filter(
        (record) => Object.entries(filters).every(([key, value]) => record[key] === value)
      ))
    }));
    const mod = await import('./chatgptImport.js');
    parseExport = mod.parseExport;
    importConversations = mod.importConversations;
    extractMessages = mod.extractMessages;
    formatTranscript = mod.formatTranscript;
    readArchivedConversation = mod.readArchivedConversation;
    const storage = await import('./brain/brainStorage.js');
    createMemoryEntryMock = storage.createMemoryEntry;
    updateMemoryEntryMock = storage.updateMemoryEntry;
    queryMock = storage.query;
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  const sampleConversation = (overrides = {}) => ({
    id: 'conv-1',
    title: 'Hello world',
    create_time: 1700000000,
    update_time: 1700000100,
    current_node: 'n2',
    mapping: {
      'root': { id: 'root', message: null, parent: null, children: ['n1'] },
      'n1': {
        id: 'n1',
        parent: 'root',
        children: ['n2'],
        message: {
          id: 'm1',
          author: { role: 'user' },
          create_time: 1700000010,
          content: { content_type: 'text', parts: ['What is 2+2?'] }
        }
      },
      'n2': {
        id: 'n2',
        parent: 'n1',
        children: [],
        message: {
          id: 'm2',
          author: { role: 'assistant' },
          create_time: 1700000020,
          content: { content_type: 'text', parts: ['4'] }
        }
      }
    },
    ...overrides
  });

  it('cleans citations before persisting both the preview and full archive', async () => {
    const conv = sampleConversation();
    conv.mapping.n2.message.content.parts = ['Answer.citeturn1search0turn1search1 [Source](https://example.com)'];
    const parsed = parseExport([conv]);
    await importConversations(parsed);
    expect(createMemoryEntryMock.mock.calls[0][0].content).toContain('Answer. [Source](https://example.com)');
    const archive = await readArchivedConversation('conv-1.json');
    expect(archive.transcript).not.toContain('cite');
    expect(archive.messages[1].text).toBe('Answer. [Source](https://example.com)');
  });

  describe('extractMessages', () => {
    it('walks the mapping tree from current_node back to root, in order', () => {
      const messages = extractMessages(sampleConversation());
      expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(messages[0].text).toBe('What is 2+2?');
      expect(messages[1].text).toBe('4');
    });

    it('skips system messages and empty messages', () => {
      const conv = sampleConversation();
      conv.mapping.n1.message.author.role = 'system';
      const messages = extractMessages(conv);
      expect(messages.map((m) => m.role)).toEqual(['assistant']);
    });

    it('returns [] for malformed input', () => {
      expect(extractMessages(null)).toEqual([]);
      expect(extractMessages({})).toEqual([]);
      expect(extractMessages({ mapping: {}, current_node: 'missing' })).toEqual([]);
    });

    it('handles parts that are objects (image_asset_pointer)', () => {
      const conv = sampleConversation();
      conv.mapping.n1.message.content.parts = [{ content_type: 'image_asset_pointer', asset_pointer: 'foo' }];
      const messages = extractMessages(conv);
      expect(messages[0].text).toContain('[image]');
    });

    it('inlines image/audio assets as markdown when an assetResolver is supplied', () => {
      const conv = sampleConversation();
      conv.mapping.n1.message.content.parts = [
        'See:',
        { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-IMG' },
        { content_type: 'audio_asset_pointer', asset_pointer: 'sediment://file_SND' },
      ];
      const assetResolver = (ptr) => {
        const id = String(ptr).replace(/^file-service:\/\/|^sediment:\/\//, '');
        if (id === 'file-IMG') return { url: '/data/brain-imports/file-IMG.png', name: 'pic.png', mime: 'image/png' };
        if (id === 'file_SND') return { url: '/data/brain-imports/file_SND.wav', name: 'clip.wav', mime: 'audio/wav' };
        return null;
      };
      const messages = extractMessages(conv, { assetResolver });
      expect(messages[0].text).toContain('![pic.png](/data/brain-imports/file-IMG.png)');
      expect(messages[0].text).toContain('[🔊 clip.wav](/data/brain-imports/file_SND.wav)');
      expect(messages[0].text).not.toContain('[image]');
    });

    it('renders message attachments (PDFs/docs) as a link footer, deduped against inlined images', () => {
      const conv = sampleConversation();
      conv.mapping.n1.message.content.parts = [
        { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-IMG' },
      ];
      conv.mapping.n1.message.metadata = {
        attachments: [
          { id: 'file-IMG', name: 'pic.png', mime_type: 'image/png' }, // already inlined → skipped
          { id: 'file-DOC', name: 'report.pdf', mime_type: 'application/pdf' },
        ],
      };
      const assetResolver = (ptr) => {
        const id = String(ptr).replace(/^file-service:\/\//, '');
        if (id === 'file-IMG') return { url: '/data/brain-imports/file-IMG.png', name: 'pic.png', mime: 'image/png' };
        if (id === 'file-DOC') return { url: '/data/brain-imports/file-DOC.pdf', name: 'report.pdf', mime: 'application/pdf' };
        return null;
      };
      const messages = extractMessages(conv, { assetResolver });
      // image inlined once, pdf in the footer, no duplicate image link
      expect(messages[0].text).toContain('![pic.png](/data/brain-imports/file-IMG.png)');
      expect(messages[0].text).toContain('[📎 report.pdf](/data/brain-imports/file-DOC.pdf)');
      expect((messages[0].text.match(/file-IMG\.png/g) || []).length).toBe(1);
    });
  });

  describe('parseExport', () => {
    it('accepts a top-level array of conversations', () => {
      const result = parseExport([sampleConversation()]);
      expect(result.ok).toBe(true);
      expect(result.summary.totalConversations).toBe(1);
      expect(result.summary.totalMessages).toBe(2);
      expect(result.summary.earliest).toBe(new Date(1700000000 * 1000).toISOString());
    });

    it('accepts an object with a conversations array', () => {
      const result = parseExport({ conversations: [sampleConversation()] });
      expect(result.ok).toBe(true);
      expect(result.summary.totalConversations).toBe(1);
    });

    it('rejects non-array, non-object payloads', () => {
      expect(parseExport('not json').ok).toBe(false);
      expect(parseExport({ random: 'thing' }).ok).toBe(false);
      expect(parseExport([]).ok).toBe(false);
    });

    it('flattens a multi-file export (conversationFiles: array of shards)', () => {
      const result = parseExport({
        conversationFiles: [
          [sampleConversation({ id: 'a' })],
          { conversations: [sampleConversation({ id: 'b' }), sampleConversation({ id: 'c' })] },
        ],
      });
      expect(result.ok).toBe(true);
      expect(result.summary.totalConversations).toBe(3);
    });
  });

  describe('importConversations', () => {
    it('creates a Memory entry per conversation and archives full transcripts', async () => {
      const parsed = parseExport([sampleConversation(), sampleConversation({ id: 'conv-2', title: 'Second' })]);
      const result = await importConversations(parsed, { tags: ['chatgpt-import', 'archive'] });
      expect(result.ok).toBe(true);
      expect(result.imported).toBe(2);
      expect(result.skipped).toBe(0);
      expect(result.archived).toBe(2);
      expect(createMemoryEntryMock).toHaveBeenCalledTimes(2);
      const firstCall = createMemoryEntryMock.mock.calls[0][0];
      expect(firstCall.title).toBe('Hello world');
      expect(firstCall.tags).toEqual(expect.arrayContaining(['chatgpt-import', 'archive']));
      expect(firstCall.source).toBe('chatgpt-import');
      expect(firstCall.content).toContain('What is 2+2?');
      // Both source clocks persist so the memory list can order imports by the
      // original conversation recency (not the shared bulk-import timestamp).
      expect(firstCall.sourceCreatedAt).toBe(new Date(1700000000 * 1000).toISOString());
      expect(firstCall.sourceUpdatedAt).toBe(new Date(1700000100 * 1000).toISOString());

      const archives = await readdir(join(TMP, 'imports', 'chatgpt'));
      expect(archives.length).toBe(2);
      const archived = JSON.parse(await readFile(join(TMP, 'imports', 'chatgpt', archives[0]), 'utf8'));
      expect(archived.messages.length).toBe(2);
      expect(archived.transcript).toContain('What is 2+2?');
    });

    it('skips empty conversations when skipEmpty is true (default)', async () => {
      const empty = sampleConversation({ id: 'empty', current_node: 'root', mapping: { root: { id: 'root', parent: null, children: [], message: null } } });
      const parsed = parseExport([empty, sampleConversation()]);
      const result = await importConversations(parsed);
      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(1);
    });

    it('sanitizes user-supplied tags', async () => {
      const parsed = parseExport([sampleConversation()]);
      const result = await importConversations(parsed, { tags: ['Hello World!', '   ', 'a/b'] });
      expect(result.ok).toBe(true);
      const tags = createMemoryEntryMock.mock.calls[0][0].tags;
      expect(tags).toContain('hello-world');
      expect(tags).toContain('a-b');
      expect(tags).not.toContain('   ');
    });

    it('truncates very long transcripts but preserves a pointer', async () => {
      const huge = sampleConversation();
      huge.mapping.n2.message.content.parts = ['x'.repeat(50000)];
      const parsed = parseExport([huge]);
      const result = await importConversations(parsed);
      expect(result.ok).toBe(true);
      const content = createMemoryEntryMock.mock.calls[0][0].content;
      expect(content.length).toBeLessThan(10000);
      expect(content).toContain('truncated');
    });

    it('re-importing the same export upserts instead of duplicating (reports unchanged, no new memory)', async () => {
      const parsed = parseExport([sampleConversation()]);
      const first = await importConversations(parsed);
      expect(first.imported).toBe(1);

      const second = await importConversations(parseExport([sampleConversation()]));
      expect(second.imported).toBe(0);
      expect(second.updated).toBe(0);
      expect(second.unchanged).toBe(1);
      expect(second.results[0].status).toBe('unchanged');
      expect(second.results[0].memoryId).toBe(first.results[0].memoryId);
      // No duplicate memory was created — same id, still exactly one record.
      expect(createMemoryEntryMock).toHaveBeenCalledTimes(1);
      expect(queryMock).toHaveBeenCalled();
    });

    it('re-importing with a newer update_time updates the existing memory in place (same id)', async () => {
      const first = await importConversations(parseExport([sampleConversation()]));
      const memoryId = first.results[0].memoryId;

      const newer = sampleConversation({ update_time: 1800000000 });
      newer.mapping.n2.message.content.parts = ['4, revised'];
      const second = await importConversations(parseExport([newer]));

      expect(second.imported).toBe(0);
      expect(second.updated).toBe(1);
      expect(second.unchanged).toBe(0);
      expect(second.results[0].status).toBe('updated');
      expect(second.results[0].memoryId).toBe(memoryId);
      expect(createMemoryEntryMock).toHaveBeenCalledTimes(1);
      expect(updateMemoryEntryMock).toHaveBeenCalledTimes(1);
      const updatedContent = updateMemoryEntryMock.mock.calls[0][1].content;
      expect(updatedContent).toContain('4, revised');

      // The archive on disk reflects the newer transcript, not the original.
      const archived = await readArchivedConversation('conv-1.json');
      expect(archived.transcript).toContain('4, revised');
    });
  });

  describe('formatTranscript', () => {
    it('renders user and assistant messages with role labels', () => {
      const messages = extractMessages(sampleConversation());
      const transcript = formatTranscript(messages);
      expect(transcript).toContain('**You**');
      expect(transcript).toContain('**ChatGPT**');
      expect(transcript).toContain('What is 2+2?');
    });
  });

  describe('readArchivedConversation', () => {
    it('reads a legitimately-named archive file', async () => {
      // importConversations writes the archive as `${safeFilename(id)}.json`.
      await importConversations(parseExport([sampleConversation()]));
      const archived = await readArchivedConversation('conv-1.json');
      expect(archived).not.toBeNull();
      expect(archived.transcript).toContain('What is 2+2?');
    });

    it('rejects path-traversal / non-flat names without reading outside the archive dir', async () => {
      // The guard regex is the only thing standing between req.params.name and
      // an arbitrary-file read — a future weakening (adding `.` or `/` to the
      // class) must fail this test, not silently traverse.
      for (const evil of ['../../etc/passwd', 'a/b.json', '..%2fx.json', '/etc/passwd', 'x.json.bak', 'x.txt', '']) {
        expect(await readArchivedConversation(evil)).toBeNull();
      }
    });

    it('returns null for a well-formed name with no matching file', async () => {
      expect(await readArchivedConversation('does-not-exist.json')).toBeNull();
    });
  });
});
