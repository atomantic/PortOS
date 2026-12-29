// Renders tabs for the current navigation section with fallbackSection and optional tabs.

import { useLocation } from '../../lib/router/index.js';
import { getNavSectionForPath, getSectionNavTabs } from '../../../../server/lib/navManifest.js';
import RouteTabsHeader from './RouteTabsHeader';
import GroupedRouteTabsHeader from './GroupedRouteTabsHeader';
import { buildSectionNavTabs, buildPageNavGroups } from '../../lib/pageNavTabs.js';
import { NAV_PRESENTATION } from '../../lib/navPresentation.js';

/**
 * Shared section child navigation.
 *
 * The route's manifest entry owns the parent section, tab id, label, and
 * destination. Resolving the section from the current path means a page can
 * move between sidebar parents without carrying a second hard-coded header
 * choice along with it. `fallbackSection` keeps standalone test renders and
 * section indexes usable before a concrete tab route is available.
 */
export default function SectionTabsHeader({ activeTab, fallbackSection, tabs }) {
  const { pathname } = useLocation();
  const section = getNavSectionForPath(pathname) || fallbackSection;
  const sectionTabs = tabs || (section ? getSectionNavTabs(section) : []);

  if (!section || sectionTabs.length === 0) return null;

  const presentedTabs = buildSectionNavTabs(sectionTabs, NAV_PRESENTATION, section);
  const groups = buildPageNavGroups(presentedTabs);
  if (groups.length > 1 && presentedTabs.every(tab => tab.navGroup)) {
    return <GroupedRouteTabsHeader groups={groups} activeTab={activeTab} ariaLabel={`${section} sections`} />;
  }
  return (
    <RouteTabsHeader
      tabs={presentedTabs}
      activeTab={activeTab}
      ariaLabel={`${section} sections`}
    />
  );
}
