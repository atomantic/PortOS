// @vitest-environment node

import { describe, it, expect } from 'vitest';
import {
  RECENT_KEY, PINNED_KEY, RECENT_CAP,
  recordVisit, togglePin, isPinned, resolveRecentNavEntries, migrateLegacyNavPath,
  longestParentMatch, pruneRecordTitles,
} from './navWorkingSet.js';

describe('navWorkingSet — constants', () => {
  it('exposes stable localStorage keys and a cap of 5', () => {
    expect(RECENT_KEY).toBe('portos-nav-recent');
    expect(PINNED_KEY).toBe('portos-nav-pinned');
    expect(RECENT_CAP).toBe(5);
  });
});

describe('recordVisit', () => {
  it('prepends a new path most-recent-first', () => {
    expect(recordVisit('/b', ['/a'])).toEqual(['/b', '/a']);
  });

  it('dedups — moves an existing path to the front without duplicating', () => {
    expect(recordVisit('/a', ['/b', '/a', '/c'])).toEqual(['/a', '/b', '/c']);
  });

  it('replaces earlier app tabs with the latest destination without consuming extra slots', () => {
    expect(recordVisit('/apps/portos-default/quality', [
      '/apps/portos-default', '/apps/other-app/overview', '/apps/portos-default/overview',
      '/apps/issues', '/brain/inbox',
    ])).toEqual(['/apps/portos-default/quality', '/apps/other-app/overview', '/apps/issues', '/brain/inbox']);
  });

  it('keeps one row per creative record, at the last step, shot or tab visited', () => {
    const visits = [
      '/music-video/mv-1', '/music-video/mv-1/story', '/music-video/mv-1/board/panel/p-2',
      '/music-video/mv-1/produce/scene/s-3', '/music-video/mv-1/editor',
      '/mood-boards/b-1', '/film/w-1/shot/1', '/film/w-1/shot/2', '/film/w-2/script',
    ];
    expect(visits.reduce((list, path) => recordVisit(path, list), [])).toEqual([
      '/film/w-2/script', '/film/w-1/shot/2', '/mood-boards/b-1', '/music-video/mv-1/editor',
    ]);
  });

  it('does not merge library pages with the records under them', () => {
    expect(recordVisit('/music-video', ['/music-video/mv-1', '/mood-boards', '/mood-boards/b-1']))
      .toEqual(['/music-video', '/music-video/mv-1', '/mood-boards', '/mood-boards/b-1']);
  });

  it('caps the list at RECENT_CAP entries', () => {
    const result = recordVisit('/new', ['/1', '/2', '/3', '/4', '/5']);
    expect(result).toEqual(['/new', '/1', '/2', '/3', '/4']);
    expect(result).toHaveLength(RECENT_CAP);
    expect(result).not.toContain('/5'); // oldest entry dropped past the cap
  });

  it('ignores falsy / non-string paths (returns the list unchanged)', () => {
    expect(recordVisit('', ['/a'])).toEqual(['/a']);
    expect(recordVisit(null, ['/a'])).toEqual(['/a']);
    expect(recordVisit(undefined, ['/a'])).toEqual(['/a']);
    expect(recordVisit(42, ['/a'])).toEqual(['/a']);
    expect(recordVisit('javascript:alert(1)', ['/a'])).toEqual(['/a']);
    expect(recordVisit('//example.com', ['/a'])).toEqual(['/a']);
  });

  it('tolerates a non-array current list', () => {
    expect(recordVisit('/a', null)).toEqual(['/a']);
    expect(recordVisit('/a', undefined)).toEqual(['/a']);
  });
});

describe('resolveRecentNavEntries', () => {
  const commands = [
    { id: 'nav.dashboard', path: '/', label: 'Dashboard' },
    { id: 'nav.apps', path: '/apps', label: 'Apps' },
    { id: 'nav.pipeline', path: '/pipeline', label: 'Pipeline' },
    { id: 'nav.pipeline.series', path: '/pipeline/series', label: 'Series' },
  ];

  it('resolves exact paths and preserves deep-link destinations via the longest base route', () => {
    expect(resolveRecentNavEntries(['/apps/example', '/pipeline/series/series-1', '/'], commands))
      .toEqual([
        { ...commands[1], path: '/apps/example' },
        { ...commands[3], path: '/pipeline/series/series-1' },
        commands[0],
      ]);
  });

  it('resolves only the most recent tab per app and skips the current app', () => {
    const paths = ['/apps/portos-default/quality', '/apps/portos-default/overview', '/apps/other-app'];
    expect(resolveRecentNavEntries(paths, commands).map(entry => entry.path))
      .toEqual(['/apps/portos-default/quality', '/apps/other-app']);
    expect(resolveRecentNavEntries(paths, commands, { currentPath: '/apps/portos-default' }).map(entry => entry.path))
      .toEqual(['/apps/other-app']);
  });

  it('resolves a stored path whose page has moved to where it lives now', () => {
    const moved = [...commands, { id: 'nav.openworld', path: '/openworld', label: 'OpenWorld', previousPaths: ['/city', '/city/*'] }];
    expect(resolveRecentNavEntries(['/city/settings'], moved))
      .toEqual([{ ...moved[4], path: '/openworld/settings' }]);
  });

  it('skips the current, stale, duplicate, and unsafe paths while honoring the limit', () => {
    expect(resolveRecentNavEntries(
      ['/apps', '/missing', '/apps/example', '/apps/example', '//example.com'],
      commands,
      { currentPath: '/apps', limit: 1 },
    )).toEqual([{ ...commands[1], path: '/apps/example' }]);
  });
});

describe('migrateLegacyNavPath', () => {
  // Shaped like the real manifest: `previousPaths` is declared on the entry that
  // moved (server/lib/navManifest.js) and ships whole in the palette payload.
  const commands = [
    { id: 'nav.eidoverse', path: '/eidoverse', label: 'Eidoverse', previousPaths: ['/openworld', '/openworld/*', '/city', '/city/*'], preservePreviousPathSuffix: false },
    { id: 'nav.sprites', path: '/sprites', label: 'Sprites', previousPaths: ['/media/sprites', '/media/sprites/:id'] },
    { id: 'nav.universes', path: '/universes', label: 'Universes', previousPaths: ['/media/universe-builder', '/media/universe-builder/:universeId', '/universe-builder', '/universe-builder/:universeId'] },
    { id: 'nav.cityscape', path: '/cityscape', label: 'Cityscape' },
    { id: 'nav.ai.presets', path: '/ai/presets', label: 'Presets', previousPaths: ['/ai'] },
    { id: 'nav.ai.harnesses', path: '/ai/harnesses', label: 'Harnesses' },
    { id: 'nav.catalog.settings', path: '/catalog?settings=1', label: 'Catalog Types', previousPaths: ['/settings/catalog'] },
  ];

  it('maps a moved page onto its current path', () => {
    expect(migrateLegacyNavPath('/city', commands)).toBe('/eidoverse');
    expect(migrateLegacyNavPath('/media/sprites', commands)).toBe('/sprites');
  });

  it('carries the trailing path across, and a declared `/*` covers a retired subtree', () => {
    // Record-detail moves retain the selection. Retired OpenWorld subroutes do
    // not exist in Eidoverse, so its manifest explicitly collapses the suffix.
    expect(migrateLegacyNavPath('/media/sprites/s-1', commands)).toBe('/sprites/s-1');
    expect(migrateLegacyNavPath('/city/apps/portos', commands)).toBe('/eidoverse');
    expect(migrateLegacyNavPath('/openworld/region/example', commands)).toBe('/eidoverse');
  });

  it('is segment-anchored, so a sibling route that merely shares a prefix is untouched', () => {
    expect(migrateLegacyNavPath('/cityscape', commands)).toBe('/cityscape');
  });

  // Matches the way the router's generated redirect does: `/ai` was one page, so a
  // stored pin on the live `/ai/harnesses` must not become `/ai/presets/harnesses`.
  it('never rewrites a live child of a paramless previous path', () => {
    expect(migrateLegacyNavPath('/ai', commands)).toBe('/ai/presets');
    expect(migrateLegacyNavPath('/ai/harnesses', commands)).toBe('/ai/harnesses');
  });

  it('merges a stored query with the destination query', () => {
    expect(migrateLegacyNavPath('/settings/catalog?tab=types', commands)).toBe('/catalog?settings=1&tab=types');
  });

  it('prefers the longest matching previous path', () => {
    expect(migrateLegacyNavPath('/media/universe-builder/u-1', commands)).toBe('/universes/u-1');
    expect(migrateLegacyNavPath('/universe-builder/u-1', commands)).toBe('/universes/u-1');
  });

  it('returns a current path, an unknown path, and a non-path unchanged', () => {
    expect(migrateLegacyNavPath('/eidoverse', commands)).toBe('/eidoverse');
    expect(migrateLegacyNavPath('/whatever', commands)).toBe('/whatever');
    expect(migrateLegacyNavPath('//example.com', commands)).toBe('//example.com');
    expect(migrateLegacyNavPath(null, commands)).toBe(null);
  });

  it('tolerates an absent or malformed manifest', () => {
    expect(migrateLegacyNavPath('/city', undefined)).toBe('/city');
    expect(migrateLegacyNavPath('/city', [null, { path: '/x', previousPaths: 'nope' }])).toBe('/city');
  });
});

describe('togglePin / isPinned', () => {
  it('adds a path when absent', () => {
    expect(togglePin('/a', [])).toEqual(['/a']);
  });

  it('removes a path when present', () => {
    expect(togglePin('/a', ['/a', '/b'])).toEqual(['/b']);
  });

  it('ignores falsy paths', () => {
    expect(togglePin('', ['/a'])).toEqual(['/a']);
    expect(togglePin(null, ['/a'])).toEqual(['/a']);
  });

  it('tolerates a non-array current list', () => {
    expect(togglePin('/a', null)).toEqual(['/a']);
  });

  it('isPinned reports membership', () => {
    expect(isPinned('/a', ['/a', '/b'])).toBe(true);
    expect(isPinned('/c', ['/a', '/b'])).toBe(false);
    expect(isPinned('/a', null)).toBe(false);
  });
});

describe('longestParentMatch', () => {
  const entries = [{ path: '/' }, { path: '/mood-boards' }, { path: '/mood-boards/archive' }, { path: '/mood' }];

  it('prefers the exact route, then the longest containing route', () => {
    expect(longestParentMatch('/mood-boards', entries).path).toBe('/mood-boards');
    expect(longestParentMatch('/mood-boards/abc', entries).path).toBe('/mood-boards');
    expect(longestParentMatch('/mood-boards/archive/x', entries).path).toBe('/mood-boards/archive');
  });

  it('never matches on a shared string prefix, on the root route or on nothing', () => {
    expect(longestParentMatch('/mood-boardsX', entries)).toBeNull();
    expect(longestParentMatch('/elsewhere/x', entries)).toBeNull();
    expect(longestParentMatch('/x', undefined)).toBeNull();
  });

  it('is the rule resolveRecentNavEntries applies, so sidebar and palette agree', () => {
    const [resolved] = resolveRecentNavEntries(['/mood-boards/abc'], entries);
    expect(resolved.path).toBe('/mood-boards/abc');
    expect(resolved.id).toBeUndefined();
    expect(longestParentMatch('/mood-boards/abc', entries)).toMatchObject({ path: '/mood-boards' });
  });
});

describe('pruneRecordTitles', () => {
  it('drops titles for paths outside the kept set and returns the same object when none dropped', () => {
    const titles = { '/a/1': 'One', '/b/2': 'Two' };
    expect(pruneRecordTitles(titles, ['/a/1'])).toEqual({ '/a/1': 'One' });
    expect(pruneRecordTitles(titles, ['/a/1', '/b/2'])).toBe(titles);
  });
});
