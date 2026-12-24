import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test gets its own temp dir; the actual mocks are installed via
// vi.doMock + vi.resetModules in beforeEach so PATHS.brain points at a
// fresh per-test TMP before chatgptImport.js is (re-)loaded.
let TMP;
let createMemoryEntryMock;
let updateWithMock;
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
      updateWith: vi.fn(async (_type, id, fn) => {
        const fresh = memoryStore.get(id);
        const updates = fresh && await fn({ ...fresh });
        if (!updates) return null;
        const record = { ...fresh, ...updates, id };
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
    updateWithMock = storage.updateWith;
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
      expect(updateWithMock).toHaveBeenCalledTimes(1);
      expect(memoryStore.get(memoryId).content).toContain('4, revised');

      // The archive on disk reflects the newer transcript, not the original.
      const archived = await readArchivedConversation('conv-1.json');
      expect(archived.transcript).toContain('4, revised');
    });

    describe('importing the same revision again with more images', () => {
      const withImage = (conv) => {
        conv.mapping.n2.message.content.parts = [
          '4\r\nSee the photo',
          { content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-A' }
        ];
        return conv;
      };
      const resolver = (pointer) => (pointer === 'file-service://file-A'
        ? { url: 'assets/a.png', name: 'a.png', mime: 'image/png' }
        : null);
      const importWith = (assetResolver = null) => importConversations(
        parseExport([withImage(sampleConversation())], { assetResolver })
      );

      it('lists the new images when the title was edited and the text was saved with LF line endings', async () => {
        const { results } = await importWith();
        const memory = memoryStore.get(results[0].memoryId);
        expect(memory.content).toContain('\r\n');
        expect(memory.content).toContain('[image]');
        memoryStore.set(memory.id, {
          ...memory,
          title: 'My title',
          content: memory.content.replace(/\r\n/g, '\n')
        });

        const again = await importWith(resolver);
        expect(again.results[0].status).toBe('updated');
        expect(memoryStore.get(memory.id).title).toBe('My title');
        expect(memoryStore.get(memory.id).content).toContain('![a.png](assets/a.png)');
      });

      it('keeps a text the user changed when images are added', async () => {
        const { results } = await importWith();
        const memory = memoryStore.get(results[0].memoryId);
        const content = `${memory.content.replace(/\r\n/g, '\n')}\n\nMy note.`;
        memoryStore.set(memory.id, { ...memory, content });

        await importWith(resolver);
        expect(memoryStore.get(memory.id).content).toBe(content);
      });
    });

    describe('importing a newer revision of an edited conversation', () => {
      const NEWER_TIME = 1800000000;
      const newerConversation = () => {
        const conv = sampleConversation({ update_time: NEWER_TIME, title: 'Renamed in ChatGPT' });
          conv.mapping.n3 = {
          id: 'n3',
          parent: 'n2',
          children: [],
          message: { id: 'm3', author: { role: 'user' }, content: { content_type: 'text', parts: ['And 3+3?'] } }
        };
        conv.current_node = 'n3';
        return conv;
      };
      const importFirst = async (conversation = sampleConversation()) => {
        const { results } = await importConversations(parseExport([conversation]));
        return memoryStore.get(results[0].memoryId);
      };
      const edit = (memory, changes) => memoryStore.set(memory.id, { ...memoryStore.get(memory.id), ...changes });
      const importNewer = () => importConversations(parseExport([newerConversation()]));
      const removeArchive = () => rm(join(TMP, 'imports', 'chatgpt', 'conv-1.json'));

      it('keeps the edited title, text and tags, stores the new archive, and is unchanged the second time', async () => {
        const memory = await importFirst();
        const mine = { title: 'My title', content: `${memory.content}\n\nMy note.`, tags: [...memory.tags, 'mine'] };
        edit(memory, mine);

        expect((await importNewer()).results[0].status).toBe('updated');
        const kept = memoryStore.get(memory.id);
        expect(kept).toMatchObject({ ...mine, sourceUpdatedAt: new Date(NEWER_TIME * 1000).toISOString() });
        expect((await readArchivedConversation('conv-1.json')).transcript).toContain('And 3+3?');

        expect(await importNewer()).toMatchObject({ updated: 0, unchanged: 1 });
        expect(memoryStore.get(memory.id)).toEqual(kept);
      });

      it('updates the text when only the title was edited', async () => {
        const memory = await importFirst();
        edit(memory, { title: 'My title' });
        await importNewer();
        expect(memoryStore.get(memory.id).title).toBe('My title');
        expect(memoryStore.get(memory.id).content).toContain('And 3+3?');
      });

      // The edit form's textarea turns CRLF into LF when only the title is changed.
      it('gives an unedited conversation the new title and text, even a long one saved with other line endings', async () => {
        const long = sampleConversation();
        long.mapping.n2.message.content.parts = [`4\r\n${'x'.repeat(20000)}`];
        const memory = await importFirst(long);
        edit(memory, { content: memory.content.replace(/\r\n/g, '\n') });
        const newer = newerConversation();
        newer.mapping.n2.message.content.parts = ['4, revised'];
        await importConversations(parseExport([newer]));
        expect(memoryStore.get(memory.id).title).toBe('Renamed in ChatGPT');
        expect(memoryStore.get(memory.id).content).toContain('4, revised');
      });

      it('compares with the record as it is at the time of the write', async () => {
        const memory = await importFirst();
        // The edit lands after the import has listed the memories.
        queryMock.mockImplementationOnce(async () => {
          const listed = [{ ...memory }];
          edit(memory, { content: 'Written while the import ran.' });
          return listed;
        });
        await importNewer();
        expect(memoryStore.get(memory.id).content).toBe('Written while the import ran.');
      });

      it('reports a memory deleted during the import as skipped, and writes nothing', async () => {
        const memory = await importFirst();
        queryMock.mockImplementationOnce(async () => {
          memoryStore.delete(memory.id);
          return [memory];
        });
        const result = await importNewer();
        expect(result).toMatchObject({ imported: 0, updated: 0, skipped: 1, archived: 0 });
        expect(result.results[0]).toMatchObject({ status: 'skipped', reason: 'deleted' });
        expect(memoryStore.size).toBe(0);
        expect((await readArchivedConversation('conv-1.json')).transcript).not.toContain('And 3+3?');
      });

      describe('with no archive of the imported revision on this machine', () => {
        it('updates an unedited text, cut or not, and keeps the title', async () => {
          for (const answer of ['4', 'x'.repeat(20000)]) {
            memoryStore.clear();
            const conv = sampleConversation();
            conv.mapping.n2.message.content.parts = [answer];
            const memory = await importFirst(conv);
            await removeArchive();
            const newer = newerConversation();
            newer.mapping.n2.message.content.parts = [answer];
            await importConversations(parseExport([newer]));
            expect(memoryStore.get(memory.id).title).toBe('Hello world');
            expect(memoryStore.get(memory.id).content).toContain('Messages: 3');
          }
        });

        it.each([
          ['on top', (content) => `My note.\n\n${content}`],
          ['in the middle', (content) => content.replace('2+2', 'two plus two')],
          ['below', (content) => `${content}\n\nMy note.`],
        ])('keeps a text edited %s', async (_where, change) => {
          const memory = await importFirst();
          await removeArchive();
          const content = change(memory.content);
          edit(memory, { content });
          await importNewer();
          expect(memoryStore.get(memory.id).content).toBe(content);
        });

        // Archives do not sync: a peer's newer text arrives while this machine still has the older archive.
        it('treats an archive of another revision as no archive', async () => {
          const memory = await importFirst();
            const content = memory.content.replace(/Updated: .*/, `Updated: ${new Date(1750000000 * 1000).toISOString()}`);
          edit(memory, { content, sourceUpdatedAt: new Date(1750000000 * 1000).toISOString() });
          await importNewer();
          expect(memoryStore.get(memory.id).content).toContain('And 3+3?');
          expect(memoryStore.get(memory.id).title).toBe('Hello world');
        });
      });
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
