import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const FableLoom = lazyWithReload(() => import('../pages/FableLoom'));
const FableLoomStory = lazyWithReload(() => import('../pages/FableLoomStory'));

// Everything under `/fableloom/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function FableLoomRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<FableLoom />} />
        <Route path=":loomId" element={<FableLoomStory />} />
        <Route path=":loomId/:episodeId/outline" element={<FableLoomStory view="outline" />} />
        <Route path=":loomId/:episodeId/board" element={<FableLoomStory view="board" />} />
        <Route path=":loomId/:episodeId" element={<FableLoomStory />} />
        <Route path=":loomId/:episodeId/:nodeId" element={<FableLoomStory />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
