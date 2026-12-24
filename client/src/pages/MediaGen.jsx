import { useLocation, Outlet } from '../lib/router/index.js';
import { Archive, Layers, Image as ImageIcon, Film, Repeat2, History, Scissors, FolderOpen, Pencil, ScanEye, LayoutGrid, UserRound } from '../components/icons';
import PageHeader from '../components/PageHeader';
import GroupedRouteTabsHeader from '../components/ui/GroupedRouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs, buildPageNavGroups } from '../lib/pageNavTabs.js';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';

// Icon per tab id. The manifest (`tabGroup: 'media'`) owns id/label/order —
// this page owns only how each tab looks.
// LoRAs, Training and Models moved to the Models section (#4728) — they manage
// installed weights, while everything left here generates or browses output.
// Throws at import time on drift.
const TAB_PRESENTATION = {
  image: { icon: ImageIcon },
  video: { icon: Film },
  'avatar-studio': { icon: UserRound },
  runway: { icon: Film },
  gif: { icon: Repeat2 },
  prompt: { icon: ScanEye },
  annotate: { icon: Pencil },
  timeline: { icon: Scissors },
  gallery: { icon: LayoutGrid },
  history: { icon: History },
  archive: { icon: Archive },
  collections: { icon: FolderOpen },
};

export const TABS = buildPageNavTabs(getPageNavTabs('media'), TAB_PRESENTATION, 'Media Gen');

export default function MediaGen() {
  const { pathname } = useLocation();
  const activeTab = pathname.split('/')[2]?.toLowerCase() || 'image';
  const { isFeatureEnabled } = useInstanceFeatures();
  const navGroups = buildPageNavGroups(TABS, isFeatureEnabled);

  return (
    <div className="flex min-w-0 flex-col h-full">
      <PageHeader icon={Layers} title="Media Gen" />

      <GroupedRouteTabsHeader
        groups={navGroups}
        activeTab={activeTab}
        ariaLabel="Media Gen sections"
      />

      <div
        className={`min-w-0 flex-1 overflow-auto px-3 sm:px-4 ${activeTab === 'video' ? 'py-2' : 'py-3 sm:py-4'}`}
      >
        <TabbedSectionOutlet
          label={TABS.find((item) => item.id === activeTab)?.label || activeTab}
          resetKey={activeTab}
        >
          <Outlet />
        </TabbedSectionOutlet>
      </div>
    </div>
  );
}
