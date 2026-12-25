// Builds tab, route ownership and breadcrumb lookups for a navigation table.

export function createNavRouteLookups(commands) {
  const priorityOf = (value) => (typeof value === 'number' ? value : Number.POSITIVE_INFINITY);

  // `tabId` marks the destinations that participate in their section's shared
  // child navigation. It deliberately lives beside the route's section and
  // label, rather than in a page component, so moving a destination between
  // sidebar sections moves its child-nav entry with it. Commands without a
  // `tabId` are still valid navigation destinations, but are nested drill-downs
  // or workflow overlays rather than section-level tabs.
  const getSectionNavTabs = (section) => {
    const sectionCommands = commands.filter((command) => command.section === section && command.tabId && !command.tabGroup);
    const groupPriorities = new Map();
    for (const command of sectionCommands) {
      const groupKey = command.navGroup || '';
      const nextPriority = priorityOf(command.navPriority);
      const current = groupPriorities.get(groupKey) ?? Number.POSITIVE_INFINITY;
      if (nextPriority < current) groupPriorities.set(groupKey, nextPriority);
    }
    return sectionCommands
      .sort((a, b) => (
        (groupPriorities.get(a.navGroup || '') ?? Number.POSITIVE_INFINITY) - (groupPriorities.get(b.navGroup || '') ?? Number.POSITIVE_INFINITY)
        || (a.navGroup || '').localeCompare(b.navGroup || '')
        || priorityOf(a.navPriority) - priorityOf(b.navPriority)
        || a.label.localeCompare(b.label)
        || a.path.localeCompare(b.path)
      ))
      .map(({ tabId, label, path, feature, navGroup }) => ({
        id: tabId,
        label,
        to: path,
        ...(feature ? { feature } : {}),
        ...(navGroup ? { navGroup } : {}),
      }));
  };

  // Grouped section navigation is derived from the same tab records as the flat
  // section bar. A group is presentation metadata, never a route or a second
  // destination list. Groups and their destinations honor optional `navPriority`
  // before alphabetical order so the desktop navigator, expanded sidebar, and
  // mobile row share one stable order.
  const getSectionNavGroups = (section) => {
    const groups = new Map();
    getSectionNavTabs(section).forEach((tab) => {
      if (!tab.navGroup) return;
      const groupTabs = groups.get(tab.navGroup) || [];
      groupTabs.push(tab);
      groups.set(tab.navGroup, groupTabs);
    });
    return [...groups.entries()].map(([label, tabs]) => ({ label, tabs }));
  };

  const getSectionNavTabForPath = (section, pathname) => {
    const normalizedPath = normalizedNavPath(pathname);
    const tabs = getSectionNavTabs(section);
    return tabs.find((tab) => normalizedNavPath(tab.to) === normalizedPath)
      || [...tabs]
        .sort((a, b) => normalizedNavPath(b.to).length - normalizedNavPath(a.to).length)
        .find((tab) => pathContainsNavRoute(normalizedPath, normalizedNavPath(tab.to)));
  };

  const normalizedNavPath = (pathname) => {
    const barePath = String(pathname || '').split(/[?#]/)[0];
    if (!barePath || barePath === '/') return '/';
    return barePath.replace(/\/+$/, '');
  };

  const pathContainsNavRoute = (pathname, routePath) => (
    pathname === routePath || pathname.startsWith(`${routePath}/`)
  );

  // Every command with its path pre-normalized, longest path first — so a route
  // lookup is one `.find()` down a fixed list instead of a normalize-filter-sort
  // of the whole manifest per call.
  //
  // Longest-first IS the match rule: it keeps a drill-down (`/models/llms/abuse`)
  // on itself rather than on the parent whose prefix it also shares.
  const bySpecificity = commands
    .map((command) => ({ command, routePath: normalizedNavPath(command.path) }))
    .sort((a, b) => b.routePath.length - a.routePath.length);

  // The most specific command that OWNS a routed path, or `undefined`. `predicate`
  // narrows the candidate set; both exports below are this walk plus a projection,
  // so the ranking rule lives in exactly one place.
  const navCommandForPath = (pathname, predicate) => {
    const normalizedPath = normalizedNavPath(pathname);
    return bySpecificity
      .find(({ command, routePath }) => predicate(command) && pathContainsNavRoute(normalizedPath, routePath))
      ?.command;
  };

  const getNavCommandForPath = (pathname) => navCommandForPath(pathname, () => true);

  // Find the section whose tab owns a routed page, intentionally ignoring workflow
  // commands such as `/ai/fleet` that do not carry a `tabId`.
  const getNavSectionForPath = (pathname) => (
    navCommandForPath(pathname, (command) => command.tabId && !command.tabGroup)?.section || null
  );

  // The page a route belongs to, as a user reads it in the UI: `label` is the tab
  // name ("Runtimes"), `breadcrumb` is how the sidebar path to it is spoken and
  // written ("Models → Runtimes").
  //
  // Readiness copy derives its wording from here rather than hardcoding a
  // breadcrumb beside each link, because the two drifted apart the moment a page
  // moved: every local runtime's "start it from Models → LLMs" hint kept naming
  // the LLMs page after its runtime controls became a sibling tab (#7414). A hint
  // that links to `manageUrl` now NAMES whatever page that route resolves to, so
  // the next move re-words all of them.
  //
  // Unlike the section lookup this considers drill-downs too, so a nested view
  // reports its own page. Returns `null` for a blank path or one no command
  // declares — callers drop the clause rather than inventing a page name.
  const getNavPageForPath = (pathname) => {
    if (normalizedNavPath(pathname) === '/') return null;
    const command = navCommandForPath(pathname, () => true);
    if (!command) return null;
    // A label such as "Comms Config" repeats its section for lists that show no section. Here the section is
    // already named, so the page goes by its short tab name.
    const page = command.label.startsWith(`${command.section} `) ? command.tabLabel || command.label : command.label;
    return { label: command.label, section: command.section, breadcrumb: `${command.section} → ${page}` };
  };

  return { getSectionNavTabs, getSectionNavGroups, getSectionNavTabForPath, getNavCommandForPath, getNavSectionForPath, getNavPageForPath };
}
