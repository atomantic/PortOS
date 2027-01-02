import { beforeEach, describe, it, expect, vi } from 'vitest';

const readDraftFile = vi.hoisted(() => vi.fn());
vi.mock('../workManifest.js', () => ({ readDraftFile }));

const { writersRoomEvents } = await import('../../writersRoomEvents.js');
const { readScriptText, matchingScriptLine, _resetScriptTextCache, SCRIPT_TEXT_MAX_CHARS, SCRIPT_CACHE_MAX_WORKS } = await import('./scriptText.js');

const work = (id, extra = {}) => ({ id, activeDraftVersionId: `${id}-d1`, updatedAt: '2026-01-01T00:00:00.000Z', ...extra });

describe('readScriptText', () => {
  beforeEach(() => {
    _resetScriptTextCache();
    readDraftFile.mockReset();
    readDraftFile.mockImplementation(async (id) => `script of ${id}`);
  });

  it('reads an unchanged draft once and re-reads when the draft or updatedAt changes', async () => {
    expect(await readScriptText(work('a'))).toBe('script of a');
    await readScriptText(work('a'));
    expect(readDraftFile).toHaveBeenCalledTimes(1);
    await readScriptText(work('a', { updatedAt: '2026-02-01T00:00:00.000Z' }));
    await readScriptText(work('a', { activeDraftVersionId: 'a-d2' }));
    expect(readDraftFile).toHaveBeenCalledTimes(3);
  });

  it('returns empty without reading when a work has no active draft', async () => {
    expect(await readScriptText({ id: 'a', activeDraftVersionId: null })).toBe('');
    expect(readDraftFile).not.toHaveBeenCalled();
  });

  it('caps the text per work', async () => {
    readDraftFile.mockResolvedValue('x'.repeat(SCRIPT_TEXT_MAX_CHARS + 50));
    expect((await readScriptText(work('big'))).length).toBe(SCRIPT_TEXT_MAX_CHARS);
  });

  it('evicts the least recently used work beyond the cache size', async () => {
    for (let i = 0; i < SCRIPT_CACHE_MAX_WORKS; i += 1) await readScriptText(work(`w${i}`));
    await readScriptText(work('w0'));
    await readScriptText(work('extra'));
    readDraftFile.mockClear();
    await readScriptText(work('w0'));
    expect(readDraftFile).not.toHaveBeenCalled();
    await readScriptText(work('w1'));
    expect(readDraftFile).toHaveBeenCalledTimes(1);
  });
});

describe('readScriptText after a draft body write', () => {
  const arrive = (workId, part = 'body') => writersRoomEvents.emit('work-changed', { workId, draftId: `${workId}-d1`, part });
  beforeEach(() => {
    _resetScriptTextCache();
    readDraftFile.mockReset();
  });

  it.each(['body', 'all'])('drops only that work when its text changed (%s)', async (part) => {
    readDraftFile.mockResolvedValue('old');
    await readScriptText(work('a'));
    await readScriptText(work('b'));
    readDraftFile.mockResolvedValue('new');
    arrive('b', 'finishing');
    arrive('a', part);
    expect(await readScriptText(work('a'))).toBe('new');
    expect(await readScriptText(work('b'))).toBe('old');
  });

  it('does not cache a read the write overtook', async () => {
    let finish;
    readDraftFile.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const inFlight = readScriptText(work('a'));
    arrive('a');
    finish('old');
    await inFlight;
    readDraftFile.mockResolvedValue('new');
    expect(await readScriptText(work('a'))).toBe('new');
  });
});

describe('matchingScriptLine', () => {
  it('returns the first matching line trimmed and bounded, or null', () => {
    expect(matchingScriptLine('INT. QUAY\n  The LIGHTHOUSE beam  \nlighthouse again', 'lighthouse')).toBe('The LIGHTHOUSE beam');
    expect(matchingScriptLine(`${'a'.repeat(300)} needle`, 'a')).toHaveLength(200);
    expect(matchingScriptLine('nothing here', 'needle')).toBeNull();
  });
});
