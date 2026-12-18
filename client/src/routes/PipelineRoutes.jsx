import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const Pipeline = lazyWithReload(() => import('../pages/Pipeline'));
const PipelineEditorialChecks = lazyWithReload(() => import('../pages/PipelineEditorialChecks'));
const PipelineSeries = lazyWithReload(() => import('../pages/PipelineSeries'));
const PipelineSeriesRoadmap = lazyWithReload(() => import('../pages/PipelineSeriesRoadmap'));
const PipelineReverseOutline = lazyWithReload(() => import('../pages/PipelineReverseOutline'));
const PipelineVoiceFingerprint = lazyWithReload(() => import('../pages/PipelineVoiceFingerprint'));
const PipelineContinuityBible = lazyWithReload(() => import('../pages/PipelineContinuityBible'));
const PipelineManuscriptEditor = lazyWithReload(() => import('../pages/PipelineManuscriptEditor'));
const PipelineExport = lazyWithReload(() => import('../pages/PipelineExport'));
const SyncView = lazyWithReload(() => import('../pages/SyncView'));
const PipelineIssue = lazyWithReload(() => import('../pages/PipelineIssue'));
const PipelineFindingRedirect = lazyWithReload(() => import('../pages/PipelineFindingRedirect'));

// Everything under `/pipeline/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function PipelineRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route index element={<Pipeline />} />
        <Route path="continuity-bible" element={<Pipeline key="continuity-bible" tool="continuity-bible" />} />
        <Route path="voice-fingerprint" element={<Pipeline key="voice-fingerprint" tool="voice-fingerprint" />} />
        <Route path="export" element={<Pipeline key="export" tool="export" />} />
        <Route path="editorial-checks" element={<PipelineEditorialChecks />} />
        <Route path="series/:seriesId" element={<PipelineSeries />} />
        <Route path="series/:seriesId/roadmap" element={<PipelineSeriesRoadmap />} />
        <Route path="series/:seriesId/reverse-outline" element={<PipelineReverseOutline />} />
        <Route path="series/:seriesId/voice-fingerprint" element={<PipelineVoiceFingerprint />} />
        <Route path="series/:seriesId/continuity-bible" element={<PipelineContinuityBible />} />
        {/* Splat (not a :param route) so navigating between issues reuses the
        same component instance instead of remounting + refetching. */}
        <Route path="series/:seriesId/manuscript/*" element={<PipelineManuscriptEditor />} />
        <Route path="series/:seriesId/export" element={<PipelineExport />} />
        <Route path="series/:seriesId/sync" element={<SyncView kind="series" param="seriesId" backPath="/pipeline" />} />
        <Route path="issues/:issueId/:stage" element={<PipelineIssue />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="findings/:commentId" element={<PipelineFindingRedirect />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
