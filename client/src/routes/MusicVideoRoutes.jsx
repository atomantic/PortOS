import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const MusicVideo = lazyWithReload(() => import('../pages/MusicVideo'));

// Everything under `/music-video/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function MusicVideoRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<MusicVideo />} />
        <Route path=":projectId" element={<MusicVideo />} />
        {/* Stage tab (story | setup | board | cast-sets | previz | produce | review | publish; legacy aliases such as compose still resolve); an unknown stage opens the project's default. */}
        <Route path=":projectId/:stage" element={<MusicVideo />} />
        <Route path=":projectId/:stage/scene/:sceneId" element={<MusicVideo />} />
        {/* The Storyboard step's open panel. */}
        <Route path=":projectId/:stage/panel/:panelId" element={<MusicVideo />} />
        <Route path=":projectId/scene/:sceneId" element={<MusicVideo />} />
        <Route path=":projectId/dev/:artifactId" element={<MusicVideo />} />
        <Route path=":projectId/:stage/dev/:artifactId" element={<MusicVideo />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
