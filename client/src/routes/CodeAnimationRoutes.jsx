import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const CodeAnimation = lazyWithReload(() => import('../pages/CodeAnimation'));

// Everything under `/code-animation/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function CodeAnimationRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<CodeAnimation />} />
        <Route path="run" element={<CodeAnimation />} />
        <Route path="gallery" element={<CodeAnimation />} />
        <Route path="gallery/films/:runId/:page" element={<CodeAnimation />} />
        <Route path="drafts/:draftId" element={<CodeAnimation />} />
        <Route path=":jobId" element={<CodeAnimation />} />
        <Route path="production" element={<CodeAnimation />} />
        <Route path="production/films/:filmId/:tab?/:shotId?" element={<CodeAnimation />} />
        <Route path="production/:projectId" element={<CodeAnimation />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
