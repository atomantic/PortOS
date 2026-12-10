import { describe, expect, it } from 'vitest';
import {
  deriveXSavedSignals, isXSavedWatchDue, normalizeXSavedWatch, repoFromUrl, settleXSavedStudyEntry, suggestXSavedActions,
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

  it('derives immediate reply-parent context with video without changing the saved reply video eligibility', () => {
    const longText = `Demo clip\0 ${'a'.repeat(450)}`;
    const json = {
      id_str: '20001',
      text: 'This is wild!',
      in_reply_to_status_id_str: '10001',
      in_reply_to_screen_name: 'ParentCreator',
      parent: {
        id_str: '10001',
        user: { screen_name: 'ParentCreator' },
        text: longText,
        video: { variants: [] },
        mediaDetails: [{ type: 'video' }],
      },
      entities: { urls: [] },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals.hasVideo).toBe(false);
    expect(signals.imageCount).toBe(0);
    expect(signals.replyParent).toMatchObject({
      statusId: '10001',
      url: 'https://x.com/i/status/10001',
      authorHandle: 'parentcreator',
      hasVideo: true,
      imageCount: 0,
    });
    expect(signals.replyParent.text.length).toBeLessThanOrEqual(400);
    expect(signals.replyParent.text.endsWith('…')).toBe(true);
    expect(signals.replyParent.text).not.toContain('\0');
    expect(actions(json)).toEqual(['just-liked']);
  });

  it('retains a link-only parent summary when only the parent id is available or embedded parent mismatches', () => {
    const idOnly = deriveXSavedSignals({
      id_str: '20002',
      text: 'Agreed',
      in_reply_to_status_id_str: '10002',
      in_reply_to_screen_name: 'ExampleParent',
    });
    expect(idOnly.replyParent).toEqual({
      statusId: '10002',
      url: 'https://x.com/i/status/10002',
      authorHandle: 'exampleparent',
    });

    const mismatched = deriveXSavedSignals({
      id_str: '20003',
      text: 'Agreed',
      in_reply_to_status_id_str: '10003',
      parent: { id_str: '99999', text: 'Unrelated post', video: { variants: [] } },
    });
    expect(mismatched.replyParent).toEqual({
      statusId: '10003',
      url: 'https://x.com/i/status/10003',
    });
  });

  it('ignores invalid parent metadata and omits parent context on standalone posts', () => {
    expect(deriveXSavedSignals({ id_str: '20004', text: 'standalone' }).replyParent).toBeUndefined();
    expect(deriveXSavedSignals({
      id_str: '20005',
      text: 'bad id',
      in_reply_to_status_id_str: 'https://evil.example/status/1',
      parent: { id_str: '10005', text: 'should not attach' },
    }).replyParent).toBeUndefined();
    expect(deriveXSavedSignals({
      id_str: '20006',
      text: 'non-string id',
      in_reply_to_status_id_str: 10006,
    }).replyParent).toBeUndefined();
    expect(deriveXSavedSignals({
      id_str: '20007',
      text: 'self-reply',
      in_reply_to_status_id_str: '20007',
    }).replyParent).toBeUndefined();
    expect(deriveXSavedSignals({
      id_str: '20008',
      text: 'bad embedded id',
      parent: { id_str: '../admin', text: 'invalid' },
    }).replyParent).toBeUndefined();
    expect(deriveXSavedSignals({
      id_str: '20009',
      text: 'bad handle, valid id',
      in_reply_to_status_id_str: '10009',
      in_reply_to_screen_name: 'not a valid handle!',
    }).replyParent).toEqual({
      statusId: '10009',
      url: 'https://x.com/i/status/10009',
    });
  });

  it('derives quotedPost context for a brief reaction quoting a software demo without making the saved post downloadable', () => {
    const longText = `Just released an open-source CLI tool\0 ${'b'.repeat(450)}`;
    const json = {
      id_str: '30001',
      text: 'Need this immediately!',
      quoted_tweet: {
        id_str: '40001',
        user: { screen_name: 'ToolBuilder' },
        text: longText,
        video: { variants: [] },
        mediaDetails: [{ type: 'video' }],
        entities: { urls: [] },
      },
      entities: { urls: [] },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals.hasVideo).toBe(false);
    expect(signals.imageCount).toBe(0);
    expect(signals.software).toBe(false);
    expect(signals.repos).toEqual([]);
    expect(signals.quotesPost).toBe(true);
    expect(signals.quotedPost).toMatchObject({
      statusId: '40001',
      url: 'https://x.com/i/status/40001',
      authorHandle: 'toolbuilder',
      hasVideo: true,
      imageCount: 0,
      links: [],
      repos: [],
      software: true,
    });
    expect(signals.quotedPost.text.length).toBeLessThanOrEqual(400);
    expect(signals.quotedPost.text.endsWith('…')).toBe(true);
    expect(signals.quotedPost.text).not.toContain('\0');
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'research-software', reason: 'The quoted post looks like it is about software or models.' },
    ]);
  });

  it('extracts outbound repository links and media from an embedded quote while keeping saved-post signals separate', () => {
    const json = {
      id_str: '30002',
      text: 'Bookmarking for later',
      quoted_tweet: {
        id_str: '40002',
        user: { screen_name: 'RepoAuthor' },
        text: 'Try it out',
        photos: [{ url: 'https://pbs.twimg.com/media/quoted.jpg' }],
        entities: {
          urls: [
            { expanded_url: 'https://github.com/example-org/example-tool' },
            { expanded_url: 'https://x.com/i/status/999' },
          ],
        },
      },
      entities: { urls: [] },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals.imageCount).toBe(0);
    expect(signals.repos).toEqual([]);
    expect(signals.software).toBe(false);
    expect(signals.quotedPost).toEqual({
      statusId: '40002',
      url: 'https://x.com/i/status/40002',
      authorHandle: 'repoauthor',
      text: 'Try it out',
      hasVideo: false,
      imageCount: 1,
      links: [{ url: 'https://github.com/example-org/example-tool', host: 'github.com' }],
      repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
      software: true,
    });
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'research-software', reason: 'The quoted post links example-org/example-tool.' },
    ]);
  });

  it('attributes both saved-post and quoted-post repositories when both carry software signals', () => {
    const json = {
      id_str: '30003',
      text: 'Pairs well with our plugin',
      entities: { urls: [{ expanded_url: 'https://github.com/example-org/host-app' }] },
      quoted_tweet: {
        id_str: '40003',
        text: 'Companion library',
        entities: { urls: [{ expanded_url: 'https://gitlab.com/example-group/companion-lib.git' }] },
      },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals.repos).toEqual([{ forge: 'github', slug: 'example-org/host-app' }]);
    expect(signals.quotedPost.repos).toEqual([{ forge: 'gitlab', slug: 'example-group/companion-lib' }]);
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'research-software', reason: 'The post links example-org/host-app; the quoted post links example-group/companion-lib.' },
    ]);
  });

  it('ignores invalid or absent quote metadata and handles older records containing only quotesPost', () => {
    const standalone = deriveXSavedSignals({ id_str: '30004', text: 'standalone' });
    expect(standalone.quotesPost).toBe(false);
    expect(standalone.quotedPost).toBeUndefined();

    const invalidId = deriveXSavedSignals({
      id_str: '30005',
      text: 'reacting',
      quoted_tweet: { id_str: 'https://evil.example/status/1', text: 'open-source tool' },
    });
    expect(invalidId.quotesPost).toBe(true);
    expect(invalidId.quotedPost).toBeUndefined();
    expect(suggestXSavedActions(invalidId)).toEqual([
      { action: 'just-liked', reason: 'No media or software link was found.' },
    ]);

    expect(deriveXSavedSignals({
      id_str: '30006',
      text: 'self-quote',
      quoted_tweet: { id_str: '30006', text: 'open-source tool' },
    }).quotedPost).toBeUndefined();

    expect(deriveXSavedSignals({
      id_str: '30007',
      text: 'bad handle, valid id',
      quoted_tweet: { id_str: '40007', user: { screen_name: 'not valid!' }, text: 'hello' },
    }).quotedPost).toEqual({
      statusId: '40007',
      url: 'https://x.com/i/status/40007',
      text: 'hello',
      hasVideo: false,
      imageCount: 0,
      links: [],
      repos: [],
      software: false,
    });

    // Older persisted record with only the boolean flag and no quotedPost summary.
    expect(suggestXSavedActions({
      readable: true,
      hasVideo: false,
      imageCount: 0,
      links: [],
      repos: [],
      software: false,
      quotesPost: true,
    })).toEqual([
      { action: 'just-liked', reason: 'No media or software link was found.' },
    ]);
  });
});

describe('saved X post watch settings', () => {
  it('fills defaults and drops unsupported values', () => {
    expect(normalizeXSavedWatch(undefined)).toEqual({ enabled: false, sources: ['like', 'bookmark'], intervalMinutes: 30, triage: 'mind' });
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

describe('saved X style study settlement', () => {
  const now = '2026-01-01T01:00:00.000Z';
  const pending = { action: 'study-video-style', status: 'pending', ref: { taskId: 'task-1', studyId: 'study-1' } };
  const reported = { ...pending, study: { prompt: 'Grainy handheld night footage, fast cuts on the beat', videoHistoryId: 'render-1' } };
  const settle = (entry, task, renderExists = false) => settleXSavedStudyEntry(entry, task, { renderExists, now });

  it('stays pending while the task runs, and finishes only with a reported, existing render', () => {
    expect(settle(pending, { status: 'in_progress' })).toBe(pending);
    expect(settle(reported, { status: 'completed' }, true)).toEqual({ ...reported, status: 'done', settledAt: now });
    expect(settle(reported, { status: 'completed' }, false)).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer in Video Gen history') });
    expect(settle(pending, { status: 'completed' }, true)).toMatchObject({ status: 'failed', error: expect.stringContaining('without reporting') });
  });

  it('exposes a blocked reason, recovers when the task is retried, and fails a vanished task', () => {
    const blocked = settle(pending, { status: 'blocked', metadata: { blockedReason: 'No default video model is configured' } });
    expect(blocked).toMatchObject({ status: 'blocked', error: 'No default video model is configured' });
    expect(blocked.settledAt).toBeUndefined();
    expect(settle(pending, { status: 'blocked', metadata: {} })).toMatchObject({ error: 'The study task is blocked.' });
    const retried = settle(blocked, { status: 'pending' });
    expect(retried).toMatchObject({ status: 'pending' });
    expect(retried).not.toHaveProperty('error');
    expect(settle(pending, null)).toMatchObject({ status: 'failed', error: 'The study task no longer exists.', settledAt: now });
  });

  it('never rewrites a settled or legacy entry, or one whose task status it does not know', () => {
    const done = { ...reported, status: 'done', settledAt: now };
    expect(settle(done, null)).toBe(done);
    const legacy = { action: 'study-video-style', status: 'done', ref: { taskId: 'task-0' } };
    expect(settle(legacy, { status: 'blocked' })).toBe(legacy);
    expect(settle(pending, { status: 'mystery' })).toBe(pending);
  });
});
