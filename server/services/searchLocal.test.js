import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const mocks = vi.hoisted(() => ({
  listWorkSummaries: vi.fn(),
  loadWorkSearchLogline: vi.fn(),
  readScriptText: vi.fn(),
  searchFilmProjects: vi.fn(),
}));

vi.mock('./writersRoom/store.js', () => ({
  writersRoomStore: () => ({ listWorkSummaries: mocks.listWorkSummaries }),
}));
vi.mock('./writersRoom/analysisSnapshots.js', () => ({
  loadWorkSearchLogline: mocks.loadWorkSearchLogline,
}));
vi.mock('./writersRoom/search/scriptText.js', () => ({
  readScriptText: mocks.readScriptText,
}));
vi.mock('./codeAnimation/projects.js', () => ({
  searchFilmProjects: mocks.searchFilmProjects,
}));

import { localSearchAdapters } from './searchLocal.js';

// Static adapters declared in search.js (ADAPTERS), alongside the local ones.
const STATIC_ADAPTER_ICONS = ['Brain', 'Cpu', 'Package', 'History', 'HeartPulse', 'Video'];

// The names ⌘K can render, read from the client map so the two cannot drift apart silently.
async function clientIconNames() {
  const source = await readFile(fileURLToPath(new URL('../../client/src/lib/searchSourceIcons.js', import.meta.url)), 'utf8');
  const body = source.match(/export const SEARCH_SOURCE_ICONS = \{([^}]*)\}/)?.[1] ?? '';
  return body.split(',').map((name) => name.trim()).filter(Boolean);
}

const getAdapter = (id) => localSearchAdapters((text) => text).find((adapter) => adapter.id === id);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listWorkSummaries.mockResolvedValue([]);
  mocks.loadWorkSearchLogline.mockResolvedValue(null);
  mocks.readScriptText.mockResolvedValue('');
  mocks.searchFilmProjects.mockResolvedValue([]);
});

describe('⌘K search source icons', () => {
  it('resolves every search adapter icon in the client icon map', async () => {
    const known = new Set(await clientIconNames());
    expect(known.size).toBeGreaterThan(10);
    const icons = [...STATIC_ADAPTER_ICONS, ...localSearchAdapters((text) => text).map((adapter) => adapter.icon)];
    expect(icons.filter((icon) => !known.has(icon))).toEqual([]);
  });

  it('keeps Story Builder on the Wand2 icon the client maps', async () => {
    const storyBuilder = getAdapter('storyBuilder');
    expect(storyBuilder.icon).toBe('Wand2');
    expect(await clientIconNames()).toContain('Wand2');
  });
});

describe('codeAnimationFilms search adapter', () => {
  it('delegates directly to searchFilmProjects with the lowercased query and limit 5', async () => {
    mocks.searchFilmProjects.mockResolvedValue([
      { id: 'film #1', title: '100% Pure_Motion' },
      { id: 'film-2', title: '100% Pure_Motion 2' },
    ]);

    const { results } = await getAdapter('codeAnimationFilms').search('100% PURE_');
    expect(mocks.searchFilmProjects).toHaveBeenCalledTimes(1);
    expect(mocks.searchFilmProjects).toHaveBeenCalledWith('100% pure_', 5);
    expect(results).toEqual([
      {
        id: 'film #1',
        title: '100% Pure_Motion',
        snippet: '100% Pure_Motion',
        url: '/code-animation/production/films/film%20%231/shots',
        type: 'code-animation-film',
      },
      {
        id: 'film-2',
        title: '100% Pure_Motion 2',
        snippet: '100% Pure_Motion 2',
        url: '/code-animation/production/films/film-2/shots',
        type: 'code-animation-film',
      },
    ]);
  });
});

describe('writersRoom lazy search adapter', () => {
  it('stops after 5 recent title matches without overshooting and skips script reads when logline matches', async () => {
    const works = Array.from({ length: 20 }, (_, i) => ({
      id: `work-${String(i).padStart(2, '0')}`,
      title: `Horizon Script ${i}`,
      kind: 'screenplay',
      activeDraftVersionId: `d-${i}`,
      // Higher index = older, except tie-break check on works 00/01
      updatedAt: i < 2 ? '2026-05-01T00:00:00.000Z' : `2026-04-${String(25 - i).padStart(2, '0')}T00:00:00.000Z`,
    })).reverse();
    mocks.listWorkSummaries.mockResolvedValue(works);
    mocks.loadWorkSearchLogline.mockImplementation(async (id) => `Horizon logline for ${id}`);

    const { results } = await getAdapter('writersRoom').search('horizon');
    expect(results.map((r) => r.id)).toEqual(['work-00', 'work-01', 'work-02', 'work-03', 'work-04']);
    expect(results[0]).toEqual({
      id: 'work-00',
      title: 'Horizon Script 0',
      snippet: 'Horizon logline for work-00',
      url: '/film/work-00',
      type: 'work',
    });
    expect(mocks.loadWorkSearchLogline).toHaveBeenCalledTimes(5);
    expect(mocks.readScriptText).not.toHaveBeenCalled();
  });

  it('preserves matching screenplay line snippet priority when a screenplay matches on title', async () => {
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w1', title: 'Horizon', kind: 'screenplay', activeDraftVersionId: 'd1', updatedAt: '2026-05-01T00:00:00.000Z' },
      { id: 'w2', title: 'Horizon Two', kind: 'screenplay', activeDraftVersionId: 'd2', updatedAt: '2026-04-30T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline.mockResolvedValue('A quiet sci-fi drama');
    mocks.readScriptText
      .mockResolvedValueOnce('INT. BRIDGE - NIGHT\nMARA\nThe horizon glows violet.')
      .mockResolvedValueOnce('INT. ROOM - DAY\nNo matching dialogue here.');

    const { results } = await getAdapter('writersRoom').search('horizon');
    expect(results).toEqual([
      {
        id: 'w1',
        title: 'Horizon',
        snippet: 'The horizon glows violet.',
        url: '/film/w1',
        type: 'work',
      },
      {
        id: 'w2',
        title: 'Horizon Two',
        snippet: 'A quiet sci-fi drama',
        url: '/film/w2',
        type: 'work',
      },
    ]);
    expect(mocks.readScriptText).toHaveBeenCalledTimes(2);
  });

  it('preserves matching logline priority over formatted kind while skipping readScriptText', async () => {
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w1', title: 'Quiet Night', kind: 'short-story', updatedAt: '2026-05-02T00:00:00.000Z' },
      { id: 'w2', title: 'Another Tale', kind: 'short-story', updatedAt: '2026-05-01T00:00:00.000Z' },
      { id: 'w3', title: 'Draft Film', kind: 'screenplay', activeDraftVersionId: 'd3', updatedAt: '2026-04-30T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline
      .mockResolvedValueOnce('A short story about a vanishing train')
      .mockResolvedValueOnce('Unrelated premise')
      .mockResolvedValueOnce('Unrelated screenplay premise');

    const { results } = await getAdapter('writersRoom').search('short story');
    expect(results).toEqual([
      {
        id: 'w1',
        title: 'Quiet Night',
        snippet: 'A short story about a vanishing train',
        url: '/writers-room/works/w1',
        type: 'work',
      },
      {
        id: 'w2',
        title: 'Another Tale',
        snippet: 'short story',
        url: '/writers-room/works/w2',
        type: 'work',
      },
    ]);
    expect(mocks.loadWorkSearchLogline).toHaveBeenCalledTimes(3);
    expect(mocks.readScriptText).toHaveBeenCalledTimes(1);
    expect(mocks.readScriptText).toHaveBeenCalledWith(expect.objectContaining({ id: 'w3' }));

    vi.clearAllMocks();
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w4', title: 'Untitled', kind: 'screenplay', activeDraftVersionId: 'd4', updatedAt: '2026-05-01T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline.mockResolvedValue('Unrelated premise');
    const kindFilm = await getAdapter('writersRoom').search('screenplay');
    expect(kindFilm.results[0].snippet).toBe('screenplay');
    expect(mocks.readScriptText).not.toHaveBeenCalled();
  });

  it('skips readScriptText when a screenplay matches on its logline', async () => {
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w1', title: 'Untitled', kind: 'screenplay', activeDraftVersionId: 'd1', updatedAt: '2026-05-01T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline.mockResolvedValue('A heist aboard an orbital elevator');

    const { results } = await getAdapter('writersRoom').search('orbital');
    expect(results).toEqual([
      {
        id: 'w1',
        title: 'Untitled',
        snippet: 'A heist aboard an orbital elevator',
        url: '/film/w1',
        type: 'work',
      },
    ]);
    expect(mocks.loadWorkSearchLogline).toHaveBeenCalledTimes(1);
    expect(mocks.readScriptText).not.toHaveBeenCalled();
  });

  it('lazily reads screenplay dialogue and returns the focused matchingLine snippet and /film/:id url', async () => {
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w-essay', title: 'Essay', kind: 'essay', updatedAt: '2026-05-02T00:00:00.000Z' },
      { id: 'w-film', title: 'Harbor', kind: 'screenplay', activeDraftVersionId: 'd1', updatedAt: '2026-05-01T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline.mockResolvedValue('Unrelated logline');
    mocks.readScriptText.mockResolvedValue('INT. DOCK - NIGHT\nMARA\nThe lighthouse blinks three times.\nFADE OUT.');

    const { results } = await getAdapter('writersRoom').search('lighthouse');
    expect(results).toEqual([
      {
        id: 'w-film',
        title: 'Harbor',
        snippet: 'The lighthouse blinks three times.',
        url: '/film/w-film',
        type: 'work',
      },
    ]);
    expect(mocks.readScriptText).toHaveBeenCalledTimes(1);
    expect(mocks.readScriptText).toHaveBeenCalledWith(expect.objectContaining({ id: 'w-film' }));
  });

  it('evaluates non-matching works in bounded parallel batches rather than serially', async () => {
    const works = Array.from({ length: 8 }, (_, i) => ({
      id: `miss-${i}`,
      title: `Work ${i}`,
      kind: 'essay',
      updatedAt: `2026-05-${String(20 - i).padStart(2, '0')}T00:00:00.000Z`,
    }));
    mocks.listWorkSummaries.mockResolvedValue(works);

    let inFlight = 0;
    let maxInFlight = 0;
    mocks.loadWorkSearchLogline.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return 'Nothing here';
    });

    const { results } = await getAdapter('writersRoom').search('zzzznomatch');
    expect(results).toEqual([]);
    expect(maxInFlight).toBe(4);
    expect(mocks.loadWorkSearchLogline).toHaveBeenCalledTimes(8);
  });

  it('preserves snippet fallback priority and error swallowing for unreadable files', async () => {
    mocks.listWorkSummaries.mockResolvedValue([
      { id: 'w1', title: 'Signal Alpha', kind: 'short-story', updatedAt: '2026-05-03T00:00:00.000Z' },
      { id: 'w2', title: 'Signal Beta', kind: '', updatedAt: '2026-05-02T00:00:00.000Z' },
      { id: 'w3', title: 'Other', kind: 'screenplay', activeDraftVersionId: 'd3', updatedAt: '2026-05-01T00:00:00.000Z' },
    ]);
    mocks.loadWorkSearchLogline.mockRejectedValue(new Error('EACCES'));
    mocks.readScriptText.mockRejectedValue(new Error('ENOENT'));

    const { results } = await getAdapter('writersRoom').search('signal');
    expect(results).toEqual([
      {
        id: 'w1',
        title: 'Signal Alpha',
        snippet: 'short story',
        url: '/writers-room/works/w1',
        type: 'work',
      },
      {
        id: 'w2',
        title: 'Signal Beta',
        snippet: 'Signal Beta',
        url: '/writers-room/works/w2',
        type: 'work',
      },
    ]);
  });
});
