import { Suspense } from 'react';
import { useParams } from '../lib/router/index.js';
import { Bot, FolderGit2, GitBranch, Inbox, ShieldCheck, Users } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import GitHubInboxTab from '../components/github/GitHubInboxTab';

import { StackedCardsSkeleton } from '../components/ui/TabSkeleton';
import { lazyWithReload } from '../lib/lazyWithReload';

const GitHubAccountsTab = lazyWithReload(() => import('../components/github/GitHubAccountsTab'));
const GitHubAuditTab = lazyWithReload(() => import('../components/github/GitHubAuditTab'));
const GitHubAutomationsTab = lazyWithReload(() => import('../components/github/GitHubAutomationsTab'));
const GitHubReposTab = lazyWithReload(() => import('../components/github/GitHubReposTab'));

const GITHUB_TAB_PRESENTATION = {
  inbox: { icon: Inbox },
  automations: { icon: Bot },
  audit: { icon: ShieldCheck },
  repos: { icon: FolderGit2 },
  accounts: { icon: Users },
};

export const GITHUB_PAGE_TABS = Object.freeze(buildPageNavTabs(getPageNavTabs('github'), GITHUB_TAB_PRESENTATION, 'GitHub'));

export default function GitHub() {
  const { tab } = useParams();
  const activeTab = GITHUB_PAGE_TABS.some((entry) => entry.id === tab) ? tab : 'inbox';

  return (
    <PageLayout
      header={<PageHeader icon={GitBranch} title="GitHub" />}
      navigation={<RouteTabsHeader tabs={GITHUB_PAGE_TABS} activeTab={activeTab} ariaLabel="GitHub views" />}
      bodyClassName="@container/page overflow-auto p-4 md:p-6"
    >
      <Suspense fallback={<StackedCardsSkeleton label="Loading GitHub view" cards={3} />}>
        {activeTab === 'inbox' && <GitHubInboxTab />}
        {activeTab === 'automations' && <GitHubAutomationsTab />}
        {activeTab === 'audit' && <GitHubAuditTab />}
        {activeTab === 'repos' && <GitHubReposTab />}
        {activeTab === 'accounts' && <GitHubAccountsTab />}
      </Suspense>
    </PageLayout>
  );
}
