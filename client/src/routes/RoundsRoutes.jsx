import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Rounds = lazyWithReload(() => import('../pages/Rounds'));
const RoundsGuide = lazyWithReload(() => import('../pages/RoundsGuide'));
const RoundEditor = lazyWithReload(() => import('../pages/RoundEditor'));

// Everything under `/rounds/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function RoundsRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route path="/" element={<Rounds />} />
        <Route path="guide" element={<RoundsGuide />} />
        <Route path=":id" element={<RoundEditor />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
