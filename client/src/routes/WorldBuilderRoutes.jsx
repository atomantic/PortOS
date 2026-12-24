import { Routes, Route, useParams } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';
import { worldProjectPath } from '../lib/worldBuilder.js';
import RedirectWithSearch from './RedirectWithSearch';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const WorldBuilder = lazyWithReload(() => import('../pages/WorldBuilder'));
const WorldBuilderDetail = lazyWithReload(() => import('../pages/WorldBuilderDetail'));

// A manifest redirect moves the list. Its static suffix rule cannot move a tab after a world id.
function WorldTabRedirect({ tab }) {
  const { id } = useParams();
  return <RedirectWithSearch to={worldProjectPath(id, tab)} />;
}

// Everything under `/world-builder/*`, with paths relative to that mount. A tab name
// without a project (⌘K, voice) opens the list, whose links then open that tab.
export default function WorldBuilderRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<WorldBuilder />} />
        <Route path="settings" element={<WorldBuilder openTab="settings" />} />
        <Route path="assets" element={<WorldBuilder openTab="assets" />} />
        <Route path="scene" element={<WorldBuilder openTab="scene" />} />
        <Route path="direct" element={<WorldBuilder openTab="direct" />} />
        <Route path="runs" element={<WorldBuilder openTab="runs" />} />
        <Route path=":id/concepts" element={<WorldTabRedirect tab="assets" />} />
        <Route path=":id/overview" element={<WorldTabRedirect tab="settings" />} />
        <Route path=":id/assets/:catalogId" element={<WorldBuilderDetail />} />
        <Route path=":id/:tab?" element={<WorldBuilderDetail />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
