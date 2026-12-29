import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';

const { TEMP_ROOT } = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  return { TEMP_ROOT: mkdtempSync(join(tmpdir(), 'ask-conversations-')) };
});

// Test-only hooks:
// - afterRead: runs once after the sweep's first read of `path` (or for every read if `matchAll` is set)
// - onStat: intercepts `fs/promises.stat` to observe or gate tail stat calls
const hooks = vi.hoisted(() => ({ afterRead: null, onStat: null }));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual('node:fs/promises');
  return {
    ...actual,
    stat: async (path, ...rest) => {
      if (hooks.onStat) {
        return hooks.onStat(path, () => actual.stat(path, ...rest));
      }
      return actual.stat(path, ...rest);
    },
  };
});

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: TEMP_ROOT },
    readJSONFile: async (path, ...rest) => {
      const data = await actual.readJSONFile(path, ...rest);
      if (hooks.afterRead) {
        if (typeof hooks.afterRead === 'function') {
          await hooks.afterRead(path);
        } else if (hooks.afterRead.path === path) {
          const { run } = hooks.afterRead;
          hooks.afterRead = null;
          await run();
        }
      }
      return data;
    },
  };
});

const convs = await import('./askConversations.js');

afterAll(async () => {
  hooks.afterRead = null;
  hooks.onStat = null;
  await convs.__test.resetTailPrune();
  rmSync(TEMP_ROOT, { recursive: true, force: true });
});

beforeEach(async () => {
  hooks.afterRead = null;
  hooks.onStat = null;
  await convs.__test.resetTailPrune();
  // Fresh scratch state per test — rm then recreate the same dir so the
  // vi.mock of PATHS.data still resolves to a real path.
  rmSync(TEMP_ROOT, { recursive: true, force: true });
  mkdirSync(TEMP_ROOT, { recursive: true });
});

afterEach(async () => {
  hooks.afterRead = null;
  hooks.onStat = null;
  await convs.__test.resetTailPrune();
});

describe('askConversations', () => {
  describe('isValidId', () => {
    it('accepts a canonical literal id', () => {
      // Literal so the regex breaks if the format changes silently —
      // generator round-trips alone wouldn't catch a regex relaxation.
      expect(convs.isValidId('ask_lwg2x4abc_abcdef12')).toBe(true);
    });

    it('accepts ids produced by the generator', () => {
      const id = convs.__test.generateId();
      expect(convs.isValidId(id)).toBe(true);
    });

    it('rejects ids with path traversal characters', () => {
      expect(convs.isValidId('ask_x_..')).toBe(false);
      expect(convs.isValidId('../etc/passwd')).toBe(false);
      expect(convs.isValidId('ask_x/y_abc')).toBe(false);
    });

    it('rejects empty / non-string', () => {
      expect(convs.isValidId('')).toBe(false);
      expect(convs.isValidId(null)).toBe(false);
      expect(convs.isValidId(undefined)).toBe(false);
      expect(convs.isValidId(123)).toBe(false);
    });
  });

  describe('createConversation', () => {
    it('creates a conversation with a usable id and persists it', async () => {
      const conv = await convs.createConversation({ mode: 'ask', title: 'Hello world' });
      expect(convs.isValidId(conv.id)).toBe(true);
      expect(conv.mode).toBe('ask');
      expect(conv.title).toBe('Hello world');
      expect(conv.turns).toEqual([]);
      const refetch = await convs.getConversation(conv.id);
      expect(refetch).toEqual(conv);
    });

    it('keeps the first conversation when requests collide on a client ID', async () => {
      const requestedId = 'ask_lwgnewabc_00000003';
      const [created, collision] = await Promise.all([
        convs.createConversation({ title: 'First', requestedId }),
        convs.createConversation({ title: 'Second', requestedId }),
      ]);
      expect(created).toMatchObject({ id: requestedId, title: 'First' });
      expect(collision).toBeNull();
      expect(await convs.getConversation(requestedId)).toEqual(created);
    });

    it('rejects invalid modes', async () => {
      await expect(convs.createConversation({ mode: 'shout' })).rejects.toThrow(/Invalid mode/);
    });

    it('truncates long titles', async () => {
      const long = 'x'.repeat(500);
      const conv = await convs.createConversation({ title: long });
      expect(conv.title.length).toBeLessThanOrEqual(convs.TITLE_MAX_LENGTH);
      expect(conv.title.endsWith('…')).toBe(true);
    });
  });

  it('persists promotion references on legacy turns alongside a concurrent append', async () => {
    const conversation = await convs.createConversation({ title: 'Example' });
    const { turn } = await convs.appendTurn(conversation.id, { role: 'assistant', content: 'An answer' });
    expect(turn).not.toHaveProperty('promotions');
    await Promise.all([
      convs.recordTurnPromotion(conversation.id, turn.id, { target: 'brain', targetId: 'note-1' }),
      convs.appendTurn(conversation.id, { role: 'user', content: 'Follow up' }),
      convs.recordTurnPromotion(conversation.id, turn.id, { target: 'goal', targetId: 'goal-1', entryId: 'entry-1' }),
    ]);
    expect(await convs.getConversation(conversation.id)).toMatchObject({
      promoted: true,
      turns: [
        { id: turn.id, promotions: [
          { target: 'brain', targetId: 'note-1', promotedAt: expect.any(String) },
          { target: 'goal', targetId: 'goal-1', entryId: 'entry-1', promotedAt: expect.any(String) },
        ] },
        { role: 'user', content: 'Follow up' },
      ],
    });
  });

  describe('appendTurn', () => {
    it('appends user then assistant turns', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await convs.appendTurn(conv.id, { role: 'user', content: 'What did I decide last week?' });
      const { conversation } = await convs.appendTurn(conv.id, {
        role: 'assistant',
        content: 'You decided to ship slice (a) first.',
        sources: [{ kind: 'memory', id: 'memory:1', title: 'Decision', snippet: 'shipped slice a' }],
      });
      expect(conversation.turns).toHaveLength(2);
      expect(conversation.turns[0].role).toBe('user');
      expect(conversation.turns[1].sources).toHaveLength(1);
    });

    it('uses the first user turn as the conversation title when none was given', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      // createConversation defaulted to "(new conversation)" — the first user
      // turn should overwrite it so the listing is meaningful.
      const { conversation } = await convs.appendTurn(conv.id, {
        role: 'user',
        content: 'Should I move my workout to mornings?',
      });
      expect(conversation.title).toMatch(/Should I move my workout/);
    });

    it('rejects unknown roles', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await expect(convs.appendTurn(conv.id, { role: 'system', content: 'x' })).rejects.toThrow(/role/);
    });

    it('rejects unknown conversation ids', async () => {
      await expect(convs.appendTurn('ask_zzzzzzzzz_deadbeef', { role: 'user', content: 'x' })).rejects.toThrow(/not found/);
    });

    it('keeps both turns when two appends overlap on one conversation', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await Promise.all([
        convs.appendTurn(conv.id, { role: 'user', content: 'first' }),
        convs.appendTurn(conv.id, { role: 'assistant', content: 'second' }),
      ]);
      const stored = await convs.getConversation(conv.id);
      expect(stored.turns.map((t) => t.content).sort()).toEqual(['first', 'second']);
    });
  });

  describe('overlapping writers', () => {
    it('keeps the answer and the pin when an append and a promote overlap (append first)', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await Promise.all([
        convs.appendTurn(conv.id, { role: 'assistant', content: 'the answer' }),
        convs.setPromoted(conv.id, true),
      ]);
      const stored = await convs.getConversation(conv.id);
      expect(stored.promoted).toBe(true);
      expect(stored.turns.map((t) => t.content)).toEqual(['the answer']);
    });

    it('keeps the answer and the pin when a promote and an append overlap (promote first)', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await Promise.all([
        convs.setPromoted(conv.id, true),
        convs.appendTurn(conv.id, { role: 'assistant', content: 'the answer' }),
      ]);
      const stored = await convs.getConversation(conv.id);
      expect(stored.promoted).toBe(true);
      expect(stored.turns.map((t) => t.content)).toEqual(['the answer']);
    });
  });

  describe('listConversations', () => {
    it('returns summaries newest-first', async () => {
      const a = await convs.createConversation({ title: 'oldest' });
      // Force distinct updatedAt timestamps so the sort is deterministic.
      await new Promise((r) => setTimeout(r, 5));
      await convs.appendTurn(a.id, { role: 'user', content: 'oldest q' });
      const b = await convs.createConversation({ title: 'newest' });
      await new Promise((r) => setTimeout(r, 5));
      await convs.appendTurn(b.id, { role: 'user', content: 'newest q' });

      const summaries = await convs.listConversations();
      expect(summaries.map((s) => s.id)).toEqual([b.id, a.id]);
      expect(summaries[0].turnCount).toBe(1);
    });

    it('counts assistant turns separately from total turns', async () => {
      // A user-only conversation (e.g. the assistant stream errored before any
      // answer persisted) has turnCount > 0 but no assistant turn — consumers
      // that offer promote-to-target must gate on assistantTurnCount.
      const userOnly = await convs.createConversation({ title: 'user only' });
      await convs.appendTurn(userOnly.id, { role: 'user', content: 'q with no answer' });
      const answered = await convs.createConversation({ title: 'answered' });
      await convs.appendTurn(answered.id, { role: 'user', content: 'q' });
      await convs.appendTurn(answered.id, { role: 'assistant', content: 'a' });

      // A blank/whitespace-only assistant turn (stream interrupted after only
      // whitespace deltas) is NOT promotable — promoteLatestAssistantTurn trims
      // content — so it must not count toward assistantTurnCount either.
      const blankAnswer = await convs.createConversation({ title: 'blank answer' });
      await convs.appendTurn(blankAnswer.id, { role: 'user', content: 'q' });
      await convs.appendTurn(blankAnswer.id, { role: 'assistant', content: '   ' });

      const summaries = await convs.listConversations();
      const u = summaries.find((s) => s.id === userOnly.id);
      const a = summaries.find((s) => s.id === answered.id);
      const blank = summaries.find((s) => s.id === blankAnswer.id);
      expect(u.turnCount).toBe(1);
      expect(u.assistantTurnCount).toBe(0);
      expect(a.turnCount).toBe(2);
      expect(a.assistantTurnCount).toBe(1);
      expect(blank.turnCount).toBe(2);
      expect(blank.assistantTurnCount).toBe(0);
    });

    it('prunes non-promoted conversations older than 30 days', async () => {
      const stale = await convs.createConversation({ title: 'stale' });
      // Backdate the file by writing a stale updatedAt. We cheat by re-saving
      // the conversation with an old timestamp via the underlying path.
      const { writeFileSync, readFileSync } = await import('node:fs');
      const path = convs.__test.pathFor(stale.id);
      const data = JSON.parse(readFileSync(path, 'utf-8'));
      data.updatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      writeFileSync(path, JSON.stringify(data));

      const summaries = await convs.listConversations();
      expect(summaries.find((s) => s.id === stale.id)).toBeUndefined();
    });

    it('does not prune a conversation that received a turn after the sweep first read it', async () => {
      const stale = await convs.createConversation({ title: 'raced' });
      const { writeFileSync, readFileSync } = await import('node:fs');
      const path = convs.__test.pathFor(stale.id);
      const data = JSON.parse(readFileSync(path, 'utf-8'));
      data.updatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      writeFileSync(path, JSON.stringify(data));

      // Land a fresh turn on disk right after the sweep's first (stale) read.
      hooks.afterRead = {
        path,
        run: async () => {
          const { atomicWrite, readJSONFile } = await vi.importActual('../lib/fileUtils.js');
          const current = await readJSONFile(path, null, { logError: false });
          await atomicWrite(path, {
            ...current,
            updatedAt: new Date().toISOString(),
            turns: [{ id: 't1', role: 'assistant', content: 'late answer', createdAt: new Date().toISOString() }],
          });
        },
      };

      await convs.listConversations();
      expect(hooks.afterRead).toBeNull();
      const stored = await convs.getConversation(stale.id);
      expect(stored).not.toBeNull();
      expect(stored.turns.map((t) => t.content)).toEqual(['late answer']);
    });

    it('omits a conversation deleted after the sweep first read it', async () => {
      const gone = await convs.createConversation({ title: 'deleted mid-sweep' });
      const { writeFileSync, readFileSync } = await import('node:fs');
      const path = convs.__test.pathFor(gone.id);
      const data = JSON.parse(readFileSync(path, 'utf-8'));
      data.updatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      writeFileSync(path, JSON.stringify(data));

      hooks.afterRead = { path, run: () => convs.deleteConversation(gone.id) };

      const summaries = await convs.listConversations();
      expect(hooks.afterRead).toBeNull();
      expect(summaries.find((s) => s.id === gone.id)).toBeUndefined();
    });

    it('keeps promoted conversations regardless of age', async () => {
      const promoted = await convs.createConversation({ title: 'pinned' });
      await convs.setPromoted(promoted.id, true);
      const { writeFileSync, readFileSync } = await import('node:fs');
      const path = convs.__test.pathFor(promoted.id);
      const data = JSON.parse(readFileSync(path, 'utf-8'));
      data.updatedAt = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
      writeFileSync(path, JSON.stringify(data));

      const summaries = await convs.listConversations();
      expect(summaries.find((s) => s.id === promoted.id)).toBeDefined();
    });

    it('backfills the head page when head files are expired or unreadable', async () => {
      const ids = Array.from({ length: 6 }, (_, i) => `ask_00000000${i + 1}_0000000${i + 1}`);
      for (const id of ids) {
        await convs.createConversation({ requestedId: id, title: `conv ${id}` });
      }

      // Newest file (#6) is corrupted/unreadable; #5 is expired and unpinned.
      const unreadablePath = convs.__test.pathFor(ids[5]);
      writeFileSync(unreadablePath, '{"truncated":');

      const expiredPath = convs.__test.pathFor(ids[4]);
      const expiredData = JSON.parse(readFileSync(expiredPath, 'utf-8'));
      expiredData.updatedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
      writeFileSync(expiredPath, JSON.stringify(expiredData));

      const summaries = await convs.listConversations({ limit: 3 });
      expect(summaries.map((s) => s.id)).toEqual([ids[3], ids[2], ids[1]]);
      // Expired head file is pruned; unreadable file is preserved untouched.
      expect(existsSync(expiredPath)).toBe(false);
      expect(readFileSync(unreadablePath, 'utf-8')).toBe('{"truncated":');
    });

    it('preserves exact newest-first lexical ordering under concurrent head reads', async () => {
      const ids = Array.from(
        { length: 24 },
        (_, i) => `ask_${String(i + 1).padStart(9, '0')}_${String(i + 1).padStart(8, '0')}`,
      );
      for (const id of ids) {
        await convs.createConversation({ requestedId: id, title: `title-${id}` });
      }

      // Delay newer files slightly more than older files so reads complete out of order.
      hooks.afterRead = async (path) => {
        const idx = ids.findIndex((id) => convs.__test.pathFor(id) === path);
        if (idx >= 0) {
          await new Promise((resolve) => setTimeout(resolve, idx % 5));
        }
      };

      const summaries = await convs.listConversations({ limit: 20 });
      const expected = [...ids].reverse().slice(0, 20);
      expect(summaries.map((s) => s.id)).toEqual(expected);
      expect(summaries[0]).toEqual({
        id: expected[0],
        title: `title-${expected[0]}`,
        mode: 'ask',
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        turnCount: 0,
        assistantTurnCount: 0,
        promoted: false,
      });
    });

    it('returns without awaiting tail stat calls', async () => {
      const ids = Array.from({ length: 6 }, (_, i) => `ask_00000000${i + 1}_0000000${i + 1}`);
      for (const id of ids) {
        await convs.createConversation({ requestedId: id, title: `conv ${id}` });
      }

      let releaseTailStats;
      const tailStatGate = new Promise((resolve) => {
        releaseTailStats = resolve;
      });
      const statPaths = [];

      hooks.onStat = async (path, runActual) => {
        statPaths.push(path);
        await tailStatGate;
        return runActual();
      };

      const summaries = await convs.listConversations({ limit: 2 });
      expect(summaries.map((s) => s.id)).toEqual([ids[5], ids[4]]);

      releaseTailStats();
      await convs.__test.flushTailPrune();
      expect(statPaths).toHaveLength(4);
    });

    it('runs background tail pruning single-flight with cooldown and preserves pinned tail files', async () => {
      const ids = Array.from({ length: 4 }, (_, i) => `ask_00000000${i + 1}_0000000${i + 1}`);
      for (const id of ids) {
        await convs.createConversation({ requestedId: id, title: `conv ${id}` });
      }
      // Pin #1 so it survives background tail pruning; leave #2 unpinned so it is pruned.
      await convs.setPromoted(ids[0], true);

      const staleMs = Date.now() - 31 * 24 * 60 * 60 * 1000;
      const staleDate = new Date(staleMs);
      for (const id of [ids[0], ids[1]]) {
        const path = convs.__test.pathFor(id);
        const data = JSON.parse(readFileSync(path, 'utf-8'));
        data.updatedAt = staleDate.toISOString();
        writeFileSync(path, JSON.stringify(data));
        utimesSync(path, staleDate, staleDate);
      }

      let releaseTailStats;
      const tailStatGate = new Promise((resolve) => {
        releaseTailStats = resolve;
      });
      const statPaths = [];
      hooks.onStat = async (path, runActual) => {
        statPaths.push(path);
        await tailStatGate;
        return runActual();
      };

      // Two overlapping list calls while the first background sweep is in-flight
      // must not stack a second tail scan.
      const first = await convs.listConversations({ limit: 2 });
      const second = await convs.listConversations({ limit: 2 });
      expect(first.map((s) => s.id)).toEqual([ids[3], ids[2]]);
      expect(second.map((s) => s.id)).toEqual([ids[3], ids[2]]);

      releaseTailStats();
      await convs.__test.flushTailPrune();

      // Single-flight: only the 2 tail files were stat'd once.
      expect(statPaths).toHaveLength(2);
      expect(existsSync(convs.__test.pathFor(ids[1]))).toBe(false);
      expect(existsSync(convs.__test.pathFor(ids[0]))).toBe(true);

      // Cooldown: an immediate follow-up list call does not trigger another tail sweep.
      statPaths.length = 0;
      hooks.onStat = async (path, runActual) => {
        statPaths.push(path);
        return runActual();
      };
      await convs.listConversations({ limit: 2 });
      await convs.__test.flushTailPrune();
      expect(statPaths).toHaveLength(0);
    });

    it('catches unexpected background tail prune errors without unhandled rejections', async () => {
      const ids = Array.from({ length: 3 }, (_, i) => `ask_00000000${i + 1}_0000000${i + 1}`);
      for (const id of ids) {
        await convs.createConversation({ requestedId: id, title: `conv ${id}` });
      }

      const staleDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      const tailPath = convs.__test.pathFor(ids[0]);
      const data = JSON.parse(readFileSync(tailPath, 'utf-8'));
      data.updatedAt = staleDate.toISOString();
      writeFileSync(tailPath, JSON.stringify(data));
      utimesSync(tailPath, staleDate, staleDate);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        hooks.afterRead = async (path) => {
          if (path === tailPath) throw new Error('disk exploded');
        };

        const summaries = await convs.listConversations({ limit: 2 });
        expect(summaries.map((s) => s.id)).toEqual([ids[2], ids[1]]);
        await convs.__test.flushTailPrune();
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Ask tail expiry prune failed'));
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('deleteConversation', () => {
    it('removes the file and reports true', async () => {
      const conv = await convs.createConversation({ title: 'to delete' });
      const removed = await convs.deleteConversation(conv.id);
      expect(removed).toBe(true);
      expect(await convs.getConversation(conv.id)).toBeNull();
    });

    it('returns false when nothing was deleted', async () => {
      const fakeId = convs.__test.generateId();
      expect(await convs.deleteConversation(fakeId)).toBe(false);
    });

    it('refuses path-traversal ids', async () => {
      expect(await convs.deleteConversation('../etc/passwd')).toBe(false);
    });
  });

  describe('eraseSources', () => {
    const source = (id, kind, extra = {}) => ({ id, kind, title: `Title ${id}`, snippet: `Snippet ${id}`, href: '/x', ...extra });

    it('blanks matching sources in place, including pinned conversations, and keeps everything else', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await convs.appendTurn(conv.id, { role: 'user', content: 'q' });
      await convs.appendTurn(conv.id, {
        role: 'assistant',
        content: 'Answer [1][2]',
        sources: [source('memory:m1', 'memory'), source('goal:g1', 'goal')],
      });
      await convs.setPromoted(conv.id, true);
      const before = await convs.getConversation(conv.id);

      expect(await convs.eraseSources((s) => s.id === 'memory:m1')).toBe(1);

      const after = await convs.getConversation(conv.id);
      const [erased, kept] = after.turns[1].sources;
      expect(erased).toEqual({ id: 'memory:m1', kind: 'memory', title: '', snippet: '', erased: true });
      expect(kept).toEqual(source('goal:g1', 'goal'));
      expect(after.turns[1].content).toBe('Answer [1][2]');
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(JSON.stringify(after)).not.toContain('Snippet memory:m1');
      // Idempotent: an erased source is not matched or counted again.
      expect(await convs.eraseSources(() => true)).toBe(1);
    });

    it('keeps an answer appended while an erase runs', async () => {
      const conv = await convs.createConversation({ mode: 'ask' });
      await convs.appendTurn(conv.id, { role: 'assistant', content: 'old', sources: [source('memory:m1', 'memory')] });
      await Promise.all([
        convs.eraseSources((s) => s.id === 'memory:m1'),
        convs.appendTurn(conv.id, { role: 'assistant', content: 'new', sources: [source('goal:g1', 'goal')] }),
      ]);
      const stored = await convs.getConversation(conv.id);
      expect(stored.turns.map((t) => t.content)).toEqual(['old', 'new']);
      expect(stored.turns[0].sources[0].erased).toBe(true);
      expect(stored.turns[1].sources[0].erased).toBeUndefined();
    });
  });
});
