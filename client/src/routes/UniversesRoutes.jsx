import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Universes = lazyWithReload(() => import('../pages/Universes'));
const UniverseBuilder = lazyWithReload(() => import('../pages/UniverseBuilder'));
const SyncView = lazyWithReload(() => import('../pages/SyncView'));

// Everything under `/universes/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function UniversesRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        {/* `/universes` is the universe index (list/table). The editor lives
        at `/universes/:universeId`; `new` is the create-mode sentinel
        (UniverseBuilder treats it as no-id → blank draft). Universe ids are
        UUIDs, so `new` can never collide with a real record. */}
        <Route index element={<Universes />} />
        <Route path="new" element={<UniverseBuilder create />} />
        <Route path=":universeId" element={<UniverseBuilder />} />
        <Route path=":universeId/sync" element={<SyncView kind="universe" param="universeId" backPath="/universes" />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
