import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const AIProviders = lazyWithReload(() => import('../pages/AIProviders'));

// Everything under `/ai/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function AiRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        {/* AI Providers is three views over one page (#7567): Presets (the
        stored records — the index /ai lands on), Harnesses and Services.
        Every overlay is deep-linkable over the same page: /ai/presets/new
        creates, /ai/presets/:presetId edits, /ai/services/new adds a
        service, /ai/services/:serviceSlug opens one, /ai/harnesses/:harnessId
        opens one harness card, and /ai/fleet walks through a remote GPU
        host. A preset id is slugified from its display name, so a preset
        named "New" gets the id `new` and is shadowed by the static create
        route under /ai/presets — the legacy /ai/edit/:providerId alias is
        kept as a WORKING route (not a redirect) so that one record stays
        reachable; the page's own edit links use it for that id only. */}
        <Route path="presets" element={<AIProviders />} />
        <Route path="presets/new" element={<AIProviders />} />
        <Route path="presets/:presetId" element={<AIProviders />} />
        <Route path="presets/moa/:moaId" element={<AIProviders />} />
        <Route path="edit/:providerId" element={<AIProviders />} />
        <Route path="fleet" element={<AIProviders />} />
        <Route path="harnesses" element={<AIProviders />} />
        <Route path="harnesses/:harnessId" element={<AIProviders />} />
        <Route path="services" element={<AIProviders />} />
        <Route path="services/new" element={<AIProviders />} />
        <Route path="services/:serviceSlug" element={<AIProviders />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
