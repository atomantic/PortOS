import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Apps = lazyWithReload(() => import('../pages/Apps'));
const AppsMaintenance = lazyWithReload(() => import('../pages/AppsMaintenance'));
const AppsStitch = lazyWithReload(() => import('../pages/AppsStitch'));
const AppDetail = lazyWithReload(() => import('../pages/AppDetail'));
const CreateApp = lazyWithReload(() => import('../pages/CreateApp'));

// Everything under `/apps/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function AppsRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<Apps />} />
        <Route path="issues" element={<AppsMaintenance />} />
        <Route path="pull-requests" element={<AppsMaintenance />} />
        <Route path="git" element={<AppsMaintenance />} />
        <Route path="stitch" element={<AppsStitch />} />
        <Route path=":appId" element={<AppDetail />} />
        <Route path=":appId/:tab" element={<AppDetail />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="create" element={<CreateApp />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
