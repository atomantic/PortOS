import { Routes, Route, useParams } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';
import { worldProjectPath } from '../lib/worldBuilder.js';
import RedirectWithSearch from './RedirectWithSearch';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const WorldBuilder = lazyWithReload(() => import('../pages/WorldBuilder'));
const WorldBuilderDetail = lazyWithReload(() => import('../pages/WorldBuilderDetail'));

// Models are built and rigged on Concepts, which is where a project's old Assets tab leads.
function AssetsRedirect() {
  const { id } = useParams();
  return <RedirectWithSearch to={worldProjectPath(id, 'concepts')} />;
}

// Everything under `/world-builder/*`, with paths relative to that mount. A tab name
// without a project (⌘K, voice) opens the list, whose links then open that tab.
export default function WorldBuilderRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<WorldBuilder />} />
        <Route path="overview" element={<WorldBuilder openTab="overview" />} />
        <Route path="concepts" element={<WorldBuilder openTab="concepts" />} />
        <Route path="scene" element={<WorldBuilder openTab="scene" />} />
        <Route path="direct" element={<WorldBuilder openTab="direct" />} />
        <Route path="runs" element={<WorldBuilder openTab="runs" />} />
        <Route path=":id/assets" element={<AssetsRedirect />} />
        <Route path=":id/:tab?" element={<WorldBuilderDetail />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
