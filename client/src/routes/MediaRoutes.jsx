import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';
import RedirectWithSearch from './RedirectWithSearch';
import UniverseRouteRedirect from './UniverseRouteRedirect';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const MediaGen = lazyWithReload(() => import('../pages/MediaGen'));
const ImageGen = lazyWithReload(() => import('../pages/ImageGen'));
const VideoGen = lazyWithReload(() => import('../pages/VideoGen'));
const RunwayCreative = lazyWithReload(() => import('../pages/RunwayCreative'));
const AvatarStudio = lazyWithReload(() => import('../pages/AvatarStudio'));
const GifGen = lazyWithReload(() => import('../pages/GifGen'));
const PromptFromMediaPage = lazyWithReload(() => import('../pages/PromptFromMediaPage'));
const MediaHistory = lazyWithReload(() => import('../pages/MediaHistory'));
const MediaAnnotate = lazyWithReload(() => import('../pages/MediaAnnotate'));
const FootageArchive = lazyWithReload(() => import('../pages/FootageArchive'));
const MediaCollections = lazyWithReload(() => import('../pages/MediaCollections'));
const MediaCollectionDetail = lazyWithReload(() => import('../pages/MediaCollectionDetail'));
const MediaCollectionSyncView = lazyWithReload(() => import('../pages/MediaCollectionSyncView'));
const VideoTimeline = lazyWithReload(() => import('../pages/VideoTimeline'));
const VideoTimelineEditor = lazyWithReload(() => import('../pages/VideoTimelineEditor'));

// Everything under `/media/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function MediaRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route path="/" element={<MediaGen />}>
          <Route index element={<RedirectWithSearch to="/media/image" />} />
          <Route path="image" element={<ImageGen />} />
          <Route path="video" element={<VideoGen />} />
          <Route path="runway" element={<RunwayCreative />} />
          <Route path="avatar-studio" element={<AvatarStudio />} />
          <Route path="gif" element={<GifGen />} />
          <Route path="gif/:videoId" element={<GifGen />} />
          <Route path="prompt" element={<PromptFromMediaPage />} />
          <Route path="prompt/:examinationId" element={<PromptFromMediaPage />} />
          <Route path="gallery" element={<MediaHistory key="gallery" galleryRoute />} />
          <Route path="history" element={<MediaHistory key="history" />} />
          <Route path="annotate" element={<MediaAnnotate />} />
          <Route path="annotate/:mediaKey" element={<MediaAnnotate />} />
          <Route path="archive" element={<FootageArchive />} />
          <Route path="collections" element={<MediaCollections />} />
          <Route path="collections/:id" element={<MediaCollectionDetail />} />
          <Route path="collections/:id/sync" element={<MediaCollectionSyncView />} />
          <Route path="timeline" element={<VideoTimeline />} />
          <Route path="timeline/:projectId" element={<VideoTimelineEditor />} />
          <Route path="universe-builder/:universeId/canon" element={<UniverseRouteRedirect fromPrefix={/^\/media\/universe-builder/} to="/universes" />} />
        </Route>
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
