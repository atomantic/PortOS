import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { ExternalLink, Terminal } from '../components/icons';
import WidgetSkeleton from '../components/dashboard/WidgetSkeleton';
import { WIDGETS_BY_ID } from '../components/dashboard/widgetRegistry';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { filterNavByFeatures } from '../lib/navFeatures.js';
import { LOCAL_SECTION_ROWS, NAV_PRESENTATION, localRowHref } from '../lib/navPresentation.js';
import { getSystemHealth } from '../services/apiSystem.js';
import { NAV_COMMANDS } from '../../../server/lib/navManifest.js';
import { PROCESS_COPY } from '../../../server/lib/ui/copyGlossary.js';

export const DEV_TOOLS_DASHBOARD_PATH = '/devtools/dashboard';

// One line per tool, keyed by its sidebar path (or the label of a local-only row).
// DevToolsDashboard.test.jsx fails when a Dev Tools sidebar destination has no line here.
export const DEV_TOOL_BLURBS = {
  '/ambient': 'Fullscreen glanceable display',
  '/api-reference/catalog': 'HTTP, socket and agent API contracts',
  Autofixer: 'Crash auto-repair agent UI',
  '/browser': 'Signed-in CDP browser for agents',
  '/devtools/runner': 'Run AI or shell tasks in a workspace',
  '/data': 'Data folders, sizes and backups',
  '/devtools/datadog': 'DataDog errors per app',
  '/devtools/github': 'Notifications inbox, repos and automations',
  '/devtools/history': 'Log of actions PortOS ran',
  '/devtools/image-clean': 'Strip metadata and AI artifacts',
  '/instances': 'Federated PortOS peers',
  '/devtools/jira': 'Your JIRA tickets',
  '/devtools/jira/reports': 'Sprint and status reports',
  '/loops': 'Recurring AI prompts on an interval',
  '/devtools/processes': PROCESS_COPY.devToolsBlurb,
  '/security': 'Remote camera and mic feed',
  '/shell': 'Browser terminal on this host',
  '/system-resources/overview': 'CPU, memory, disk and queues',
  '/uploads': 'Files uploaded to PortOS',
  '/devtools/video-download': 'Save YouTube or X videos',
  '/workspace-contexts': 'Switch project context',
};

// Live widgets reused from the main dashboard registry. System Health reads the
// dashboardState slice, so this page supplies its own health read.
const WIDGET_IDS = ['system-health', 'active-processing', 'autofix-metrics'];

// The Dev Tools rows the sidebar lists: manifest destinations with an icon, minus
// nested children and this page itself, plus the section's local-only links.
export function devToolDestinations(isFeatureEnabled) {
  const routed = filterNavByFeatures(NAV_COMMANDS, isFeatureEnabled)
    .filter((command) => command.section === 'Dev Tools'
      && command.path !== DEV_TOOLS_DASHBOARD_PATH
      && NAV_PRESENTATION[command.path]
      && !command.parentPath)
    .map((command) => ({ to: command.path, label: command.label, icon: NAV_PRESENTATION[command.path].icon }));
  return [...routed, ...(LOCAL_SECTION_ROWS['Dev Tools'] || [])]
    .sort((a, b) => a.label.localeCompare(b.label));
}

const TILE_CLASS = 'flex min-h-[44px] min-w-0 items-start gap-2.5 rounded-lg border border-port-border bg-port-card p-3 transition-colors hover:border-port-accent/60 hover:bg-port-border/40';

function ToolTile({ tool }) {
  const Icon = tool.icon;
  const blurb = DEV_TOOL_BLURBS[tool.to] ?? DEV_TOOL_BLURBS[tool.label];
  const body = (
    <>
      {Icon && <Icon size={18} className="mt-0.5 shrink-0 text-port-accent" aria-hidden="true" />}
      <span className="min-w-0">
        <span className="flex items-center gap-1 text-sm font-medium text-white">
          <span className="break-words">{tool.label}</span>
          {tool.external && <ExternalLink size={12} className="shrink-0 text-gray-500" aria-hidden="true" />}
        </span>
        {blurb && <span className="block text-xs leading-snug text-gray-500">{blurb}</span>}
      </span>
    </>
  );
  if (tool.external) {
    return <a href={localRowHref(tool)} target="_blank" rel="noopener noreferrer" className={TILE_CLASS}>{body}</a>;
  }
  return <Link to={tool.to} className={TILE_CLASS}>{body}</Link>;
}

export default function DevToolsDashboard() {
  const { isFeatureEnabled } = useInstanceFeatures();
  const tools = useMemo(() => devToolDestinations(isFeatureEnabled), [isFeatureEnabled]);

  // undefined = first read pending, null = read failed (the widget then hides).
  const [health, setHealth] = useState(undefined);
  const refetchHealth = useCallback(async () => {
    const data = await getSystemHealth({ silent: true }).catch(() => null);
    setHealth((prev) => data ?? (prev === undefined ? null : prev));
  }, []);
  useEffect(() => { refetchHealth(); }, [refetchHealth]);
  const dashboardState = useMemo(() => ({ health: health ?? null, refetchHealth }), [health, refetchHealth]);

  return (
    <PageLayout header={<PageHeader icon={Terminal} title="Dev Tools" />}>
      <div className="mx-auto flex max-w-7xl flex-col gap-4">
        <nav aria-label="Dev Tools" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
          {tools.map((tool) => <ToolTile key={tool.to || tool.href} tool={tool} />)}
        </nav>
        <section aria-label="Live status" className="grid items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
          {WIDGET_IDS.map((id) => {
            const { Component, label, needs } = WIDGETS_BY_ID[id];
            if (needs && health === undefined) {
              return (
                <div key={id} className="h-40">
                  <WidgetSkeleton label={label} status={`Checking ${label.toLowerCase()}…`} />
                </div>
              );
            }
            return (
              <Suspense key={id} fallback={<div className="h-40"><WidgetSkeleton label={label} /></div>}>
                {needs ? <Component dashboardState={dashboardState} /> : <Component />}
              </Suspense>
            );
          })}
        </section>
      </div>
    </PageLayout>
  );
}
