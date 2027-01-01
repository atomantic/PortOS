import ListLoadError from '../components/ui/ListLoadError';
import { useNavigate, useParams } from '../lib/router/index.js';
import { Mail, MailX, RefreshCw, Settings, MessageSquare, Users } from '../components/icons';
import { Suspense, useState, useEffect, useCallback } from 'react';
import { getMessageAccounts } from '../services/apiMessages.js';
import PageSkeleton from '../components/ui/PageSkeleton';
import SectionErrorBoundary from '../components/SectionErrorBoundary';
import PageHeader from '../components/PageHeader';
import GroupedRouteTabsHeader from '../components/ui/GroupedRouteTabsHeader';
import { useValidTab } from '../hooks/useValidTab';
import { useSocketResource } from '../hooks/useSocketResource';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { filterNavByFeatures } from '../lib/navFeatures.js';

import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs, buildPageNavGroups } from '../lib/pageNavTabs.js';
import { pluralize } from '../lib/textUtils.js';
import { lazyWithReload } from '../lib/lazyWithReload';

const TAB_LOADERS = {
  inbox: () => import('../components/messages/InboxTab'),
  config: () => import('../components/messages/ConfigTab'),
  drafts: () => import('../components/messages/DraftsTab'),
  newsletters: () => import('../components/messages/NewslettersTab'),
  sync: () => import('../components/messages/SyncTab'),
  imessage: () => import('../components/messages/IMessageTab'),
  signal: () => import('../components/messages/SignalTab'),
  contacts: () => import('../components/messages/ContactsTab'),
};

// Each tab is its own chunk so the first view downloads one tab, not all of them.
const InboxTab = lazyWithReload(TAB_LOADERS.inbox);
const ConfigTab = lazyWithReload(TAB_LOADERS.config);
const DraftsTab = lazyWithReload(TAB_LOADERS.drafts);
const NewslettersTab = lazyWithReload(TAB_LOADERS.newsletters);
const SyncTab = lazyWithReload(TAB_LOADERS.sync);
const IMessageTab = lazyWithReload(TAB_LOADERS.imessage);
const SignalTab = lazyWithReload(TAB_LOADERS.signal);
const ContactsTab = lazyWithReload(TAB_LOADERS.contacts);

// Presentation per tab id. The manifest (`tabGroup: 'messages'`) owns
// id/label/order — this page owns how each tab looks and behaves.
// `fullBleed: true` — tab owns internal scroll/height; Messages skips padded overflow wrapper.
// `needsAccounts: true` — tab renders the account list, so it waits for that fetch.
// `recordParam: true` — tab uses the shared `/messages/:tab/:chatKey` second
// segment to carry ITS open record in the URL (iMessage a chat key). Declared
// here rather than as a hardcoded tab name below, so another tab that deep-links
// a record does not have to be remembered twice.
// `feature` is NOT declared here: it rides through from the manifest entry via
// `getPageNavTabs`, so the pill and the sidebar gate on one field.
// Throws at import time if the manifest and this map drift.
const TAB_PRESENTATION = {
  inbox: { icon: Mail, needsAccounts: true },
  drafts: { icon: Mail, needsAccounts: true },
  newsletters: { icon: MailX },
  imessage: { icon: MessageSquare, fullBleed: true, recordParam: true },
  signal: { icon: MessageSquare },
  contacts: { icon: Users },
  sync: { icon: RefreshCw, needsAccounts: true },
  config: { icon: Settings, needsAccounts: true },
};

export const TABS = buildPageNavTabs(getPageNavTabs('messages'), TAB_PRESENTATION, 'Messages');

const FULL_BLEED_TAB_IDS = new Set(TABS.filter((t) => t.fullBleed).map((t) => t.id));
const RECORD_PARAM_TAB_IDS = new Set(TABS.filter((t) => t.recordParam).map((t) => t.id));

// iMessage and Contacts read no account data, so gating them on the accounts
// fetch would only serialize their own requests behind an unrelated one and
// flash a skeleton for nothing. Derived from TABS so a new tab declares its
// own need rather than having to be remembered in a second list.
const ACCOUNT_TAB_IDS = new Set(TABS.filter((t) => t.needsAccounts).map((t) => t.id));

// Account adds, toggles, syncs and deletes all announce themselves with this event.
const ACCOUNT_EVENTS = ['messages:changed'];

const fetchAccountList = async () => {
  const data = await getMessageAccounts({ silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid account list');
  return data;
};

export default function Messages() {
  const navigate = useNavigate();
  const { chatKey } = useParams();
  const activeTab = useValidTab(TABS, 'inbox');
  const fullBleed = FULL_BLEED_TAB_IDS.has(activeTab);
  // Gate feature-owned pills (iMessage, Signal) on the instance feature the same
  // way the sidebar does (#30): the route stays live for a direct link/bookmark/voice nav, but the
  // tab strip itself must not offer a way to navigate to a disabled feature.
  const { isFeatureEnabled } = useInstanceFeatures();
  const visibleTabs = filterNavByFeatures(TABS, isFeatureEnabled);
  // `accounts` is `null` until the list first loads — deliberately distinct from `[]`,
  // which means "loaded, and there genuinely are no accounts". The inbox empty state
  // branches on that difference to avoid telling a user to add an account they already
  // have (#3281). A failed background refresh keeps the last loaded list and sets `error`.
  // Reads and `messages:changed` subscriptions run only while an account tab is shown;
  // re-entering one from iMessage/Signal/Contacts re-reads, covering events missed meanwhile.
  const { data: accounts, loading, error: accountsError, refetch, updateData } = useSocketResource(
    fetchAccountList,
    { events: ACCOUNT_EVENTS, enabled: ACCOUNT_TAB_IDS.has(activeTab) },
  );
  const [refreshing, setRefreshing] = useState(false);

  const fetchAccounts = useCallback(async () => {
    setRefreshing(true);
    await refetch();
    setRefreshing(false);
  }, [refetch]);

  // Keep the last successful read available during a sync refresh or retry.
  const accountList = accounts || [];
  const accountsUnavailable = accounts === null || Boolean(accountsError);

  // ConfigTab mutates the list with functional updaters — normalize the sentinel
  // so `prev` is always an array there.
  const updateAccounts = useCallback((updater) => {
    updateData(prev => (typeof updater === 'function' ? updater(prev || []) : updater));
  }, [updateData]);

  // Preload the active tab chunk in parallel with any account fetch, and skip
  // fetching email-provider accounts on tabs (iMessage, Signal, Contacts) that
  // don't use them.
  useEffect(() => {
    TAB_LOADERS[activeTab]?.().catch(() => {});
  }, [activeTab]);

  // Deep-link cleanup: only the tabs that declare `recordParam` use the shared
  // :chatKey segment. Drop a stale second segment if the user lands on e.g.
  // /messages/inbox/<something>.
  useEffect(() => {
    if (chatKey && !RECORD_PARAM_TAB_IDS.has(activeTab)) {
      navigate(`/messages/${activeTab}`, { replace: true });
    }
  }, [chatKey, activeTab, navigate]);

  const navGroups = buildPageNavGroups(visibleTabs);
  const tabLabel = TABS.find(tab => tab.id === activeTab)?.label || activeTab;

  const renderTabContent = () => {
    switch (activeTab) {
      case 'inbox':
        return <InboxTab accounts={accounts} />;
      case 'config':
        return <ConfigTab accounts={accountList} setAccounts={updateAccounts} accountsUnavailable={accountsUnavailable} />;
      case 'drafts':
        return <DraftsTab accounts={accountList} />;
      case 'sync':
        return <SyncTab accounts={accountList} onRefresh={fetchAccounts} accountsUnavailable={accountsUnavailable} />;
      case 'newsletters':
        return <NewslettersTab />;
      case 'imessage':
        return <IMessageTab />;
      case 'signal':
        return <SignalTab />;
      case 'contacts':
        return <ContactsTab />;
      default:
        return <InboxTab accounts={accounts} />;
    }
  };

  if (loading && accounts === null && !accountsError && ACCOUNT_TAB_IDS.has(activeTab)) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading messages"
        fullHeight
        // Full-bleed tabs (iMessage) render edge to edge — no body padding.
        padded={!fullBleed}
        bodyClassName="p-4"
        titleWidthClass="w-36"
        showSubtitle
        tabs={visibleTabs.length}
        cards={3}
        sidebar={false}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col h-full min-h-0">
      <PageHeader
        icon={Mail}
        title="Messages"
        subtitle="Unified email and messaging management"
        // #35 real-browser pass: this counts the email-style provider accounts
        // (Gmail/Outlook/Teams — `api.getMessageAccounts()`) that Inbox/Drafts/
        // Sync/Config act on. It is unrelated to the bridge tabs' own accounts,
        // so it read "0 accounts" on a bridge tab with a full mirror — correct
        // for what it measures, misleading shown on a tab it says nothing about. Scope it to the tabs that actually use
        // this fetch, same `ACCOUNT_TAB_IDS` gate the loading skeleton already
        // keys off, rather than teaching it a second "accounts" meaning.
        actions={loading || !ACCOUNT_TAB_IDS.has(activeTab) ? null : (
          <span className="text-sm text-port-text-muted">
            {accounts === null ? 'Accounts unavailable' : pluralize(accounts.length, 'account')}
          </span>
        )}
      />

      <GroupedRouteTabsHeader groups={navGroups} activeTab={activeTab} activeLabel={tabLabel} ariaLabel="Messages sections" />

      <section aria-label={tabLabel} className={`flex-1 min-w-0 min-h-0 ${fullBleed ? 'overflow-hidden' : 'overflow-auto p-4'}`}>
        <SectionErrorBoundary
          variant="panel"
          label={tabLabel}
          resetKey={activeTab}
        >
          <Suspense fallback={<PageSkeleton header="none" label="Loading messages tab" cards={3} sidebar={false} />}>
            {accountsError && (activeTab === 'sync' || activeTab === 'config' || activeTab === 'drafts') && (
              <ListLoadError what="message accounts" error={accountsError} onRetry={fetchAccounts} retrying={refreshing} className="mb-4" />
            )}
            {renderTabContent()}
          </Suspense>
        </SectionErrorBoundary>
      </section>
    </div>
  );
}
