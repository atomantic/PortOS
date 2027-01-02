/**
 * What each platform posts (#9282): built from the publishing kit and the
 * director's per-platform options, or a 422 naming the missing piece.
 */
import { describe, expect, it } from 'vitest';
import { buildPublishPayload, publishPreviewParts } from './payloads.js';
import { captureMusicVideoEvidence } from '../../../lib/musicVideo/musicVideoDependencies.js';

const kit = (over = {}) => ({
  master: { filename: 'master.mp4' },
  exports: [{ kind: 'x-1080p', filename: 'x.mp4' }, { kind: 'teaser', filename: 'teaser.mp4' }],
  thumbnail: 'thumb-1.jpg',
  captionsFilename: 'captions.srt',
  chapters: [{ startSec: 0, label: 'Intro' }, { startSec: 30, label: 'Chorus' }, { startSec: 75, label: 'Outro' }],
  links: { youtube: 'https://youtu.be/abc', song: 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc' },
  copy: {
    youtube: { title: 'Song — Music Video', description: 'The story.\n\nMore.', tags: ['ai music', ' '] },
    shorts: { title: 'Song #Shorts', description: 'Hook' },
    x: { hook: 'Watch this', story: 'How it was made' },
    linkedin: { post: 'I made a music video.' },
    tiktok: { caption: 'tt caption' },
    instagram: { caption: 'made with @portos and @suno' },
    reddit: { title: '[Electropop] Song', body: 'Body' },
    stackerNews: { title: 'Song', body: 'SN body' },
  },
  ...over,
});
const evidence = () => captureMusicVideoEvidence({ scenes: [] }, { startSec: 0, endSec: 20 });
const project = (over = {}, excerpts = [{ status: 'complete', aspect: '9:16', filename: 'cut-a.mp4', startSec: 10, endSec: 30, dependencies: evidence() }]) => ({ scenes: [], publishKit: kit(over), excerpts });
const releaseOf = (kind) => ({ ...project(), source: { kind, timelineId: 't1' } });

describe('buildPublishPayload (#9282)', () => {
  it.each(['youtube', 'shorts'])('previews the same disclosure that %s will send to Studio', (target) => {
    const video = project();
    for (const [choice, text] of [['studio', 'Leave unchanged in YouTube Studio'], ['yes', 'Yes'], ['no', 'No']]) {
      const payload = buildPublishPayload(target, video, { youtubeAiDisclosure: choice });
      expect(payload.youtubeAiDisclosure).toBe(choice === 'studio' ? undefined : choice);
      expect(publishPreviewParts(target, video, payload)).toContainEqual({ label: 'AI disclosure', text });
    }
  });

  it('uploads the master, thumbnail and captions without adding chapters by default', () => {
    const p = buildPublishPayload('youtube', project());
    expect(p.video).toEqual({ dir: 'videos', name: 'master.mp4' });
    expect(p.description).not.toContain('0:00 Intro');
    expect(p.tags).toEqual(['ai music']);
    expect(p.thumbnail).toEqual({ dir: 'videoThumbnails', name: 'thumb-1.jpg' });
    expect(p.captions).toEqual({ dir: 'videos', name: 'captions.srt' });
  });

  it('refuses YouTube, X and Reddit video drafts when the kit master is from an earlier render (#10146)', () => {
    const staleProject = () => ({ ...project({ master: { filename: 'master.mp4', renderHistoryId: 'old' } }), renderHistoryId: 'new' });
    for (const platform of ['youtube', 'x', 'reddit']) {
      expect(() => buildPublishPayload(platform, staleProject())).toThrow(expect.objectContaining({ status: 409, code: 'PUBLISH_KIT_STALE' }));
    }
    const fresh = { ...project({ master: { filename: 'master.mp4', renderHistoryId: 'new' } }), renderHistoryId: 'new' };
    expect(buildPublishPayload('youtube', fresh).video.name).toBe('master.mp4');
  });

  it.each(['linkedin', 'facebook'])('defaults %s to the note and YouTube link without media or a comment', (target) => {
    const p = project({ exports: [], copy: { [target]: { post: 'Who would you take?' } } });
    const payload = buildPublishPayload(target, p);
    expect(payload).toEqual({ text: 'Who would you take?\n\nhttps://youtu.be/abc', crossLinks: ['youtube'] });
    expect(publishPreviewParts(target, p, payload)).toEqual([{ label: 'Post', text: payload.text }]);
    p.publishKit.copy[target].post = payload.text;
    expect(buildPublishPayload(target, p, { socialFormat: 'youtube' })).toEqual(payload);
    p.publishKit.links = {};
    expect(() => buildPublishPayload(target, p)).toThrow(/YouTube/);
  });

  it('uploads the 1080p encode to LinkedIn with the links in the first comment, never in the post', () => {
    const p = buildPublishPayload('linkedin', project(), { socialFormat: 'native' });
    expect(p).toEqual({
      video: { dir: 'videos', name: 'x.mp4' }, text: 'I made a music video.',
      firstComment: 'Full video: https://youtu.be/abc\nThe song: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc',
      crossLinks: ['youtube', 'suno'],
    });
    expect(publishPreviewParts('linkedin', project(), p).map((r) => r.label)).toEqual(['Video', 'Post', 'First comment (you press Comment)']);
    expect(buildPublishPayload('linkedin', project(), { socialFormat: 'native', linksComment: false }).firstComment).toBeNull();
    expect(() => buildPublishPayload('linkedin', project({ copy: {} }))).toThrow(/LinkedIn post/);
    expect(() => buildPublishPayload('linkedin', project({ copy: { linkedin: { post: 'x'.repeat(3001) } } }))).toThrow(/limit is 3000/);
    expect(() => buildPublishPayload('linkedin', { ...project(), audioAnalysis: { durationSec: 16 * 60 } }, { socialFormat: 'native' })).toThrow(/up to 15 minutes/);
  });

  it('judges the LinkedIn limit by the video, not the song: a cold open and credits can put a final over', () => {
    const release = {
      ...project({ master: { filename: 'master.mp4', renderHistoryId: 'r1', durationSec: 15 * 60 + 20 } }),
      renderHistoryId: 'r1', audioAnalysis: { durationSec: 14 * 60 + 50 },
    };
    expect(() => buildPublishPayload('linkedin', release, { socialFormat: 'native' })).toThrow(/up to 15 minutes; this one is 16/);
  });

  it('uploads the 1080p encode to Facebook with the full video, song and other posts in the first comment', () => {
    const posted = project({ copy: { facebook: { post: 'I made a music video.' } }, posts: { x: { url: 'https://x.com/example/status/42' }, facebook: { url: 'https://www.facebook.com/reel/1' } } });
    const p = buildPublishPayload('facebook', posted, { socialFormat: 'native' });
    expect(p).toEqual({
      video: { dir: 'videos', name: 'x.mp4' }, text: 'I made a music video.',
      firstComment: 'Full video: https://youtu.be/abc\nThe song: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc\nX: https://x.com/example/status/42',
      crossLinks: ['youtube', 'suno', 'x'],
    });
    expect(publishPreviewParts('facebook', posted, p).map((r) => r.label)).toEqual(['Video', 'Post', 'AI disclosure', 'First comment (you press Enter)']);
    const untouched = buildPublishPayload('facebook', posted, { socialFormat: 'native', linksComment: false, aiLabel: false });
    expect(untouched).toMatchObject({ firstComment: null, crossLinks: [] });
    expect(untouched).not.toHaveProperty('aiLabel');
    expect(publishPreviewParts('facebook', posted, untouched)).toContainEqual({ label: 'AI disclosure', text: 'Leave unchanged; review on platform before posting' });
    expect(buildPublishPayload('facebook', posted, { socialFormat: 'native', aiLabel: true })).toMatchObject({ aiLabel: true });
    expect(() => buildPublishPayload('facebook', project())).toThrow(/Facebook post/);
  });

  it('does not repeat chapters the description already has', () => {
    const description = 'x\n0:00 Start\n0:30 Next';
    const manual = project({ links: {}, copy: { youtube: { title: 't', description } } });
    for (const includeChapters of [false, true]) {
      expect(buildPublishPayload('youtube', manual, { includeChapters }).description).toBe(description);
    }
  });

  it('refuses YouTube without a built kit or a title, and a title over the limit', () => {
    expect(() => buildPublishPayload('youtube', { publishKit: {} })).toThrow(expect.objectContaining({ status: 422, code: 'PUBLISH_ASSET_MISSING' }));
    expect(() => buildPublishPayload('youtube', project({ copy: {} }))).toThrow(/title/);
    expect(() => buildPublishPayload('youtube', project({ copy: { youtube: { title: 'x'.repeat(101) } } }))).toThrow(/limit is 100/);
  });

  it('uses a Media Publish release name for blank titles across title-capable destinations, without altering saved copy', () => {
    const video = { ...project({ copy: {} }), name: 'Example Film', source: { kind: 'timeline', timelineId: 'cut' } };
    for (const [target, options] of [
      ['youtube', {}], ['shorts', {}], ['reddit', { subreddit: 'aivideo' }], ['stackerNews', {}], ['substack', { publication: 'example.substack.com', substackFormat: 'article' }],
    ]) {
      expect(buildPublishPayload(target, video, options).title).toBe(video.name);
      expect(publishPreviewParts(target, video, buildPublishPayload(target, video, options))).toContainEqual({ label: 'Title', text: video.name });
    }
    expect(video.publishKit.copy).toEqual({});
    video.name = 'Renamed Film';
    video.publishKit.copy = { youtube: { title: 'Custom title' }, reddit: { title: ' ' } };
    expect(buildPublishPayload('youtube', video).title).toBe('Custom title');
    expect(buildPublishPayload('reddit', video).title).toBe('Renamed Film');
    video.publishKit.posts = { shorts: { postedAt: '2026-01-01' } };
    expect(() => buildPublishPayload('shorts', video)).toThrow(/title/);
    expect(() => buildPublishPayload('stackerNews', { ...video, name: 'x'.repeat(81) })).toThrow(/limit is 80/);
  });

  it('sends the newest 9:16 cut to Shorts, TikTok and Reels, linking the full video from Shorts', () => {
    const excerpts = [
      { status: 'complete', aspect: '9:16', filename: 'old.mp4', startSec: 0, endSec: 20, dependencies: evidence() },
      { status: 'complete', aspect: '16:9', filename: 'wide.mp4', startSec: 0, endSec: 20, dependencies: evidence() },
      { status: 'complete', aspect: '9:16', filename: 'new.mp4', startSec: 40, endSec: 60, dependencies: evidence() },
      { status: 'running', aspect: '9:16', filename: 'partial.mp4' },
    ];
    const shorts = buildPublishPayload('shorts', project({}, excerpts));
    expect(shorts.video.name).toBe('new.mp4');
    expect(shorts.description).toBe('Hook\n\nFull video: https://youtu.be/abc');
    expect(buildPublishPayload('tiktok', project({}, excerpts))).toMatchObject({ video: { name: 'new.mp4' }, coverAtSec: 10 });
    expect(buildPublishPayload('tiktok', project({ posts: { tiktok: { url: 'https://www.tiktok.com/@me/video/111111' } } }, excerpts))).toMatchObject({
      video: { name: 'new.mp4' },
      coverAtSec: 10,
      existingUrls: ['https://www.tiktok.com/@me/video/111111'],
    });
    expect(buildPublishPayload('instagram', project({}, excerpts)).caption).toBe('made with portos and suno');
    for (const target of ['tiktok', 'instagram']) {
      const release = project({}, excerpts);
      for (const options of [{}, { aiLabel: false }]) {
        const payload = buildPublishPayload(target, release, options);
        expect(payload).not.toHaveProperty('aiLabel');
        expect(publishPreviewParts(target, release, payload)).toContainEqual({ label: 'AI disclosure', text: 'Leave unchanged; review on platform before posting' });
      }
      expect(buildPublishPayload(target, release, { aiLabel: true })).toMatchObject({ aiLabel: true });
    }
    const instagram = buildPublishPayload('instagram', project({}, excerpts));
    expect(instagram.instagramShareToFacebook).toBe(true);
    expect(publishPreviewParts('instagram', project({}, excerpts), instagram)).toContainEqual({ label: 'Share to Facebook', text: expect.stringContaining('On, if connected') });
    const saved = project({ postOptions: { instagram: { instagramShareToFacebook: false } } }, excerpts);
    expect(buildPublishPayload('instagram', saved).instagramShareToFacebook).toBe(false);
    expect(buildPublishPayload('instagram', saved, { instagramShareToFacebook: true }).instagramShareToFacebook).toBe(true);
    expect(buildPublishPayload('instagram', project({}, excerpts), { instagramShareToFacebook: false }).instagramShareToFacebook).toBe(false);
    expect(publishPreviewParts('instagram', saved, buildPublishPayload('instagram', saved))).toContainEqual({ label: 'Share to Facebook', text: expect.stringContaining('Off for this reel') });
    expect(() => buildPublishPayload('tiktok', project({}, []))).toThrow(/9:16 social cut in the Final render step/);
  });

  it.each([[1080, 1080, 112], [1080, 1920, 180], [720, 960, 30]])('preserves a fresh %s × %s master lasting %s seconds for Shorts', (width, height, durationSec) => {
    const p = { ...project({ master: { filename: 'master.mp4', renderHistoryId: 'r1', width, height, durationSec },
      exports: [{ kind: 'vertical-9x16', filename: 'cropped.mp4', layout: 'crop', startSec: 0, endSec: 30 }] }, []), renderHistoryId: 'r1' };
    const result = buildPublishPayload('shorts', p);
    expect(result.video.name).toBe('master.mp4');
    expect(publishPreviewParts('shorts', p, result)).toContainEqual({ label: 'Video', text: `Original master · ${width} × ${height} · no crop` });
    expect(buildPublishPayload('shorts', p, { cutId: 'kit-vertical' }).video.name).toBe('cropped.mp4');
    expect(buildPublishPayload('tiktok', p).video.name).toBe('cropped.mp4');
    expect(buildPublishPayload('instagram', p).video.name).toBe('cropped.mp4');
    expect(() => buildPublishPayload('shorts', p, { cutId: 'obsolete' })).toThrow(/no longer exists/);
  });

  it.each([[1920, 1080, 90], [1080, 1080, 180.1], [1080, 1080, undefined], [undefined, 1080, 90]])('does not classify an incompatible or unknown %s × %s master with duration %s as Shorts', (width, height, durationSec) => {
    const p = { ...project({ master: { filename: 'master.mp4', renderHistoryId: 'r1', width, height, durationSec } }), renderHistoryId: 'r1' };
    expect(buildPublishPayload('shorts', p).video.name).toBe('cut-a.mp4');
  });

  it('uses fresh probed dimensions for a timeline with missing or contradictory history metadata', () => {
    const p = { ...project({ master: { filename: 'master.mp4', renderHistoryId: 'r1', width: 1080, height: 1080, durationSec: 90 } }, []),
      source: { timelineId: 't1', filename: 'master.mp4' }, renderHistoryId: 'r1', renderMedia: { width: null, height: null, durationSec: null } };
    expect(buildPublishPayload('shorts', p).video.name).toBe('master.mp4');
    expect(buildPublishPayload('shorts', { ...p, renderMedia: { width: 1920, height: 1080, durationSec: 200 } }).video.name).toBe('master.mp4');
    expect(() => buildPublishPayload('shorts', { ...p, publishKit: { ...p.publishKit, master: { ...p.publishKit.master, durationSec: 181 } }, renderMedia: { width: 1080, height: 1080, durationSec: 90 } })).toThrow(expect.objectContaining({ code: 'PUBLISH_ASSET_MISSING' }));
  });

  it('does not use a stale master or infer eligibility from the mutable song/brief', () => {
    const p = { ...project({ master: { filename: 'master.mp4', renderHistoryId: 'old', width: 1080, height: 1080, durationSec: 90 } }), renderHistoryId: 'r1', audioAnalysis: { durationSec: 90 }, treatment: { brief: { aspectRatio: '1:1' } } };
    expect(() => buildPublishPayload('shorts', p)).toThrow(expect.objectContaining({ code: 'PUBLISH_CUT_STALE' }));
    expect(() => buildPublishPayload('shorts', { ...p, excerpts: [], publishKit: { ...p.publishKit, master: { filename: 'master.mp4', renderHistoryId: 'r1' } } })).toThrow(expect.objectContaining({ code: 'PUBLISH_ASSET_MISSING' }));
  });

  it('tells a release to build the kit, and posts its kit vertical in either layout', () => {
    const release = (exports) => ({ ...project({ exports }, []), source: { kind: 'film', timelineId: 't1' } });
    for (const target of ['shorts', 'tiktok', 'instagram']) {
      expect(() => buildPublishPayload(target, release([]))).toThrow('Build the publishing kit first: it makes the 9:16 cut');
      for (const layout of ['native', 'fit']) {
        const built = release([{ kind: 'vertical-9x16', filename: 'vertical.mp4', startSec: 0, endSec: 30, layout }]);
        expect(buildPublishPayload(target, built)).toMatchObject({ video: { name: 'vertical.mp4' } });
      }
    }
  });

  it('uses the kit fit-with-fill vertical encode for a 16:9 render with no social cut, and only while the kit is fresh (#10150)', () => {
    const exports = [{ kind: 'vertical-9x16', filename: 'vertical.mp4', startSec: 5, endSec: 35 }];
    const wide = { ...project({ exports, master: { filename: 'master.mp4', renderHistoryId: 'r1' } }, []), renderHistoryId: 'r1' };
    expect(buildPublishPayload('shorts', wide).video.name).toBe('vertical.mp4');
    expect(buildPublishPayload('tiktok', wide)).toMatchObject({ video: { name: 'vertical.mp4' }, coverAtSec: 15 });
    expect(() => buildPublishPayload('instagram', { ...wide, renderHistoryId: 'r2' })).toThrow(/9:16 social cut/);
  });

  it('lets the director pick a cut and refuses stale ones (#10150)', () => {
    const stale = { id: 'mve-stale', status: 'complete', aspect: '9:16', filename: 'stale.mp4', startSec: 0, endSec: 10, dependencies: { ...evidence(), references: [{ role: 'song', assetId: 'x', revision: 'old' }] } };
    const fresh = { id: 'mve-fresh', status: 'complete', aspect: '9:16', filename: 'fresh.mp4', startSec: 0, endSec: 10, dependencies: evidence() };
    expect(buildPublishPayload('shorts', project({}, [fresh, stale])).video.name).toBe('fresh.mp4');
    expect(buildPublishPayload('shorts', project({}, [fresh, stale]), { cutId: 'mve-fresh' }).video.name).toBe('fresh.mp4');
    expect(() => buildPublishPayload('shorts', project({}, [fresh, stale]), { cutId: 'mve-stale' })).toThrow(expect.objectContaining({ status: 409, code: 'PUBLISH_CUT_STALE' }));
    expect(() => buildPublishPayload('tiktok', project({}, [stale]))).toThrow(expect.objectContaining({ code: 'PUBLISH_CUT_STALE' }));
  });

  it('uses the selected portrait cut for an X thread or an independent scheduled follow-up', () => {
    const p = project({ posts: { x: { url: 'https://example.com/original' } } });
    p.excerpts[0].id = 'portrait';
    const vertical = { xAspect: '9:16', cutId: 'portrait' };
    const thread = buildPublishPayload('x', p, vertical);
    expect(thread.posts[0].media.name).toBe('cut-a.mp4');
    expect(thread.posts.length).toBeGreaterThan(1);
    const xScheduleAt = '2099-01-01T17:30:00Z';
    const follow = { ...vertical, xFollowup: true, xFollowupText: 'Another angle', xScheduleAt };
    const payload = buildPublishPayload('x', p, follow);
    expect(payload).toEqual({ posts: [{ text: 'Another angle', media: { dir: 'videos', name: 'cut-a.mp4' } }], crossLinks: [], xScheduleAt });
    expect(publishPreviewParts('x', p, payload)[0].label).toContain('9:16 cut 0:10–0:30');
    expect(buildPublishPayload('x', p, { ...follow, xAspect: '16:9' }).posts[0].media.name).toBe('x.mp4');
    expect(() => buildPublishPayload('x', p, { ...follow, cutId: 'missing' })).toThrow(/no longer exists/);
    expect(() => buildPublishPayload('x', p, { ...follow, xFollowupText: ' ' })).toThrow(/caption/);
    expect(p.publishKit.copy.x.hook).toBe('Watch this');
    expect(p.publishKit.posts.x.url).toBe('https://example.com/original');
  });

  it('prepares a schedulable X video without replies or claiming cross-links', () => {
    const payload = buildPublishPayload('x', project(), { singlePost: true, prompt: 'unused', storyImage: 'still.png' });
    expect(payload.posts).toEqual([{ text: 'Watch this', media: { dir: 'videos', name: 'x.mp4' } }]);
    expect(payload.crossLinks).toEqual([]);
    const xScheduleAt = '2099-01-01T17:30:00Z';
    expect(buildPublishPayload('x', project(), { singlePost: true, xScheduleAt }).xScheduleAt).toBe(xScheduleAt);
    expect(() => buildPublishPayload('x', project(), { xScheduleAt })).toThrow(/single X post/);
    expect(() => buildPublishPayload('x', project(), { singlePost: true, xScheduleAt: '2000-01-01T17:30:00Z' })).toThrow(/future time/);
  });

  it('preserves every character in long X main posts, replies and follow-ups without splitting or appending links', () => {
    const hook = 'Main text. '.repeat(400).trim();
    const story = 'Reply text. '.repeat(100).trim();
    const prompt = 'Prompt reply. '.repeat(100).trim();
    const video = project({ copy: { x: { hook, story } } });
    expect(buildPublishPayload('x', video, { prompt }).posts.map(post => post.text)).toEqual([hook, story, prompt]);
    expect(buildPublishPayload('x', video, { singlePost: true }).posts.map(post => post.text)).toEqual([hook]);
    expect(buildPublishPayload('x', video, { xFollowup: true, xFollowupText: prompt }).posts.map(post => post.text)).toEqual([prompt]);
    const xScheduleAt = '2099-01-01T17:30:00Z';
    expect(() => buildPublishPayload('x', video, { singlePost: true, xScheduleAt })).toThrow(/Clear Schedule/);
    expect(() => buildPublishPayload('x', video, { xFollowup: true, xFollowupText: prompt, xScheduleAt })).toThrow(/Clear Schedule/);
    expect(() => buildPublishPayload('x', project({ copy: { x: { hook: 'x'.repeat(25001) } } }))).toThrow(/25,000-character limit/);
    expect(video.publishKit.copy.x).toEqual({ hook, story });
  });

  it('threads X using only the configured hook, story and prompt with the selected media', () => {
    const { posts } = buildPublishPayload('x', project(), { prompt: 'the prompt', storyImage: 'still.png' });
    expect(posts.map((p) => p.text)).toEqual(['Watch this', 'How it was made', 'the prompt']);
    expect(posts[0].media).toEqual({ dir: 'videos', name: 'x.mp4' });
    expect(posts[1].media).toEqual({ dir: 'videoThumbnails', name: 'still.png' });
    // A gallery image (the director's own artwork) wins over a video frame.
    expect(buildPublishPayload('x', project(), { storyImage: 'still.png', storyImageFile: 'artwork.png' }).posts[1].media).toEqual({ dir: 'images', name: 'artwork.png' });
    expect(() => buildPublishPayload('x', project({ exports: [] }))).toThrow(/1080p/);
  });

  it.each([true, false])('keeps explicitly typed X links and records only carried links (cross-links: %s)', crossLinks => {
    const story = 'Watch the full cut: https://youtu.be/abc';
    const typedPrompt = 'Prompt and source: https://stacker.news/items/1';
    const p = project({ crossLinks, posts: { stackerNews: { url: 'https://stacker.news/items/1' } },
      copy: { x: { hook: 'This is my hook', story } } });
    const payload = buildPublishPayload('x', p, { prompt: typedPrompt });
    expect(payload.posts.map(post => post.text)).toEqual(['This is my hook', story, typedPrompt]);
    expect(payload.crossLinks).toEqual(['youtube', 'stackerNews']);
  });

  it('leaves X as one video post when both configured replies are empty, ignoring stored release links', () => {
    const p = project({ copy: { x: { hook: 'Only this', story: '  ' } }, posts: { youtube: { url: 'https://youtu.be/posted' } } });
    const payload = buildPublishPayload('x', p, { prompt: '  ', storyImage: 'still.png' });
    expect(payload).toEqual({ posts: [{ text: 'Only this', media: { dir: 'videos', name: 'x.mp4' } }], crossLinks: [] });
    expect(publishPreviewParts('x', p, payload).filter(part => part.label.startsWith('Reply'))).toEqual([]);
  });

  it('records only the explicitly typed link in a single post, not links from excluded configured replies', () => {
    const p = project({ copy: { x: { hook: 'Watch: https://youtu.be/abc', story: 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc' } } });
    expect(buildPublishPayload('x', p, { singlePost: true })).toEqual({
      posts: [{ text: 'Watch: https://youtu.be/abc', media: { dir: 'videos', name: 'x.mp4' } }], crossLinks: ['youtube'],
    });
  });

  it('prefers the recorded YouTube post over the kit link', () => {
    const p = buildPublishPayload('stackerNews', project({ posts: { youtube: { url: 'https://www.youtube.com/watch?v=posted' } } }));
    expect(p).toMatchObject({ url: 'https://www.youtube.com/watch?v=posted', territory: 'art', title: 'Song' });
  });

  it('builds a separate Notes teaser for music and film, with a link to Substack first', () => {
    const copy = { substackNotes: { caption: 'A teaser' } };
    const mv = project({ copy, posts: { substack: { url: 'https://example.substack.com/p/release' } } });
    for (const release of [mv, { ...mv, source: { kind: 'film', timelineId: 't1' } }]) {
      expect(buildPublishPayload('substackNotes', release)).toMatchObject({
        format: 'video', caption: 'A teaser\n\nFull release: https://example.substack.com/p/release',
        video: { dir: 'videos', name: 'cut-a.mp4' }, crossLinks: ['substack'],
      });
    }
    expect(buildPublishPayload('substackNotes', mv, { substackNotesFormat: 'link' })).toMatchObject({ format: 'link', video: null });
    expect(buildPublishPayload('substackNotes', project({ copy, crossLinks: false })).caption).toBe('A teaser');
    expect(() => buildPublishPayload('substackNotes', project({ copy, links: {} }), { substackNotesFormat: 'link' })).toThrow(/record its link/);
    expect(() => buildPublishPayload('substackNotes', project({ copy }, [{ status: 'complete', aspect: '9:16', filename: 'long.mp4', startSec: 0, endSec: 301, dependencies: evidence() }]))).toThrow(/5 minutes/);
  });

  it('reads the Substack publication from a name, a pasted URL or a custom domain', () => {
    const copy = { substack: { title: 'Song', subtitle: '', body: 'Body' } };
    const host = (publication) => buildPublishPayload('substack', project({ copy }), { publication, substackFormat: 'article' }).publication;
    expect(host('https://Example.substack.com/p/old-post')).toBe('example.substack.com');
    expect(host('news.example.com')).toBe('news.example.com');
    expect(() => host('not a host')).toThrow(/Substack publication/);
    expect(host('https://open.substack.com/pub/example/p/old-post?r=abc')).toBe('example.substack.com');
    expect(() => host('https://substack.com/@example')).toThrow(/Substack publication/);
    expect(() => host('www.substack.com')).toThrow(/Substack publication/);
    expect(buildPublishPayload('substack', project({ copy }), { publication: 'example', substackFormat: 'article' }))
      .toEqual({ publication: 'example.substack.com', substackFormat: 'article', videoUrl: 'https://youtu.be/abc', title: 'Song', subtitle: '', body: 'Body\n\nSong: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc', crossLinks: ['youtube', 'suno'] });
    expect(() => buildPublishPayload('substack', project({ copy, links: {} }), { publication: 'example', substackFormat: 'article' })).toThrow(/publish to YouTube first/);
    expect(() => buildPublishPayload('substack', project(), { publication: 'example', substackFormat: 'article' })).toThrow(/substack title/);
  });

  it('defaults to a fresh full native Substack video for both music videos and films, without YouTube', () => {
    const copy = { substack: { title: 'Release', subtitle: 'A line', body: 'Body' } };
    const mv = project({ copy, links: {} });
    for (const release of [mv, { ...mv, source: { kind: 'film', timelineId: 't1' } }]) {
      const payload = buildPublishPayload('substack', release, { publication: 'example' });
      expect(payload).toMatchObject({ publication: 'example.substack.com', substackFormat: 'video', video: { dir: 'videos', name: 'master.mp4' }, body: 'Body' });
      expect(payload.videoUrl).toBeUndefined();
      expect(publishPreviewParts('substack', release, payload)).toContainEqual({ label: 'Post format', text: 'Native video' });
    }
    expect(() => buildPublishPayload('substack', mv, { publication: 'news.example.com' })).toThrow(/name.substack.com/);
    expect(() => buildPublishPayload('substack', { ...mv, renderHistoryId: 'new' }, { publication: 'example' })).toThrow(/earlier render/);
    expect(() => buildPublishPayload('substack', project({ copy, master: null }), { publication: 'example' })).toThrow(/final render/);
  });

  it('posts a native video to r/aivideo by default, and validates other subreddits\' rules', () => {
    const named = (over = {}) => ({ ...project({ copy: { reddit: { title: 'Song Name — a music video', body: 'Body' } }, ...over }), name: 'Song Name' });
    expect(buildPublishPayload('reddit', named(), {})).toMatchObject({ subreddit: 'aivideo', kind: 'video', video: { dir: 'videos', name: 'master.mp4' }, body: '' });
    expect(() => buildPublishPayload('reddit', { ...named(), name: 'Other Title' }, {})).toThrow(/include the video's name/);
    expect(() => buildPublishPayload('reddit', named({ master: null }), {})).toThrow(/final render/);
    expect(buildPublishPayload('reddit', project(), { subreddit: 'r/SunoAI', kind: 'link' })).toMatchObject({ subreddit: 'SunoAI', kind: 'link', url: 'https://youtu.be/abc' });
    expect(buildPublishPayload('reddit', project(), { subreddit: 'aimusic', kind: 'self' })).toMatchObject({ kind: 'self', url: '', video: null, body: 'Body' });
    expect(() => buildPublishPayload('reddit', project(), { subreddit: 'x' })).toThrow(/subreddit/);
    expect(() => buildPublishPayload('reddit', project({ copy: { reddit: { title: 'Song' } } }), { subreddit: 'SunoAI', kind: 'self' })).toThrow(/brackets/);
  });

  it('labels the full video in a Suno caption by what the release is', () => {
    expect(buildPublishPayload('suno', releaseOf('film')).caption).toBe('The story. Full video: https://youtu.be/abc');
    expect(buildPublishPayload('suno', releaseOf('timeline')).caption).toBe('The story. Full video: https://youtu.be/abc');
    expect(buildPublishPayload('suno', project()).caption).toBe('The story. Music video: https://youtu.be/abc');
  });

  it('uploads a music video to the Music category, a film to Film & Animation, and leaves another timeline to the channel', () => {
    expect(buildPublishPayload('youtube', project()).category).toBe('Music');
    expect(buildPublishPayload('youtube', releaseOf('film')).category).toBe('Film & Animation');
    expect(buildPublishPayload('shorts', project()).category).toBe('Music');
    expect(buildPublishPayload('shorts', releaseOf('film')).category).toBe('Film & Animation');
    expect(buildPublishPayload('youtube', releaseOf('timeline'))).not.toHaveProperty('category');
    expect(buildPublishPayload('shorts', releaseOf('timeline'))).not.toHaveProperty('category');
    expect(publishPreviewParts('youtube', releaseOf('film'), buildPublishPayload('youtube', releaseOf('film')))).toContainEqual({ label: 'Category', text: 'Film & Animation' });
    expect(publishPreviewParts('youtube', releaseOf('timeline'), buildPublishPayload('youtube', releaseOf('timeline'))).map((r) => r.label)).not.toContain('Category');
  });

  it('needs a suno.com song URL and captions it with the full video', () => {
    const p = buildPublishPayload('suno', project());
    expect(p).toMatchObject({ songUrl: 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc', pin: true, cover: { name: 'thumb-1.jpg' } });
    expect(p.caption).toBe('The story. Music video: https://youtu.be/abc');
    expect(() => buildPublishPayload('suno', project({ links: {} }))).toThrow(/Suno song URL/);
    // The adapter needs the song's id to find its menu, so an id-less song URL is refused up front.
    expect(() => buildPublishPayload('suno', project({ links: {} }), { songUrl: 'https://suno.com/song/example' })).toThrow(/Suno song URL/);
  });

  it('lists the release posts already made in later drafts, never cutting a link, and none when turned off', () => {
    const posts = {
      suno: { url: 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc', postedAt: '2026-01-01T00:00:00Z' },
      x: { url: 'https://x.com/example/status/1', postedAt: '2026-01-01T00:01:00Z' },
      stackerNews: { url: 'https://stacker.news/items/1', postedAt: '2026-01-01T00:02:00Z' },
    };
    const yt = buildPublishPayload('youtube', project({ posts }), { includeChapters: true });
    expect(yt.description).toContain('The story.\n\nMore.\n\nSong: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc\nX: https://x.com/example/status/1\nStacker News: https://stacker.news/items/1\n\nChapters');
    expect(yt.crossLinks).toEqual(['suno', 'x', 'stackerNews']);
    // X never appends other release links, even with automatic cross-links on.
    const x = buildPublishPayload('x', project({ posts }));
    expect(x.posts.map(post => post.text)).toEqual(['Watch this', 'How it was made']);
    expect(x.crossLinks).toEqual([]);
    const suno = buildPublishPayload('suno', project({ posts }));
    expect(suno.caption).toBe('The story. Music video: https://youtu.be/abc\nX: https://x.com/example/status/1\nStacker News: https://stacker.news/items/1');
    expect(suno.crossLinks).toEqual(['youtube', 'x', 'stackerNews']);
    const sn = buildPublishPayload('stackerNews', project({ posts }));
    expect(sn.body).toBe('SN body\n\nSong: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc\nX: https://x.com/example/status/1');
    // A link the copy already shows is not repeated.
    const typed = buildPublishPayload('stackerNews', project({ posts, copy: { ...kit().copy, stackerNews: { title: 'Song', body: 'On X: https://x.com/example/status/1' } } }));
    expect(typed.body).toBe('On X: https://x.com/example/status/1\n\nSong: https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc');
    expect(typed.crossLinks).toEqual(['youtube', 'x', 'suno']);
    // A long caption keeps whole links: the video always, the rest while they fit.
    const long = buildPublishPayload('suno', project({ posts, copy: { youtube: { description: 'w'.repeat(600) } } }));
    expect(long.caption.length).toBeLessThanOrEqual(500);
    expect(long.caption.endsWith('Music video: https://youtu.be/abc')).toBe(true);
    expect(long.crossLinks).toEqual(['youtube']);
    const off = buildPublishPayload('youtube', project({ posts, crossLinks: false }));
    expect(off.description).not.toContain('x.com');
  });

  it('sets a Suno Hook window in song time when the final has a cold open', () => {
    const songUrl = 'https://suno.com/song/12345678-abcd-4abc-8abc-123456789abc';
    const hook = (startSec, options = { leadSec: 12 }) => buildPublishPayload('sunoHook', {
      ...project({ exports: [{ kind: 'vertical-9x16', filename: 'v.mp4', startSec, endSec: startSec + 30 }] }, []),
      audioAnalysis: { durationSec: 180 },
    }, { songUrl, ...options }).startSec;
    expect(hook(42)).toBe(30);
    expect(hook(12)).toBe(0);
    expect(hook(127)).toBe(115);
    expect(() => hook(0)).toThrow('This cut opens before the song. Choose Hook slice or Song only and rebuild the publishing kit.');
    expect(hook(42, {})).toBe(42);
    const base = { scenes: [], audioAnalysis: { durationSec: 180 } };
    const review = { ...base, publishKit: kit(), excerpts: [{ status: 'complete', aspect: '9:16', filename: 'cut.mp4', startSec: 42, endSec: 62, dependencies: captureMusicVideoEvidence(base, { startSec: 42, endSec: 62 }) }] };
    expect(buildPublishPayload('sunoHook', review, { songUrl, leadSec: 12 })).toEqual(buildPublishPayload('sunoHook', review, { songUrl }));
  });

  it('rejects an unknown target', () => {
    expect(() => buildPublishPayload('myspace', project())).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('names what DistroKid still needs, and defaults the store flags from the song', () => {
    const song = (over = {}) => ({ ...project(), name: 'Song', lyricCues: [{ text: 'a line', startSec: 0, endSec: 1 }], ...over });
    const who = { artistName: 'Example Artist', songwriterFirst: 'Alice', songwriterLast: 'Example' };
    expect(() => buildPublishPayload('distrokid', song(), { ...who, artistName: '' })).toThrow(/artist name/);
    expect(() => buildPublishPayload('distrokid', song(), { ...who, songwriterLast: '' })).toThrow(/songwriter/);
    expect(() => buildPublishPayload('distrokid', { ...song(), publishKit: kit({ thumbnail: null }) }, who)).toThrow(/cover art/);
    expect(buildPublishPayload('distrokid', song(), who)).toMatchObject({
      title: 'Song', artist: 'Example Artist', explicit: false, instrumental: false, releaseDate: null,
      ai: { lyrics: false, music: true, vocals: true }, cover: { name: 'thumb-1.jpg' },
      songwriterRole: 'both', language: 'English', genre: null, secondaryGenre: null, newArtistProfile: false, preserveCaps: false,
      credits: { performer: 'Alice Example', producer: 'Alice Example', performerRole: 'Other instrument' }, previewStartSec: null, fillMandatoryChecks: false,
    });
    // Genre comes from the song's own style words; the director's picks win, and the preview opens on the hook.
    const styled = song({ autonomousRun: { output: { sunoStyle: 'dark synthwave, pop hooks, female vocal' } } });
    expect(buildPublishPayload('distrokid', styled, who)).toMatchObject({ genre: 'Electronic', secondaryGenre: 'Pop' });
    expect(buildPublishPayload('distrokid', styled, { ...who, genre: 'Pop', secondaryGenre: 'Pop', newArtistProfile: true, performerName: 'Bob Example', performerRole: 'Vocals', previewStartSec: 42.7 }))
      .toMatchObject({ genre: 'Pop', secondaryGenre: null, newArtistProfile: true, credits: { performer: 'Bob Example', performerRole: 'Vocals', producer: 'Alice Example' }, previewStartSec: 42 });
    // An all-lowercase artist name keeps its capitalization on the stores.
    expect(buildPublishPayload('distrokid', song(), { ...who, artistName: 'example' }).preserveCaps).toBe(true);
    expect(buildPublishPayload('distrokid', song({ lyricCues: [] }), { ...who, aiLyrics: true, releaseDate: '2026-11-06' }))
      .toMatchObject({ instrumental: true, releaseDate: '2026-11-06', ai: { lyrics: true } });
    // The composed cover art wins over the thumbnail, for DistroKid and Suno alike.
    const withCover = song({ publishKit: kit({ coverArt: { filename: 'cover-1.jpg' } }) });
    expect(buildPublishPayload('distrokid', withCover, who).cover).toEqual({ dir: 'videoThumbnails', name: 'cover-1.jpg', square: true });
    expect(buildPublishPayload('distrokid', { ...withCover, publishKit: kit({ thumbnail: null, coverArt: { filename: 'cover-1.jpg' } }) }, who).cover.name).toBe('cover-1.jpg');
    expect(buildPublishPayload('suno', withCover, { songUrl: 'https://suno.com/song/87654321-dcba-4cba-8cba-cba987654321' }).cover.name).toBe('cover-1.jpg');
  });

  it.each([[1280, 720], [1920, 1080], [null, null]])('previews social dimensions %s × %s for X, LinkedIn and Facebook', (width, height) => {
    const p = project({ exports: [{ kind: 'x-1080p', label: 'X / social 1080p (12 Mbps)', filename: 'x.mp4', width, height }] });
    p.publishKit.copy.facebook = { post: 'Facebook post' };
    const expected = width ? `${width} × ${height}` : 'dimensions unknown';
    for (const platform of ['x', 'linkedin', 'facebook']) {
      const parts = publishPreviewParts(platform, p, buildPublishPayload(platform, p, { socialFormat: 'native' }));
      expect(JSON.stringify(parts)).toContain(`up to 1080p (12 Mbps) · ${expected}`);
    }
  });

  it('previews every word a post carries, including what PortOS adds (chapters, links, the Suno caption)', () => {
    const rows = (target, p = project(), options = {}) => Object.fromEntries(publishPreviewParts(target, p, buildPublishPayload(target, p, options)).map((r) => [r.label, r.text]));
    expect(rows('youtube').Description).not.toContain('Chapters');
    expect(rows('youtube', project(), { includeChapters: true }).Description).toContain('Chapters\n0:00 Intro');
    const x = rows('x');
    expect(x['Post · with X / social up to 1080p (12 Mbps) · dimensions unknown']).toBe('Watch this');
    expect(x['Reply 1']).toBe('How it was made');
    expect(x).not.toHaveProperty('Reply 2');
    expect(rows('suno').Caption).toBe('The story. Music video: https://youtu.be/abc');
    expect(rows('tiktok')).toMatchObject({ Video: '9:16 cut 0:10–0:30', Caption: 'tt caption' });
  });
});
