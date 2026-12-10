import { describe, expect, it } from 'vitest';
import {
  deriveXSavedSignals, isXSavedWatchDue, normalizeXSavedWatch, repoFromUrl, suggestXSavedActions,
} from './xSavedPosts.js';

const actions = (json) => suggestXSavedActions(deriveXSavedSignals(json)).map((s) => s.action);

describe('saved X post triage signals', () => {
  it('suggests downloading and studying a video post', () => {
    expect(actions({ text: 'new short', video: { variants: [] }, mediaDetails: [{ type: 'video' }] }))
      .toEqual(['download-video', 'study-video-style']);
  });

  it('suggests a mood board for photos and software research for a linked repository', () => {
    const json = {
      text: 'look at this',
      photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }, { url: 'https://pbs.twimg.com/media/b.jpg' }],
      entities: { urls: [{ expanded_url: 'https://github.com/example-org/example-tool' }, { expanded_url: 'https://x.com/i/status/1' }] },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals).toMatchObject({ imageCount: 2, repos: [{ forge: 'github', slug: 'example-org/example-tool' }], software: true });
    expect(signals.links.map((l) => l.host)).toEqual(['github.com']);
    expect(actions(json)).toEqual(['add-to-mood-board', 'research-software']);
  });

  it('falls back to just liked, and reports an unreadable post instead of guessing', () => {
    expect(actions({ text: 'what a sunset', entities: { urls: [] } })).toEqual(['just-liked']);
    expect(deriveXSavedSignals(null)).toEqual({ readable: false });
    expect(suggestXSavedActions({ readable: false })).toEqual([]);
  });

  it('reads only real repository links', () => {
    expect(repoFromUrl('https://github.com/features/actions')).toBeNull();
    expect(repoFromUrl('https://github.com/example')).toBeNull();
    expect(repoFromUrl('https://user:pw@github.com/a/b')).toBeNull();
    expect(repoFromUrl('https://gitlab.com/group/project.git')).toEqual({ forge: 'gitlab', slug: 'group/project' });
  });
});

describe('saved X post watch settings', () => {
  it('fills defaults and drops unsupported values', () => {
    expect(normalizeXSavedWatch(undefined)).toEqual({ enabled: false, sources: ['like', 'bookmark'], intervalMinutes: 30, triage: 'agent' });
    expect(normalizeXSavedWatch({ enabled: true, sources: ['bookmark', 'other'], intervalMinutes: 7, triage: 'mind' }))
      .toEqual({ enabled: true, sources: ['bookmark'], intervalMinutes: 30, triage: 'mind' });
  });

  it('is due only when enabled and the interval has passed', () => {
    const watch = normalizeXSavedWatch({ enabled: true, intervalMinutes: 15 });
    const now = Date.parse('2026-01-01T01:00:00Z');
    expect(isXSavedWatchDue(watch, null, now)).toBe(true);
    expect(isXSavedWatchDue(watch, '2026-01-01T00:50:00Z', now)).toBe(false);
    expect(isXSavedWatchDue(watch, '2026-01-01T00:40:00Z', now)).toBe(true);
    expect(isXSavedWatchDue({ ...watch, enabled: false }, null, now)).toBe(false);
  });
});
