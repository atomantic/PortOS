// Supplies synchronous sidebar, page title and legacy route patterns to the app shell.

import { createNavRouteLookups } from '../../../lib/navRouteLookups.js';
import { navShellData } from './navShellData.js';

const { sections, rows, sectionFeatures, sectionDomains = [], abuseGuardPath, previousPaths } = navShellData;
export const NAV_SHELL_ROUTES = rows.map(([path, label, section, feature, parentPath, tabLabel, navGroup, tabId, domain, navPriority]) => ({
  path, label, section: sections[section], feature, domain, parentPath, tabLabel, navGroup, tabId, navPriority,
}));
export const SECTION_FEATURE = new Map(sectionFeatures);
export const SECTION_DOMAIN = new Map(sectionDomains);
export const PREVIOUS_PATHS = previousPaths;

export const {
  getSectionNavGroups, getSectionNavTabForPath, getNavCommandForPath, getNavPageForPath,
} = createNavRouteLookups(NAV_SHELL_ROUTES);

export const ABUSE_GUARD_PAGE_BREADCRUMB = getNavPageForPath(abuseGuardPath)?.breadcrumb ?? 'the Abuse Guard page';
