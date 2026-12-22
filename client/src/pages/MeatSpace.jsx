import { Suspense } from 'react';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useParams, useNavigate } from '../lib/router/index.js';
import { Heart } from '../components/icons';
import { WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';

import { TABS } from '../components/meatspace/constants';
import MortalLoomBanner from '../components/MortalLoomBanner';
import PageHeader from '../components/PageHeader';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import BrailleSpinner from '../components/BrailleSpinner';

// Lazy-load tab bodies so opening one tab doesn't pull in all eleven (GenomeTab
// in particular is heavy). The page itself is already a lazy route chunk.
const OverviewTab = lazyWithReload(() => import('../components/meatspace/tabs/OverviewTab'));
const AgeTab = lazyWithReload(() => import('../components/meatspace/tabs/AgeTab'));
const AlcoholTab = lazyWithReload(() => import('../components/meatspace/tabs/AlcoholTab'));
const BloodTab = lazyWithReload(() => import('../components/meatspace/tabs/BloodTab'));
const BodyTab = lazyWithReload(() => import('../components/meatspace/tabs/BodyTab'));
const ExportTab = lazyWithReload(() => import('../components/meatspace/tabs/ExportTab'));
const GenomeTab = lazyWithReload(() => import('../components/meatspace/tabs/GenomeTab'));
const HealthTab = lazyWithReload(() => import('../components/meatspace/tabs/HealthTab'));
const SettingsTab = lazyWithReload(() => import('../components/meatspace/tabs/SettingsTab'));
const LifestyleTab = lazyWithReload(() => import('../components/meatspace/tabs/LifestyleTab'));
const NicotineTab = lazyWithReload(() => import('../components/meatspace/tabs/NicotineTab'));

export default function MeatSpace() {
  const { tab } = useParams();
  const navigate = useNavigate();
  const activeTab = TABS.some(item => item.id === tab) ? tab : 'overview';

  const handleTabChange = (tabId) => {
    navigate(`/meatspace/${tabId}`);
  };

  const renderTabContent = () => {
    switch (activeTab) {
      case 'overview':
        return <OverviewTab />;
      case 'age':
        return <AgeTab />;
      case 'alcohol':
        return <AlcoholTab />;
      case 'blood':
        return <BloodTab />;
      case 'body':
        return <BodyTab />;
      case 'export':
        return <ExportTab />;
      case 'genome':
        return <GenomeTab />;
      case 'health':
        return <HealthTab />;
      case 'settings':
        return <SettingsTab />;
      case 'lifestyle':
        return <LifestyleTab />;
      case 'nicotine':
        return <NicotineTab />;
      default:
        return <OverviewTab />;
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="print:hidden">
        <MortalLoomBanner section={WORKSPACES.health.bannerSection} />
      </div>

      <PageHeader
        icon={Heart}
        iconColor="text-port-error"
        title={WORKSPACES.health.label}
        subtitle={WORKSPACES.health.subtitle}
        className="print:hidden"
      />

      <TabPills
        tabs={TABS}
        mobileCompact
        activeTab={activeTab}
        onChange={handleTabChange}
        ariaLabel={WORKSPACES.health.ariaLabel}
        controlsIdPrefix="meatspace-panel"
        className="print:hidden"
      />

      {/* Tab content */}
      <div
        role="tabpanel"
        id={`meatspace-panel-${activeTab}`}
        aria-labelledby={tabButtonId('meatspace-panel', activeTab)}
        tabIndex={0}
        className="flex-1 overflow-auto p-3 sm:p-6 print:overflow-visible print:p-0"
      >
        <Suspense fallback={<div className="flex justify-center py-12"><BrailleSpinner text="Loading" /></div>}>
          {renderTabContent()}
        </Suspense>
      </div>
    </div>
  );
}
