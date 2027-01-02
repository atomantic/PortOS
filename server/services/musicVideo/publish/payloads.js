/**
 * Music Video publishing (#9282) — what each platform posts, built from the project's publishing kit (#9281).
 *
 * Pure: project + kit + the director's per-platform options in, a payload of text and file NAMES
 * out (the service resolves names to paths), or a 422 naming what is missing.
 */
import { nativeOrientation, nativeTargetUsesVideo, releaseNativeRenders, nativeRenderLabel, nativeRenderForTarget } from '../../../lib/musicVideo/releaseVariants.js';
import { round3 } from '../../../lib/primitives/roundNumber.js';
import { publishExportLabel, releaseFrameMedia, shortsMasterChoice, shortsMasterLabel, destinationPublishTitle } from '../../../lib/musicVideo/musicVideoPublishExports.js';
import { PUBLISH_TITLE_LIMITS, PUBLISH_X_POST_MAX, isLongXPost, X_LONG_POST_SCHEDULE_MESSAGE } from '../../../lib/musicVideo/publishCopyLimits.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { chaptersText } from '../../../lib/primitives/chapterTimes.js';
import { musicVideoDependencyChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { suggestDistrokidGenres } from '../../../lib/distrokidGenres.js';
import { kitCutWindows, latestSunoHookStartSec, suggestSocialCuts } from '../socialCuts.js';
import { crossLinkLines, crossLinkVideoLabel, crossLinksEnabled, releaseLinkUrl, releaseLinks } from '../../../lib/musicVideo/musicVideoCrossLinks.js';

const DEFAULT_SUBREDDIT = 'aivideo';
// LinkedIn's limits for a video post made from a computer: 3,000 characters of text, 15 minutes of video.
const LINKEDIN_POST_MAX = 3000;
const LINKEDIN_VIDEO_MAX_SEC = 15 * 60;
// Facebook's post text limit; uploaded video has no practical length limit (every upload is a reel since 2025).
const FACEBOOK_POST_MAX = 63206;

const missing = (message) => new ServerError(message, { status: 422, code: 'PUBLISH_ASSET_MISSING' });
const stale = () => new ServerError('The publishing kit was built from an earlier render — rebuild the kit before filling this draft', { status: 409, code: 'PUBLISH_KIT_STALE' });
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const titleCase = (name) => name.replace(/\S+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
const kitOf = (project) => (project?.publishKit && typeof project.publishKit === 'object' ? project.publishKit : {});

/** Refuse a kit whose master came from a different render than the project's current one. */
function requireFreshKit(project, kit) {
  if ((kit.master?.renderHistoryId ?? null) !== (project?.renderHistoryId ?? null)) throw stale();
}

const SUNO_SONG_URL = /^https:\/\/(?:www\.)?suno\.com\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const VERTICAL_NEEDS = 'Render a 9:16 social cut in the Final render step (or rebuild the publishing kit for a 16:9 render) first';
const RELEASE_VERTICAL_NEEDS = 'Build the publishing kit first: it makes the 9:16 cut';
const isVerticalCut = (e) => e?.status === 'complete' && e.aspect === '9:16' && e.filename;

/**
 * The vertical cuts a director can post (#10150), newest last: finished 9:16
 * excerpts flagged stale when the project changed since, plus the kit's
 * 9:16 encode while the kit is fresh. `layout` says whether a
 * cut was laid out at 9:16 ('native') or is the master fitted over a blurred
 * fill of itself ('fit', which reads as a square on a phone).
 */
function verticalCuts(project) {
  const kit = kitOf(project);
  const cuts = (project?.excerpts || []).filter(isVerticalCut)
    .map((e) => ({ id: e.id ?? null, filename: e.filename, startSec: e.startSec, endSec: e.endSec, leadSec: e.leadSec, layout: 'native', stale: musicVideoDependencyChanges(project, e.dependencies).length > 0 }));
  const crop = (kit.exports || []).find((e) => e.kind === 'vertical-9x16' && e.filename);
  if (crop && (kit.master?.renderHistoryId ?? null) === (project?.renderHistoryId ?? null)) {
    const layout = ['native', 'framed', 'crop'].includes(crop.layout) ? crop.layout : 'fit';
    cuts.unshift({ id: 'kit-vertical', filename: crop.filename, startSec: crop.startSec ?? 0, endSec: crop.endSec ?? 0, layout, stale: false });
  }
  return cuts;
}

function selectedNativeRender(project, options, target) {
  if (!nativeTargetUsesVideo(target, options)) return null;
  if (project.filmVersion) {
    const render = nativeRenderForTarget(project, target, options);
    if (!render) throw missing('Select a current native Film render for this destination. No alternate aspect will be cropped or padded automatically.');
    return render;
  }
  if (!options.releaseRenderId) return null;
  const render = releaseNativeRenders(project).find(candidate => candidate.renderHistoryId === options.releaseRenderId);
  if (!render) throw missing('That native render is not attached to this release. Choose another video.');
  const orientation = nativeOrientation(render);
  if (!orientation || !(render.durationSec > 0)) throw missing('Choose a native render with known dimensions and duration.');
  if (target === 'shorts' && (orientation === 'horizontal' || render.durationSec > 180)) throw missing('A YouTube Short needs a square or vertical render no longer than three minutes.');
  return render;
}

const nativeMedia = render => ({ dir: 'videos', name: render.source.filename });
const nativeCut = render => ({ filename: render.source.filename, startSec: 0, endSec: render.durationSec, layout: 'native' });

/** The cut the director picked (`options.cutId`), else the newest non-stale one; a stale pick is refused. */
function pickVerticalCut(project, options) {
  const cuts = verticalCuts(project);
  const wanted = text(options?.cutId);
  if (wanted) {
    const cut = cuts.find((c) => c.id === wanted);
    if (!cut) throw missing('That vertical cut no longer exists — pick another');
    if (cut.stale) throw new ServerError('That vertical cut was rendered before the project changed — render a fresh one', { status: 409, code: 'PUBLISH_CUT_STALE' });
    return cut;
  }
  const fresh = cuts.filter((c) => !c.stale);
  if (fresh.length) return fresh[fresh.length - 1];
  if (cuts.length) throw new ServerError('Every 9:16 cut was rendered before the project changed — render a fresh one', { status: 409, code: 'PUBLISH_CUT_STALE' });
  // A Film or Timeline release has no Final render step for rendering a cut.
  throw missing(project?.source?.timelineId ? RELEASE_VERTICAL_NEEDS : VERTICAL_NEEDS);
}

/** The full video's public link: the recorded YouTube post, else the one the director gave the kit. */
const fullVideoUrl = (kit) => releaseLinkUrl(kit, 'youtube');
// The X story reply's image: any gallery image (data/images), else a kit video frame.
const storyImageMedia = (options) => {
  if (options.storyImageFile) return { dir: 'images', name: options.storyImageFile };
  return options.storyImage ? { dir: 'videoThumbnails', name: options.storyImage } : null;
};
/** The Suno song a post links or plays: the director's pick, else the recorded Suno post, else the kit's song link. */
export const publishSongUrl = (project, options) =>
  releaseLinkUrl(kitOf(project), 'suno', { songUrl: text(options?.songUrl) });
const songUrl = (kit, options) => publishSongUrl({ publishKit: kit }, options);

function requireTitle(platform, title) {
  if (!title) throw missing(`Write the ${platform} title in the release copy first`);
  const max = PUBLISH_TITLE_LIMITS[platform];
  if (max && title.length > max) throw missing(`The ${platform} title is ${title.length} characters; the limit is ${max}`);
  return title;
}

/**
 * The release's other posts this one lists (unless the director turned
 * cross-links off), as `Label: url` lines missing from `base`, and every
 * target the finished post links (`carried`), which its record keeps.
 */
function otherPosts(kit, options, base, { exclude, always = [] }) {
  const links = crossLinksEnabled(kit) ? releaseLinks(kit, { exclude, songUrl: text(options?.songUrl) }) : [];
  const found = crossLinkLines(links, base);
  return { ...found, carried: [...always, ...found.carried, ...found.targets] };
}
const withLines = (body, lines) => [body, lines.join('\n')].filter(Boolean).join('\n\n');

function youtubeDescription(kit, options) {
  const copy = text(kit.copy?.youtube?.description);
  const links = otherPosts(kit, options, copy, { exclude: ['youtube'] });
  const body = withLines(copy, links.lines);
  // Hand-written timestamps already define chapters, even when the kit is opted in.
  const appendChapters = options.includeChapters === true && Array.isArray(kit.chapters) && kit.chapters.length && !/^\s*0{1,2}:00\s/m.test(body);
  const description = appendChapters ? withLines(body, ['Chapters', chaptersText(kit.chapters)]) : body;
  return { description, crossLinks: links.carried };
}

const SUNO_CAPTION_MAX = 500;
/** The Suno caption: the story's lead, the video, then the other posts while they fit (a link is never cut). */
function sunoCaption(kit, options, videoLabel) {
  const video = fullVideoUrl(kit);
  const tail = video ? `${videoLabel}: ${video}` : '';
  const lead = text(kit.copy?.youtube?.description).split(/\n\s*\n/)[0] || '';
  let caption = [lead.slice(0, Math.max(0, SUNO_CAPTION_MAX - tail.length - 1)), tail].filter(Boolean).join(' ');
  const links = otherPosts(kit, options, caption, { exclude: ['suno', 'youtube'], always: video ? ['youtube'] : [] });
  const carried = links.carried.filter((t) => !links.targets.includes(t));
  links.lines.forEach((line, i) => {
    if (caption.length + line.length + 1 > SUNO_CAPTION_MAX) return;
    caption = `${caption}\n${line}`;
    carried.push(links.targets[i]);
  });
  return { caption, crossLinks: carried };
}

// A typed "@" on Instagram opens the mention picker, which swallows the next word.
const instagramSafe = (caption) => caption.replace(/@(\w)/g, '$1');

/**
 * The publication's host from what the director typed: a bare name means
 * name.substack.com; a custom domain or a pasted URL keeps only its host.
 */
function substackPublication(value) {
  const address = text(value).toLowerCase().replace(/^https?:\/\//, '');
  // A share link (open.substack.com/pub/name/p/…) names the publication in its path.
  const shared = address.match(/^open\.substack\.com\/pub\/([a-z0-9-]{1,63})(?:[/?#]|$)/)?.[1];
  if (shared) return `${shared}.substack.com`;
  const host = address.split(/[/?#]/)[0];
  if (/^[a-z0-9-]{1,63}$/.test(host)) return `${host}.substack.com`;
  // substack.com itself (a profile link like substack.com/@name) is not a publication.
  if (/^(?:(?:www|open)\.)?substack\.com$/.test(host)) return null;
  return /^(?:[a-z0-9-]{1,63}\.)+[a-z]{2,}$/.test(host) ? host : null;
}

// The release cover: the composed cover art when there is one (already square,
// with the title set), else the kit's thumbnail (cut square at post time).
const releaseCover = (kit) => {
  if (kit.coverArt?.filename) return { dir: 'videoThumbnails', name: kit.coverArt.filename, square: true };
  return kit.thumbnail ? { dir: 'videoThumbnails', name: kit.thumbnail } : null;
};

// The thumbnail made under YouTube thumbnail when there is one, else the video frame picked (the best one, by default).
const youtubeThumbnailFile = (kit) => {
  if (kit.youtubeThumbnail?.filename) return { dir: 'videoThumbnails', name: kit.youtubeThumbnail.filename, made: true };
  return kit.thumbnail ? { dir: 'videoThumbnails', name: kit.thumbnail } : null;
};

function socialPost(target, label, limit) {
  return (project, kit, options = {}) => {
    const note = text(kit.copy?.[target]?.post);
    if (!note) throw missing(`Write the ${label} post in the release copy first`);
    const native = options.socialFormat === 'native';
    const url = fullVideoUrl(kit);
    if (!native && !url) throw missing('Post the full video to YouTube, add its link to the kit, or choose a native upload');
    const post = native || note.includes(url) ? note : withLines(note, [url]);
    if (post.length > limit) throw missing(`The ${label} post is ${post.length} characters; the limit is ${limit}`);
    if (!native) return { text: post, crossLinks: ['youtube'] };

    const chosen = selectedNativeRender(project, options, target);
    // The video runs past the song by its cold open and credits; the song length stands in only when unmeasured.
    const duration = chosen?.durationSec ?? releaseFrameMedia(project).durationSec ?? Number(project?.audioAnalysis?.durationSec);
    if (target === 'linkedin' && duration > LINKEDIN_VIDEO_MAX_SEC) {
      throw missing(`LinkedIn takes videos up to 15 minutes; this one is ${Math.ceil(duration / 60)}`);
    }
    return {
      video: chosen ? nativeMedia(chosen) : nativeVideo(project, kit, label), text: post, ...linksComment(kit, options, target),
      ...(target === 'facebook' && options.aiLabel === true ? { aiLabel: true } : {}),
    };
  };
}

/** The up-to-1080p social encode a native video post (LinkedIn, Facebook) uploads. */
function nativeVideo(project, kit, platform) {
  const clip = (kit.exports || []).find((e) => e.kind === 'x-1080p')?.filename;
  if (!clip) throw missing(`Build the publishing kit first — the ${platform} post uploads its up-to-1080p social encode`);
  requireFreshKit(project, kit);
  return { dir: 'videos', name: clip };
}

/**
 * A native video post's first comment (unless the director turned it off):
 * the full video and the song, then the release's other posts.
 */
function linksComment(kit, options, self) {
  if (options.linksComment === false) return { firstComment: null, crossLinks: [] };
  const lead = [
    fullVideoUrl(kit) ? { target: 'youtube', line: `Full video: ${fullVideoUrl(kit)}` } : null,
    songUrl(kit, options) ? { target: 'suno', line: `The song: ${songUrl(kit, options)}` } : null,
  ].filter(Boolean);
  const others = otherPosts(kit, options, '', { exclude: ['youtube', 'suno', self] });
  const lines = [...lead.map((l) => l.line), ...others.lines];
  return { firstComment: lines.join('\n') || null, crossLinks: [...lead.map((l) => l.target), ...others.carried] };
}

/**
 * The YouTube category a post names: Music for a music video, Film & Animation for a film release, and none
 * for another timeline's release, so the channel's own default stands.
 */
function youtubeCategory(project) {
  if (!project?.source?.timelineId) return { category: 'Music' };
  return project.source.kind === 'film' ? { category: 'Film & Animation' } : {};
}

function youtubeDisclosure(options) {
  const { youtubeAiDisclosure } = options;
  return youtubeAiDisclosure === 'yes' || youtubeAiDisclosure === 'no' ? { youtubeAiDisclosure } : {};
}

const BUILDERS = {
  youtube: (project, kit, options = {}) => {
    const chosen = selectedNativeRender(project, options, 'youtube');
    if (!chosen && !kit.master?.filename) throw missing('Build the publishing kit first — it names the final render to upload');
    if (!chosen) requireFreshKit(project, kit);
    const alternate = chosen && chosen.renderHistoryId !== project.renderHistoryId;
    return {
      video: chosen ? nativeMedia(chosen) : { dir: 'videos', name: kit.master.filename },
      title: requireTitle('youtube', text(destinationPublishTitle(project, 'youtube', kit))),
      ...youtubeDescription(kit, alternate ? { ...options, includeChapters: false } : options),
      ...youtubeDisclosure(options),
      tags: (kit.copy?.youtube?.tags || []).map(text).filter(Boolean),
      ...youtubeCategory(project),
      thumbnail: youtubeThumbnailFile(kit),
      captions: !alternate && kit.captionsFilename ? { dir: 'videos', name: kit.captionsFilename } : null,
    };
  },
  shorts: (project, kit, options = {}) => {
    const chosen = selectedNativeRender(project, options, 'shorts');
    const cut = chosen ? nativeCut(chosen) : ((!text(options.cutId) && shortsMasterChoice(project)) || pickVerticalCut(project, options));
    const url = fullVideoUrl(kit);
    const description = [text(kit.copy?.shorts?.description), url && !text(kit.copy?.shorts?.description).includes(url) ? `Full video: ${url}` : ''].filter(Boolean).join('\n\n');
    return { video: { dir: 'videos', name: cut.filename }, title: requireTitle('shorts', text(destinationPublishTitle(project, 'shorts', kit))), description, ...youtubeCategory(project), ...youtubeDisclosure(options), tags: [], thumbnail: null, captions: null };
  },
  tiktok: (project, kit, options = {}) => {
    const chosen = selectedNativeRender(project, options, 'tiktok');
    const cut = chosen ? nativeCut(chosen) : pickVerticalCut(project, options);
    const existingUrls = kit.posts?.tiktok?.url ? [kit.posts.tiktok.url] : [];
    return {
      video: { dir: 'videos', name: cut.filename },
      caption: text(kit.copy?.tiktok?.caption),
      coverAtSec: Math.max(0, (cut.endSec - cut.startSec) / 2),
      ...(options.aiLabel === true ? { aiLabel: true } : {}),
      ...(existingUrls.length ? { existingUrls } : {}),
    };
  },
  instagram: (project, kit, options = {}) => {
    const chosen = selectedNativeRender(project, options, 'instagram');
    const cut = chosen ? nativeCut(chosen) : pickVerticalCut(project, options);
    return { video: { dir: 'videos', name: cut.filename }, caption: instagramSafe(text(kit.copy?.instagram?.caption)), instagramShareToFacebook: (options.instagramShareToFacebook ?? kit.postOptions?.instagram?.instagramShareToFacebook) !== false, ...(options.aiLabel === true ? { aiLabel: true } : {}) };
  },
  x: (project, kit, options = {}) => {
    const hook = text(options.xFollowup ? options.xFollowupText : kit.copy?.x?.hook);
    const single = options.singlePost || options.xFollowup;
    if (options.xFollowup && !hook) throw missing('Write a separate caption for the single X follow-up.');
    if (!hook) throw missing('Write the X hook post in the release copy first');
    const chosen = selectedNativeRender(project, options, 'x');
    const clip = chosen ? chosen.source.filename : options.xAspect === '9:16'
      ? pickVerticalCut(project, options).filename
      : (kit.exports || []).find((e) => e.kind === 'x-1080p')?.filename;
    if (!clip) throw missing('Build the publishing kit first — the X post carries its up-to-1080p social encode');
    if (!chosen && options.xAspect !== '9:16') requireFreshKit(project, kit);
    const first = { text: hook, media: { dir: 'videos', name: clip } };
    const { xScheduleAt } = options;
    if (xScheduleAt && (!single || !(Date.parse(xScheduleAt) > Date.now()) || Date.parse(xScheduleAt) % 60000)) {
      throw missing('Choose a future time to the minute for a single X post.');
    }
    if (xScheduleAt && isLongXPost(hook)) throw missing(X_LONG_POST_SCHEDULE_MESSAGE);
    const posts = single ? [first] : [
      first,
      text(kit.copy?.x?.story) ? { text: text(kit.copy.x.story), media: storyImageMedia(options) } : null,
      text(options.prompt) ? { text: text(options.prompt), media: null } : null,
    ].filter(Boolean);
    if (posts.some(post => post.text.length > PUBLISH_X_POST_MAX)) throw missing(`An X post exceeds the ${PUBLISH_X_POST_MAX.toLocaleString('en-US')}-character limit. Shorten it explicitly before filling the draft.`);
    // X sends only the configured hook and replies, even when other platforms
    // automatically cross-link. Record links actually present in that copy.
    const links = releaseLinks(kit, { exclude: ['x'], songUrl: text(options.songUrl) });
    const crossLinks = crossLinkLines(links, posts.map(post => post.text).join('\n')).carried;
    return { posts, crossLinks, ...(xScheduleAt ? { xScheduleAt } : {}) };
  },
  linkedin: socialPost('linkedin', 'LinkedIn', LINKEDIN_POST_MAX),
  facebook: socialPost('facebook', 'Facebook', FACEBOOK_POST_MAX),
  reddit: (project, kit, options = {}) => {
    // r/aivideo is the default (#9307): a native video post, title + flair, no
    // body. Showcase posts to tool-support subs (r/ClaudeAI, r/SunoAI) landed poorly.
    const subreddit = (text(options.subreddit) || DEFAULT_SUBREDDIT).replace(/^\/?r\//i, '');
    if (!/^[A-Za-z0-9_]{2,21}$/.test(subreddit)) throw missing('Name the subreddit to post in');
    const kind = ['self', 'link', 'video'].includes(options.kind) ? options.kind : 'video';
    const title = requireTitle('reddit', text(destinationPublishTitle(project, 'reddit', kit)));
    // r/SunoAI removes song posts whose title doesn't open with the genre in brackets.
    if (subreddit.toLowerCase() === 'sunoai' && !/^\[[^\]]+\]/.test(title)) throw missing('r/SunoAI titles must start with the genre in brackets, e.g. [Electropop] Song Name');
    // r/aivideo removes posts whose title doesn't name the video.
    if (subreddit.toLowerCase() === 'aivideo' && project?.name && !title.toLowerCase().includes(String(project.name).toLowerCase())) {
      throw missing(`r/aivideo titles must include the video's name ("${project.name}")`);
    }
    let video = null;
    if (kind === 'video') {
      const chosen = selectedNativeRender(project, options, 'reddit');
      if (!chosen) {
        if (!kit.master?.filename) throw missing('Build the publishing kit first — a Reddit video post uploads the final render');
        requireFreshKit(project, kit);
      }
      video = chosen ? nativeMedia(chosen) : { dir: 'videos', name: kit.master.filename };
    }
    const url = kind === 'link' ? (text(options.url) || fullVideoUrl(kit)) : '';
    if (kind === 'link' && !url) throw missing('A Reddit link post needs the full video URL');
    return {
      subreddit, kind, title, body: kind === 'video' ? '' : text(kit.copy?.reddit?.body), url, video,
      flairId: text(options.flairId) || null, flairText: text(options.flairText) || null, firstComment: text(options.firstComment) || null,
    };
  },
  stackerNews: (project, kit, options = {}) => {
    const url = fullVideoUrl(kit);
    if (!url) throw missing('Stacker News posts link to the full video: publish to YouTube first, or add its URL to the kit');
    const territory = text(options.territory || 'art').replace(/^~/, '');
    if (!/^[A-Za-z0-9_]{1,32}$/.test(territory)) throw missing('Name the Stacker News territory');
    const copy = text(kit.copy?.stackerNews?.body);
    const links = otherPosts(kit, options, copy, { exclude: ['youtube', 'stackerNews'], always: ['youtube'] });
    return {
      territory, title: requireTitle('stackerNews', text(destinationPublishTitle(project, 'stackerNews', kit))), url, body: withLines(copy, links.lines),
      firstComment: text(options.firstComment) || null, crossLinks: links.carried,
    };
  },
  substack: (project, kit, options = {}) => {
    const publication = substackPublication(options.publication);
    if (!publication) throw missing('Name your Substack publication (name.substack.com) under Release destinations');
    const substackFormat = options.substackFormat ?? 'video';
    if (!['video', 'article'].includes(substackFormat)) throw missing('Choose a valid Substack post format');
    const native = substackFormat === 'video';
    const chosen = selectedNativeRender(project, options, 'substack');
    if (native && !/^[a-z0-9-]{1,63}\.substack\.com$/.test(publication)) {
      throw missing('For native video use the publication’s name.substack.com address; custom domains remain available in Article mode');
    }
    const videoUrl = native ? null : fullVideoUrl(kit);
    if (native && !chosen) {
      requireFreshKit(project, kit);
      if (!kit.master?.filename) throw missing('Build the publishing kit from the final render first');
    } else if (!native && !videoUrl) throw missing('Substack articles embed the full video: publish to YouTube first, or add its URL to the kit');
    const copy = text(kit.copy?.substack?.body);
    const body = { text: copy, ...otherPosts(kit, options, copy, { exclude: native ? ['substack'] : ['youtube', 'substack'], always: native ? [] : ['youtube'] }) };
    return {
      publication, substackFormat, ...(native ? { video: chosen ? nativeMedia(chosen) : { dir: 'videos', name: kit.master.filename } } : { videoUrl }),
      title: requireTitle('substack', text(destinationPublishTitle(project, 'substack', kit))),
      subtitle: text(kit.copy?.substack?.subtitle), body: withLines(body.text, body.lines), crossLinks: body.carried,
    };
  },
  substackNotes: (project, kit, options = {}) => {
    const format = options.substackNotesFormat ?? 'video';
    if (!['video', 'link'].includes(format)) throw missing('Choose a valid Substack Notes format');
    const caption = text(kit.copy?.substackNotes?.caption);
    if (!caption) throw missing('Write the Substack Notes caption in the release copy first');
    const linkTarget = releaseLinkUrl(kit, 'substack') ? 'substack' : releaseLinkUrl(kit, 'youtube') ? 'youtube' : null;
    const url = linkTarget && releaseLinkUrl(kit, linkTarget);
    if (format === 'link' && !url) throw missing('Publish the full release on Substack or YouTube and record its link first');
    const includeLink = url && (format === 'link' || crossLinksEnabled(kit));
    const links = includeLink ? crossLinkLines([{ target: linkTarget, label: 'Full release', url }], caption) : { lines: [], carried: [], targets: [] };
    let video = null;
    if (format === 'video') {
      const chosen = selectedNativeRender(project, options, 'substackNotes');
      const cut = chosen ? nativeCut(chosen) : pickVerticalCut(project, options);
      if (cut.endSec - cut.startSec > 300) throw missing('Substack Notes videos must be 5 minutes or shorter; choose a shorter cut');
      video = { dir: 'videos', name: cut.filename };
    }
    return { format, caption: withLines(caption, links.lines), video, expectedAccount: text(options.expectedAccount) || null, crossLinks: [...links.carried, ...links.targets] };
  },
  suno: (project, kit, options = {}) => {
    const song = songUrl(kit, options);
    // The adapter finds the song's own menu by its id, so the URL must carry it.
    if (!/^https:\/\/(www\.)?suno\.com\/song\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(song)) throw missing('Give the Suno song URL to publish (suno.com/song/… or a suno.com/s/… share link)');
    return { songUrl: song, ...sunoCaption(kit, options, crossLinkVideoLabel(project)), cover: releaseCover(kit), pin: options.pin !== false };
  },
  // A Suno Hook (#10375): the vertical cut set to a window of the project's song.
  sunoHook: (project, kit, options = {}) => {
    const song = songUrl(kit, options);
    const songId = song.match(SUNO_SONG_URL)?.[1]?.toLowerCase();
    if (!songId) throw missing('Give the Suno song URL the Hook plays (suno.com/song/… or a suno.com/s/… share link)');
    const cut = pickVerticalCut(project, options);
    const caption = text(kit.copy?.sunoHook?.caption) || text(kit.copy?.tiktok?.caption) || text(kit.copy?.shorts?.description).slice(0, 300);
    const duration = Number(project?.audioAnalysis?.durationSec);
    if (!Number.isFinite(duration) || duration <= 0) throw missing('Analyze the song audio first so the Suno Hook window can be checked against its duration');
    // The kit vertical and an imported whole video are on the final's clock, where the song opens
    // `leadSec` in (the import records its own); Review cuts are already song time.
    const leadSec = Number.isFinite(cut.leadSec) ? cut.leadSec : cut.id === 'kit-vertical' ? Math.max(0, Number(options.leadSec) || 0) : 0;
    const songSec = round3((Number(cut.startSec) || 0) - leadSec);
    if (leadSec && songSec < 0) throw missing('This cut opens before the song. Choose Hook slice or Song only and rebuild the publishing kit.');
    const startSec = Math.max(0, songSec);
    const latestStart = latestSunoHookStartSec(duration);
    // Keep the rendered video and its audio together. A 60-second window must
    // fit; for shorter songs, only zero is eligible. Never shift only the audio.
    if (startSec > latestStart) {
      // A kit built before Suno Hook was turned on (or before the kit chose its cut for one) may hold a late window a rebuild replaces.
      const rebuild = cut.id === 'kit-vertical' && kitCutWindows(project, { sunoHook: true }).vertical?.startSec <= latestStart;
      throw missing(`This cut starts at ${clock(startSec)}, after the latest Suno Hook window start ${clock(latestStart)}. ${rebuild ? 'Rebuild the publishing kit: it cuts a window a Hook can play' : 'Choose or render an earlier 9:16 cut'}`);
    }
    return {
      video: { dir: 'videos', name: cut.filename }, songUrl: song, songId, title: text(project?.name),
      durationSec: duration,
      // The audio window opens where the cut's own audio does.
      startSec,
      cutLayout: cut.layout,
      caption, showLyrics: options.showLyrics === true,
    };
  },
  // The song as a single for Spotify and the other stores. The service adds the
  // project's source audio; the cover is the kit's cover art, else its thumbnail cut square.
  distrokid: (project, kit, options = {}) => {
    const title = text(project?.source?.timelineId ? project.songTitle : project?.name);
    if (project?.source?.timelineId && !title) throw missing('Choose the soundtrack to distribute under Release destinations first');
    if (!title) throw missing('Name the project first: it is the song title in the stores');
    const artist = text(options.artistName);
    if (!artist) throw missing('Give the artist name the song is released under (or set it as the DistroKid account under Release destinations)');
    const songwriter = { first: text(options.songwriterFirst), last: text(options.songwriterLast) };
    if (!songwriter.first || !songwriter.last) throw missing("DistroKid needs the songwriter's real first and last name");
    const cover = releaseCover(kit);
    if (!cover) throw missing('Make the cover art in the publishing kit first (or pick a thumbnail)');
    const releaseDate = text(options.releaseDate);
    if (releaseDate && !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) throw missing('Give the release date as YYYY-MM-DD');
    const hasLyrics = (project?.lyricCues || []).some((cue) => text(cue?.text));
    const instrumental = typeof options.instrumental === 'boolean' ? options.instrumental : !hasLyrics;
    const suggested = suggestDistrokidGenres(project);
    const genre = text(options.genre) || suggested.primary;
    const secondary = text(options.secondaryGenre) || suggested.secondary;
    const fullName = `${songwriter.first} ${songwriter.last}`;
    // The store preview (and TikTok clip) opens on the song's strongest hook.
    // A pick at 0:00 (no hook signal, or a song too short to choose) says
    // nothing DistroKid's own default doesn't, so the question stays untouched.
    const hookSec = suggestSocialCuts(project, { count: 1 })[0]?.startSec;
    const previewStartSec = Number.isFinite(options.previewStartSec) ? options.previewStartSec : (hookSec > 0 ? hookSec : null);
    return {
      title, artist, songwriter, releaseDate: releaseDate || null,
      songwriterRole: options.songwriterRole || (instrumental ? 'music' : 'both'),
      explicit: options.explicit === true,
      instrumental,
      ai: { lyrics: options.aiLyrics === true, music: options.aiMusic !== false, vocals: options.aiVocals !== false },
      genre: genre || null,
      secondaryGenre: secondary && secondary !== genre ? secondary : null,
      language: text(options.language) || 'English',
      // DistroKid title-cases names unless told the capitalization is deliberate ("atomantic", "DJ Example").
      preserveCaps: typeof options.preserveCaps === 'boolean' ? options.preserveCaps : artist !== titleCase(artist),
      // Store profiles: a first release asks for new ones; otherwise the director links the existing ones.
      newArtistProfile: options.newArtistProfile === true,
      fillMandatoryChecks: options.fillMandatoryChecks === true,
      // Apple Music requires a performer and a producer credit (real names).
      credits: {
        performer: text(options.performerName) || fullName,
        performerRole: text(options.performerRole) || 'Other instrument',
        producer: text(options.producerName) || fullName,
      },
      previewStartSec: previewStartSec != null ? Math.max(0, Math.floor(previewStartSec)) : null,
      cover,
    };
  },
};

/** The payload one platform posts, or a 422 naming the first missing piece. */
export function buildPublishPayload(platform, project, options = {}) {
  const build = BUILDERS[platform];
  if (!build) throw new ServerError(`Unknown publish target: ${platform}`, { status: 400, code: 'VALIDATION_ERROR' });
  const payload = build(project, kitOf(project), options || {});
  const selected = selectedNativeRender(project, options || {}, platform);
  return selected ? { ...payload, nativeRender: selected } : payload;
}

const clock = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const yesNo = (v) => (v ? 'Yes' : 'No');

/** The 9:16 cut a payload posts, in words ("9:16 cut 0:40–1:10"). */
function cutLabel(project, video) {
  const cut = verticalCuts(project).find((c) => c.filename === video?.name);
  return cut ? `${cut.id === 'kit-vertical' ? `Kit vertical (${cut.layout})` : '9:16 cut'} ${clock(cut.startSec)}–${clock(cut.endSec)}` : '9:16 cut';
}

/**
 * What one platform's post will say, as `[{ label, text }]` rows the director
 * reads before Fill draft: every word PortOS types (titles, captions, the
 * links it adds, the chapters it appends) and which file goes with it. Built
 * from the same payload Fill draft posts, so the two cannot disagree.
 */
export function publishPreviewParts(platform, project, payload) {
  const rows = [];
  const add = (label, value) => { if (value != null && value !== '') rows.push({ label, text: String(value) }); };
  const p = payload || {};
  switch (platform) {
    case 'youtube':
      add('Video', 'The final render');
      add('Title', p.title); add('Description', p.description);
      add('Tags', p.tags?.length ? p.tags.join(', ') : 'None');
      add('Thumbnail', p.thumbnail ? (p.thumbnail.made ? 'The one made under YouTube thumbnail' : 'The video frame picked under YouTube thumbnail') : 'None');
      add('Captions', p.captions ? 'Lyric captions (SRT)' : 'None');
      break;
    case 'shorts': {
      const master = shortsMasterChoice(project);
      add('Video', master && master.filename === p.video?.name ? shortsMasterLabel(master) : cutLabel(project, p.video));
      add('Title', p.title); add('Description', p.description);
      break;
    }
    case 'tiktok':
    case 'instagram':
      add('Video', cutLabel(project, p.video)); add('Caption', p.caption || '(empty)');
      add('AI disclosure', p.aiLabel === true ? 'Apply creator label' : 'Leave unchanged; review on platform before posting');
      if (platform === 'instagram') add('Share to Facebook', p.instagramShareToFacebook !== false ? 'On, if connected (verify in the Instagram composer)' : 'Off for this reel (verify in the Instagram composer)');
      break;
    case 'x':
      (p.posts || []).forEach((post, i) => {
        const encode = project.publishKit?.exports?.find(e => e.filename === post.media?.name && e.kind === 'x-1080p');
        const video = post.media?.dir === 'videos';
        const media = video ? ` · with ${p.nativeRender ? nativeRenderLabel(p.nativeRender) : encode ? publishExportLabel(encode) : cutLabel(project, post.media)}` : post.media ? ' · with an image' : '';
        add(i === 0 ? `Post${media}` : `Reply ${i}${media}`, post.text);
      });
      break;
    case 'linkedin':
    case 'facebook':
      if (p.video) add('Video', publishExportLabel((project.publishKit?.exports || []).find((e) => e.filename === p.video?.name)));
      add('Post', p.text);
      if (platform === 'facebook' && p.video) add('AI disclosure', p.aiLabel === true ? 'Apply creator label' : 'Leave unchanged; review on platform before posting');
      add(platform === 'facebook' ? 'First comment (you press Enter)' : 'First comment (you press Comment)', p.firstComment);
      break;
    case 'reddit':
      add('Where', `r/${p.subreddit}`);
      add('Type', { video: p.nativeRender ? 'Native video upload' : 'Video upload (the final render)', self: 'Text post', link: 'Link post' }[p.kind]);
      add('Title', p.title); add('Body', p.body); add('Link', p.url); add('First comment', p.firstComment);
      break;
    case 'stackerNews':
      add('Where', `~${p.territory}`); add('Title', p.title); add('Link', p.url); add('Body', p.body); add('First comment', p.firstComment);
      break;
    case 'substack':
      add('Publication', p.publication); add('Post format', p.substackFormat === 'video' ? 'Native video' : 'Article with YouTube embed'); add('Video at the top', p.video?.name || p.videoUrl); add('Title', p.title); add('Subtitle', p.subtitle); add('Body', p.body);
      add('Saved as', 'A draft in Substack (you choose who gets it)');
      break;
    case 'substackNotes':
      add('Profile to verify', p.expectedAccount ? `@${p.expectedAccount}` : 'Your active Substack profile'); add('Note', p.caption); add('Video', p.video ? cutLabel(project, p.video) : 'Link-only note');
      add('Posting', 'Review the active profile and post manually in Notes');
      break;
    case 'suno':
      add('Song', p.songUrl); add('Caption', p.caption || '(empty)');
      add('Cover', p.cover ? (p.cover.square ? 'The cover art' : 'The thumbnail, cut square') : 'None');
      add('Pin to profile', yesNo(p.pin));
      break;
    case 'sunoHook':
      add('Song', p.songUrl); add('Video', cutLabel(project, p.video));
      add('Song window', `From ${clock(p.startSec)}`);
      add('Caption', p.caption || '(empty)'); add("Suno's lyrics", p.showLyrics ? 'Shown' : 'Hidden');
      break;
    case 'distrokid': {
      const ai = [p.ai?.music && 'music', p.ai?.vocals && 'all of the audio', p.ai?.lyrics && 'lyrics'].filter(Boolean);
      add('Song title', p.title); add('Artist', p.artist);
      add('Songwriter', `${p.songwriter?.first} ${p.songwriter?.last} (${{ both: 'music and lyrics', music: 'music', lyrics: 'lyrics' }[p.songwriterRole] || p.songwriterRole})`);
      add('Release date', p.releaseDate || 'As soon as possible');
      add('Genre', [p.genre || 'Not picked', p.secondaryGenre].filter(Boolean).join(' · '));
      add('Language', p.language);
      add('Explicit', yesNo(p.explicit)); add('Instrumental', yesNo(p.instrumental));
      add('Made with AI', ai.length ? ai.join(', ') : 'Nothing');
      add('Mandatory checkboxes', p.fillMandatoryChecks ? 'Check the five standard acknowledgments when applicable' : 'Leave for manual review');
      add('Apple credits', `Performer ${p.credits?.performer}${p.credits?.performerRole ? ` (${p.credits.performerRole})` : ''} · Producer ${p.credits?.producer}`);
      add('Cover', p.cover?.square ? 'The cover art' : 'The thumbnail, cut square');
      if (p.previewStartSec != null) add('Store preview from', clock(p.previewStartSec));
      break;
    }
    default:
      break;
  }
  if (platform === 'youtube' || platform === 'shorts') {
    add('Category', p.category);
    add('AI disclosure', p.youtubeAiDisclosure ? yesNo(p.youtubeAiDisclosure === 'yes') : 'Leave unchanged in YouTube Studio');
  }
  if (p.nativeRender) {
    // The exact source replaces any generic master/cut description in the review.
    const label = nativeRenderLabel(p.nativeRender);
    const index = rows.findIndex(row => row.label === 'Video' || row.label === 'Video at the top');
    if (index >= 0) rows[index].text = label;
    else rows.unshift({ label: 'Video', text: label });
  }
  return rows;
}
