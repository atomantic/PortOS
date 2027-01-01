import { Suspense } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import { Brain, Code2 } from '../icons';
import PageSkeleton from '../ui/PageSkeleton';
import TabPills, { TabPanel } from '../ui/TabPills';
import PreferenceVotes from '../localLlm/PreferenceVotes';
import { lazyWithReload } from '../../lib/lazyWithReload';

const GeneralComparison = lazyWithReload(() => import('./ModelComparison'));
const CodingBenchmarkComparison = lazyWithReload(() => import('./CodingBenchmarkComparison'));
const TABS = [
  { id: 'general', label: 'General intelligence', icon: Brain },
  { id: 'coding', label: 'Coding benchmarks', icon: Code2 },
];
const PATHS = { general: '/models/comparison', coding: '/models/comparison/coding' };

export default function ModelComparisonWorkspace({ view }) {
  const navigate = useNavigate();
  const active = view === 'coding' ? 'coding' : 'general';
  return <div className="min-w-0">
    <TabPills tabs={TABS} activeTab={active} onChange={tab => navigate(PATHS[tab])} ariaLabel="Model comparison view" controlsIdPrefix="comparison-panel" className="mx-3 md:mx-5" />
    <TabPanel prefix="comparison-panel" tabId={active}>
      <Suspense fallback={<PageSkeleton header="none" label="Loading comparison" sidebar={false} />}>
        {active === 'coding' ? <CodingBenchmarkComparison /> : <GeneralComparison />}
      </Suspense>
    </TabPanel>
    <div className="px-3 pb-3 md:px-5 md:pb-5"><PreferenceVotes /></div>
  </div>;
}
