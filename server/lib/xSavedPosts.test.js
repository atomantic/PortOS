import { describe, expect, it } from 'vitest';
import partialNote from './fixtures/xSavedPartialNote.json' with { type: 'json' };
import {
  X_SAVED_SIGNALS_VERSION, deriveXSavedSignals, isXSavedWatchDue, normalizeXSavedWatch, repoFromUrl, settleXSavedTaskEntry, suggestXSavedActions,
  xSavedPostFromFallback,
} from './xSavedPosts.js';

const actions = (json) => suggestXSavedActions(deriveXSavedSignals(json)).map((s) => s.action);

const youtubeCard = (playerUrl) => ({
  binding_values: { player_url: { string_value: playerUrl } },
});

describe('saved X post triage signals', () => {
  it('suggests downloading and studying a video post', () => {
    expect(actions({ text: 'new short', video: { variants: [] }, mediaDetails: [{ type: 'video' }] }))
      .toEqual(['download-video', 'study-video-style']);
  });

  it('suggests downloading and studying a YouTube player card without marking it as native video', () => {
    const signals = deriveXSavedSignals({
      text: 'the short film',
      card: youtubeCard('https://www.youtube-nocookie.com/embed/Ab1_cD2-eF3?autoplay=1&v=Zyxwvut9876'),
    });
    expect(signals).toMatchObject({
      hasVideo: false,
      imageCount: 0,
      links: [],
      externalVideo: { provider: 'youtube', url: 'https://www.youtube.com/watch?v=Ab1_cD2-eF3' },
    });
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'download-video', reason: 'The post has a YouTube video card.' },
      { action: 'study-video-style', reason: 'The YouTube video can be studied for its look and music.' },
    ]);
  });

  it.each([
    'javascript:alert(1)',
    'http://www.youtube.com/embed/Ab1_cD2-eF3',
    'https://www.youtube.com.example/embed/Ab1_cD2-eF3',
    'https://example.com@www.youtube.com/embed/Ab1_cD2-eF3',
    'https://www.youtube.com:444/embed/Ab1_cD2-eF3',
    'https://www.youtube.com/redirect?q=https://www.youtube.com/embed/Ab1_cD2-eF3',
    'https://www.youtube.com/watch?v=Ab1_cD2-eF3',
    'https://www.youtube.com/embed/videoseries?list=abc123',
    'https://www.youtube.com/embed/live_stream?channel=abc123',
    'https://www.youtube.com/embed/short',
    'https://www.youtube.com/embed/Ab1_cD2-eF3extra',
    'https://www.youtube.com/embed/Ab1_cD2-eF3/extra',
    'https://www.youtube.com/embed/Ab1_cD2%2DeF3',
    { url: 'https://www.youtube.com/embed/Ab1_cD2-eF3' },
  ])('ignores unsupported player URL %j', (playerUrl) => {
    const signals = deriveXSavedSignals({ card: youtubeCard(playerUrl) });
    expect(signals.externalVideo).toBeUndefined();
    expect(suggestXSavedActions(signals).map(({ action }) => action)).toEqual(['just-liked']);
  });

  it('keeps a YouTube player card on a quoted post contextual', () => {
    const signals = deriveXSavedSignals({
      id_str: '42',
      quoted_tweet: { id_str: '43', card: youtubeCard('https://www.youtube.com/embed/Ab1_cD2-eF3') },
    });
    expect(signals.externalVideo).toBeUndefined();
    expect(signals.quotedPost.externalVideo).toEqual({
      provider: 'youtube', url: 'https://www.youtube.com/watch?v=Ab1_cD2-eF3',
    });
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'just-liked', reason: 'The YouTube video card belongs to the quoted post.' },
    ]);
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

  it('suggests software research for an own release of a model described in prose without a link', () => {
    const json = { text: "We're releasing a new image model today, weights and details soon.", entities: { urls: [] } };
    expect(deriveXSavedSignals(json)).toMatchObject({ software: true, links: [], repos: [] });
    expect(actions(json)).toEqual(['research-software']);
  });

  it.each([
    'I tried generating images with Midjourney V9 today and the results surprised me.',
    'We rendered a lighthouse clip using Kling 3.0.',
    'I used Veo 3 to animate the storyboard.',
    'Midjourney V9 looks great.',
    'Made with Midjourney V9.',
    'I made this with Midjourney V9.',
    'I tried generating images with Example Studio V9.',
    'I generated concept art with Midjourney.',
    'They tried generating concept art with Midjourney V9.',
    'I tried generating concept art. Anyone working with Midjourney V9?',
  ])('leaves vendor-only mentions to triage judgment: %s', (text) => {
    expect(actions({ text, entities: { urls: [] } })).toEqual(['just-liked']);
  });

  it('attributes a quoted model release to the quoted post and keeps the own post out of it', () => {
    const json = {
      text: 'Need this',
      quoted_tweet: {
        id_str: '50001',
        user: { screen_name: 'ModelMaker' },
        text: 'The team is rolling out a new video model for short clips.',
        entities: { urls: [] },
      },
      entities: { urls: [] },
    };
    const signals = deriveXSavedSignals(json);
    expect(signals.software).toBe(false);
    expect(signals.quotedPost).toMatchObject({ statusId: '50001', software: true });
    expect(suggestXSavedActions(signals)).toEqual([
      { action: 'research-software', reason: 'The quoted post looks like it is about software or models.' },
    ]);
  });

  it('does not treat headline promotion, image captions or unrelated model mentions as a release', () => {
    expect(deriveXSavedSignals({ text: 'Fashion model walks the runway at the Paris show', entities: { urls: [] } }).software).toBe(false);
    expect(deriveXSavedSignals({ text: "A model's output: a red fox in fresh snow", entities: { urls: [] } }).software).toBe(false);
    expect(deriveXSavedSignals({ text: 'Had lunch with the model and the team, great day', entities: { urls: [] } }).software).toBe(false);
    expect(deriveXSavedSignals({ text: 'Sunset over the harbor tonight', entities: { urls: [] } }).software).toBe(false);
  });

  it('requires a kind of model after the release verb, within the same sentence', () => {
    const software = (text) => deriveXSavedSignals({ text, entities: { urls: [] } }).software;
    expect(software('Introducing Example 2, our fastest video generation model yet')).toBe(true);
    expect(software('Shipping an open-weights coding model this week')).toBe(true);
    expect(software('Shipping a model train set to my nephew for the holidays')).toBe(false);
    expect(software('Introducing my role model, the best teacher I ever had')).toBe(false);
    expect(software('Rolling out the red carpet for the newest model on the runway')).toBe(false);
    expect(software('Introducing our spring menu. The image model on the poster is a friend')).toBe(false);
    expect(software('BREAKING: the best new model is here and it is wild')).toBe(false);
  });

  it('keeps a long-form excerpt readable without suggesting just liked', () => {
    const signals = deriveXSavedSignals(partialNote);
    expect(signals).toMatchObject({ readable: true, partialText: true });
    expect(suggestXSavedActions(signals)).toEqual([]);

    const withEvidence = {
      ...partialNote,
      video: { variants: [] },
      photos: [{ url: 'https://example.com/photo.jpg' }],
      entities: { urls: [{ expanded_url: 'https://github.com/example-org/example-tool' }] },
    };
    expect(deriveXSavedSignals(withEvidence)).toMatchObject({
      partialText: true, hasVideo: true, imageCount: 1,
      repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
    });
    expect(actions(withEvidence)).toEqual(['download-video', 'study-video-style', 'add-to-mood-board', 'research-software']);
  });

  it('falls back to just liked, and reports an unreadable post instead of guessing', () => {
    expect(deriveXSavedSignals({ text: 'what a sunset' })).toMatchObject({ v: X_SAVED_SIGNALS_VERSION, partialText: false });
    expect(actions({ text: 'what a sunset', entities: { urls: [] } })).toEqual(['just-liked']);
    expect(deriveXSavedSignals(null)).toEqual({ v: X_SAVED_SIGNALS_VERSION, readable: false });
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

describe('saved X post fallback payloads', () => {
  const fxTweet = {
    id: '1201',
    text: 'Our open-source tool ships today',
    author: { screen_name: 'Example_Author' },
    created_at: 'Wed Oct 26 18:45:58 +0000 2022',
    raw_text: {
      text: 'Our open-source tool ships today https://t.co/abc',
      facets: [
        { type: 'url', original: 'https://t.co/abc', replacement: 'https://github.com/example-org/example-tool' },
        { type: 'media', original: 'https://t.co/def', replacement: 'https://x.com/example_author/status/1201/photo/1' },
      ],
    },
    media: {
      all: [{ type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg' }, { type: 'video', url: 'https://video.twimg.com/a.mp4' }],
      external: { type: 'video', url: 'https://www.youtube.com/embed/Ab1_cD2-eF3' },
    },
    replying_to: 'parent_author',
    replying_to_status: '1200',
    quote: { id: '1199', text: 'The quoted demo', author: { screen_name: 'quoted_author' }, media: { photos: [{ type: 'photo' }] } },
  };

  it('maps a FxTwitter post into readable signals with media, links, reply and quote context', () => {
    const post = xSavedPostFromFallback({ code: 200, tweet: fxTweet }, 'fxtwitter');
    expect(post).toMatchObject({
      id_str: '1201', text: fxTweet.text, user: { screen_name: 'Example_Author' }, created_at: fxTweet.created_at,
    });
    expect(deriveXSavedSignals(post)).toMatchObject({
      readable: true,
      partialText: false,
      hasVideo: true,
      imageCount: 1,
      externalVideo: { provider: 'youtube', url: 'https://www.youtube.com/watch?v=Ab1_cD2-eF3' },
      links: [{ url: 'https://github.com/example-org/example-tool', host: 'github.com' }],
      repos: [{ forge: 'github', slug: 'example-org/example-tool' }],
      software: true,
      quotesPost: true,
      replyParent: { statusId: '1200', authorHandle: 'parent_author' },
      quotedPost: { statusId: '1199', authorHandle: 'quoted_author', text: 'The quoted demo', imageCount: 1, hasVideo: false },
    });
  });

  it('maps a VxTwitter post, reading its links from the text', () => {
    const post = xSavedPostFromFallback({
      tweetID: '1301',
      text: 'Try https://github.com/example-org/other-tool. Also https://t.co/xyz',
      user_screen_name: 'vx_author',
      date: 'Tue Mar 21 20:50:14 +0000 2006',
      media_extended: [{ type: 'image' }, { type: 'image' }, { type: 'gif' }],
      replyingTo: null,
      replyingToID: null,
      qrt: { tweetID: '1300', text: 'Quoted', user_screen_name: 'quoted_vx', media_extended: [{ type: 'video' }] },
    }, 'vxtwitter');
    expect(post).toMatchObject({ id_str: '1301', user: { screen_name: 'vx_author' } });
    const signals = deriveXSavedSignals(post);
    expect(signals).toMatchObject({
      readable: true,
      hasVideo: true,
      imageCount: 2,
      links: [{ url: 'https://github.com/example-org/other-tool', host: 'github.com' }],
      quotedPost: { statusId: '1300', authorHandle: 'quoted_vx', hasVideo: true },
    });
    expect(signals.replyParent).toBeUndefined();
  });

  it('rejects payloads without a valid status id and never nests quotes deeper than one level', () => {
    expect(xSavedPostFromFallback({ tweet: { ...fxTweet, id: 'not-a-number' } }, 'fxtwitter')).toBeNull();
    expect(xSavedPostFromFallback({ tweet: null }, 'fxtwitter')).toBeNull();
    expect(xSavedPostFromFallback({ tweetID: 1301 }, 'vxtwitter')).toBeNull();
    expect(xSavedPostFromFallback({ tweet: fxTweet }, 'syndication')).toBeNull();
    const nested = xSavedPostFromFallback({ tweet: { ...fxTweet, quote: { ...fxTweet.quote, quote: fxTweet } } }, 'fxtwitter');
    expect(nested.quoted_tweet.quoted_tweet).toBeUndefined();
  });
});

describe('saved X post watch settings', () => {
  it('fills defaults and drops unsupported values', () => {
    expect(normalizeXSavedWatch(undefined)).toEqual({ enabled: false, sources: ['like', 'bookmark'], intervalMinutes: 30, triage: 'mind', allowMindRenders: false, allowMindHostedRenders: false, ignoreReplyLikes: true, ignoreOwnReplyLikes: true });
    expect(normalizeXSavedWatch({ enabled: true, sources: ['bookmark', 'other'], intervalMinutes: 7, triage: 'mind' }))
      .toEqual({ enabled: true, sources: ['bookmark'], intervalMinutes: 30, triage: 'mind', allowMindRenders: false, allowMindHostedRenders: false, ignoreReplyLikes: true, ignoreOwnReplyLikes: true });
  });

  it('preserves the explicit reply-like opt-out', () => {
    expect(normalizeXSavedWatch({ ignoreOwnReplyLikes: false })).toMatchObject({ ignoreReplyLikes: false, ignoreOwnReplyLikes: false });
    expect(normalizeXSavedWatch({ ignoreReplyLikes: false })).toMatchObject({ ignoreReplyLikes: false, ignoreOwnReplyLikes: true });
  });

  it('normalizes the hosted render opt-in independently of the reply filter', () => {
    expect(normalizeXSavedWatch({ allowMindHostedRenders: true, ignoreReplyLikes: false })).toMatchObject({
      allowMindHostedRenders: true, allowMindRenders: false, ignoreReplyLikes: false,
    });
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
  const settle = (entry, task, renderExists = false) => settleXSavedTaskEntry(entry, task, { renderExists, now });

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

describe('manual creator reference metrics', () => {
  it('normalizes reach without assuming relevance or substituting absent values', async () => {
    const { creatorReferenceMetrics } = await import('./xSavedPosts.js');
    expect(creatorReferenceMetrics({ views: 500, followers: 100, publishedAt: '2026-01-01T00:00:00Z', observedAt: '2026-01-02T00:00:00Z' }))
      .toEqual({ ratio: 5, ageHours: 24, ageBand: '24-72h' });
    expect(creatorReferenceMetrics({ views: 0, followers: 10 })).toEqual({ ratio: 0, ageHours: null, ageBand: 'unknown' });
    expect(creatorReferenceMetrics({ views: null, followers: 10 }).ratio).toBeNull();
    expect(creatorReferenceMetrics({ views: 500, followers: 0 }).ratio).toBeNull();
    expect(creatorReferenceMetrics({ views: 500, followers: null }).ratio).toBeNull();
    for (const [observedAt, ageBand] of [['2026-01-01T23:59:59Z', 'under-24h'], ['2026-01-04T00:00:00Z', '3-7d'], ['2026-01-08T00:00:00Z', '7d-plus'], [null, 'unknown'], ['2025-12-31T23:59:00Z', 'unknown']]) {
      expect(creatorReferenceMetrics({ publishedAt: '2026-01-01T00:00:00Z', observedAt }).ageBand).toBe(ageBand);
    }
  });
});
