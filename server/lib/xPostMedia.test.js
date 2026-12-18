import { describe, it, expect } from 'vitest';
import {
  parseXPostUrl,
  buildSyndicationUrl,
  buildFxTwitterUrl,
  buildVxTwitterUrl,
  buildXPostLookupUrls,
  parseXPostResponse,
  syndicationToken,
  extractXPostMedia,
} from './xPostMedia.js';

describe('parseXPostUrl', () => {
  it('extracts the status id and canonicalizes to /i/status/<id>', () => {
    expect(parseXPostUrl('https://x.com/someuser/status/1234567890123456789')).toEqual({
      statusId: '1234567890123456789',
      canonicalUrl: 'https://x.com/i/status/1234567890123456789',
    });
  });

  it('accepts twitter.com and www subdomains', () => {
    expect(parseXPostUrl('https://www.twitter.com/someuser/status/42').statusId).toBe('42');
    expect(parseXPostUrl('https://twitter.com/someuser/status/42').statusId).toBe('42');
  });

  it('accepts /i/web/status/<id> share URLs', () => {
    expect(parseXPostUrl('https://x.com/i/web/status/1234567890')).toEqual({
      statusId: '1234567890',
      canonicalUrl: 'https://x.com/i/status/1234567890',
    });
  });

  it('ignores trailing path segments and query strings', () => {
    expect(parseXPostUrl('https://x.com/someuser/status/42/photo/1?s=20').statusId).toBe('42');
  });

  it('rejects a non-string/empty input', () => {
    expect(() => parseXPostUrl('')).toThrow(/required/i);
    expect(() => parseXPostUrl(null)).toThrow(/required/i);
  });

  it('rejects an unparseable URL', () => {
    expect(() => parseXPostUrl('not a url')).toThrow(/valid url/i);
  });

  it('rejects a non-http(s) scheme', () => {
    expect(() => parseXPostUrl('ftp://x.com/user/status/1')).toThrow(/http/i);
  });

  it('rejects a lookalike host', () => {
    expect(() => parseXPostUrl('https://x.com.evil.com/user/status/1')).toThrow(/doesn.t look like/i);
    expect(() => parseXPostUrl('https://evil-x.com/user/status/1')).toThrow(/doesn.t look like/i);
    expect(() => parseXPostUrl('https://example.com/user/status/1')).toThrow(/doesn.t look like/i);
  });

  it('rejects an X URL that is not a status post', () => {
    expect(() => parseXPostUrl('https://x.com/someuser')).toThrow(/full post url/i);
    expect(() => parseXPostUrl('https://x.com/i/lists/1')).toThrow(/full post url/i);
  });

  it('rejects status ids with non-path suffixes', () => {
    expect(() => parseXPostUrl('https://x.com/someuser/status/42junk')).toThrow(/full post url/i);
    expect(() => parseXPostUrl('https://x.com/someuser/status/42.1')).toThrow(/full post url/i);
  });

  it('every ServerError carries the same error code', () => {
    for (const bad of ['', 'ftp://x.com/user/status/1', 'https://example.com/user/status/1', 'https://x.com/user']) {
      try {
        parseXPostUrl(bad);
        throw new Error('expected parseXPostUrl to throw');
      } catch (err) {
        expect(err.status).toBe(400);
        expect(err.code).toBe('INVALID_X_POST_URL');
      }
    }
  });
});

describe('syndicationToken / buildSyndicationUrl', () => {
  it('produces a deterministic non-empty token for a given status id', () => {
    const token = syndicationToken('1234567890123456789');
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(0);
    expect(syndicationToken('1234567890123456789')).toBe(token);
  });

  it('builds a syndication URL carrying the id and a token', () => {
    const url = buildSyndicationUrl('42');
    expect(url).toContain('cdn.syndication.twimg.com/tweet-result');
    expect(url).toContain('id=42');
    expect(url).toMatch(/token=[a-z0-9]+/);
  });

  it('orders lookup URLs with syndication first and FxTwitter/VxTwitter fallbacks', () => {
    expect(buildFxTwitterUrl('42')).toBe('https://api.fxtwitter.com/i/status/42');
    expect(buildVxTwitterUrl('42')).toBe('https://api.vxtwitter.com/i/status/42');
    expect(buildXPostLookupUrls('42').map((entry) => entry.source)).toEqual([
      'syndication',
      'fxtwitter',
      'vxtwitter',
    ]);
  });
});

describe('parseXPostResponse', () => {
  it('accepts valid syndication JSON and rejects error/tombstone payloads', () => {
    expect(parseXPostResponse(JSON.stringify({ id_str: '42', photos: [] }), 'syndication')).toMatchObject({ ok: true });
    expect(parseXPostResponse(JSON.stringify({ error: 'Forbidden.' }), 'syndication')).toEqual({ ok: false });
    expect(parseXPostResponse(JSON.stringify({ errors: [{ message: 'nope' }] }), 'syndication')).toEqual({ ok: false });
    expect(parseXPostResponse(JSON.stringify({ __typename: 'TweetTombstone' }), 'syndication')).toEqual({ ok: false });
    expect(parseXPostResponse('not json', 'syndication')).toEqual({ ok: false, unparseable: true });
    expect(parseXPostResponse(null, 'syndication')).toEqual({ ok: false });
  });

  it('validates FxTwitter envelopes and rejects 404/null-tweet responses', () => {
    expect(parseXPostResponse(JSON.stringify({ code: 200, tweet: { id: '42' } }), 'fxtwitter')).toMatchObject({ ok: true });
    expect(parseXPostResponse(JSON.stringify({ code: 404, message: 'NOT_FOUND', tweet: null }), 'fxtwitter')).toEqual({ ok: false });
    expect(parseXPostResponse(JSON.stringify({ code: 200 }), 'fxtwitter')).toEqual({ ok: false });
  });

  it('validates VxTwitter envelopes and rejects HTML error pages', () => {
    expect(parseXPostResponse(JSON.stringify({ tweetID: '42', media_extended: [] }), 'vxtwitter')).toMatchObject({ ok: true });
    expect(parseXPostResponse('<!DOCTYPE html><html></html>', 'vxtwitter')).toEqual({ ok: false, unparseable: true });
    expect(parseXPostResponse(JSON.stringify({ error: 'not found' }), 'vxtwitter')).toEqual({ ok: false });
  });
});

describe('extractXPostMedia', () => {
  it('returns empty media for malformed input', () => {
    expect(extractXPostMedia(null)).toEqual({ images: [], video: null });
    expect(extractXPostMedia('not json')).toEqual({ images: [], video: null });
    expect(extractXPostMedia({})).toEqual({ images: [], video: null });
  });

  it('extracts photo URLs', () => {
    const { images, video } = extractXPostMedia({
      photos: [{ url: 'https://pbs.twimg.com/media/a.jpg' }, { url: 'https://pbs.twimg.com/media/b.jpg' }],
    });
    expect(images).toEqual(['https://pbs.twimg.com/media/a.jpg', 'https://pbs.twimg.com/media/b.jpg']);
    expect(video).toBeNull();
  });

  it('drops malformed photo entries', () => {
    const { images } = extractXPostMedia({ photos: [{ url: 'ok.jpg' }, {}, { url: 42 }, null] });
    expect(images).toEqual(['ok.jpg']);
  });

  it('picks the highest-bitrate mp4 variant and the poster', () => {
    const { images, video } = extractXPostMedia({
      video: {
        poster: 'https://pbs.twimg.com/poster.jpg',
        variants: [
          { type: 'application/x-mpegURL', src: 'https://video.twimg.com/x.m3u8' },
          { type: 'video/mp4', src: 'https://video.twimg.com/low.mp4', bitrate: 256000 },
          { type: 'video/mp4', src: 'https://video.twimg.com/high.mp4', bitrate: 2176000 },
        ],
      },
    });
    expect(images).toEqual([]);
    expect(video).toEqual({ url: 'https://video.twimg.com/high.mp4', poster: 'https://pbs.twimg.com/poster.jpg' });
  });

  it('picks the sharpest mp4 when the syndication variants carry no bitrate', () => {
    // video.variants lists the smallest mp4 first with no bitrate; mediaDetails has the bitrates.
    const json = {
      video: {
        poster: 'https://pbs.twimg.com/poster.jpg',
        variants: [
          { type: 'application/x-mpegURL', src: 'https://video.twimg.com/pl/x.m3u8' },
          { type: 'video/mp4', src: 'https://video.twimg.com/vid/avc1/320x568/a.mp4' },
          { type: 'video/mp4', src: 'https://video.twimg.com/vid/avc1/720x1280/c.mp4' },
          { type: 'video/mp4', src: 'https://video.twimg.com/vid/avc1/480x852/b.mp4' },
        ],
      },
    };
    expect(extractXPostMedia(json).video.url).toBe('https://video.twimg.com/vid/avc1/720x1280/c.mp4');
    json.mediaDetails = [{ video_info: { variants: [
      { content_type: 'video/mp4', url: 'https://video.twimg.com/vid/avc1/720x1280/c.mp4', bitrate: 2176000 },
      { content_type: 'video/mp4', url: 'https://video.twimg.com/vid/avc1/1080x1920/d.mp4', bitrate: 10368000 },
    ] } }];
    expect(extractXPostMedia(json).video).toEqual({ url: 'https://video.twimg.com/vid/avc1/1080x1920/d.mp4', poster: 'https://pbs.twimg.com/poster.jpg' });
    // A second video's encodings never stand in for the first's.
    json.mediaDetails.push({ video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/other/2160x3840/e.mp4', bitrate: 20000000 }] } });
    expect(extractXPostMedia(json).video.url).toBe('https://video.twimg.com/vid/avc1/1080x1920/d.mp4');
  });

  it('returns a null video when only a non-mp4 variant is present', () => {
    const { video } = extractXPostMedia({
      video: { variants: [{ type: 'application/x-mpegURL', src: 'https://video.twimg.com/x.m3u8' }] },
    });
    expect(video).toBeNull();
  });

  it('extracts photos and highest-bitrate video from FxTwitter payloads', () => {
    const photoRes = extractXPostMedia({
      code: 200,
      tweet: {
        media: {
          photos: [
            { type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg?name=orig' },
            { type: 'photo', url: 'https://pbs.twimg.com/media/b.jpg?name=orig' },
          ],
        },
      },
    });
    expect(photoRes).toEqual({
      images: ['https://pbs.twimg.com/media/a.jpg?name=orig', 'https://pbs.twimg.com/media/b.jpg?name=orig'],
      video: null,
    });

    const videoRes = extractXPostMedia({
      code: 200,
      tweet: {
        media: {
          videos: [{
            type: 'video',
            url: 'https://video.twimg.com/amplify_video/1/vid/avc1/480x270/low.mp4',
            thumbnail_url: 'https://pbs.twimg.com/amplify_video_thumb/1/img/poster.jpg',
            format: 'video/mp4',
            variants: [
              { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/pl/x.m3u8', bitrate: 0 },
              { content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/1/vid/avc1/480x270/low.mp4', bitrate: 288000 },
              { content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/high.mp4', bitrate: 10368000 },
            ],
          }],
        },
      },
    });
    expect(videoRes).toEqual({
      images: [],
      video: {
        url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/high.mp4',
        poster: 'https://pbs.twimg.com/amplify_video_thumb/1/img/poster.jpg',
      },
    });
  });

  it('extracts GIFs and media.all fallbacks from FxTwitter while rejecting non-twimg URLs', () => {
    const gifRes = extractXPostMedia({
      code: 200,
      tweet: {
        media: {
          all: [{
            type: 'gif',
            url: 'https://video.twimg.com/tweet_video/abc.mp4',
            thumbnail_url: 'https://pbs.twimg.com/tweet_video_thumb/abc.jpg',
          }],
        },
      },
    });
    expect(gifRes).toEqual({
      images: [],
      video: {
        url: 'https://video.twimg.com/tweet_video/abc.mp4',
        poster: 'https://pbs.twimg.com/tweet_video_thumb/abc.jpg',
      },
    });

    const untrusted = extractXPostMedia({
      code: 200,
      tweet: {
        media: {
          photos: [
            { type: 'photo', url: 'http://pbs.twimg.com/insecure.jpg' },
            { type: 'photo', url: 'https://twimg.com.evil.com/spoof.jpg' },
            { type: 'photo', url: 'https://192.168.1.1/lan.jpg' },
          ],
          videos: [{
            type: 'video',
            url: 'https://evil.example/v.mp4',
            thumbnail_url: 'https://evil.example/p.jpg',
            format: 'video/mp4',
          }],
        },
      },
    });
    expect(untrusted).toEqual({ images: [], video: null });
  });

  it('extracts photos and videos from VxTwitter payloads while rejecting non-twimg URLs', () => {
    expect(extractXPostMedia({
      tweetID: '42',
      media_extended: [
        { type: 'image', url: 'https://pbs.twimg.com/media/a.jpg' },
        { type: 'image', url: 'https://evil.example/a.jpg' },
        { type: 'video', url: 'https://video.twimg.com/v.mp4', thumbnail_url: 'https://pbs.twimg.com/p.jpg' },
      ],
    })).toEqual({
      images: ['https://pbs.twimg.com/media/a.jpg'],
      video: { url: 'https://video.twimg.com/v.mp4', poster: 'https://pbs.twimg.com/p.jpg' },
    });
  });
});
