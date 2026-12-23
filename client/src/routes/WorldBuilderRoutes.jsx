import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const WorldBuilder = lazyWithReload(() => import('../pages/WorldBuilder'));
const WorldBuilderDetail = lazyWithReload(() => import('../pages/WorldBuilderDetail'));

// Everything under `/world-builder/*`, with paths relative to that mount. A tab name
// without a project (⌘K, voice) opens the list, whose links then open that tab.
export default function WorldBuilderRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<WorldBuilder />} />
        <Route path="overview" element={<WorldBuilder openTab="overview" />} />
        <Route path="concepts" element={<WorldBuilder openTab="concepts" />} />
        <Route path="assets" element={<WorldBuilder openTab="assets" />} />
        <Route path="scene" element={<WorldBuilder openTab="scene" />} />
        <Route path="direct" element={<WorldBuilder openTab="direct" />} />
        <Route path="runs" element={<WorldBuilder openTab="runs" />} />
        <Route path=":id/:tab?" element={<WorldBuilderDetail />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
