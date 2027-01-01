// Renders responsive navigation with desktopNav, collapsed state, and mobile open controls.

import { useState, useEffect, useMemo, useRef, useCallback, useId, useSyncExternalStore } from 'react';
import { longestParentMatch } from '../lib/navWorkingSet.js';
import { getRecordTitles, subscribeRecordTitles } from '../lib/recordTitles.js';
import DefaultModelWidget from './models/DefaultModelWidget';
import { Link, NavLink, useLocation } from '../lib/router/index.js';
import {
  Brain, CalendarDays, CheckCircle, ChevronDown, ChevronLeft, ChevronRight, Clapperboard, Cpu, Crown,
  ExternalLink, Fingerprint, Heart, LayoutDashboard, MessagesSquare, Navigation, Package, Pin,
  PinOff, Search, Settings, Sparkles, Target, Terminal, Zap,
} from './icons';
import useFocusTrap from '../hooks/useFocusTrap.js';
import { useEscLayer } from '../hooks/useEscLayer.js';
import { TRUSTED_BUNDLE_STAMP, describeBuild } from '../lib/buildStamp.js';
import { useNavWorkingSet, useResolvedNavWorkingSet } from './useNavWorkingSet.js';
import { importWithRetry } from '../lib/lazyWithReload.js';
import { matchesPreviousPath } from '../lib/previousPaths.js';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { filterNavByFeatures } from '../lib/navFeatures.js';
import {
  NAV_PRESENTATION,
  SIDEBAR_WORKSPACES,
  SECTIONS_BEFORE_GOALS,
  SECTIONS_AFTER_GOALS,
  SECTIONS_BELOW_MORE,
  LOCAL_SECTION_ROWS,
  localRowHref,
} from '../lib/navPresentation.js';
import { WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';
import { getNavCommandForPath, getSectionNavGroups, getSectionNavTabForPath, NAV_SHELL_ROUTES, PREVIOUS_PATHS, SECTION_DOMAIN, SECTION_FEATURE } from '../lib/navShell.js';
import { useSidebarApps } from '../hooks/useSidebarApps.js';
import { useSidebarMusicVideos } from './useSidebarMusicVideos.js';
import { useSidebarSeries } from './useSidebarSeries.js';
import { useSidebarUniverses } from './useSidebarUniverses.js';
import { openCmdKSearch } from '../hooks/useCmdKSearch.js';
import Logo from './Logo';
import { NotificationBell } from './NotificationBell.jsx';
import SidebarFlyout from './SidebarFlyout.jsx';
import ThemeModeToggle from './ThemeModeToggle.jsx';
import ThemeSwitcherGate from './ThemeSwitcherGate';
import VoiceToggleButton from './voice/VoiceToggleButton';
import useSwapFocus from '../hooks/useSwapFocus.js';

const SECTION_PRESENTATION = {
  Brain: { icon: Brain, defaultTo: SIDEBAR_WORKSPACES.brain.to },
  Calendar: { icon: CalendarDays, defaultTo: SIDEBAR_WORKSPACES.calendar.to },
  [WORKSPACES.chiefOfStaff.label]: { icon: Crown, defaultTo: SIDEBAR_WORKSPACES.cos.to },
  Comms: { icon: MessagesSquare, defaultTo: SIDEBAR_WORKSPACES.messages.to },
  Create: { icon: Sparkles, defaultTo: '/media' },
  'Dev Tools': { icon: Terminal, defaultTo: '/devtools/dashboard' },
  Goals: { icon: Target, defaultTo: SIDEBAR_WORKSPACES.goals.to },
  [WORKSPACES.health.label]: { icon: Heart, defaultTo: SIDEBAR_WORKSPACES.meatspace.to },
  Models: { icon: Cpu, defaultTo: '/models/llms' },
  Settings: { icon: Settings, defaultTo: '/settings/general' },
  Identity: { icon: Fingerprint, defaultTo: SIDEBAR_WORKSPACES['digital-twin'].to },
  [WORKSPACES.brainTraining.label]: { icon: Zap, defaultTo: SIDEBAR_WORKSPACES.post.to },
};


const SECTION_ORDER = [...SECTIONS_BEFORE_GOALS, ...SECTIONS_AFTER_GOALS, ...SECTIONS_BELOW_MORE];

const commandByPath = new Map();
for (const command of NAV_SHELL_ROUTES) {
  if (!commandByPath.has(command.path)) commandByPath.set(command.path, command);
}

const navRowForPath = (path) => {
  const command = commandByPath.get(path);
  if (!command) throw new Error(`SidebarNav: NAV_PRESENTATION path has no NAV_COMMANDS entry: ${path}`);
  const segment = command.path.split('/')[1];
  const workspace = SIDEBAR_WORKSPACES[segment];
  const landing = workspace?.to === path;
  return {
    to: command.path,
    label: landing && workspace.label !== command.section ? workspace.label
      : landing && command.label === command.section ? command.tabLabel ?? command.label : command.label,
    ...(landing ? { workspace: true, end: true, activePathPrefix: `/${segment}` } : {}),
    section: command.section,
    feature: command.feature,
    domain: command.domain,
    // A workspace hub row sitting inside a broader section (e.g. Digital Twin
    // inside Identity) uses `navGroup` for its in-page tab header, not to create
    // a single-row sub-group in the parent sidebar section.
    ...(command.navGroup && !(landing && workspace.label !== command.section) ? { navGroup: command.navGroup } : {}),
    // A dynamic row keeps its own record-list grandchildren, so it stays at
    // section level even when its manifest entry names a hub parent.
    ...(command.parentPath && !NAV_PRESENTATION[path].dynamic ? { parentPath: command.parentPath } : {}),
    ...NAV_PRESENTATION[path],
  };
};

const presentedNavRows = Object.keys(NAV_PRESENTATION).map(navRowForPath);

// A hub can own several route prefixes when its records have legacy URLs.
const activePrefixesByPath = new Map(presentedNavRows.map((row) =>
  [row.to, row.activePathPrefixes || [row.activePathPrefix || row.to]]));
const pathWithinPrefix = (pathname, prefix) => pathname === prefix || pathname.startsWith(prefix + '/');
const pathWithinRow = (pathname, rowPath) => (
  (activePrefixesByPath.get(rowPath) || [rowPath]).some((prefix) => pathWithinPrefix(pathname, prefix))
);

const sectionNavItem = (section) => {
  const { defaultTo, icon } = SECTION_PRESENTATION[section];
  const feature = SECTION_FEATURE.get(section);
  const domain = SECTION_DOMAIN.get(section);
  const children = presentedNavRows
    .filter((row) => row.section === section && !row.single && !row.parentPath)
    .concat(LOCAL_SECTION_ROWS[section] || [])
    .sort((a, b) => a.label.localeCompare(b.label));
  const childByPath = new Map(children.filter((child) => child.to).map((child) => [child.to, child]));
  const tabGroups = getSectionNavGroups(section)
    .map((group) => ({ ...group, children: group.tabs.map((tab) => childByPath.get(tab.to)).filter(Boolean) }))
    .filter((group) => group.children.length > 0);
  let sectionGroups = tabGroups;
  if (sectionGroups.length === 0) {
    const byGroup = new Map();
    for (const child of children) {
      if (!child.navGroup) continue;
      const list = byGroup.get(child.navGroup) || [];
      list.push(child);
      byGroup.set(child.navGroup, list);
    }
    sectionGroups = [...byGroup.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, groupChildren]) => ({ label, children: groupChildren }));
  }
  // A grouped section still lists its rows that belong to no group, first and
  // without a heading, so adding groups can never hide a destination.
  const groupedChildren = new Set(sectionGroups.flatMap((group) => group.children));
  const ungrouped = children.filter((child) => !groupedChildren.has(child));
  const groups = sectionGroups.length > 0 && ungrouped.length > 0
    ? [{ label: '', children: ungrouped }, ...sectionGroups]
    : sectionGroups;
  return { label: section, feature, domain, children, groups, defaultTo, icon };
};

const mainRows = ['/', '/review', '/eidoverse'].map(navRowForPath);
const appsCommand = navRowForPath('/apps');
const goalsRow = sectionNavItem('Goals');
const sectionRows = Object.fromEntries(SECTION_ORDER.map((section) => [section, sectionNavItem(section)]));

const navItems = [
  ...mainRows,
  { separator: true, localOnly: true },
  { ...appsCommand, dynamic: 'apps', defaultTo: appsCommand.to, children: [] },
  ...SECTIONS_BEFORE_GOALS.map((section) => sectionRows[section]),
  goalsRow,
  ...SECTIONS_AFTER_GOALS.map((section) => sectionRows[section]),
  { moreLabel: true, localOnly: true },
  ...SECTIONS_BELOW_MORE.map((section) => sectionRows[section]),
];

// The pin/unpin toggle shared by every pinnable sidebar row (Pinned/Recent rows
// and the top-level single rows). It must not navigate, so it swallows the click
// (preventDefault + stopPropagation). A pinned row shows a filled pin in the
// accent color; an unpinned row reveals the affordance only on hover/focus of
// the enclosing `group`.
function PinButton({ label, pinned, onTogglePin }) {
  return (
    <button
      type="button"
      aria-label={pinned ? `Unpin ${label}` : `Pin ${label}`}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onTogglePin(); }}
      className={`inline-flex min-w-[44px] min-h-[44px] items-center justify-center rounded-lg hover:bg-port-border/50 pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 lg:px-2 lg:py-1.5 ${pinned ? 'text-port-accent' : 'text-gray-500 opacity-40 [@media(hover:hover)]:sm:opacity-0 [@media(hover:hover)]:sm:group-hover:opacity-100 group-focus-within:opacity-100'}`}
    >
      {pinned ? <PinOff size={14} /> : <Pin size={14} />}
    </button>
  );
}

// One row in the sidebar's Pinned/Recent sections: a nav link plus a pin/unpin
// toggle that does not navigate (stops propagation). Pinned rows show a filled
// pin; recent rows reveal the pin affordance on hover/focus.
// Labels wrap (no truncate) so long app/series names stay readable in the
// narrow rail; the pin is absolutely positioned so it doesn't steal label width.
// `compact` is the dense style for dynamic record rows (one per series /
// universe / music video), which can run long: smaller type, tighter leading.
// Coarse pointers keep the 44px touch target.
function WorkingSetRow({ entry, pinned, onTogglePin, onNavigate, navigationState, isActive, announced = true, compact = false }) {
  const Icon = entry.icon;
  return (
    <div className="group relative mx-2 min-w-0 min-h-[44px] pointer-fine:lg:min-h-0">
      <Link
        to={entry.path}
        aria-current={isActive && announced ? 'page' : undefined}
        onClick={onNavigate}
        state={navigationState}
        title={entry.caption ? `${entry.title || entry.label} · ${entry.caption}` : entry.title || entry.label}
        className={`flex items-center min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 pr-9 rounded-lg transition-colors min-w-0 ${
          compact ? 'gap-2 px-2 py-1 text-xs' : 'gap-3 px-3 py-2 text-sm'
        } ${
          isActive ? 'bg-port-accent/10 text-port-accent' : 'text-gray-400 hover:text-white hover:bg-port-border/50'
        }`}
      >
        {Icon && (
          <Icon
            size={compact ? 12 : 16}
            className={`${compact ? 'shrink-0' : 'shrink-0 mt-0.5'}${entry.iconClassName ? ` ${entry.iconClassName}` : ''}`}
          />
        )}
        <span className={`min-w-0 break-words ${compact ? 'leading-tight' : 'leading-snug'}`}>
          {entry.label}
          {entry.caption && <span className="block text-[10px] leading-tight text-gray-500 truncate">{entry.caption}</span>}
        </span>
      </Link>
      <div className="absolute right-0 top-0 bottom-0 flex items-center">
        <PinButton label={entry.label} pinned={pinned} onTogglePin={onTogglePin} />
      </div>
    </div>
  );
}

// A top-level *single* nav row (Dashboard / Review Hub / Eidoverse / Goals). Unlike a
// section, it links straight to one destination — and unlike WorkingSetRow it
// carries the heavier top-level row weight and the collapsed-rail layout
// (icon-only, centered). When expanded it also exposes the same hover/focus
// pin/unpin affordance as WorkingSetRow so these destinations can be pinned too;
// the pin button is omitted in the collapsed rail, mirroring the Pinned/Recent
// sections which only render when the sidebar is expanded.
export function SingleNavRow({ item, collapsed, active, pinned, onTogglePin, onNavigate, navigationState }) {
  const Icon = item.icon;
  return (
    <div className={`group relative min-w-0 mx-2 min-h-[44px] pointer-fine:lg:min-h-0 ${collapsed ? 'lg:flex lg:justify-center' : ''}`}>
      <NavLink
        to={item.to}
        end={item.to === '/'}
        onClick={onNavigate}
        state={navigationState}
        className={`flex items-center min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors min-w-0 ${
          collapsed ? 'lg:justify-center lg:px-2' : 'pr-9'
        } ${
          active
            ? 'bg-port-accent/10 text-port-accent'
            : 'text-gray-400 hover:text-white hover:bg-port-border/50'
        }`}
        title={item.label}
        aria-label={collapsed ? item.label : undefined}
      >
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <Icon size={20} className="shrink-0" />
          <span className={`min-w-0 break-words leading-snug ${collapsed ? 'lg:hidden' : ''}`}>
            {item.label}
          </span>
        </div>
      </NavLink>
      {!collapsed && (
        <div className="absolute right-0 top-0 bottom-0 flex items-center">
          <PinButton label={item.label} pinned={pinned} onTogglePin={onTogglePin} />
        </div>
      )}
    </div>
  );
}

const DYNAMIC_ROWS = {
  pipelineSeries: { basePath: '/pipeline/series', untitled: '(untitled series)' },
  universes: { basePath: '/universes', untitled: '(untitled universe)' },
  musicVideos: { basePath: '/music-video', untitled: '(untitled music video)' },
};
const isRecordRoute = (path, base) => path.startsWith(base + '/');

const musicVideoRecordStatus = (record, label, fallbackIcon) => {
  if (record.isCompleted === true) {
    return { icon: CheckCircle, iconClassName: 'text-port-success', title: `${label} (Completed)` };
  }
  if (record.isCompleted === false) {
    return { icon: Clapperboard, iconClassName: 'text-port-warning', title: `${label} (In progress)` };
  }
  return { icon: fallbackIcon, title: label };
};

export default function SidebarNav({ collapsed, setCollapsed, mobileOpen, closeMobileNav, desktopNav, onOpenVersionGuide, sidebarRef: externalSidebarRef }) {
  const location = useLocation();
  const internalSidebarRef = useRef(null);
  const sidebarButtonRef = useSwapFocus(collapsed);
  const sidebarRef = externalSidebarRef || internalSidebarRef;
  const sidebarCollapsed = collapsed && !mobileOpen;
  const mobileNavActive = mobileOpen && !desktopNav;
  // Attach the focus request to the navigation so it survives a delayed commit.
  // Close immediately to let the current page show an unsaved-changes confirmation.
  const mobileNavState = mobileNavActive ? { mobileNavSourceKey: location.key } : undefined;
  useFocusTrap(mobileNavActive, sidebarRef);
  useEscLayer(mobileNavActive, closeMobileNav);

  const [expandedSections, setExpandedSections] = useState({});
  const [expandedSubSections, setExpandedSubSections] = useState({});
  const [flyout, setFlyout] = useState(null);
  const flyoutCloseTimer = useRef(null);
  const cancelCloseFlyout = useCallback(() => clearTimeout(flyoutCloseTimer.current), []);
  const closeFlyout = useCallback(() => {
    cancelCloseFlyout();
    setFlyout(null);
  }, [cancelCloseFlyout]);
  const flyoutId = useId();
  const navId = useId();
  const flyoutTriggerRef = useRef(null);
  // Restoring focus to the trigger fires its row's onFocus; without this latch
  // that would immediately reopen the flyout the user just dismissed.
  const suppressFlyoutOpenRef = useRef(false);
  const openFlyout = (event, label, focusFirst = false) => {
    cancelCloseFlyout();
    const row = event.currentTarget;
    const rect = row.getBoundingClientRect();
    flyoutTriggerRef.current = row.querySelector('a, button');
    setFlyout(prev => ({
      label,
      pathname: location.pathname,
      top: rect.top,
      left: rect.right + 4,
      focusToken: (prev?.focusToken || 0) + (focusFirst ? 1 : 0),
    }));
  };
  const dismissFlyout = useCallback(({ restoreFocus = true } = {}) => {
    closeFlyout();
    if (restoreFocus && flyoutTriggerRef.current) {
      suppressFlyoutOpenRef.current = true;
      flyoutTriggerRef.current.focus();
      suppressFlyoutOpenRef.current = false;
    }
  }, [closeFlyout]);
  const handleSectionKeyDown = (event, label) => {
    if (event.key === 'Escape') {
      closeFlyout();
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      openFlyout({ currentTarget: event.currentTarget.parentElement }, label, true);
    }
  };
  const scheduleCloseFlyout = () => {
    cancelCloseFlyout();
    flyoutCloseTimer.current = setTimeout(closeFlyout, 180);
  };
  useEffect(() => cancelCloseFlyout, [cancelCloseFlyout]);
  const railActive = desktopNav && sidebarCollapsed;
  useEffect(() => { closeFlyout(); }, [closeFlyout, location.pathname, railActive]);
  const flyoutSection = railActive && flyout?.pathname === location.pathname ? flyout.label : null;
  useEscLayer(Boolean(flyoutSection), () => {
    const active = document.activeElement;
    const flyoutEl = document.getElementById(flyoutId);
    const restoreFocus = Boolean(
      active && (active === flyoutTriggerRef.current || flyoutEl?.contains(active)),
    );
    dismissFlyout({ restoreFocus });
  });
  const { features, isFeatureEnabled, isDomainEnabled } = useInstanceFeatures();
  const isSectionVisible = useCallback((section) => (
    isFeatureEnabled(SECTION_FEATURE.get(section))
    && (typeof isDomainEnabled === 'function' ? isDomainEnabled(SECTION_DOMAIN.get(section)) : true)
  ), [isFeatureEnabled, isDomainEnabled]);
  const hiddenDomainCount = useMemo(() => {
    if (features === null) return 0;
    let count = 0;
    for (const section of SECTION_DOMAIN.keys()) {
      if (!isSectionVisible(section)) count += 1;
    }
    return count;
  }, [features, isSectionVisible]);
  const workingSet = useNavWorkingSet();
  const { pin, unpin, isPinned, pinnedPaths, recentPaths } = workingSet;
  const savedPaths = useMemo(
    () => [...pinnedPaths, ...recentPaths.filter(path => path !== location.pathname)],
    [pinnedPaths, recentPaths, location.pathname],
  );
  const needsLegacyPaths = savedPaths.some((path) => PREVIOUS_PATHS.some((from) => matchesPreviousPath(from, path)));
  const [migrateStoredPath, setMigrateStoredPath] = useState(null);
  useEffect(() => {
    if (!needsLegacyPaths || migrateStoredPath) return undefined;
    let active = true;
    importWithRetry(() => import('../lib/navLegacyRoutes.js')).then(({ migrateStoredNavPath }) => {
      if (active) setMigrateStoredPath(() => migrateStoredNavPath);
    }).catch(() => null);
    return () => { active = false; };
  }, [needsLegacyPaths, migrateStoredPath]);
  const referencedPaths = migrateStoredPath ? savedPaths.map(migrateStoredPath) : savedPaths;
  const needed = (section, base) => (flyoutSection === section)
    || (!sidebarCollapsed && (desktopNav || mobileOpen) && expandedSections[section] === true)
    || referencedPaths.some(path => isRecordRoute(path, base));

  const sidebarApps = useSidebarApps({ enabled: needed('Apps', '/apps') });
  const pipelineSeries = useSidebarSeries(needed('Create', DYNAMIC_ROWS.pipelineSeries.basePath));
  const universes = useSidebarUniverses(needed('Create', DYNAMIC_ROWS.universes.basePath));
  const musicVideos = useSidebarMusicVideos(needed('Create', DYNAMIC_ROWS.musicVideos.basePath));

  // Manifest-only paths (e.g. /wiki/log, /goals/tree) have no sidebar leaf, so
  // they resolve out of the shell navigation data that already backs
  // `commandByPath`. Reading the bundle instead of re-fetching `/palette/manifest`
  // is what lets a Pinned/Recent row for one of those paths render on the FIRST
  // paint rather than popping in once a request lands (and keeps it rendering on
  // an install where that request fails). They still honour the feature gate, so
  // a row pinned before the user disabled its feature stops resolving too.
  const manifestEntryByPath = useMemo(() => {
    const map = new Map();
    filterNavByFeatures([...commandByPath.values()], isFeatureEnabled, isDomainEnabled).forEach((c) => {
      map.set(c.path, { path: c.path, label: c.label, section: c.section, icon: NAV_PRESENTATION[c.path]?.icon || Navigation });
    });
    return map;
  }, [isFeatureEnabled, isDomainEnabled]);

  // Build dynamic nav items with app children + record-list grandchildren
  // (Series, Universes, Music Video projects): each dynamic row lists its
  // records under `${basePath}/${id}`, highlighted while on that record or any
  // of its sub-pages. Decorators live inside the memo so their closures over the
  // lists need no lint suppression and aren't reallocated on every render.
  const resolvedNavItems = useMemo(() => {
    const records = { pipelineSeries, universes, musicVideos };
    const decorateDynamicChild = (child) => {
      const list = DYNAMIC_ROWS[child.dynamic];
      if (!list) return child;
      return {
        ...child,
        grandChildren: records[child.dynamic].map((record) => {
          const label = record.name || list.untitled;
          const presentation = child.dynamic === 'musicVideos'
            ? musicVideoRecordStatus(record, label, child.icon)
            : { icon: child.icon, title: label };
          return {
            to: `${list.basePath}/${record.id}`,
            label,
            ...presentation,
            activePathPrefix: `${list.basePath}/${record.id}`,
            compact: true,
          };
        }),
      };
    };
    // A manifest `parentPath` nests the row under its parent row as a
    // third-level link instead of dropping it from the sidebar.
    const decorateParentChild = (child) => {
      if (!child.to || child.grandChildren) return child;
      const nested = presentedNavRows
        .filter((row) => row.parentPath === child.to && isFeatureEnabled(row.feature))
        .sort((a, b) => a.label.localeCompare(b.label))
        .map((row) => ({ to: row.to, label: row.label, title: row.label, icon: row.icon, activePathPrefix: row.to }));
      return nested.length > 0 ? { ...child, grandChildren: nested } : child;
    };
    // Feature gate, applied before any decoration: a disabled feature drops its
    // whole section (POST) or just its tagged rows (DataDog, JIRA), and a
    // section left with no navigable child disappears with them. Sections that
    // lose nothing keep their identity so the memo below doesn't reallocate.
    const hasVisibleBelowMore = SECTIONS_BELOW_MORE.some((section) => isSectionVisible(section));
    const gatedItems = navItems.flatMap((item) => {
      if (item.moreLabel && !hasVisibleBelowMore) return [];
      if (!isFeatureEnabled(item.feature)) return [];
      if (typeof isDomainEnabled === 'function' && !isDomainEnabled(item.domain)) return [];
      if (!Array.isArray(item.children)) return [item];
      const children = item.children.filter((child) => isFeatureEnabled(child.feature));
      if (children.length === item.children.length) return [item];
      const navigable = item.dynamic || item.defaultTo || children.some((child) => child.to || child.href);
      const groups = item.groups
        ?.map((group) => ({ ...group, children: group.children.filter((child) => isFeatureEnabled(child.feature)) }))
        .filter((group) => group.children.length > 0);
      return navigable ? [{ ...item, children, ...(groups ? { groups } : {}) }] : [];
    });

    return gatedItems.map((item) => {
      if (item.dynamic === 'apps') {
        return {
          ...item,
          children: [
            { to: '/apps', label: 'Dashboard', icon: LayoutDashboard, end: true },
            // Cross-app pages the manifest nests under Apps (Issues, Pull
            // Requests) sit beside Dashboard, above the per-app list.
            ...presentedNavRows
              .filter((row) => row.parentPath === '/apps' && isFeatureEnabled(row.feature))
              .sort((a, b) => a.label.localeCompare(b.label))
              .map((row) => ({ to: row.to, label: row.label, icon: row.icon })),
            { separator: true },
            ...sidebarApps.map((app) => ({
              to: `/apps/${app.id}`,
              label: app.name,
              icon: Package,
            })),
          ],
        };
      }
      if (Array.isArray(item.children)) {
        const decorate = (child) => decorateParentChild(decorateDynamicChild(child));
        return {
          ...item,
          children: item.children.map(decorate),
          ...(item.groups ? { groups: item.groups.map((group) => ({ ...group, children: group.children.map(decorate) })) } : {}),
        };
      }
      return item;
    });
  }, [sidebarApps, pipelineSeries, universes, musicVideos, isFeatureEnabled, isDomainEnabled, isSectionVisible]);

  // Flat path -> { path, label, icon } lookup over every leaf nav row, so the
  // Pinned/Recent sections render a stored path with its real label + icon.
  // Workspace landing rows use their original manifest label in the working set.
  const navEntryByPath = useMemo(() => {
    const map = new Map();
    const addLeaf = (leaf, parentLabel) => {
      if (leaf?.to && !leaf.workspace && !map.has(leaf.to)) {
        map.set(leaf.to, {
          path: leaf.to,
          section: leaf.section ?? parentLabel,
          label: leaf.label,
          title: leaf.title,
          icon: leaf.icon,
          iconClassName: leaf.iconClassName,
          end: leaf.end,
        });
      }
    };
    resolvedNavItems.forEach((item) => {
      if (item.single) addLeaf(item, item.label);
      (item.children || []).forEach((child) => {
        addLeaf(child, item.label);
        (child.grandChildren || []).forEach((grandChild) => addLeaf(grandChild, item.label));
      });
    });
    return map;
  }, [resolvedNavItems]);

  // Stored Pinned/Recent paths outlive the routes they were saved from. When a
  // page MOVES, its old path stops matching anything here and the row silently
  // renders nothing — so a miss falls back through the manifest's `previousPaths`
  // to where the page lives now, and the entry carries that CURRENT path so the
  // row navigates (and unpins) by it. Resolution is where this belongs rather
  // than a rewrite-on-read: a path that resolves to nothing is left untouched,
  // which matters because the dynamic app/series/universe rows load async and
  // "unresolvable" is a normal transient state during boot.
  const recordTitles = useSyncExternalStore(subscribeRecordTitles, getRecordTitles);
  // A label shared by several nav rows ("Dashboard", "Overview") needs its section beside
  // it, or two rows in Recent read the same and open different pages.
  const duplicateLabels = useMemo(() => {
    const counts = new Map();
    new Map([...manifestEntryByPath, ...navEntryByPath]).forEach(({ label }) => counts.set(label, (counts.get(label) || 0) + 1));
    return new Set([...counts].filter(([, count]) => count > 1).map(([label]) => label));
  }, [navEntryByPath, manifestEntryByPath]);
  const navEntries = useMemo(() => [...navEntryByPath.values(), ...manifestEntryByPath.values()], [navEntryByPath, manifestEntryByPath]);

  const resolveNavEntry = useCallback(
    (path) => {
      const exact = (p) => navEntryByPath.get(p) || manifestEntryByPath.get(p);
      const current = exact(path) ? path : (migrateStoredPath?.(path) ?? path);
      const direct = exact(current);
      if (direct) {
        return duplicateLabels.has(direct.label) && direct.section && direct.section !== direct.label && direct.section !== 'Main'
          ? { ...direct, label: `${direct.section}: ${direct.label}`, title: undefined }
          : direct;
      }
      // A record page (`/mood-boards/<id>`) has no row of its own: show it under its
      // parent page's icon, named by the stored record title when its page published one.
      const parent = longestParentMatch(current, navEntries);
      if (!parent) return null;
      // The parent of a step or shot can be the record's own row, which already carries the same name.
      const label = recordTitles[current] || parent.label;
      return { ...parent, path: current, end: false, label, caption: label === parent.label ? undefined : parent.label };
    },
    [navEntryByPath, manifestEntryByPath, migrateStoredPath, navEntries, duplicateLabels, recordTitles],
  );

  const { pinned, recent } = useResolvedNavWorkingSet(workingSet, resolveNavEntry, location.pathname);

  const activeCommand = getNavCommandForPath(location.pathname);
  const owningSection = activeCommand?.section;

  // Use static paths so a record deep link can expand its section before its
  // list or instance features load. The Apps index needs only the page, so it stays collapsed.
  useEffect(() => {
    const pathname = location.pathname;
    const sections = {};
    const subSections = {};
    for (const item of navItems) {
      if (item.dynamic === 'apps') {
        if (isRecordRoute(pathname, '/apps')) sections[item.label] = true;
        continue;
      }
      if (!item.children?.length) continue;
      if (owningSection === item.label) sections[item.label] = true;
      for (const child of item.children) {
        if (child.to && pathWithinRow(pathname, child.to)) {
          sections[item.label] = true;
          subSections[child.to] = true;
        }
        if (child.to && activeCommand?.path === child.to) {
          sections[item.label] = true;
          subSections[child.to] = true;
        }
        const dynamic = DYNAMIC_ROWS[child.dynamic];
        if (dynamic && isRecordRoute(pathname, dynamic.basePath)) {
          sections[item.label] = true;
          subSections[child.to] = true;
        }
      }
    }
    for (const row of presentedNavRows) {
      if (!row.parentPath) continue;
      if (pathWithinRow(pathname, row.to)) {
        sections[row.section] = true;
        subSections[row.parentPath] = true;
      }
    }
    if (Object.keys(sections).length) setExpandedSections(previous => ({ ...previous, ...sections }));
    if (Object.keys(subSections).length) setExpandedSubSections(previous => ({ ...previous, ...subSections }));
  }, [location.pathname, owningSection, activeCommand?.path]);

  const toggleSection = (label) => {
    setExpandedSections(prev => ({
      ...prev,
      [label]: !prev[label]
    }));
  };

  const toggleSubSection = (path) => {
    setExpandedSubSections(prev => ({
      ...prev,
      [path]: !prev[path],
    }));
  };

  const isActive = (path) => {
    if (path === '/') return location.pathname === '/';
    const declaredPath = commandByPath.has(path);
    const matchedCommand = declaredPath ? activeCommand : null;
    if (matchedCommand?.section === 'Models') {
      const owningTab = getSectionNavTabForPath('Models', location.pathname);
      return owningTab?.to === path || matchedCommand.path === path;
    }
    return pathWithinRow(location.pathname, path);
  };

  // The page on screen belongs to one row of a section: the deepest one that contains it. A parent
  // whose nested list is closed stands in for the row it hides.
  const currentRowPath = (item, isNestedOpen = () => true) => {
    let current = null;
    for (const child of item.children || []) {
      if (!child.to) continue;
      const nested = isNestedOpen(child) ? child.grandChildren || [] : [];
      for (const path of [
        ...((child.end ? location.pathname === child.to : isActive(child.to)) ? [child.to] : []),
        ...nested.filter((gc) => pathWithinPrefix(location.pathname, gc.activePathPrefix || gc.to)).map((gc) => gc.to),
      ]) {
        if (!current || path.length > current.length) current = path;
      }
    }
    return current;
  };
  const pageRowPath = resolvedNavItems.map((item) => currentRowPath(item)).reduce((a, b) => ((b?.length || 0) > (a?.length || 0) ? b : a), null);

  const isNestedListOpen = (child) => expandedSubSections[child.to] === true;
  // One row is announced as the open page. A pin of that page keeps its highlight, but its own row wins while it shows.
  const pageRowShows = !sidebarCollapsed && resolvedNavItems.some((item) => (item.single
    ? item.to && isActive(item.to)
    : expandedSections[item.label] && currentRowPath(item, isNestedListOpen)));
  const isPinActive = ({ path, end }) => {
    // A saved parent page is not the open page while a row below it is.
    if (pageRowPath && pageRowPath !== path && pathWithinPrefix(pageRowPath, path)) return false;
    if (end) return location.pathname === path;
    // Saved landing tabs still represent their manifest destinations.
    if (SIDEBAR_WORKSPACES[path.split('/')[1]]?.to === path) return pathWithinPrefix(location.pathname, path);
    return isActive(path);
  };

  const isSectionActive = (item) => {
    if (item.single && item.to) {
      return isActive(item.to);
    }
    if (owningSection === item.label || (item.defaultTo && isActive(item.defaultTo))) return true;
    if (item.children) {
      return item.children.some(child =>
        (child.to && isActive(child.to)) ||
        (Array.isArray(child.grandChildren) && child.grandChildren.some(gc => {
          const prefix = gc.activePathPrefix || gc.to;
          return pathWithinPrefix(location.pathname, prefix);
        }))
      );
    }
    return false;
  };

  const renderNavItem = (item, index) => {
    // Separator
    if (item.separator) {
      return (
        <div key={`separator-${index}`} className="mx-4 my-2 border-t border-port-border" />
      );
    }

    // "More" section divider — visually groups the long-tail sections below it.
    if (item.moreLabel) {
      return <div key="more-label" className="mx-4 mt-3 mb-1 pt-2 border-t border-port-border text-[10px] font-semibold uppercase tracking-wide text-gray-500">More</div>;
    }

    const Icon = item.icon;

    // External link
    if (item.external) {
      const href = localRowHref(item);

      return (
        <a
          key={item.href}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={`flex items-center min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 gap-3 mx-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors min-w-0 ${
            sidebarCollapsed ? 'lg:justify-center lg:px-2' : 'justify-between'
          } text-gray-400 hover:text-white hover:bg-port-border/50`}
          title={item.label}
        >
          <div className="flex items-start gap-3 min-w-0">
            <Icon size={20} className="shrink-0" />
            <span className={`min-w-0 break-words leading-snug ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
              {item.label}
            </span>
          </div>
          {!sidebarCollapsed && <ExternalLink size={14} className="text-gray-500 shrink-0 mt-0.5" />}
        </a>
      );
    }

    if (item.single) {
      const singlePinned = isPinned(item.to);
      return (
        <SingleNavRow
          key={item.to}
          item={item}
          collapsed={sidebarCollapsed}
          active={isActive(item.to)}
          pinned={singlePinned}
          onTogglePin={() => (singlePinned ? unpin(item.to) : pin(item.to))}
          onNavigate={closeMobileNav}
          navigationState={mobileNavState}
        />
      );
    }

    // Collapsible section
    const defaultChildPath = item.defaultTo
      || (item.children && item.children.find(c => c.to)?.to)
      || null;

    const SectionRow = defaultChildPath ? Link : 'button';
    const activateSection = (event) => {
      if (defaultChildPath && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
      if (!defaultChildPath || (item.children?.length && !expandedSections[item.label] && !sidebarCollapsed)) {
        toggleSection(item.label);
      }
      closeMobileNav();
    };

    const sectionActive = isSectionActive(item);
    const currentPath = expandedSections[item.label] && !sidebarCollapsed ? currentRowPath(item, isNestedListOpen) : null;
    const sectionRowClasses = `flex items-center min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
      sectionActive
        ? 'bg-port-accent/10 text-port-accent'
        : 'text-gray-400 hover:text-white hover:bg-port-border/50'
    }`;

    const renderChild = (child, childIndex) => {
      if (child.separator) {
        return <div key={`child-sep-${childIndex}`} className="mx-3 my-1 border-t border-port-border" />;
      }
      const ChildIcon = child.icon;
      if (child.external) {
        const childHref = localRowHref(child);
        return (
          <a
            key={child.href}
            href={childHref}
            target="_blank"
            rel="noopener noreferrer"
            title={child.label}
            className="flex items-center min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 justify-between gap-3 px-3 py-2 rounded-lg text-sm transition-colors text-gray-500 hover:text-white hover:bg-port-border/50 min-w-0"
          >
            <div className="flex items-start gap-3 min-w-0">
              <ChildIcon size={16} className="shrink-0 mt-0.5" />
              <span className="min-w-0 break-words leading-snug">{child.label}</span>
            </div>
            <ExternalLink size={12} className="text-gray-500 shrink-0 mt-0.5" />
          </a>
        );
      }
      const grandChildren = Array.isArray(child.grandChildren) ? child.grandChildren : [];
      const grandChildrenExpanded = isNestedListOpen(child);
      const childIsPinned = isPinned(child.to);
      return (
        <div key={child.to} className="min-w-0">
          <div className="flex items-center min-w-0">
            <div className="min-w-0 flex-1">
              <WorkingSetRow
                entry={{ path: child.to, label: child.label, icon: ChildIcon }}
                pinned={childIsPinned}
                onTogglePin={() => (childIsPinned ? unpin(child.to) : pin(child.to))}
                onNavigate={closeMobileNav}
                navigationState={mobileNavState}
                isActive={child.to === currentPath}
              />
            </div>
            {grandChildren.length > 0 && (
              <button
                type="button"
                aria-label={grandChildrenExpanded ? `Collapse ${child.label}` : `Expand ${child.label}`}
                aria-expanded={grandChildrenExpanded}
                onClick={() => toggleSubSection(child.to)}
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-2 text-gray-500 hover:text-white hover:bg-port-border/50 rounded-lg"
              >
                {grandChildrenExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            )}
          </div>
          {grandChildren.length > 0 && grandChildrenExpanded && (
            <div className="ml-6 mt-0.5 mb-1 border-l border-port-border/50 pl-2 min-w-0">
              {grandChildren.map((gc) => (
                <WorkingSetRow
                  key={gc.to}
                  entry={{
                    path: gc.to,
                    label: gc.label,
                    title: gc.title,
                    icon: gc.icon,
                    iconClassName: gc.iconClassName,
                  }}
                  pinned={isPinned(gc.to)}
                  onTogglePin={() => (isPinned(gc.to) ? unpin(gc.to) : pin(gc.to))}
                  onNavigate={closeMobileNav}
                  navigationState={mobileNavState}
                  isActive={gc.to === currentPath}
                  compact={gc.compact}
                />
              ))}
            </div>
          )}
        </div>
      );
    };

    const hasChildrenForFlyout = railActive && Array.isArray(item.children) && item.children.length > 0;

    return (
      <div key={item.label} className="mx-2 min-w-0">
        <div
          className={`flex items-stretch min-w-0 ${sidebarCollapsed ? 'lg:justify-center' : ''}`}
          onMouseEnter={hasChildrenForFlyout ? (e) => openFlyout(e, item.label) : undefined}
          onMouseLeave={hasChildrenForFlyout ? scheduleCloseFlyout : undefined}
          onFocus={hasChildrenForFlyout ? (e) => { if (!suppressFlyoutOpenRef.current) openFlyout(e, item.label); } : undefined}
          onBlur={hasChildrenForFlyout ? scheduleCloseFlyout : undefined}
        >
          <SectionRow
            {...(defaultChildPath ? { to: defaultChildPath, state: mobileNavState } : { type: 'button' })}
            onClick={activateSection}
            className={`flex-1 min-w-0 ${sectionRowClasses} ${sidebarCollapsed ? 'lg:justify-center lg:px-2' : 'justify-between'}`}
            title={sidebarCollapsed ? item.label : undefined}
            aria-label={sidebarCollapsed ? item.label : undefined}
            aria-controls={hasChildrenForFlyout && flyoutSection === item.label ? flyoutId : undefined}
            onKeyDown={hasChildrenForFlyout ? (e) => handleSectionKeyDown(e, item.label) : undefined}
            aria-expanded={hasChildrenForFlyout ? flyoutSection === item.label : undefined}
            aria-current={!sectionActive || currentPath ? undefined : location.pathname === defaultChildPath ? 'page' : 'true'}
          >
            <div className="flex items-center gap-3 min-w-0">
              <Icon size={20} className="shrink-0" />
              <span className={`min-w-0 break-words leading-snug ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
                {item.label}
              </span>
            </div>
          </SectionRow>
          {!sidebarCollapsed && item.children?.length > 0 && (
            <button
              type="button"
              aria-label={expandedSections[item.label] ? `Collapse ${item.label}` : `Expand ${item.label}`}
              aria-expanded={!!expandedSections[item.label]}
              onClick={() => toggleSection(item.label)}
              className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 text-gray-400 hover:text-white hover:bg-port-border/50 rounded-lg"
            >
              {expandedSections[item.label]
                ? <ChevronDown size={16} />
                : <ChevronRight size={16} />
              }
            </button>
          )}
        </div>

        {/* Children items */}
        {expandedSections[item.label] && !sidebarCollapsed && (
          <div className="ml-4 mt-1 min-w-0">
            {(item.groups?.length ? item.groups : [{ label: '', children: item.children }]).map((group) => {
              if (!group.label) return group.children.map(renderChild);
              const labelId = `${navId}-${item.label}-${group.label}`.replace(/\s+/g, '-');
              return (
                <div key={`child-group-${group.label}`} role="group" aria-labelledby={labelId} className="min-w-0">
                  <div id={labelId} className="px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                    {group.label}
                  </div>
                  {group.children.map(renderChild)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const flyoutItem = flyoutSection && resolvedNavItems.find(item => item.label === flyoutSection);
  return (
    <>
      {/* Sidebar */}
      <aside
        ref={sidebarRef}
        id="app-sidebar"
        aria-label="App sidebar"
        inert={!desktopNav && !mobileNavActive}
        aria-hidden={!desktopNav && !mobileNavActive ? true : undefined}
        role={mobileNavActive ? 'dialog' : undefined}
        aria-modal={mobileNavActive ? 'true' : undefined}
        aria-label={mobileNavActive ? 'Navigation menu' : undefined}
        className={`
          port-app-sidebar
          fixed inset-y-0 left-0 z-50 h-dvh-screen print:hidden
          flex flex-col bg-port-card border-r border-port-border
          transition-all duration-300 ease-in-out
          ${mobileOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
          ${collapsed ? 'lg:w-16' : 'lg:w-64'}
          w-64 short-viewport:overflow-y-auto [&_:focus-visible]:-outline-offset-2!
        `}
      >
        {/* Header with logo and collapse toggle */}
        <div className={`flex min-h-12 shrink-0 items-center px-3 border-b border-port-border ${collapsed ? 'lg:justify-center' : 'justify-between'}`}>
          {/* Expanded: logo + text */}
          <div className={`flex items-center gap-2 ${collapsed ? 'lg:hidden' : ''}`}>
            <Logo size={24} className="shrink-0" />
            <span className="text-port-accent font-semibold whitespace-nowrap">PortOS</span>
          </div>
          {/* Collapsed: just logo, clickable to expand */}
          {collapsed && (
            <button
              ref={sidebarButtonRef}
              type="button"
              onClick={() => setCollapsed(false)}
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 hidden lg:block opacity-95 transition-opacity hover:opacity-80"
              title="Expand sidebar"
              aria-label="Expand sidebar"
            >
              <Logo size={24} ariaLabel="PortOS logo - click to expand sidebar" />
            </button>
          )}
          {/* Expanded: collapse button */}
          {!collapsed && (
            <button
              ref={sidebarButtonRef}
              type="button"
              onClick={() => setCollapsed(true)}
              className="min-h-[44px] min-w-[44px] items-center justify-center hidden lg:flex p-1 text-gray-500 hover:text-white transition-colors"
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
            >
              <ChevronLeft size={20} aria-hidden="true" />
            </button>
          )}
          {/* Mobile close button */}
          <button
            type="button"
            onClick={() => closeMobileNav()}
            className="lg:hidden inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-lg text-gray-500 hover:text-white"
            aria-label="Close sidebar"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        {/* Nav items */}
        <nav aria-label="Primary navigation" className="flex-1 flex flex-col py-4 overflow-y-auto overflow-x-hidden min-w-0 short-viewport:flex-none short-viewport:overflow-visible">
          <div className="shrink-0">
            {!sidebarCollapsed && (pinned.length > 0 || recent.length > 0) && (
              <div className="mb-2">
                {pinned.length > 0 && (
                  <div className="mb-2" data-testid="pinned-section">
                    <div className="px-4 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Pinned</div>
                    {pinned.map((entry) => (
                      <WorkingSetRow key={`pin-${entry.path}`} entry={entry} pinned onTogglePin={() => unpin(entry.path)} onNavigate={closeMobileNav} navigationState={mobileNavState} isActive={isPinActive(entry)} announced={!pageRowShows} />
                    ))}
                  </div>
                )}
                {recent.length > 0 && (
                  <div className="mb-2" data-testid="recent-section">
                    <div className="px-4 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">Recent</div>
                    {recent.map((entry) => (
                      <WorkingSetRow key={`recent-${entry.path}`} entry={entry} pinned={false} onTogglePin={() => pin(entry.path)} onNavigate={closeMobileNav} navigationState={mobileNavState} />
                    ))}
                  </div>
                )}
                <div className="mx-4 my-2 border-t border-port-border" />
              </div>
            )}
            {resolvedNavItems.map(renderNavItem)}
          </div>
          {!sidebarCollapsed && (
            <div className="mt-auto shrink-0 pt-3 px-2">
              <div className="mx-2 mb-2 border-t border-port-border" />
              <Link
                to="/settings/features"
                onClick={closeMobileNav}
                state={mobileNavState}
                className="flex items-center justify-between gap-2 min-h-[44px] lg:min-h-0 pointer-coarse:min-h-11 px-3 py-1.5 rounded-lg text-xs text-port-text-muted hover:text-port-text hover:bg-port-border/50 transition-colors"
              >
                <span>Manage domains</span>
                {hiddenDomainCount > 0 && (
                  <span className="font-mono text-[11px] text-gray-500">{hiddenDomainCount} hidden</span>
                )}
              </Link>
            </div>
          )}
        </nav>

        {/* Footer: the default model, then version and notifications */}
        <div className={`border-t border-port-border ${collapsed ? 'lg:flex lg:flex-col lg:items-center lg:p-2 px-3 py-2.5' : 'px-3 py-2.5'}`}>
          <div className="mb-2">
            {collapsed && <DefaultModelWidget variant="icon" className="hidden lg:inline-flex" />}
            <DefaultModelWidget className={collapsed ? 'lg:hidden' : ''} />
          </div>
          <div className={`flex flex-col items-center gap-2 min-w-0 ${collapsed ? 'lg:flex-col lg:justify-center lg:gap-1' : 'pointer-fine:lg:flex-row pointer-fine:lg:items-center pointer-fine:lg:justify-between pointer-fine:lg:gap-0'}`}>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={`PortOS v${__APP_VERSION__}: What's new and setup`}
              onClick={event => {
                event.currentTarget.focus();
                closeFlyout();
                onOpenVersionGuide();
              }}
              className="min-h-[44px] max-w-full shrink-0 truncate rounded border border-port-border px-1 text-xs font-medium text-port-text-muted hover:border-port-accent hover:text-port-accent focus-visible:outline-port-accent pointer-fine:lg:min-h-0"
              // The release version stays fixed between releases. Only a trusted
              // bundle stamp can identify the running commit without a network read.
              title={TRUSTED_BUNDLE_STAMP
                ? `What's new and setup · ${describeBuild(TRUSTED_BUNDLE_STAMP) ?? 'commit unknown'}`
                : "What's new and setup"}
            >
              v{__APP_VERSION__}
            </button>
            <div className={`flex items-center gap-0.5 min-w-0 max-w-full ${collapsed ? 'lg:flex-col lg:gap-1' : 'flex-wrap justify-center pointer-fine:lg:flex-nowrap'}`}>
              <button
                type="button"
                onClick={openCmdKSearch}
                className={`inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 lg:p-1.5 rounded-lg transition-colors ${collapsed ? 'lg:hidden' : ''} text-gray-500 hover:text-white`}
                title="Search"
                aria-label="Open command palette"
              >
                <Search size={18} />
              </button>
              <ThemeModeToggle />
              <ThemeSwitcherGate className={collapsed ? 'lg:hidden' : ''} />
              <VoiceToggleButton className={collapsed ? 'lg:hidden' : ''} />
              <NotificationBell />
            </div>
          </div>
        </div>
      </aside>

      {flyoutItem && (
        <SidebarFlyout
          item={flyoutItem}
          anchor={flyout}
          close={closeFlyout}
          id={flyoutId}
          focusToken={flyout.focusToken}
          onDismiss={dismissFlyout}
          scheduleCloseFlyout={scheduleCloseFlyout}
          cancelCloseFlyout={cancelCloseFlyout}
          isActive={(path) => path === currentRowPath(flyoutItem)}
          renderPin={({ to, label }) => (
            <PinButton label={label} pinned={isPinned(to)} onTogglePin={() => (isPinned(to) ? unpin(to) : pin(to))} />
          )}
        />
      )}
    </>
  );
}
