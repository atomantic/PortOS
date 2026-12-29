import { Suspense, useEffect, useState } from 'react';
import { CalendarDays, Calendar as CalendarIcon, ClipboardList, Clock, Columns, LayoutGrid, RefreshCw, Settings } from '../components/icons';
import { getCalendarAccounts } from '../services/apiCalendar.js';
import { useSocketResource } from '../hooks/useSocketResource';
import PageSkeleton from '../components/ui/PageSkeleton';
import PageHeader from '../components/PageHeader';
import GroupedRouteTabsHeader from '../components/ui/GroupedRouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { formatCount } from '../lib/formatters';
import { useValidTab } from '../hooks/useValidTab';
import useUrlParams from '../hooks/useUrlParams';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs, buildPageNavGroups } from '../lib/pageNavTabs.js';
import { lazyWithReload } from '../lib/lazyWithReload';

const TAB_LOADERS = {
  agenda: () => import('../components/calendar/AgendaTab'),
  day: () => import('../components/calendar/DayView'),
  week: () => import('../components/calendar/WeekView'),
  month: () => import('../components/calendar/MonthView'),
  config: () => import('../components/calendar/ConfigTab'),
  review: () => import('../components/calendar/ReviewTab'),
  lifetime: () => import('../components/meatspace/tabs/CalendarTab'),
  sync: () => import('../components/calendar/SyncTab'),
};

const AgendaTab = lazyWithReload(TAB_LOADERS.agenda);
const DayView = lazyWithReload(TAB_LOADERS.day);
const WeekView = lazyWithReload(TAB_LOADERS.week);
const MonthView = lazyWithReload(TAB_LOADERS.month);
const ConfigTab = lazyWithReload(TAB_LOADERS.config);
const ReviewTab = lazyWithReload(TAB_LOADERS.review);
const CalendarLifetimeTab = lazyWithReload(TAB_LOADERS.lifetime);
const SyncTab = lazyWithReload(TAB_LOADERS.sync);

// Icon (and any other presentation-only detail) per tab id. The manifest
// (`tabGroup: 'calendar'`) owns id/label/order — this page owns only how each
// tab looks. Throws at import time if the manifest and this map drift, so a
// new manifest tab can't ship silently unreachable from this page's tab bar.
const TAB_PRESENTATION = {
  agenda: { icon: CalendarDays },
  day: { icon: CalendarIcon },
  week: { icon: Columns },
  month: { icon: LayoutGrid },
  lifetime: { icon: Clock },
  review: { icon: ClipboardList },
  sync: { icon: RefreshCw },
  config: { icon: Settings },
};

const CALENDAR_EVENTS = ['calendar:changed'];

const fetchAccountList = async () => {
  const data = await getCalendarAccounts({ silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid calendar accounts response');
  return data;
};

export const TABS = buildPageNavTabs(getPageNavTabs('calendar'), TAB_PRESENTATION, 'Calendar');

export default function Calendar() {
  const activeTab = useValidTab(TABS, 'agenda');
  useEffect(() => {
    TAB_LOADERS[activeTab]?.().catch(() => {});
  }, [activeTab]);
  const [searchParams] = useUrlParams();
  // This persistent boundary owns read failures; avoid a second toast layer.
  const { data: accounts, loading, error, refetch: fetchAccounts, updateData: updateAccounts } = useSocketResource(fetchAccountList, { events: CALENDAR_EVENTS });
  const accountsError = error != null;
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    await fetchAccounts();
    setRetrying(false);
  };
  const accountsReady = accounts !== null && !accountsError;

  const query = searchParams.toString();
  const groups = buildPageNavGroups(TABS.map(tab => ({
    ...tab, to: `${tab.to}${query ? `?${query}` : ''}`,
  })));
  const tabLabel = TABS.find(tab => tab.id === activeTab)?.label;

  const renderTabContent = () => {
    switch (activeTab) {
      case 'agenda':
        return <AgendaTab accounts={accounts} />;
      case 'day':
        return <DayView accounts={accounts} />;
      case 'week':
        return <WeekView accounts={accounts} />;
      case 'month':
        return <MonthView accounts={accounts} />;
      case 'lifetime':
        return <CalendarLifetimeTab />;
      case 'review':
        return <ReviewTab accounts={accounts} />;
      case 'config':
        return <ConfigTab accounts={accounts} setAccounts={updateAccounts} />;
      case 'sync':
        return <SyncTab accounts={accounts} onRefresh={fetchAccounts} />;
      default:
        return <AgendaTab accounts={accounts} />;
    }
  };

  return (
    <div className="flex min-w-0 flex-col h-full">
      <PageHeader
        icon={CalendarDays}
        title="Calendar"
        subtitle="Unified calendar and event management"
        actions={
          <span className="text-sm text-port-text-muted">
            {accounts === null
              ? (loading ? 'Loading accounts…' : 'Accounts unavailable')
              : `${formatCount(accounts.length)} ${accounts.length === 1 ? 'account' : 'accounts'}${accountsReady ? '' : ' (last loaded)'}`}
          </span>
        }
      />

      <GroupedRouteTabsHeader groups={groups} activeTab={activeTab} ariaLabel="Calendar sections" />

      <section aria-label={tabLabel} className="flex-1 min-w-0 overflow-auto p-4">
        <TabbedSectionOutlet label={tabLabel} resetKey={activeTab}>
          {accountsError && (
            <div role="alert" className="mb-4 p-4 bg-port-error/10 border border-port-error/30 rounded-lg">
              <p className="font-medium text-port-error">Calendar accounts unavailable</p>
              <p className="mt-1 text-sm text-port-text-muted">
                {accounts === null
                  ? 'Could not load calendar accounts. Retry to view your calendars and configuration.'
                  : 'Could not refresh calendar accounts. The last loaded snapshot is stale; sync and configuration actions are paused until Retry succeeds.'}
              </p>
              <button
                onClick={retry}
                disabled={retrying}
                className="mt-3 port-btn port-btn-primary"
              >
                {retrying ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}
          {activeTab === 'lifetime' || accountsReady ? (
            <Suspense fallback={<PageSkeleton header="none" label="Loading calendar view" cards={3} sidebar={false} />}>
              {renderTabContent()}
            </Suspense>
          ) : (
            <>
              {loading && <PageSkeleton header="none" label="Loading calendar accounts" cards={3} sidebar={false} />}
              {accounts !== null && (
                <section aria-label="Last loaded calendar accounts" className="space-y-2">
                  <h2 className="text-sm font-medium text-port-text-muted">Last loaded calendar accounts (read-only)</h2>
                  <ul className="space-y-2">
                    {accounts.map(account => (
                      <li key={account.id} className="p-3 bg-port-card border border-port-border rounded-lg break-words">
                        {account.name}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </TabbedSectionOutlet>
      </section>
    </div>
  );
}
