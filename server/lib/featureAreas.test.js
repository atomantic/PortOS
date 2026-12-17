import { describe, it, expect } from 'vitest';
import {
  FEATURE_AREAS,
  areaForNavPath,
  areasForFile,
  expandCodeGlob,
  getFeatureArea,
  isOptionalFeatureArea,
} from './featureAreas.js';

describe('areaForNavPath', () => {
  it('prefers the longest nav path prefix over the section default', () => {
    expect(areaForNavPath('/shell/iterm')?.id).toBe('iterm');
    expect(areaForNavPath('/shell')?.id).toBe('shell');
    expect(areaForNavPath('/models/decision-classifiers/jev/try')?.id).toBe('decision-classifiers');
    expect(areaForNavPath('/models/decision-classifiers/laya-mlx')?.id).toBe('decision-classifiers');
    expect(areaForNavPath('/models/decision-classifiers')?.id).toBe('decision-classifiers');
    expect(areaForNavPath('/models/llms')?.id).toBe('models-ai');
  });

  it('falls back to the nav command feature, then its section', () => {
    expect(areaForNavPath('/devtools/jira/reports')?.id).toBe('jira');
    expect(areaForNavPath('/meatspace/blood')?.id).toBe('health');
    expect(areaForNavPath('/devtools/github')?.id).toBe('apps-devtools');
    expect(areaForNavPath('/calendar/week')?.id).toBe('calendar');
  });

  it('ignores the query string, hash and a trailing slash', () => {
    expect(areaForNavPath('/catalog?settings=1')?.id).toBe('catalog');
    expect(areaForNavPath('/music-video/board/')?.id).toBe('music-video');
    expect(areaForNavPath('/film/work/script/01')?.id).toBe('film');
    expect(areaForNavPath('/post/morse#top')?.id).toBe('post');
  });

  it.each([
    ['/', 'dashboard'], ['/dashboard', 'dashboard'],
    ['/sync', 'sync'], ['/peers', 'sync'], ['/instances', 'sync'],
    ['/system/resources', 'system'], ['/system-resources/queues', 'system'],
    ['/import', 'system'], ['/importer', 'story-studio'],
    ['/cos/tasks', 'cos'], ['/cos/mind?panel=tools', 'persistent-mind'],
    ['/models/llms-runtimes', 'local-llm-runtimes'], ['/models/llms/runtimes', 'local-llm-runtimes'],
    ['/local-llm/playground', 'local-llm-runtimes'], ['/devtools/quota-burn', 'models-ai'],
  ])('maps %s to %s', (path, owner) => {
    expect(areaForNavPath(path)?.id).toBe(owner);
  });

  it('returns null for empty and unknown paths', () => {
    expect(areaForNavPath('')).toBeNull();
    expect(areaForNavPath('/no-such-page')).toBeNull();
  });
});

describe('areasForFile', () => {
  it.each([
    ['server/lib/eidoverse/eidoverseFoundations.js', 'eidoverse'],
    ['server/lib/fableLoom/fableLoomPlayback.js', 'story-studio'],
    ['server/lib/threejs/threejsModel.js', 'media-gen'],
  ])('keeps %s discoverable in its feature area', (path, areaId) => {
    expect(areasForFile(path).map((entry) => entry.id)).toContain(areaId);
  });

  it('returns the owning area for a representative file of each layer', () => {
    expect(areasForFile('server/routes/jira.js').map((entry) => entry.id)).toEqual(['jira']);
    expect(areasForFile('server/services/meatspace/meatspacePostMorse.js').map((entry) => entry.id)).toEqual(['post']);
    expect(areasForFile('server/services/meatspace/meatspaceNicotine.js').map((entry) => entry.id)).toEqual(['health']);
    expect(areasForFile('client/src/components/musicVideo/stages/AssetsStage.jsx').map((entry) => entry.id)).toEqual(['music-video']);
    expect(areasForFile('client/src/pages/MusicVideo.jsx').map((entry) => entry.id)).toEqual(['music-video']);
    expect(areasForFile('client/src/lib/filmLook.js').map((entry) => entry.id)).toEqual(['music-video']);
    expect(areasForFile('client/src/lib/filmScript.js').map((entry) => entry.id)).toEqual(['film']);
    expect(areasForFile('server/lib/musicDuration.js').map((entry) => entry.id)).toEqual(['music']);
  });

  it('owns files nested under a named directory', () => {
    expect(areasForFile('client/src/components/tribe/CareQueue.jsx').map((entry) => entry.id)).toEqual(['tribe']);
    expect(areasForFile('server/routes/pipeline/series.js').map((entry) => entry.id)).toEqual(['story-studio']);
    expect(areasForFile('client/src/components/cos/tabs/schedule/ScheduleTab.jsx').map((entry) => entry.id)).toEqual(['cos']);
    expect(areasForFile('client/src/components/meatspace/tabs/calendar/CalendarDay.jsx').map((entry) => entry.id)).toEqual(['health']);
  });

  it('treats a file in no area as shared code', () => {
    expect(areasForFile('package.json')).toEqual([]);
    expect(areasForFile('server/lib/objects.js')).toEqual([]);
  });

  it('accepts Windows separators', () => {
    expect(areasForFile('server\\routes\\jira.js').map((entry) => entry.id)).toEqual(['jira']);
  });
});

describe('area accessors', () => {
  it('looks areas up by id and marks only feature-backed areas optional', () => {
    expect(getFeatureArea('jira')).toBe(FEATURE_AREAS.find((entry) => entry.id === 'jira'));
    expect(getFeatureArea('missing')).toBeNull();
    expect(isOptionalFeatureArea(getFeatureArea('jira'))).toBe(true);
    expect(isOptionalFeatureArea(getFeatureArea('brain'))).toBe(false);
  });

  it('exposes frozen descriptors', () => {
    expect(Object.isFrozen(FEATURE_AREAS)).toBe(true);
    expect(Object.isFrozen(FEATURE_AREAS[0])).toBe(true);
    expect(Object.isFrozen(FEATURE_AREAS[0].codeGlobs)).toBe(true);
  });
});

describe('expandCodeGlob', () => {
  it('expands braces into plain patterns, each with its literal directory prefix', () => {
    expect(expandCodeGlob('server/{routes,services}/x.*')).toEqual([
      { glob: 'server/routes/x.*', prefix: 'server/routes/' },
      { glob: 'server/services/x.*', prefix: 'server/services/' },
    ]);
    expect(expandCodeGlob('a/{b.js,c/**}').map(({ glob }) => glob)).toEqual(['a/b.js', 'a/c/**']);
    expect(expandCodeGlob('a/{b,{c,d}}/e').map(({ glob }) => glob)).toEqual(['a/b/e', 'a/c/e', 'a/d/e']);
  });

  it('stops the literal prefix at the first wildcard, extglob or character class', () => {
    expect(expandCodeGlob('server/lib/music!(Video*)')[0].prefix).toBe('server/lib/');
    expect(expandCodeGlob('server/lib/post[ab]*')[0].prefix).toBe('server/lib/');
    expect(expandCodeGlob('server/services/rigging/**')[0].prefix).toBe('server/services/rigging/');
    expect(expandCodeGlob('package.json')[0].prefix).toBe('');
  });

  it('rejects unbalanced braces instead of silently dropping a pattern', () => {
    expect(() => expandCodeGlob('server/{routes,services/x.*')).toThrow(/Unbalanced braces/);
  });
});
