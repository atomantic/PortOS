import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Models = lazyWithReload(() => import('../pages/Models'));

// Everything under `/models/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function ModelsRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        {/* Performance owns task views rather than making one long page. The
        selected result route is more specific so a slash-containing model
        id stays inside the reversible assessment key segment. */}
        <Route path="llms-runtimes/:recordId?" element={<Models fixedTab="llms-runtimes" />} />
        <Route path="performance/results/:assessmentKey" element={<Models fixedTab="performance" />} />
        <Route path="performance/:view" element={<Models fixedTab="performance" />} />
        {/* A tab's drill-down (today: the LoRA dataset workbench) renders through
        Models itself, so it keeps the section header and tab bar — see
        TAB_DETAIL there. */}
        <Route path=":tab" element={<Models />} />
        <Route path=":tab/:recordId" element={<Models />} />
        <Route path="decision-classifiers/jev/:taskView" element={<Models fixedTab="decision-classifiers" fixedRecordId="jev" />} />
        <Route path="llms/jev/:taskView" element={<Models fixedTab="llms" fixedRecordId="jev" />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
