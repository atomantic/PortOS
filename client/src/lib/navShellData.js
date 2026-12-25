// Projects the navigation manifest to the fields the client shell needs synchronously.

import { ABUSE_GUARD_PAGE_PATH, NAV_COMMANDS, SECTION_DOMAIN, SECTION_FEATURE } from '../../../server/lib/navManifest.js';

const sections = [...new Set(NAV_COMMANDS.map(({ section }) => section))];
const rows = NAV_COMMANDS.map(({ path, label, section, feature, domain, parentPath, tabLabel, navGroup, tabId, tabGroup, navPriority }) => {
  // Keep IDs only for section tabs, which the sidebar groups and highlights.
  const row = [path, label, sections.indexOf(section), feature, parentPath, tabLabel, navGroup, tabGroup ? undefined : tabId, domain, navPriority];
  while (row.at(-1) === undefined) row.pop();
  return row;
});

export const navShellData = {
  sections,
  rows,
  sectionFeatures: [...SECTION_FEATURE],
  sectionDomains: [...SECTION_DOMAIN],
  abuseGuardPath: ABUSE_GUARD_PAGE_PATH,
  // Patterns must participate in route ranking even before their targets load.
  previousPaths: NAV_COMMANDS.flatMap((command) => command.previousPaths ?? []),
};
