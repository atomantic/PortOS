/**
 * The server's static asset mounts, as data, plus the terminator that stops a
 * server-owned path from being answered with the SPA index.
 *
 * One table iterated by the mounter and read as data by the guard. The route
 * strings live in `assetRoutePrefixes.js` beside the namespaces the terminator
 * closes, so a new server prefix is one edit.
 *
 * `dir` is a thunk: `wrWorksDir()` derives its path at call time, and a test that
 * re-roots `PATHS.data` needs every entry to resolve after the mock, not at import.
 */
import { isTimelineImportWorkId } from '../lib/film/timelineImportIdentity.js';
import express from '../lib/http/index.js';
import { contentType, parseOriginalUrl } from '../lib/http/protocol.js';
import { extname, join } from 'node:path';
import { z } from '../lib/schema/index.js';
import { readFile } from 'node:fs/promises';
import { PATHS } from '../lib/fileUtils.js';
import { UUID_RE } from '../lib/fileCore.js';
import { isTopLevelEntryName } from '../lib/pathSafety.js';
import { hasAmbiguousSegment } from '../lib/apiAccessPolicy.js';
import { stripImageSidecarLocalBytes } from '../lib/assetHash.js';
import { ServerError, sendErrorResponse } from '../lib/errorHandler.js';
import { ASSET_ROUTE_PREFIXES, SERVER_OWNED_PREFIXES } from '../lib/assetRoutePrefixes.js';
import { wrWorksDir, WORK_ID_RE } from './writersRoom/_shared.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { ensureImageCover, ensureImageThumbnail, ensureVideoPosterThumbnail } from '../lib/image/imageThumbnail.js';
import { requireHostControl } from './authGate.js';
import { PEER_API_SURFACE } from '../lib/apiAccessPolicy.js';

// `acceptRanges` is set explicitly: the peer-sync receiver (services/sharing/peerSync.js)
// relies on HTTP Range to resume partial asset downloads.
const ASSET_STATIC_OPTS = {
  acceptRanges: true,
  setHeaders: (res, filePath) => {
    if (res.locals.assetDownload) res.attachment(filePath);
    // A peer can supply asset bytes. Keep even a directly opened HTML/SVG file
    // from executing with the PortOS origin's host-control privileges.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Audio/video are never rendered as documents (nosniff pins the type), and WebKit
    // (iPad Safari) refuses to play media served with a `sandbox` CSP, so leave it off them.
    // The static server sets Content-Type only after this hook, so derive it from the
    // same extension lookup it uses rather than reading the header.
    if (/^(?:audio|video)\//.test(contentType(extname(filePath)) || '')) return;
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self'; style-src 'unsafe-inline'");
  },
};
const IMAGE_THUMBNAIL_STATIC_OPTS = { ...ASSET_STATIC_OPTS, maxAge: 24 * 60 * 60 * 1000 };

const assetDownloadQuerySchema = z.object({ download: z.literal('1').optional() }).passthrough();
const markDownloadRequest = (req, res, next) => {
  const query = assetDownloadQuerySchema.safeParse(req.query);
  // Set attachment headers only when a local file or hosted stream succeeds,
  // so a missing/invalid asset still returns the ordinary error response.
  res.locals.assetDownload = query.success && query.data.download === '1';
  next();
};

// Vite names everything under `dist/assets/` by content hash, so those bytes
// never change under a URL (the `no-cache` index.html points at new names after a
// rebuild): `immutable` plus a one-year ceiling avoids a conditional GET per chunk
// per load. The rest of `dist/` is `client/public/` copied under STABLE names
// (`sw.js`, `manifest.json`, `fonts/`...), whose bytes can change, so those keep
// the default and revalidate by ETag.
const IMMUTABLE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
const CLIENT_ASSET_STATIC_OPTS = { immutable: true, maxAge: IMMUTABLE_MAX_AGE_MS, index: false };

// Federation may pull draft prose and the three authored bible siblings only.
// Metadata/import backups and regenerable analysis snapshots stay inaccessible.
const writersRoomAssetsOnly = (req, res, next) => {
  if (hasAmbiguousSegment(parseOriginalUrl(req)?.pathname ?? req.path)) return res.status(404).end();
  if (req.portosAuthContext?.method === 'peer') {
    let workId;
    try { workId = decodeURIComponent(req.path.split('/')[1] || ''); }
    catch { return res.status(404).end(); }
    if (isTimelineImportWorkId(workId)) return res.status(404).end();
  }
  const draft = /^\/[^/]+\/drafts\/[^/]+\.md$/.test(req.path);
  const bibleMatch = /^\/([^/]+)\/(characters|places|objects)\.json$/.exec(req.path);
  const bible = bibleMatch && WORK_ID_RE.test(bibleMatch[1]);
  if (!draft && !bible) return res.status(404).end();
  next();
};

// Only player assets belong on this mount. A training run's metadata and
// weights stay off the static surface, and source recordings require an operator.
const voiceProfilesGate = (req, res, next) => {
  if (hasAmbiguousSegment(parseOriginalUrl(req)?.pathname ?? req.path)) return res.status(404).end();
  // Consented performer voice clones: every playable file needs host authority,
  // matching the gated `GET /api/voice/profiles*` listing.
  const hostOnly = () => requireHostControl(req, res, () => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
  if (/^\/[^/]+\/benchmarks\/v\d+\/[^/]+\.wav$/.test(req.path)) return hostOnly();

  const audition = /^\/[^/]+\/fine-tune\/([^/]+)\/[^/]+\/audition\.wav$/.exec(req.path);
  if (audition && UUID_RE.test(audition[1])) return hostOnly();

  const source = /^\/[^/]+\/source\/([^/]+)$/.exec(req.path);
  if (source && /\.(wav|mp3|flac|m4a)$/i.test(source[1])) return hostOnly();
  return res.status(404).end();
};

// The importer publishes finalized files by basename. Dotfiles and in-progress
// writes stay private even when an operator can read the finished attachments.
const brainImportsGate = (req, res, next) => {
  if (hasAmbiguousSegment(parseOriginalUrl(req)?.pathname ?? req.path)) return res.status(404).end();
  let name;
  try {
    name = decodeURIComponent(req.path.slice(1));
  } catch {
    return res.status(404).end();
  }
  if (!isTopLevelEntryName(name) || name.startsWith('.') || /\.part(?:[. ]*$|:)/i.test(name)) {
    return res.status(404).end();
  }
  return requireHostControl(req, res, () => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
};

// LoRA training datasets are machine-local, user-uploaded source photos and their
// caption files. Every file on this mount needs host authority; nothing is served to peers
// or password-free remote callers.
const loraDatasetsGate = (req, res, next) => {
  if (hasAmbiguousSegment(parseOriginalUrl(req)?.pathname ?? req.path)) return res.status(404).end();
  return requireHostControl(req, res, () => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
};

// Every `/data/*` mount a paired peer may read (PEER_API_SURFACE) honors the same
// per-peer sharing consent as `/api/peer-sync/*`. Only a peer-credentialed caller is
// checked, so operators, sessions and password-free local access are unaffected.
// Writers Room drafts gate on their record category; media mounts serve assets of many
// record kinds (gallery, universes, projects), so they require outbound sharing only.
const PEER_PULL_KINDS = { '/data/writers-room/works': 'writersRoomWork' };
const PEER_DATA_MOUNTS = new Set(PEER_API_SURFACE
  .map(({ prefix }) => prefix)
  .filter((prefix) => prefix?.startsWith('/data/'))
  .map((prefix) => prefix.replace(/\/$/, '')));

// The peer-hosting and pull-authorization subtrees load on the first request that needs them,
// keeping them off the boot closure. A failed import rejects the async handler, which the
// router forwards to the error middleware like any other handler failure.
const hostedAssetFallback = (mount) => {
  let handler = null;
  return async (req, res, next) => {
    handler ??= (await import('./peer/peerHostedMedia.js')).hostedAssetFallback(mount);
    return handler(req, res, next);
  };
};

const peerPullGate = (route) => async (req, res, next) => {
  if (req.portosAuthContext?.method !== 'peer') return next();
  const { authorizePeerPull } = await import('./sharing/peerPullAuthorization.js');
  await authorizePeerPull(req, { recordKind: PEER_PULL_KINDS[route] ?? null, route, alwaysEnforce: true }).then(() => next(), next);
};

// Keyed by route so the mount ORDER stays owned by `ASSET_ROUTE_PREFIXES`. A key
// missing there would never be mounted, so `assetMounts.test.js` pins the two together.
const ASSET_DIRS = {
  '/data/images': () => PATHS.images,
  '/data/image-thumbnails': () => PATHS.imageThumbnails,
  '/data/image-covers': () => PATHS.imageCovers,
  '/data/image-refs': () => PATHS.imageRefs,
  '/data/lora-datasets': () => PATHS.loraDatasets,
  '/data/videos': () => PATHS.videos,
  '/data/video-thumbnails': () => PATHS.videoThumbnails,
  '/data/video-poster-thumbnails': () => PATHS.videoPosterThumbnails,
  '/data/sprites': () => PATHS.sprites,
  '/data/image-to-3d': () => PATHS.imageTo3d,
  '/data/audio': () => PATHS.audio,
  '/data/models': () => PATHS.models,
  '/data/voice-profiles': () => PATHS.voiceProfiles,
  '/data/music': () => PATHS.music,
  '/data/brain-imports': () => PATHS.brainImportAssets,
  // Federation pulls draft prose bodies peer→peer by nested path from this mount.
  '/data/writers-room/works': wrWorksDir,
};

// Only flat WebP names are valid. The helper also checks the source before an
// existing derivative can be served.
// `cacheControl` is omitted for video posters: a re-picked frame rewrites the same name, so
// those tiles must revalidate (ETag) instead of holding a day-old derivative.
const thumbnailGate = (ensure, { hostedRoute, cacheControl }) => async (req, res, next) => {
  if (!/^\/[A-Za-z0-9][A-Za-z0-9._-]*\.webp$/i.test(req.path)) return res.status(404).end();
  const ready = await ensure(req.path.slice(1));
  // No local source: for gallery images a peer hosting the collection image serves its own thumbnail.
  if (!ready) {
    if (!hostedRoute) return res.status(404).end();
    return hostedAssetFallback(hostedRoute)(req, res, () => res.status(404).end());
  }
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  next();
};
const imageThumbnailGate = thumbnailGate(ensureImageThumbnail, { hostedRoute: '/data/image-thumbnails', cacheControl: 'public, max-age=86400' });
const imageCoverGate = thumbnailGate(ensureImageCover, { hostedRoute: '/data/image-covers', cacheControl: 'public, max-age=86400' });
const videoPosterThumbnailGate = thumbnailGate(ensureVideoPosterThumbnail, {});

// A gallery sidecar carries this machine's own fields (hide state, a pending
// delete, the supplying peer), which never go to a peer or anyone else reading
// it from the mount. A sidecar without them is served as-is by the static mount.
// Every name a gallery image may have (spaces, `+`, non-ASCII...) is gated: the
// decoded path must name one entry, the same check gallery names pass (#14064).
// Anything else falls through to the static mount, which refuses traversal.
function sidecarNameOf(path) {
  let name;
  try {
    name = decodeURIComponent(path.slice(1));
  } catch {
    return null;
  }
  return isTopLevelEntryName(name) && name.toLowerCase().endsWith('.metadata.json') ? name : null;
}

const imageSidecarGate = async (req, res, next) => {
  if (hasAmbiguousSegment(parseOriginalUrl(req)?.pathname ?? req.path)) return res.status(404).end();
  const name = (req.method === 'GET' || req.method === 'HEAD') ? sidecarNameOf(req.path) : null;
  if (!name) return next();
  const raw = await readFile(join(PATHS.images, name)).catch(() => null);
  const shared = raw === null ? raw : stripImageSidecarLocalBytes(raw);
  if (shared === raw) return next();
  ASSET_STATIC_OPTS.setHeaders(res, name);
  res.type('application/json').send(shared);
};

// Mounts whose files a peer may host instead of copying (peerHostedMedia.js).
const HOSTED_FALLBACK_ROUTES = new Set(['/data/images', '/data/videos', '/data/video-thumbnails', '/data/image-refs', '/data/audio', '/data/models']);

const ASSET_GATES = {
  '/data/images': imageSidecarGate,
  '/data/image-thumbnails': imageThumbnailGate,
  '/data/image-covers': imageCoverGate,
  '/data/video-poster-thumbnails': videoPosterThumbnailGate,
  '/data/voice-profiles': voiceProfilesGate,
  '/data/brain-imports': brainImportsGate,
  '/data/lora-datasets': loraDatasetsGate,
  '/data/writers-room/works': writersRoomAssetsOnly,
};

/** The routes `ASSET_DIRS` knows a directory for — exported so a key that never
 *  reaches `ASSET_ROUTE_PREFIXES` (and is therefore never mounted) fails a test
 *  instead of silently not being served. */
export const __ASSET_DIR_ROUTESForTests = Object.keys(ASSET_DIRS);

/** Every asset mount as `{ route, dir, gate? }`, in mount order. */
export const ASSET_MOUNTS = ASSET_ROUTE_PREFIXES.map((route) => ({
  route,
  dir: ASSET_DIRS[route],
  gate: ASSET_GATES[route],
}));

/**
 * A `spaPaths` entry as a predicate over a REQUEST path. An entry is a route
 * PATTERN (`/data/:category`), so literal comparison would 404 concrete paths.
 */
function toRouteMatcher(pattern) {
  const source = pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return '[^/]+';
      if (segment === '*') return '.*';
      return escapeRegExp(segment);
    })
    .join('/');
  const regex = new RegExp(`^${source}$`);
  return (path) => regex.test(path);
}

/**
 * Mount every asset route, then close each server-owned namespace with a 404.
 *
 * The SPA fallback skips a request only when its path carries a file extension,
 * so an EXTENSIONLESS server path (`/data/image-to-3d/<id>/model`, a mistyped
 * `/api/…`) would otherwise get index.html with a 200 (#4688). The 404 uses
 * `sendErrorResponse` for the standard envelope.
 *
 * `ownedPrefixes` is overridable so a test can exercise other `spaPaths` shapes.
 */
export function mountAssetRoutes(app, ownedPrefixes = SERVER_OWNED_PREFIXES) {
  ASSET_MOUNTS.forEach(({ route, dir, gate }) => {
    const options = route === '/data/image-thumbnails' || route === '/data/image-covers' ? IMAGE_THUMBNAIL_STATIC_OPTS : ASSET_STATIC_OPTS;
    const peerGate = PEER_DATA_MOUNTS.has(route) ? [peerPullGate(route)] : [];
    app.use(route, ...peerGate, ...(gate ? [gate] : []), markDownloadRequest, express.static(dir(), options));
    // Media a `host`-mode peer keeps: local file absent → stream from the peer.
    if (HOSTED_FALLBACK_ROUTES.has(route)) app.use(route, hostedAssetFallback(route));
  });
  ownedPrefixes.forEach(({ prefix, spaPaths }) => {
    const spaMatchers = spaPaths.map(toRouteMatcher);
    app.use(prefix, (req, res, next) => {
      // Trailing slash stripped: `express.static` 301s a directory request to
      // `/data/images/`, which lands back here.
      const path = (prefix + (req.path === '/' ? '' : req.path)).replace(/\/+$/, '') || prefix;
      if (spaMatchers.some((matches) => matches(path))) return next();
      return sendErrorResponse(res, new ServerError('Not found', { status: 404 }));
    });
  });
}

/**
 * Serve the built client (`client/dist`) in two tiers — see
 * `CLIENT_ASSET_STATIC_OPTS`: the content-hashed `/assets/**` as immutable, and
 * everything else in `dist/` with serve-static's revalidate-per-load default.
 *
 * `index: false` keeps `/` reaching the SPA fallback in `server/index.js`, which
 * serves the build-id-stamped index.html with `no-cache`. A chunk the current
 * build no longer ships falls through to that fallback's extension guard, which
 * 404s; the client's stale-chunk reload relies on that 404.
 */
export function mountClientDist(app, distDir) {
  app.use('/assets', express.static(join(distDir, 'assets'), CLIENT_ASSET_STATIC_OPTS));
  app.use(express.static(distDir, { index: false }));
}

// Explorer and Media Annotate use filenames as route parameters. A reload or a
// shared link needs the client shell even though the last segment has a suffix.
export function isClientPage(path) {
  return !/\.\w+$/.test(path)
    || path.endsWith('.html')
    || /^\/explorer\/[^/]+\.(?:png|jpe?g|webp|gif)$/i.test(path)
    || /^\/media\/annotate\/[^/]+$/.test(path);
}
