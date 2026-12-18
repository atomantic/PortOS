import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const SongBook = lazyWithReload(() => import('../pages/SongBook'));
const SongBookImport = lazyWithReload(() => import('../pages/SongBookImport'));
const SongBookViewer = lazyWithReload(() => import('../pages/SongBookViewer'));

// Everything under `/songbook/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function SongbookRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route path="/" element={<SongBook />} />
        <Route path="import" element={<SongBookImport />} />
        <Route path=":id" element={<SongBookViewer />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
