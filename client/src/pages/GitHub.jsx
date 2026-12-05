import { useParams } from '../lib/router/index.js';
import { GitBranch } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import GitHubAccountsTab from '../components/github/GitHubAccountsTab';
import GitHubAuditTab from '../components/github/GitHubAuditTab';
import GitHubAutomationsTab from '../components/github/GitHubAutomationsTab';
import GitHubInboxTab from '../components/github/GitHubInboxTab';
import GitHubReposTab from '../components/github/GitHubReposTab';

export const GITHUB_PAGE_TABS = Object.freeze(getPageNavTabs('github'));

export default function GitHub() {
  const { tab } = useParams();
  const activeTab = GITHUB_PAGE_TABS.some((entry) => entry.id === tab) ? tab : 'inbox';

  return (
    <PageLayout
      header={<PageHeader icon={GitBranch} title="GitHub" />}
      navigation={<RouteTabsHeader tabs={GITHUB_PAGE_TABS} activeTab={activeTab} ariaLabel="GitHub views" />}
      bodyClassName="@container/page overflow-auto p-4 md:p-6"
    >
      {activeTab === 'inbox' && <GitHubInboxTab />}
      {activeTab === 'automations' && <GitHubAutomationsTab />}
      {activeTab === 'audit' && <GitHubAuditTab />}
      {activeTab === 'repos' && <GitHubReposTab />}
      {activeTab === 'accounts' && <GitHubAccountsTab />}
    </PageLayout>
  );
}
