import {
  Brain,
  Compass,
  Feather,
  GraduationCap,
  History,
  ListChecks,
  MessageCircle,
  Play,
  Radio,
  Settings,
  TrendingUp,
  Zap,
} from '../components/icons';
import { WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';
import { useParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import GroupedRouteTabsHeader from '../components/ui/GroupedRouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import PostTab from '../components/meatspace/tabs/PostTab';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs, buildPageNavGroups } from '../lib/pageNavTabs.js';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';

const TAB_PRESENTATION = {
  launcher: { icon: Play },
  explore: { icon: Compass },
  plan: { icon: ListChecks },
  learn: { icon: GraduationCap },
  memory: { icon: Brain },
  wordplay: { icon: MessageCircle },
  morse: { icon: Radio },
  rhetoric: { icon: Feather },
  progress: { icon: TrendingUp },
  history: { icon: History },
  config: { icon: Settings },
};

export const TABS = buildPageNavTabs(getPageNavTabs('post'), TAB_PRESENTATION, WORKSPACES.brainTraining.label);

export default function Post() {
  const { tab, subtab, mode } = useParams();
  const inSession = tab === 'session';
  const activeTab = TABS.some((entry) => entry.id === tab) ? tab : 'launcher';
  const { isFeatureEnabled } = useInstanceFeatures();
  const navGroups = buildPageNavGroups(TABS, isFeatureEnabled);

  return (
    <div className="flex min-w-0 flex-col h-full">
      <header className="shrink-0">
        <PageHeader
          icon={Zap}
          iconColor="text-port-warning"
          title={WORKSPACES.brainTraining.label}
        />
        {!inSession && (
          <GroupedRouteTabsHeader
            groups={navGroups}
            activeTab={activeTab}
            ariaLabel={WORKSPACES.brainTraining.ariaLabel}
          />
        )}
      </header>
      <div className="min-w-0 flex-1 overflow-auto p-3 sm:p-4">
        <TabbedSectionOutlet
          label={TABS.find((entry) => entry.id === activeTab)?.label || activeTab}
          resetKey={`${tab || activeTab}:${subtab ?? ''}:${mode ?? ''}`}
        >
          <PostTab tab={tab} subtab={subtab} mode={mode} />
        </TabbedSectionOutlet>
      </div>
    </div>
  );
}
