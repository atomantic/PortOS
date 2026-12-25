import { Suspense } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { Download, Package, Archive } from '../../icons';
import TabPills, { TabPanel } from '../../ui/TabPills';
import PageSkeleton from '../../ui/PageSkeleton';

// Lazy-load each archival mode so opening Prompt Export does not pull in
// Legacy Bundle or Time Capsule bundles until selected.
const ExportTab = lazyWithReload(() => import('./ExportTab'));
const LegacyExportTab = lazyWithReload(() => import('./LegacyExportTab'));
const TimeCapsuleTab = lazyWithReload(() => import('./TimeCapsuleTab'));

const MODES = [
  { id: 'prompt', label: 'Prompt Export', icon: Download },
  { id: 'legacy', label: 'Legacy Bundle', icon: Package },
  { id: 'time-capsule', label: 'Time Capsule', icon: Archive },
];

const VALID_MODES = new Set(MODES.map((m) => m.id));

export default function ExportArchiveTab({ onRefresh }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawMode = searchParams.get('mode');
  const activeMode = VALID_MODES.has(rawMode) ? rawMode : 'prompt';

  const handleModeChange = (modeId) => {
    const next = new URLSearchParams(searchParams);
    if (modeId === 'prompt') {
      next.delete('mode');
    } else {
      next.set('mode', modeId);
    }
    setSearchParams(next, { replace: true });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabPills
          tabs={MODES}
          activeTab={activeMode}
          onChange={handleModeChange}
          variant="pills"
          size="sm"
          ariaLabel="Export and archive modes"
          controlsIdPrefix="digital-twin-export-mode"
        />
      </div>

      <TabPanel prefix="digital-twin-export-mode" tabId={activeMode}>
        <Suspense fallback={<PageSkeleton header="none" label="Loading export mode" cards={2} sidebar={false} />}>
          {activeMode === 'legacy' ? (
            <LegacyExportTab />
          ) : activeMode === 'time-capsule' ? (
            <TimeCapsuleTab onRefresh={onRefresh} />
          ) : (
            <ExportTab onRefresh={onRefresh} />
          )}
        </Suspense>
      </TabPanel>
    </div>
  );
}
