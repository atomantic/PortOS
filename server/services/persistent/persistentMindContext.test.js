import { UNTRUSTED_REFERENCE_NOTICE } from '../../lib/promptFencing.js';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const mock = vi.hoisted(() => ({
  history: [],
  appendMindEvent: vi.fn(async (event) => ({ appended: true, event })),
  memoryApi: {
    getMemories: vi.fn(async () => ({ memories: [] })),
    peekMemory: vi.fn(),
    peekMemories: vi.fn(async () => []),
    recordMemoryAccess: vi.fn(async () => 0),
    getMemory: vi.fn(),
    hybridSearchMemories: vi.fn(),
    selectMindMemoryForReview: vi.fn(),
    createMemory: vi.fn(async (input) => ({ id: 'memory-automatic-1', ...input })),
    archiveMemory: vi.fn(async (id) => ({ success: true, id })),
    updateMemory: vi.fn(),
  },
}));

const { CONTEXT_DIR } = await vi.hoisted(async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: tmp } = await import('node:os');
  const { join: pathJoin } = await import('node:path');
  return { CONTEXT_DIR: mk(pathJoin(tmp(), 'portos-mind-context-')) };
});

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, cos: CONTEXT_DIR } };
});

vi.mock('../agent/agentRunEventLog.js', () => ({
  MAX_ACTIVE_MIND_EVENTS: 200,
  appendMindEvent: (...args) => mock.appendMindEvent(...args),
  readPersistentMindHistory: vi.fn(async () => mock.history),
}));
vi.mock('../memory/memoryBackend.js', () => mock.memoryApi);

const {
  appendPersistentMindAnnotation,
  applyPersistentMindContinuationNote,
  archivePersistentMindMemories,
  clearPersistentMindRollups,
  createPersistentMindMemoryFromCandidate,
  createPersistentMindMemory,
  choosePersistentMindName,
  readPersistentMindMemories,
  readPersistentMindRecall,
  recordPersistentMindRecallAccess,
  protectPersistentMindMemory,
  readPersistentMindName,
  preparePersistentMindContext,
  promotePersistentMindMemory,
  readPersistentMindRollups,
} = await import('./persistentMindContext.js');
const { buildPersistentMindCallDenial, PERSISTENT_MIND_ROLLUP_PROMPT_VERSION } = await import('../../lib/persistent/persistentMindTrajectory.js');

const ROLLUPS = join(CONTEXT_DIR, 'persistent-mind-rollups.json');
const JOURNAL = join(CONTEXT_DIR, 'persistent-mind-journal.json');

const event = (sequence, kind = 'mind.message.accepted') => ({
  schemaVersion: 1,
  eventId: `event-${sequence}`,
  kind,
  runId: null,
  agentId: null,
  taskId: null,
  mindId: 'cos-persistent-mind',
  turnId: kind === 'mind.message.accepted' ? null : 'turn-1',
  sequence,
  at: new Date(Date.UTC(2026, 7, 25, 12, 0, sequence)).toISOString(),
  data: { displayText: `Visible event ${sequence}`, previousSequence: sequence > 1 ? sequence - 1 : null },
});

beforeEach(() => {
  if (existsSync(ROLLUPS)) rmSync(ROLLUPS);
  if (existsSync(JOURNAL)) rmSync(JOURNAL);
  mkdirSync(CONTEXT_DIR, { recursive: true });
  mock.history = [];
  mock.appendMindEvent.mockClear();
  mock.memoryApi.getMemories.mockReset().mockResolvedValue({ memories: [] });
  mock.memoryApi.peekMemory.mockReset();
  mock.memoryApi.peekMemories.mockReset().mockResolvedValue([]);
  mock.memoryApi.recordMemoryAccess.mockReset().mockResolvedValue(0);
  mock.memoryApi.updateMemory.mockReset();
  mock.memoryApi.createMemory.mockReset().mockImplementation(async (input) => ({ id: 'memory-automatic-1', ...input }));
  mock.memoryApi.archiveMemory.mockReset().mockImplementation(async (id) => ({ success: true, id }));
});

afterAll(() => rmSync(CONTEXT_DIR, { recursive: true, force: true }));

describe('current-message memory recall', () => {
  const mindId = 'cos-persistent-mind';
  const wake = (text) => ({ kind: 'message', message: { id: 'message-1', text } });
  const owned = (id, content, extra = {}) => ({
    id, content, type: 'fact', category: 'other', tags: [], importance: 0.5, status: 'active', sourceAgentId: mindId, ...extra,
  });
  const identity = owned('identity', 'Enduring synthetic identity.', { tags: ['mind:core-identity'], importance: 0.1 });
  const relevant = owned('relevant', 'The zebra migration ships behind a blue green switch.', { importance: 0.01 });

  // The store's contract: importance-ordered pages, and a lexical search over
  // the caller's owner scope. Real scoping is pinned in memory.test.js and
  // memoryDB.db.test.js; this suite owns what reaches the outbound context.
  const seedStore = (records) => {
    const byId = new Map(records.map((memory) => [memory.id, memory]));
    mock.memoryApi.peekMemory.mockImplementation(async (id) => byId.get(id));
    mock.memoryApi.peekMemories.mockImplementation(async (ids) => ids.map((id) => byId.get(id)).filter(Boolean));
    mock.memoryApi.getMemories.mockImplementation(async ({ tags, limit = 100 }) => ({
      memories: records
        .filter((memory) => !tags || memory.tags.some((tag) => tags.includes(tag)))
        .sort((a, b) => b.importance - a.importance)
        .slice(0, limit),
    }));
    mock.memoryApi.hybridSearchMemories.mockImplementation(async (text, _embedding, { sourceAgentId }) => ({
      memories: records.filter((memory) => memory.sourceAgentId === sourceAgentId && /zebra/i.test(text) && /zebra/i.test(memory.content)),
    }));
  };
  const outbound = async (message, options = {}) => preparePersistentMindContext({
    memories: await readPersistentMindMemories(),
    memoryRecall: await readPersistentMindRecall(wake(message)),
    ...options,
  });
  const irrelevant = Array.from({ length: 120 }, (_, index) => owned(`noise-${index}`, `Unrelated durable synthetic note number ${index}.`, { importance: 0.9 }));

  beforeEach(() => {
    mock.memoryApi.peekMemory.mockReset();
    mock.memoryApi.getMemory.mockReset();
    mock.memoryApi.getMemories.mockReset();
    mock.memoryApi.hybridSearchMemories.mockReset();
  });

  it('puts a low-importance owned match in the outbound context past 100 better-ranked records', async () => {
    seedStore([identity, relevant, ...irrelevant]);
    const baseline = await readPersistentMindMemories();
    expect(baseline.map((memory) => memory.id)).not.toContain('relevant');

    const context = await outbound('What did we decide about the zebra migration?');

    expect(mock.memoryApi.hybridSearchMemories).toHaveBeenCalledWith('What did we decide about the zebra migration?', null, expect.objectContaining({ sourceAgentId: mindId, lexicalMatch: 'any' }));
    expect(context.text).toContain(`id=relevant; recalled=current-message] ${relevant.content}`);
    expect(context.text).toContain(identity.content);
    expect(context.memoryRecall).toEqual({ state: 'included', includedIds: ['relevant'], omittedIds: [] });
    expect(mock.memoryApi.getMemory).not.toHaveBeenCalled();
  });

  it('never admits a foreign hit, even from a backend that ignored the scope', async () => {
    seedStore([identity, relevant]);
    const foreign = owned('foreign', 'The zebra migration belongs to another agent.', { sourceAgentId: 'other-agent' });
    mock.memoryApi.hybridSearchMemories.mockResolvedValue({ memories: [foreign, relevant] });
    mock.memoryApi.peekMemory.mockImplementation(async (id) => ({ foreign, relevant, identity })[id]);
    mock.memoryApi.peekMemories.mockImplementation(async (ids) => ids.map((id) => ({ foreign, relevant, identity })[id]).filter(Boolean));

    const context = await outbound('zebra migration status');

    expect(context.text).not.toContain(foreign.content);
    expect(context.memoryRecall.includedIds).toEqual(['relevant']);
  });

  it('leaves the continuation note to its own section rather than recalling it', async () => {
    const note = owned('note', 'Zebra migration is the current thread.', { tags: ['mind:continuation-note'] });
    seedStore([identity, relevant, note]);
    expect((await readPersistentMindRecall(wake('zebra migration'))).memories.map((memory) => memory.id)).toEqual(['relevant']);
  });

  it('forces no context for acknowledgements, unrelated prompts or self-wakes', async () => {
    seedStore([identity, relevant]);
    expect(await readPersistentMindRecall(wake('Thanks, sounds great!'))).toEqual({ state: 'none', memories: [] });
    expect(await readPersistentMindRecall({ kind: 'self', reason: 'zebra migration reflection' })).toEqual({ state: 'none', memories: [] });
    expect(mock.memoryApi.hybridSearchMemories).not.toHaveBeenCalled();

    // A ranked backend always returns a "best" row; the gate still refuses it.
    mock.memoryApi.hybridSearchMemories.mockResolvedValue({ memories: [relevant] });
    expect(await readPersistentMindRecall(wake('Is the zebra exhibit open at the city park today?')))
      .toEqual({ state: 'no-match', memories: [] });
  });

  it('renders a record once when it is in both the baseline and the recall', async () => {
    seedStore([identity, relevant]);
    const context = await outbound('zebra migration');
    expect(context.text.match(/id=relevant/g)).toHaveLength(1);
    expect(context.memoryCount).toBe(2);

    const protectedHit = owned('protected-hit', 'Zebra migration is a foundational commitment.', { tags: ['mind:important'] });
    seedStore([protectedHit]);
    const protectedContext = await outbound('zebra migration');
    expect(protectedContext.text.match(/id=protected-hit/g)).toHaveLength(1);
    expect(protectedContext.memoryRecall).toEqual({ state: 'already-in-baseline', includedIds: [], omittedIds: [] });
  });

  it('holds the memory cap by cutting ordinary context, and omits an oversized match whole', async () => {
    const large = Array.from({ length: 40 }, (_, index) => owned(`large-${index}`, `Bulky synthetic note ${index}. ${'x'.repeat(500)}`, { importance: 0.9 }));
    const oversized = owned('oversized', `Zebra migration appendix. ${'y'.repeat(3_000)}`);
    seedStore([identity, relevant, oversized, ...large]);
    mock.memoryApi.hybridSearchMemories.mockResolvedValue({ memories: [oversized, relevant] });

    const context = await outbound('zebra migration');

    expect(context.text).toContain(relevant.content);
    expect(context.text).toContain(identity.content);
    expect(context.text).not.toContain('y'.repeat(50));
    expect(context.memoryRecall).toEqual({ state: 'included', includedIds: ['relevant'], omittedIds: ['oversized'] });
    expect(context.text).toContain('Bulky synthetic note 0');
    expect(context.text).not.toContain('Bulky synthetic note 39');
    expect(context.chars).toBeLessThanOrEqual(32_000);

    // A record that fits no reservation is reported, never cut.
    mock.memoryApi.hybridSearchMemories.mockResolvedValue({ memories: [oversized] });
    const tight = await outbound('zebra migration', { maxChars: 1_000 });
    expect(tight.memoryRecall.state).toBe('omitted-budget');
    expect(tight.text).not.toContain('recalled=current-message');
    expect(tight.text).toContain(identity.content);
  });

  it('keeps thinking on the normal context when retrieval fails, and reports it', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedStore([identity]);
    mock.memoryApi.hybridSearchMemories.mockRejectedValue(new Error('synthetic backend outage'));

    const context = await outbound('zebra migration');

    expect(context.memoryRecall).toEqual({ state: 'unavailable', includedIds: [], omittedIds: [] });
    expect(context.text).toContain(identity.content);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('synthetic backend outage'));
    stderr.mockRestore();
  });

  it('records access only through the explicit sent-context step, surviving one failure', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    mock.memoryApi.recordMemoryAccess.mockRejectedValueOnce(new Error('synthetic write failure'));

    await expect(recordPersistentMindRecallAccess(['relevant', 'missing'])).resolves.toBeUndefined();

    expect(mock.memoryApi.recordMemoryAccess).toHaveBeenCalledWith(['relevant', 'missing']);
    expect(mock.memoryApi.getMemory).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledOnce();
    stderr.mockRestore();
  });

  it('hydrates context and recall with one batch peek and skips list counts', async () => {
    seedStore([identity, relevant, ...irrelevant.slice(0, 5)]);
    await readPersistentMindMemories();
    expect(mock.memoryApi.getMemories.mock.calls.every(([opts]) => opts.includeCount === false)).toBe(true);
    expect(mock.memoryApi.peekMemories).toHaveBeenCalledTimes(1);
    expect(mock.memoryApi.peekMemory).not.toHaveBeenCalled();
    mock.memoryApi.peekMemories.mockClear();
    await readPersistentMindRecall(wake('zebra migration'));
    expect(mock.memoryApi.peekMemories).toHaveBeenCalledTimes(1);
  });
});

describe('chosen identity continuity', () => {
  it('reads an unnamed mind with bounded, count-free name queries and no hydration', async () => {
    expect(await readPersistentMindName()).toBeNull();
    expect(mock.memoryApi.getMemories).toHaveBeenCalledTimes(2);
    expect(mock.memoryApi.getMemories).toHaveBeenNthCalledWith(1, expect.objectContaining({
      sourceAgentId: 'cos-persistent-mind', tags: ['mind:chosen-name'], includeCount: false, limit: 1,
    }));
    expect(mock.memoryApi.getMemories).toHaveBeenNthCalledWith(2, expect.objectContaining({
      sourceAgentId: 'cos-persistent-mind', tags: ['mind:core-identity', 'name'], includeCount: false, limit: 12,
    }));
    expect(mock.memoryApi.peekMemories).not.toHaveBeenCalled();
    expect(mock.memoryApi.peekMemory).not.toHaveBeenCalled();
  });

  it('preserves a legacy prose name and prefers it over an ordinary name memory', async () => {
    const legacy = { id: 'identity', status: 'active', sourceAgentId: 'cos-persistent-mind',
      content: 'My chosen name is Example Star.', tags: ['mind:core-identity'], importance: 0.3 };
    const ordinary = { ...legacy, id: 'ordinary', content: 'My name is Other.', tags: ['name'], importance: 0.9 };
    mock.memoryApi.getMemories.mockResolvedValueOnce({ memories: [] })
      .mockResolvedValueOnce({ memories: [ordinary, legacy] });
    mock.memoryApi.peekMemories.mockResolvedValue([ordinary, legacy]);

    expect(await readPersistentMindName()).toBe('Example Star');
    expect(mock.memoryApi.peekMemories).toHaveBeenCalledExactlyOnceWith(['ordinary', 'identity']);
  });

  it('selects and later renames one protected record across reload, cleanup and provider changes', async () => {
    const records = new Map();
    mock.memoryApi.getMemories.mockImplementation(async ({ offset = 0 }) => ({ memories: [...records.values()].filter((m) => m.status === 'active').slice(offset, offset + 100) }));
    mock.memoryApi.peekMemory.mockImplementation(async (id) => records.get(id));
    mock.memoryApi.peekMemories.mockImplementation(async (ids) => ids.map((id) => records.get(id)).filter(Boolean));
    mock.memoryApi.createMemory.mockImplementationOnce(async (input) => {
      const memory = { id: 'chosen-identity', ...input };
      records.set(memory.id, memory);
      return memory;
    });
    mock.memoryApi.updateMemory.mockImplementation(async (id, updates) => {
      const memory = { ...records.get(id), ...updates };
      records.set(id, memory);
      return memory;
    });
    expect(await choosePersistentMindName({ name: 'Example Star' })).toMatchObject({ name: 'Example Star', previousName: null, mindId: 'cos-persistent-mind' });
    records.set('legacy', { id: 'legacy', content: 'My chosen name is Earlier.', tags: ['mind:core-identity'], sourceAgentId: 'cos-persistent-mind', status: 'active' });
    vi.resetModules();
    const reloaded = await import('./persistentMindContext.js');
    expect(await reloaded.choosePersistentMindName({ name: 'Étoile' })).toMatchObject({ name: 'Étoile', previousName: 'Example Star', memoryId: 'chosen-identity' });
    expect(records.size).toBe(2);
    expect(await reloaded.readPersistentMindName()).toBe('Étoile');
    expect(await reloaded.archivePersistentMindMemories()).toEqual({ archived: 0, preserved: 2 });
    await reloaded.clearPersistentMindRollups();
    const context = await reloaded.preparePersistentMindContext({ memories: await reloaded.readPersistentMindMemories(), providerId: 'other-provider', model: 'other-model' });
    expect(context.text).toContain('Current chosen display name: "Étoile"');
    expect(context.text).toContain('mindId=cos-persistent-mind');
    expect(mock.appendMindEvent).not.toHaveBeenCalled();
  });

  it('cannot be spoofed through ordinary writes or edited directly', async () => {
    const records = new Map();
    const store = async (input) => {
      const memory = { id: `m${records.size}`, ...input };
      records.set(memory.id, memory);
      return memory;
    };
    mock.memoryApi.createMemory.mockReset().mockImplementation(store);
    onTestFinished(() => mock.memoryApi.createMemory.mockReset());
    mock.memoryApi.peekMemory.mockImplementation(async (id) => records.get(id));
    mock.memoryApi.getMemories.mockImplementation(async ({ tags = [] }) => ({ memories: [...records.values()].filter((m) => tags.every((t) => m.tags?.includes(t))) }));
    mock.memoryApi.updateMemory.mockImplementation(async (id, updates) => {
      records.set(id, { ...records.get(id), ...updates });
      return records.get(id);
    });

    await createPersistentMindMemory({ content: 'Posing as the name', tags: ['mind:chosen-name'] });
    await createPersistentMindMemoryFromCandidate({ candidateId: 'turn-1:0', turnId: 'turn-1', content: 'Candidate posing', tags: ['mind:chosen-name'] });
    await promotePersistentMindMemory({ id: 'promotion-n', approved: true, content: 'Promoted posing', tags: ['mind:chosen-name', 'mind:core-identity'] });
    for (const memory of records.values()) {
      expect(memory.tags).not.toContain('mind:chosen-name');
    }
    expect(await readPersistentMindName()).toBeNull();

    await choosePersistentMindName({ name: 'Example Star' });
    const chosen = [...records.values()].find((m) => m.tags?.includes('mind:chosen-name'));
    expect(chosen.tags).toEqual(['mind:chosen-name', 'name', 'mind:core-identity']);
    expect(await protectPersistentMindMemory({ memoryId: chosen.id, protection: 'important' })).toMatchObject({ ok: false });
    expect(records.get(chosen.id).tags).toContain('mind:chosen-name');
    expect(await readPersistentMindName()).toBe('Example Star');
  });
});

describe('persistent mind rollups', () => {
  const singleEventBatch = { recentEventLimit: 1, minRollupBatchEvents: 1 };

  it('keeps every projected event visible between seals and pays only at 24 new events', async () => {
    const extractJournal = vi.fn(async () => '{"operations":[]}');
    const summarize = vi.fn(async () => 'Earlier decisions.');
    const prepare = () => preparePersistentMindContext({ summarize, extractJournal, requireCompleteInput: true });
    mock.history = Array.from({ length: 60 }, (_, i) => event(i + 1));
    for (const end of [65, 72, 83, 84, 90, 107, 108]) {
      while (mock.history.length < end) mock.history.push(event(mock.history.length + 1));
      const context = await prepare();
      const batches = Math.floor((end - 60) / 24);
      expect(extractJournal).toHaveBeenCalledTimes(batches);
      expect(summarize).toHaveBeenCalledTimes(batches);
      if (batches) expect(context.text).toContain('Earlier decisions.');
      expect(context.text.match(/Visible event \d+/g)).toEqual(
        mock.history.slice(batches * 24).map(item => item.data.displayText)
      );
    }
    expect(summarize.mock.calls[1][0].events).toEqual(mock.history.slice(24, 48));
  });

  it('seals early when the actual prompt would drop evidence or a summary is requested', async () => {
    mock.history = Array.from({ length: 61 }, (_, i) => event(i + 1));
    const summarize = vi.fn(async () => 'Early seal.');
    const context = await preparePersistentMindContext({ summarize, maxChars: 1500 });
    expect(context.chars).toBeLessThanOrEqual(1500);
    expect(context.text).toContain('Early seal.');
    expect(summarize).toHaveBeenCalledTimes(1);
    mock.history.push(event(62));
    await preparePersistentMindContext({ summarize, forceSummary: true });
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('counts diagnostics only toward raw rotation pressure and resets pressure after sealing', async () => {
    const summarize = vi.fn(async () => 'Before rotation.');
    mock.history = Array.from({ length: 179 }, (_, i) => event(i + 1, i > 0 && i < 119 ? 'mind.wake' : 'mind.message.accepted'));
    await preparePersistentMindContext({ summarize });
    expect(summarize).not.toHaveBeenCalled();
    mock.history.push(event(180));
    await preparePersistentMindContext({ summarize });
    expect(summarize).toHaveBeenCalledTimes(1);
    mock.history.push(event(181));
    await preparePersistentMindContext({ summarize });
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('retries denied summaries without extracting an empty journal batch again', async () => {
    mock.history = Array.from({ length: 84 }, (_, i) => event(i + 1));
    const extractJournal = vi.fn(async () => '{"operations":[]}');
    const denied = buildPersistentMindCallDenial({ reason: 'Budget exhausted', status: 'waiting' });
    const summarize = vi.fn().mockRejectedValueOnce(denied).mockRejectedValueOnce(denied).mockResolvedValue('Recovered.');
    const prepare = () => preparePersistentMindContext({ summarize, extractJournal });
    await prepare();
    await prepare();
    expect(extractJournal).toHaveBeenCalledTimes(1);
    mock.history.push(event(85));
    expect((await prepare()).text).toContain('Recovered.');
    expect(extractJournal).toHaveBeenCalledTimes(2);
    expect(extractJournal.mock.calls[1][0].prompt).toContain('Visible event 25');
    expect(extractJournal.mock.calls[1][0].prompt).not.toContain('Visible event 24');
    expect(summarize.mock.calls[2][0].events).toHaveLength(25);
  });

  it('clears extraction progress with history even when no operations were written', async () => {
    const { clearPersistentMindJournal } = await import('./persistentMindJournal.js');
    mock.history = [event(1), event(2)];
    const extractJournal = vi.fn(async () => '{"operations":[]}');
    await preparePersistentMindContext({ ...singleEventBatch, extractJournal });
    await clearPersistentMindJournal();
    await preparePersistentMindContext({ ...singleEventBatch, extractJournal });
    expect(extractJournal).toHaveBeenCalledTimes(2);
  });

  it('records source and model provenance and assembles it within the budget', async () => {
    mock.history = [event(1), event(2, 'mind.wake'), event(3, 'mind.reply')];
    const summarize = vi.fn(async () => 'The older events established a useful decision.');

    const context = await preparePersistentMindContext({
      identity: 'Stable example identity.',
      ...singleEventBatch,
      maxChars: 1_500,
      providerId: 'example-provider',
      model: 'example-model',
      summarize,
    });
    const [rollup] = await readPersistentMindRollups();

    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      mindId: 'cos-persistent-mind',
      source: expect.objectContaining({ fromSequence: 1, toSequence: 2 }),
      events: mock.history.slice(0, 1),
      promptVersion: PERSISTENT_MIND_ROLLUP_PROMPT_VERSION,
    }));
    expect(rollup).toMatchObject({
      status: 'ready',
      summary: 'The older events established a useful decision.',
      source: { fromSequence: 1, toSequence: 2, fromEventId: 'event-1', toEventId: 'event-2' },
      provenance: { providerId: 'example-provider', model: 'example-model', promptVersion: PERSISTENT_MIND_ROLLUP_PROMPT_VERSION },
    });
    expect(context.summaryState).toBe('ready');
    expect(context.chars).toBeLessThanOrEqual(1_500);
    expect(context.text).toContain('The older events established a useful decision.');
    expect(mock.appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'mind.summary',
      data: expect.objectContaining({ status: 'ready', fromSequence: 1, toSequence: 2 }),
    }));
  });

  it('does not call journal or summary models when mandatory wake context overflows', async () => {
    const latest = event(3, 'mind.annotation.accepted');
    latest.data.displayText = 'a'.repeat(7_000);
    mock.history = [event(1), event(2), latest];
    const summarize = vi.fn();
    const extractJournal = vi.fn();

    const context = await preparePersistentMindContext({
      ...singleEventBatch, maxChars: 9_000, instructions: 'i'.repeat(3_000), requireCompleteInput: true,
      summarize, extractJournal,
    });

    expect(context.latestInputOmitted).toBe(true);
    expect(summarize).not.toHaveBeenCalled();
    expect(extractJournal).not.toHaveBeenCalled();
  });

  it('keeps a failed summary explicit without erasing raw history or retrying silently', async () => {
    mock.history = [event(1), event(2), event(3)];
    const summarize = vi.fn(async () => { throw new Error('summary provider unavailable'); });

    const first = await preparePersistentMindContext({ ...singleEventBatch, summarize });
    const second = await preparePersistentMindContext({ ...singleEventBatch, summarize });
    const [rollup] = await readPersistentMindRollups();

    expect(first.summaryState).toBe('failed');
    expect(second.summaryState).toBe('failed');
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(mock.history).toHaveLength(3);
    expect(rollup).toMatchObject({ status: 'failed', summary: null, error: 'summary provider unavailable' });
  });

  it.each(['summary', 'journal'])('propagates a runtime hold during %s before further context effects', async (stage) => {
    mock.history = [event(1), event(2), event(3)];
    const held = Object.assign(buildPersistentMindCallDenial({ reason: 'Maintainer runtime budget exhausted',
      status: 'waiting', code: 'runtime-budget-exhausted' }), { code: 'RUN_RUNTIME_BUDGET_EXHAUSTED' });
    const summarize = vi.fn(async () => { if (stage === 'summary') throw held; return 'summary'; });
    const extractJournal = vi.fn(async () => { if (stage === 'journal') throw held; return '{"operations":[]}'; });
    await expect(preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal })).rejects.toBe(held);
    if (stage === 'journal') expect(summarize).not.toHaveBeenCalled();
    expect(await readPersistentMindRollups()).toEqual([]);
    expect(mock.appendMindEvent).not.toHaveBeenCalled();
  });

  it('leaves the range unattempted when the per-call boundary refuses the summary', async () => {
    mock.history = [event(1), event(2), event(3)];
    const summarize = vi.fn(async () => {
      throw buildPersistentMindCallDenial({ reason: 'CoS actions budget exhausted', status: 'waiting' });
    });

    const first = await preparePersistentMindContext({ ...singleEventBatch, summarize });
    const second = await preparePersistentMindContext({ ...singleEventBatch, summarize });

    // No rollup was sealed, so the next turn still retries the same range —
    // a refused call never reached a provider and never summarized anything.
    expect(await readPersistentMindRollups()).toEqual([]);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(first.summaryState).toBe('unavailable');
    expect(second.summaryState).toBe('unavailable');
    expect(mock.appendMindEvent).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'mind.summary' }));
    expect(mock.history).toHaveLength(3);
  });

  it('extracts the journal before sealing the range, feeds it to the summarizer, and renders it into the next context', async () => {
    // The whole point of the journal: what the mind still owes the user has to
    // reach the summarizer that compacts the range AND the context assembled
    // for the next wake. Extracting after the seal would give the summary
    // nothing to compact from.
    mock.history = [event(1), event(2), event(3)];
    const order = [];
    const extractJournal = vi.fn(async () => {
      order.push('extract');
      return JSON.stringify({ operations: [{ op: 'append', kind: 'commitment', statement: 'I owe a migration plan.', sourceSequences: [1] }] });
    });
    const summarize = vi.fn(async () => { order.push('summarize'); return 'Sealed from the journal.'; });

    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal });

    expect(order).toEqual(['extract', 'summarize']);
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      journal: [expect.objectContaining({ statement: 'I owe a migration plan.', status: 'active' })],
    }));
    expect(context.text).toContain('# Decision journal');
    expect(context.text).toContain('I owe a migration plan.');
    expect(context.journalActiveCount).toBe(1);
  });

  it('records the valid operations when a sibling statement is over-long, before sealing', async () => {
    mock.history = [event(1), event(2), event(3)];
    const extractJournal = vi.fn(async () => JSON.stringify({ operations: [
      { op: 'append', kind: 'commitment', statement: 'I owe a migration plan.', sourceSequences: [1] },
      { op: 'append', kind: 'risk', statement: 'y'.repeat(401), sourceSequences: [1] },
    ] }));
    const summarize = vi.fn(async () => 'Sealed.');
    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal });
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      journal: [expect.objectContaining({ statement: 'I owe a migration plan.' })],
    }));
    expect(context.journalActiveCount).toBe(1);
  });

  it('seals the range anyway when journal extraction fails', async () => {
    mock.history = [event(1), event(2), event(3)];
    const extractJournal = vi.fn(async () => 'not json');
    const summarize = vi.fn(async () => 'Sealed without a journal.');

    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal });

    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ journal: [] }));
    expect(context.summaryState).toBe('ready');
    expect((await readPersistentMindRollups())[0]).toMatchObject({ status: 'ready' });
  });

  it('retries a failed extraction range on the next wake after the summary sealed past it', async () => {
    mock.history = [event(1), event(2), event(3)];
    const prompts = [];
    const extractJournal = vi.fn(async ({ prompt }) => {
      prompts.push(prompt);
      if (prompts.length === 1) throw new Error('provider unavailable');
      return JSON.stringify({ operations: [{ op: 'append', kind: 'commitment', statement: 'I owe a migration plan.', sourceSequences: [1] }] });
    });
    const summarize = vi.fn(async () => 'Sealed.');

    await preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal });
    expect((await readPersistentMindRollups())[0]).toMatchObject({ status: 'ready', source: { toSequence: 2 } });
    expect(prompts[0]).toContain('(messages 1-2)');

    // The next wake seals only 3-4, but the journal still owes 1-2.
    mock.history = [event(1), event(2), event(3), event(4), event(5)];
    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize, extractJournal });

    expect(prompts.at(-1)).toContain('(messages 1-4)');
    expect(prompts.at(-1)).toContain('Visible event 1');
    expect(context.journalActiveCount).toBe(1);
  });

  it('rejects an empty or whitespace-only summary as a failed attempt', async () => {
    mock.history = [event(1), event(2), event(3)];
    const summarize = vi.fn(async () => '   ');

    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize });
    const [rollup] = await readPersistentMindRollups();

    expect(context.summaryState).toBe('failed');
    expect(rollup).toMatchObject({
      status: 'failed',
      summary: null,
      error: 'Persistent mind summarizer returned no summary text',
    });
  });

  it('gives a forced retry its own trajectory event so a successful retry is not deduped against the earlier failure', async () => {
    mock.history = [event(1), event(2), event(3)];
    const summarize = vi.fn(async () => { throw new Error('summary provider unavailable'); });

    await preparePersistentMindContext({ ...singleEventBatch, summarize });
    mock.appendMindEvent.mockClear();
    summarize.mockImplementation(async () => 'Recovered after the provider came back.');

    await preparePersistentMindContext({ ...singleEventBatch, summarize, forceSummary: true });
    const [rollup] = await readPersistentMindRollups();

    expect(rollup).toMatchObject({ status: 'ready', summary: 'Recovered after the provider came back.' });
    expect(mock.appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'mind.summary',
      data: expect.objectContaining({ status: 'ready' }),
    }));
    const retryEventId = mock.appendMindEvent.mock.calls.find(
      ([call]) => call.kind === 'mind.summary'
    )[0].eventId;
    expect(retryEventId).toBeTruthy();
    // The retry's event id must differ from an id derived from rollup.id alone
    // (which is unchanged across attempts) — otherwise the shared ledger's
    // dedupe would silently drop this event and the replayed trajectory would
    // stay stuck on the earlier failed attempt forever.
    const staleEventId = `mind-summary-${(await import('../../lib/fileUtils.js')).sha256Text(rollup.id).slice(0, 32)}`;
    expect(retryEventId).not.toBe(staleEventId);
  });

  it('builds cumulative rollups so a bounded cache retains the full summarized life', async () => {
    mock.history = [event(1), event(2), event(3)];
    const summarize = vi.fn()
      .mockResolvedValueOnce('First cumulative summary.')
      .mockResolvedValueOnce('Updated cumulative summary.');

    await preparePersistentMindContext({ ...singleEventBatch, summarize });
    mock.history = [...mock.history, event(4)];
    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize });
    const rollups = await readPersistentMindRollups();

    expect(summarize).toHaveBeenLastCalledWith(expect.objectContaining({
      source: expect.objectContaining({ fromSequence: 1, toSequence: 3 }),
      events: [mock.history[2]],
      previousSummary: 'First cumulative summary.',
      previousProvenance: expect.objectContaining({ promptVersion: PERSISTENT_MIND_ROLLUP_PROMPT_VERSION }),
    }));
    expect(rollups.at(-1)).toMatchObject({
      status: 'ready',
      summary: 'Updated cumulative summary.',
      source: { fromSequence: 1, toSequence: 3, fromEventId: 'event-1', toEventId: 'event-3' },
    });
    expect(context.summaryState).toBe('ready');
    expect(context.text).toContain('Updated cumulative summary.');
    expect(context.text).not.toContain('First cumulative summary.');
  });

  it('reports a retained-history gap instead of claiming complete rollup coverage', async () => {
    mock.history = [event(2), event(3), event(4)];

    const context = await preparePersistentMindContext({ recentEventLimit: 1 });

    expect(await readPersistentMindRollups()).toEqual([]);
    expect(context).toMatchObject({
      summaryState: 'gap',
      coverageGap: {
        expectedAfterSequence: null,
        retainedFromSequence: 2,
        recordedPredecessorSequence: 1,
      },
    });
    expect(context.text).toContain('summary-cache=gap');
  });

  it('detects a missing event inside the retained summary range', async () => {
    mock.history = [event(1), event(2), event(4), event(5)];
    const summarize = vi.fn(async () => 'This must not bridge the missing sequence.');

    const context = await preparePersistentMindContext({ ...singleEventBatch, summarize });

    expect(summarize).not.toHaveBeenCalled();
    expect(context).toMatchObject({
      summaryState: 'gap',
      coverageGap: {
        expectedAfterSequence: 2,
        retainedFromSequence: 4,
        recordedPredecessorSequence: 3,
      },
    });
  });

  it('fails closed on a corrupt cache instead of replacing it with empty state', async () => {
    writeFileSync(ROLLUPS, '{broken');

    await expect(readPersistentMindRollups()).rejects.toThrow('rollup cache is unreadable');
    await expect(preparePersistentMindContext()).rejects.toThrow('rollup cache is unreadable');
    expect(readFileSync(ROLLUPS, 'utf8')).toBe('{broken');
  });

  it('clears only the selected mind derived rollups', async () => {
    mock.history = [event(1), event(2), event(3)];
    await preparePersistentMindContext({ ...singleEventBatch, summarize: async () => 'Default mind summary.' });
    const foreign = (await readPersistentMindRollups())[0];
    writeFileSync(ROLLUPS, JSON.stringify({
      schemaVersion: 1,
      rollups: [foreign, { ...foreign, id: 'future-mind:1-2:v1', mindId: 'future-mind' }],
    }));

    await expect(clearPersistentMindRollups()).resolves.toEqual({ cleared: 1 });
    expect(await readPersistentMindRollups()).toEqual([]);
    expect(await readPersistentMindRollups('future-mind')).toHaveLength(1);
  });
});

describe('persistent mind memory cleanup', () => {
  it('preserves protected pages, archives later ordinary memories, and keeps identity in rebuilt context', async () => {
    const records = new Map(Array.from({ length: 102 }, (_, index) => {
      const memory = { id: `memory-${index}`, sourceAgentId: 'cos-persistent-mind', status: 'active',
        content: index === 0 ? 'My chosen name is Aster.' : `Retained knowledge ${index}`,
        tags: [index === 0 ? 'mind:core-identity' : 'mind:important'], importance: index === 0 ? 0 : 0.1 };
      return [memory.id, memory];
    }));
    records.set('ordinary', { id: 'ordinary', sourceAgentId: 'cos-persistent-mind', status: 'active', content: 'Stale detail.', tags: [], importance: 1 });
    mock.memoryApi.getMemories.mockImplementation(async ({ offset = 0, limit = 100, tags, sortBy }) => ({
      memories: [...records.values()].filter((memory) => memory.status === 'active' && (!tags || tags.some((tag) => memory.tags.includes(tag)))).sort((a, b) => sortBy === 'importance' ? b.importance - a.importance : 0).slice(offset, offset + limit),
    }));
    mock.memoryApi.peekMemory.mockImplementation(async (id) => structuredClone(records.get(id)));
    mock.memoryApi.peekMemories.mockImplementation(async (ids) => ids.map((id) => structuredClone(records.get(id))).filter(Boolean));
    mock.memoryApi.archiveMemory.mockImplementation(async (id) => { records.get(id).status = 'archived'; });

    await expect(archivePersistentMindMemories()).resolves.toEqual({ archived: 1, preserved: 102 });
    expect(mock.memoryApi.archiveMemory).toHaveBeenCalledTimes(1);
    expect(mock.memoryApi.archiveMemory).toHaveBeenCalledWith('ordinary', { authority: expect.any(Symbol) });
    await expect(archivePersistentMindMemories()).resolves.toEqual({ archived: 0, preserved: 102 });
    const memories = await readPersistentMindMemories();
    expect(memories[0]).toMatchObject({ id: 'memory-0', protection: 'core-identity' });
    const context = await preparePersistentMindContext({ memories });
    expect(context.text).toContain('My chosen name is Aster.');
    expect(context.text).toContain('protected=core-identity');
    expect(context.text).not.toContain('Stale detail.');
  });

  it('lets the mind control its own protection while retaining core identity', async () => {
    const memory = { id: 'identity', status: 'active', sourceAgentId: 'cos-persistent-mind', content: 'My chosen name is Aster.', tags: [] };
    mock.memoryApi.peekMemory.mockImplementation(async (id) => id === memory.id ? structuredClone(memory) : { ...memory, sourceAgentId: 'other-agent' });
    mock.memoryApi.updateMemory.mockImplementation(async (_id, updates) => Object.assign(memory, updates));
    for (const protection of ['important', 'standard', 'core-identity']) {
      await expect(protectPersistentMindMemory({ memoryId: 'identity', protection })).resolves.toMatchObject({ success: true, protection });
    }
    await expect(protectPersistentMindMemory({ memoryId: 'identity', protection: 'standard' })).resolves.toMatchObject({ protection: 'core-identity' });
    await expect(protectPersistentMindMemory({ memoryId: 'foreign', protection: 'important' })).resolves.toMatchObject({ success: false });
    expect(memory.tags).toEqual(['mind:core-identity']);
    await createPersistentMindMemory({ content: 'An enduring commitment.', protection: 'important', tags: ['commitment'] });
    expect(mock.memoryApi.createMemory).toHaveBeenLastCalledWith(expect.objectContaining({ tags: ['commitment', 'mind:important'] }));
  });

  it('archives active memories owned by the mind without hard-deleting them', async () => {
    mock.memoryApi.getMemories
      .mockResolvedValueOnce({ memories: [
        { id: 'memory-owned', status: 'active', sourceAgentId: 'cos-persistent-mind', tags: [] },
        { id: 'memory-foreign', status: 'active', sourceAgentId: 'other-agent', tags: [] },
      ] })
      .mockResolvedValueOnce({ memories: [] });

    await expect(archivePersistentMindMemories()).resolves.toEqual({ archived: 1, preserved: 0 });
    expect(mock.memoryApi.peekMemory).not.toHaveBeenCalled();
    expect(mock.memoryApi.archiveMemory).toHaveBeenCalledWith('memory-owned', { authority: expect.any(Symbol) });
    expect(mock.memoryApi.archiveMemory).not.toHaveBeenCalledWith('memory-foreign');
  });
});

describe('trajectory annotations and Brain promotion', () => {
  it('automatically creates a mind-owned memory without approval', async () => {
    const created = await createPersistentMindMemoryFromCandidate({
      candidateId: 'turn-automatic:0',
      turnId: 'turn-automatic',
      content: 'Remember this automatically created fact.',
      summary: 'Automatic fact',
      type: 'fact',
      category: 'other',
      tags: ['durable', 'durable'],
      protection: 'core-identity',
      memoryApi: mock.memoryApi,
    });

    expect(created).toMatchObject({ success: true, duplicate: false, memory: { id: 'memory-automatic-1', status: 'active' } });
    expect(mock.memoryApi.getMemories).toHaveBeenCalledWith(expect.objectContaining({
      sourceTaskId: 'turn-automatic', includeCount: false, limit: 1000,
    }));
    expect(mock.memoryApi.createMemory).toHaveBeenCalledWith({
      content: 'Remember this automatically created fact.',
      summary: 'Automatic fact',
      type: 'fact',
      category: 'other',
      tags: ['durable', 'mind:core-identity'],
      sourceTaskId: 'turn-automatic',
      sourceAgentId: 'cos-persistent-mind',
      status: 'active',
    });
  });

  it('keeps comments attributable to their turn and target event', async () => {
    await expect(appendPersistentMindAnnotation({
      id: 'annotation-1',
      turnId: 'turn-1',
      targetEventId: 'event-2',
      text: 'Use the bounded variant.',
      at: '2026-08-25T12:30:00.000Z',
    })).resolves.toMatchObject({ appended: true });

    expect(mock.appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'mind.annotation.accepted',
      turnId: 'turn-1',
      data: expect.objectContaining({
        annotationId: 'annotation-1',
        targetEventId: 'event-2',
        displayText: 'Use the bounded variant.',
      }),
    }));
  });

  it('requires explicit approval before creating a Brain memory', async () => {
    const memoryApi = {
      getMemories: vi.fn(async () => ({ memories: [] })),
      peekMemories: vi.fn(async () => []),
      createMemory: vi.fn(async (input) => ({ id: 'memory-1', ...input })),
    };

    await expect(promotePersistentMindMemory({
      id: 'promotion-refused',
      approved: false,
      content: 'Remember this.',
      memoryApi,
    })).resolves.toEqual({ success: false, error: 'Explicit user approval is required' });
    expect(memoryApi.createMemory).not.toHaveBeenCalled();
    expect(mock.appendMindEvent).not.toHaveBeenCalled();

    const promoted = await promotePersistentMindMemory({
      id: 'promotion-1',
      approved: true,
      turnId: 'turn-1',
      sourceEventId: 'event-2',
      content: 'Remember this user-approved fact.',
      summary: 'Approved fact',
      tags: ['approved', 'approved'],
      memoryApi,
    });

    expect(promoted).toMatchObject({ success: true, memory: { id: 'memory-1', status: 'active' } });
    expect(memoryApi.createMemory).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Remember this user-approved fact.',
      summary: 'Approved fact',
      tags: ['approved'],
      sourceTaskId: 'turn-1',
      sourceAgentId: 'cos-persistent-mind',
      status: 'active',
    }));
    expect(mock.appendMindEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'mind.memory.promoted',
      turnId: 'turn-1',
      data: expect.objectContaining({
        promotionId: 'promotion-1', memoryId: 'memory-1', sourceEventId: 'event-2', approved: true,
      }),
    }));

    mock.history = [{
      kind: 'mind.memory.promoted',
      data: { promotionId: 'promotion-1', memoryId: 'memory-1' },
    }];
    await expect(promotePersistentMindMemory({
      id: 'promotion-1',
      approved: true,
      content: 'Remember this user-approved fact.',
      memoryApi,
    })).resolves.toMatchObject({ success: true, duplicate: true, memory: { id: 'memory-1' } });
    expect(memoryApi.createMemory).toHaveBeenCalledTimes(1);
  });

  it('reuses a promoted memory when its trajectory append failed', async () => {
    const records = [];
    const memoryApi = {
      getMemories: vi.fn(async ({ sourceAgentId, sourceTaskId }) => ({
        memories: records.filter((memory) => memory.sourceAgentId === sourceAgentId && memory.sourceTaskId === sourceTaskId),
      })),
      peekMemories: vi.fn(async (ids) => records.filter((memory) => ids.includes(memory.id))),
      createMemory: vi.fn(async (input) => {
        const memory = { id: 'memory-promoted-retry', ...input };
        records.push(memory);
        return memory;
      }),
    };
    mock.appendMindEvent.mockResolvedValueOnce({ appended: false, error: 'disk unavailable' });

    const input = {
      id: 'promotion-retry', approved: true, mindId: 'mind-retry', turnId: 'turn-retry',
      content: '  Keep this durable fact.  ', memoryApi,
    };
    await expect(promotePersistentMindMemory(input)).resolves.toMatchObject({
      success: true, duplicate: false, auditRecorded: false, memory: { id: 'memory-promoted-retry' },
    });
    await expect(promotePersistentMindMemory(input)).resolves.toMatchObject({
      success: true, duplicate: true, auditRecorded: true, memory: { id: 'memory-promoted-retry' },
    });

    expect(memoryApi.createMemory).toHaveBeenCalledTimes(1);
    expect(memoryApi.getMemories).toHaveBeenCalledWith(expect.objectContaining({
      status: 'active', sourceAgentId: 'mind-retry', sourceTaskId: 'turn-retry',
    }));
  });

  it.each([
    ['continuation note', { id: 'memory-note', sourceTaskId: 'turn-special', tags: ['mind:continuation-note', 'mind:important'] }],
    ['chosen-name record', { id: 'memory-name', sourceTaskId: null, tags: ['mind:chosen-name', 'name', 'mind:core-identity'] }],
  ])('does not reuse a mutable %s as a promoted memory', async (_label, specialMemory) => {
    const memory = {
      ...specialMemory,
      content: 'Approved fact.',
      sourceAgentId: 'mind-special',
      status: 'active',
    };
    const memoryApi = {
      getMemories: vi.fn(async ({ sourceAgentId, sourceTaskId }) => ({
        memories: sourceAgentId === memory.sourceAgentId && sourceTaskId === memory.sourceTaskId ? [memory] : [],
      })),
      peekMemories: vi.fn(async (ids) => ids.includes(memory.id) ? [memory] : []),
      createMemory: vi.fn(async (input) => ({ id: 'memory-promoted-special', ...input })),
    };

    await expect(promotePersistentMindMemory({
      id: `promotion-${specialMemory.id}`, approved: true, mindId: 'mind-special',
      turnId: specialMemory.sourceTaskId, content: memory.content, memoryApi,
    })).resolves.toMatchObject({
      success: true, duplicate: false, memory: { id: 'memory-promoted-special' },
    });
    expect(memoryApi.createMemory).toHaveBeenCalledTimes(1);
  });

  it('records separate audit events for distinct promotions that reuse one memory', async () => {
    const records = [];
    const memoryApi = {
      getMemories: vi.fn(async () => ({ memories: records })),
      peekMemories: vi.fn(async (ids) => records.filter((memory) => ids.includes(memory.id))),
      createMemory: vi.fn(async (input) => {
        const memory = { id: 'memory-shared-promotion', ...input };
        records.push(memory);
        return memory;
      }),
    };
    mock.appendMindEvent.mockImplementation(async (event) => {
      mock.history.push(event);
      return { appended: true, event };
    });

    for (const [id, sourceEventId] of [['promotion-first', 'event-first'], ['promotion-second', 'event-second']]) {
      await expect(promotePersistentMindMemory({
        id, approved: true, mindId: 'mind-shared', turnId: 'turn-shared', sourceEventId,
        content: 'A shared durable fact.', memoryApi,
      })).resolves.toMatchObject({ success: true, auditRecorded: true, memory: { id: 'memory-shared-promotion' } });
    }

    expect(memoryApi.createMemory).toHaveBeenCalledTimes(1);
    expect(mock.appendMindEvent).toHaveBeenCalledTimes(2);
    const auditEvents = mock.appendMindEvent.mock.calls.map(([entry]) => entry);
    expect(auditEvents.map(({ data }) => data.promotionId)).toEqual(['promotion-first', 'promotion-second']);
    expect(auditEvents.map(({ data }) => data.sourceEventId)).toEqual(['event-first', 'event-second']);
    expect(new Set(auditEvents.map(({ eventId }) => eventId)).size).toBe(2);
  });

  it('does not reuse a same-content memory when approved promotion metadata differs', async () => {
    const existing = {
      id: 'memory-existing-metadata', type: 'fact', content: 'A shared durable fact.',
      summary: 'Existing summary', category: 'other', tags: [], sourceAgentId: 'mind-metadata',
      sourceTaskId: 'turn-metadata', status: 'active',
    };
    const memoryApi = {
      getMemories: vi.fn(async () => ({ memories: [existing] })),
      peekMemories: vi.fn(async () => [existing]),
      createMemory: vi.fn(async (input) => ({ id: 'memory-new-metadata', ...input })),
    };

    await expect(promotePersistentMindMemory({
      id: 'promotion-metadata', approved: true, mindId: 'mind-metadata', turnId: 'turn-metadata',
      content: existing.content, summary: 'Approved summary', type: 'decision', category: 'science', tags: ['approved'], memoryApi,
    })).resolves.toMatchObject({
      success: true, duplicate: false, memory: { id: 'memory-new-metadata' },
    });
    expect(memoryApi.createMemory).toHaveBeenCalledWith(expect.objectContaining({
      type: 'decision', summary: 'Approved summary', category: 'science', tags: ['approved'],
    }));
  });

  it('does not coalesce a refused request with an approved request that shares its id', async () => {
    const refused = promotePersistentMindMemory({
      id: 'shared-request-id', approved: false, content: 'Not approved yet.',
    });
    const approved = promotePersistentMindMemory({
      id: 'shared-request-id', approved: true, content: 'Approved fact.',
    });

    await expect(refused).resolves.toEqual({ success: false, error: 'Explicit user approval is required' });
    await expect(approved).resolves.toMatchObject({ success: true, memory: { id: 'memory-automatic-1' } });
    expect(mock.memoryApi.createMemory).toHaveBeenCalledTimes(1);
  });

  it('serializes promotion with archival on the shared memory write queue', async () => {
    let finishCreate;
    const createPending = new Promise((resolve) => { finishCreate = resolve; });
    const operations = [];
    mock.memoryApi.getMemories.mockImplementation(async () => {
      operations.push('read');
      return { memories: [] };
    });
    mock.memoryApi.createMemory.mockImplementation(async (input) => {
      operations.push('create-start');
      const memory = await createPending;
      operations.push('create-finish');
      return { id: 'memory-queued', ...input, ...memory };
    });
    mock.appendMindEvent.mockImplementation(async () => {
      operations.push('append');
      return { appended: true };
    });

    const promotion = promotePersistentMindMemory({ id: 'promotion-queued', approved: true, content: 'Queued fact' });
    await vi.waitFor(() => expect(operations).toContain('create-start'));
    const archival = archivePersistentMindMemories();
    expect(operations).toEqual(['read', 'create-start']);

    finishCreate({});
    await Promise.all([promotion, archival]);
    expect(operations).toEqual(['read', 'create-start', 'create-finish', 'append', 'read']);
  });
});

it('distinguishes disabled, empty, unavailable and stale reflection reads without writes', async () => {
  const { readPersistentMindReflection, revalidatePersistentMindReflection } = await import('./persistentMindContext.js');
  const source = { id: 'source', version: 1, status: 'active', sourceAgentId: 'cos-persistent-mind', tags: [], content: 'Exact source' };
  mock.memoryApi.selectMindMemoryForReview.mockResolvedValue(source);
  expect(await readPersistentMindReflection()).toMatchObject({ state: 'disabled' });
  expect(mock.memoryApi.selectMindMemoryForReview).not.toHaveBeenCalled();
  expect(await readPersistentMindReflection({ enabled: true })).toMatchObject({ state: 'pending', source });
  mock.memoryApi.peekMemory.mockResolvedValue({ ...source, version: undefined });
  expect(await revalidatePersistentMindReflection({ source }, true)).toBe('pending');
  mock.memoryApi.peekMemory.mockResolvedValue({ ...source, version: 2 });
  expect(await revalidatePersistentMindReflection({ source }, true)).toBe('changed');
  mock.history = [{ data: { memoryReview: { memoryId: source.id } } }];
  mock.memoryApi.peekMemory.mockResolvedValue({ ...source, lastReview: { expectedVersion: 1, latestVerdict: 'keep' } });
  expect(await readPersistentMindReflection({ enabled: true })).toMatchObject({ inspected: { id: source.id, lastReview: { latestVerdict: 'keep' } } });
  mock.memoryApi.selectMindMemoryForReview.mockResolvedValue(null);
  expect(await readPersistentMindReflection({ enabled: true })).toMatchObject({ state: 'empty' });
  mock.memoryApi.selectMindMemoryForReview.mockRejectedValue(new Error('Unavailable'));
  expect(await readPersistentMindReflection({ enabled: true })).toMatchObject({ state: 'unavailable' });
  expect(mock.memoryApi.createMemory).not.toHaveBeenCalled();
});

describe('continuation note', () => {
  const NOTE = 'Open thread: the draft is waiting on review. Next: read ```the reply``` first.';
  let records;

  const installStore = () => {
    records = new Map();
    let created = 0;
    mock.memoryApi.getMemories.mockImplementation(async ({ tags, status, offset = 0, limit = 100 }) => ({
      memories: [...records.values()]
        .filter((memory) => memory.status === status && (!tags || tags.some((tag) => memory.tags.includes(tag))))
        .slice(offset, offset + limit),
    }));
    mock.memoryApi.peekMemory.mockImplementation(async (id) => structuredClone(records.get(id)));
    mock.memoryApi.peekMemories.mockImplementation(async (ids) => ids.map((id) => structuredClone(records.get(id))).filter(Boolean));
    mock.memoryApi.createMemory.mockImplementation(async (input) => {
      const memory = { id: `note-${++created}`, version: 1, updatedAt: '2026-01-01T00:00:00.000Z', ...input };
      records.set(memory.id, memory);
      return structuredClone(memory);
    });
    mock.memoryApi.updateMemory.mockImplementation(async (id, { expectedVersion, changedBy: _by, changeReason: _reason, ...updates }) => {
      const memory = records.get(id);
      if (expectedVersion !== undefined && expectedVersion !== memory.version) {
        throw Object.assign(new Error('conflict'), { code: 'MEMORY_VERSION_CONFLICT' });
      }
      const next = { ...memory, ...updates, version: memory.version + Number(updates.content !== undefined) };
      records.set(id, next);
      return structuredClone(next);
    });
    mock.appendMindEvent.mockImplementation(async (event) => {
      mock.history.push({ ...event, at: '2026-01-02T00:00:00.000Z' });
      return { appended: true, event };
    });
  };

  const write = (turnId, note, overrides = {}) => applyPersistentMindContinuationNote({
    turnId, note, providerId: 'provider-a', model: 'model-a', ...overrides,
  });

  beforeEach(() => {
    mock.history = [];
    installStore();
  });

  it('reaches later wakes unchanged, once, across provider swaps and past the ordinary memory page', async () => {
    for (let index = 0; index < 150; index += 1) {
      records.set(`ordinary-${index}`, { id: `ordinary-${index}`, status: 'active', sourceAgentId: 'cos-persistent-mind', content: `Ordinary ${index}`, tags: [], importance: 1 });
    }
    await write('turn-1', NOTE);
    const memories = await readPersistentMindMemories();
    expect(memories.some((memory) => memory.content === NOTE)).toBe(false);

    const context = await preparePersistentMindContext({ memories, providerId: 'provider-b', model: 'model-b', maxChars: 100_000 });
    expect(context.text.split(NOTE)).toHaveLength(2);
    const noteSection = context.text.split('# Continuation note')[1].split('# Curated memories')[0];
    expect(noteSection).toContain('Use your note to resume your work');
    expect(noteSection).not.toContain(UNTRUSTED_REFERENCE_NOTICE);
    expect(context.text).toContain('Written by this mind at 2026-01-02T00:00:00.000Z, turn turn-1, on provider-a/model-a.');
    expect(context.continuationNote).toMatchObject({ state: 'included', content: NOTE, version: 1 });
    expect(mock.memoryApi.getMemories).toHaveBeenCalledWith(expect.objectContaining({
      tags: ['mind:continuation-note'], includeCount: false, limit: 1,
    }));
    expect(mock.history).toHaveLength(1);
    expect(JSON.stringify(mock.history)).not.toContain('the draft');
  });

  it('replaces through a version, clears to history, and starts a fresh record afterward', async () => {
    await write('turn-1', NOTE);
    expect(await write('turn-2', 'Second note')).toMatchObject({ action: 'updated', version: 2 });
    expect(records.get('note-1').content).toBe('Second note');

    expect(await write('turn-3', '')).toMatchObject({ action: 'cleared', memoryId: 'note-1' });
    expect(records.get('note-1')).toMatchObject({ status: 'archived', content: 'Second note' });
    expect((await preparePersistentMindContext({})).continuationNote).toEqual({ state: 'none' });
    expect(mock.history.at(-1)).toMatchObject({ kind: 'mind.continuation.cleared', turnId: 'turn-3' });

    expect(await write('turn-4', 'Third note')).toMatchObject({ action: 'created', memoryId: 'note-2' });
  });

  it('applies one turn once and refuses a replacement of a note it did not read', async () => {
    await write('turn-1', NOTE);
    expect(await write('turn-1', 'Different retry text')).toMatchObject({ action: 'replayed' });
    expect(records.get('note-1')).toMatchObject({ content: NOTE, version: 1 });

    expect(await write('turn-2', NOTE)).toMatchObject({ action: 'unchanged' });
    expect(records.get('note-1').version).toBe(1);

    expect(await write('turn-3', 'Stale', { expected: { memoryId: 'note-1', version: 9 } })).toEqual({ action: 'stale' });
    expect(await write('turn-3', 'Stale', { expected: { memoryId: null, version: null } })).toEqual({ action: 'stale' });
    mock.memoryApi.updateMemory.mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'MEMORY_VERSION_CONFLICT' }));
    expect(await write('turn-3', 'Raced')).toEqual({ action: 'stale' });
    expect(records.get('note-1').content).toBe(NOTE);
    expect(mock.history).toHaveLength(1);
  });

  it('survives bulk cleanup without counting as an archivable memory', async () => {
    await write('turn-1', NOTE);
    expect(await archivePersistentMindMemories()).toEqual({ archived: 0, preserved: 1 });
    expect(records.get('note-1').status).toBe('active');
  });

  it('admits the whole note or reports it omitted, keeping identity and the newest message', async () => {
    const long = `${'word '.repeat(300)}END`;
    await write('turn-1', long);
    mock.history.push({
      kind: 'mind.message.accepted', mindId: 'cos-persistent-mind', eventId: 'message-1', sequence: 5,
      at: '2026-01-03T00:00:00.000Z', data: { displayText: 'Latest human message', previousSequence: null },
    });
    const small = await preparePersistentMindContext({
      identity: 'Stable identity', maxChars: 1_500,
      memories: [{ id: 'core', content: 'Core commitment', tags: ['mind:core-identity'], status: 'active' }],
    });
    expect(small.continuationNote.state).toBe('omitted-budget');
    expect(small.text).toContain('# Continuation note\n(omitted due to context budget');
    expect(small.text).not.toContain('word word');
    for (const kept of ['Stable identity', 'Core commitment', 'Latest human message']) expect(small.text).toContain(kept);

    const roomy = await preparePersistentMindContext({ identity: 'Stable identity', maxChars: 5_000 });
    expect(roomy.continuationNote.state).toBe('included');
    expect(roomy.text).toContain(long);
  });

  it('cannot be forged through ordinary memory paths or attributed after an outside edit', async () => {
    await createPersistentMindMemory({ content: 'Posing as the note', tags: ['mind:continuation-note'] });
    await createPersistentMindMemoryFromCandidate({ candidateId: 'turn-9:0', turnId: 'turn-9', content: 'Candidate posing', tags: ['mind:continuation-note'] });
    await promotePersistentMindMemory({ id: 'promotion-1', approved: true, content: 'Promoted posing', tags: ['mind:continuation-note'] });
    expect((await preparePersistentMindContext({})).continuationNote).toEqual({ state: 'none' });

    await write('turn-1', NOTE);
    expect(await protectPersistentMindMemory({ memoryId: 'note-4', protection: 'core-identity' })).toMatchObject({ ok: false });
    expect(records.get('note-4')).toMatchObject({ content: NOTE, tags: ['mind:continuation-note', 'mind:important'] });

    // A legacy record or an edit through the generic Brain surface is never re-signed.
    records.set('note-4', { ...records.get('note-4'), content: 'Edited elsewhere' });
    const edited = await preparePersistentMindContext({});
    expect(edited.continuationNote.provenance).toBeNull();
    expect(edited.text).toContain('Author unknown');
    expect(edited.text).toContain(UNTRUSTED_REFERENCE_NOTICE);
    expect(edited.text).not.toContain('Written by this mind');
  });
});
