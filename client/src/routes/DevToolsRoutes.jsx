import { Routes, Route } from '../lib/router/index.js';
import { FullWidthMain, PaddedMain } from '../components/PageShell';
import { lazyWithReload } from '../lib/lazyWithReload';

const NotFound = lazyWithReload(() => import('../pages/NotFound'));
const DevToolsDashboard = lazyWithReload(() => import('../pages/DevToolsDashboard'));
const DataDog = lazyWithReload(() => import('../pages/DataDog'));
const GitHub = lazyWithReload(() => import('../pages/GitHub'));
const HistoryPage = lazyWithReload(() => import('../pages/HistoryPage'));
const ImageClean = lazyWithReload(() => import('../pages/ImageClean'));
const QuotaBurn = lazyWithReload(() => import('../pages/QuotaBurn'));
const RunnerPage = lazyWithReload(() => import('../pages/RunnerPage'));
const UsagePage = lazyWithReload(() => import('../pages/UsagePage'));
const VideoDownloaderPage = lazyWithReload(() => import('../pages/VideoDownloaderPage'));
const ProcessesPage = lazyWithReload(() => import('../pages/ProcessesPage'));
const Jira = lazyWithReload(() => import('../pages/Jira'));
const JiraReports = lazyWithReload(() => import('../pages/JiraReports'));

// Everything under `/devtools/*`, with paths relative to that mount. The shell routes
// are declared here (not above the mount) so an unmatched URL under the prefix still
// lands in NotFound inside the padded shell, as the flat route table did.
export default function DevToolsRoutes() {
  return (
    <Routes>
      <Route element={<FullWidthMain />}>
        <Route path="dashboard" element={<DevToolsDashboard />} />
        <Route path="datadog" element={<DataDog />} />
        <Route path="github" element={<GitHub />} />
        <Route path="github/:tab" element={<GitHub />} />
        <Route path="github/:tab/:accountId/:threadId" element={<GitHub />} />
        <Route path="history" element={<HistoryPage />} />
        <Route path="history/:tab" element={<HistoryPage />} />
        <Route path="image-clean" element={<ImageClean />} />
        <Route path="quota-burn" element={<QuotaBurn />} />
        <Route path="quota-burn/:familyId" element={<QuotaBurn />} />
        <Route path="runner" element={<RunnerPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="video-download" element={<VideoDownloaderPage />} />
        <Route path="processes" element={<ProcessesPage />} />
        <Route path="processes/agents" element={<ProcessesPage />} />
        <Route path="jira" element={<Jira />} />
      </Route>
      <Route element={<PaddedMain />}>
        <Route path="jira/reports" element={<JiraReports />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
