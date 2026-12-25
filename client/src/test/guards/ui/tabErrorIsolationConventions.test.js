/**
 * Rule: Every multi-tab page under `client/src/pages/` and multi-tab workspace
 * component under `client/src/components/` must isolate its tab outlets
 * inside `PageLayout` (with `navigation` and without `isolateBody={false}`),
 * `TabPanel` (without `isolate={false}`), `TabbedSectionOutlet`, or `SectionErrorBoundary`,
 * and hubs combining outer and inner boundaries must opt out at the outer layer to avoid
 * double-wrapping.
 * Fix: Use `PageLayout` with `navigation`, `TabPanel`, or `TabbedSectionOutlet` around tab
 * outlets, and pass `isolateBody={false}` / `isolate={false}` when an inner boundary owns isolation.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test `.jsx` modules under `client/src/pages/` and `client/src/components/` (comments masked).
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const PAGE_FILE_RE = /^src\/pages\/[^/]+\.jsx$/;
const COMPONENT_FILE_RE = /^src\/components\/.+\.jsx$/;

// Pure tab-strip header/chrome components that render only navigation controls
// while their parent workspace owns the tabpanel and error boundary.
const PURE_TAB_STRIP_COMPONENTS = new Set([
  'src/components/models/ModelsTabsHeader.jsx',
  'src/components/settings/SettingsTabsHeader.jsx',
  'src/components/shell/ShellSourceSwitch.jsx',
  'src/components/ui/RouteTabsHeader.jsx',
  'src/components/ui/SectionTabsHeader.jsx',
  'src/components/ui/dock/DockPaneChrome.jsx',
]);

// Route/section tab-header primitives that identify a multi-tab workspace.
const HEADER_TAB_NAV_RE = /<(?:GroupedRouteTabsHeader|RouteTabsHeader|[A-Z]\w*TabsHeader)\b/;
const SECTION_BOUNDARY_RE = /<(?:SectionErrorBoundary|TabbedSectionOutlet)\b/;
function findTagMatches(source, tagName) {
  const results = [];
  const startRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
  for (const match of source.matchAll(startRe)) {
    let i = match.index + match[0].length;
    let braceDepth = 0;
    let quote = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        results.push(source.slice(match.index + match[0].length, i));
        break;
      }
      i += 1;
    }
  }
  return results;
}

function hasTabNavigation(source) {
  if (HEADER_TAB_NAV_RE.test(source)) return true;
  // `TabPills variant="filter"` renders toggle chips (`role="group"`), not a tablist with panels.
  const tabPillsTags = findTagMatches(source, 'TabPills');
  return tabPillsTags.some((attrs) => !/\bvariant\s*=\s*(?:["']filter["']|\{\s*["']filter["']\s*\})/.test(attrs));
}

function hasActivePageLayoutIsolation(source) {
  const tags = findTagMatches(source, 'PageLayout');
  return tags.some((attrs) => {
    const optedOut = /\bisolateBody=\{\s*false\s*\}/.test(attrs);
    if (optedOut) return false;
    return /\bnavigation=/.test(attrs) || /\bisolateBody(?:\s*=\{\s*true\s*\}|(?=\s|$))/.test(attrs);
  });
}

function hasActiveTabPanelIsolation(source) {
  const tags = findTagMatches(source, 'TabPanel');
  if (tags.some((attrs) => !/\bisolate=\{\s*false\s*\}/.test(attrs))) return true;
  // GalleryPickerShell wraps its scroll region in TabPanel when passed `tabPanel={...}`.
  const shellTags = findTagMatches(source, 'GalleryPickerShell');
  return shellTags.some((attrs) => /\btabPanel=/.test(attrs));
}

export function checkTabErrorIsolation(rawSource, file) {
  if (PURE_TAB_STRIP_COMPONENTS.has(file)) return [];
  const source = maskComments(rawSource);
  if (!hasTabNavigation(source)) return [];

  const hasPageLayoutIsolation = hasActivePageLayoutIsolation(source);
  const hasTabPanelIsolation = hasActiveTabPanelIsolation(source);
  const hasExplicitBoundary = SECTION_BOUNDARY_RE.test(source);

  const violations = [];

  if (!hasPageLayoutIsolation && !hasTabPanelIsolation && !hasExplicitBoundary) {
    violations.push(
      `${file}: multi-tab workspace renders tab outlets outside PageLayout, TabPanel, TabbedSectionOutlet, or SectionErrorBoundary`,
    );
  }

  if (hasPageLayoutIsolation && (hasTabPanelIsolation || hasExplicitBoundary)) {
    violations.push(
      `${file}: double-wraps SectionErrorBoundary (PageLayout isolates body alongside TabPanel or SectionErrorBoundary — pass isolateBody={false} on PageLayout)`,
    );
  }

  if (hasTabPanelIsolation && hasExplicitBoundary) {
    violations.push(
      `${file}: double-wraps SectionErrorBoundary (TabPanel isolates alongside SectionErrorBoundary/TabbedSectionOutlet — pass isolate={false} on TabPanel)`,
    );
  }

  return violations;
}

describe('multi-tab workspace error isolation conventions', () => {
  const allTracked = trackedSourceFiles(CLIENT_ROOT);
  const pageFiles = allTracked.filter((file) => PAGE_FILE_RE.test(file));
  const componentFiles = allTracked.filter((file) => COMPONENT_FILE_RE.test(file));

  it('scans populated client/src/pages and client/src/components directories', () => {
    expect(pageFiles.length).toBeGreaterThan(50);
    expect(componentFiles.length).toBeGreaterThan(200);
  });

  it('requires every multi-tab page and component to isolate tab outlets without double-wrapping', () => {
    const violations = [...pageFiles, ...componentFiles].flatMap((file) =>
      checkTabErrorIsolation(readText(join(CLIENT_ROOT, file)), file),
    );
    expect(violations).toEqual([]);
  });

  it('rejects unprotected multi-tab hubs and double-wrapped boundaries while clearing valid patterns', () => {
    const unprotected = `
      export default function BadHub() {
        return (
          <div className="flex flex-col h-full">
            <TabPills tabs={TABS} activeTab={tab} onChange={setTab} />
            <div className="flex-1 overflow-auto">{renderTab()}</div>
          </div>
        );
      }
    `;
    const filterChipsOnly = `
      export default function FilterBar() {
        return (
          <div>
            <TabPills variant="filter" tabs={FILTERS} activeTab={filter} onChange={setFilter} />
            <ul>{rows}</ul>
          </div>
        );
      }
    `;
    const doublePageLayout = `
      export default function DoubleHub() {
        return (
          <PageLayout navigation={<TabPills tabs={TABS} activeTab={tab} onChange={setTab} />}>
            <TabPanel prefix="x" tabId={tab}>{renderTab()}</TabPanel>
          </PageLayout>
        );
      }
    `;
    const doubleTabPanel = `
      export default function DoublePanelHub() {
        return (
          <div>
            <TabPills tabs={TABS} activeTab={tab} onChange={setTab} />
            <TabPanel prefix="x" tabId={tab}>
              <SectionErrorBoundary resetKey={tab}>{renderTab()}</SectionErrorBoundary>
            </TabPanel>
          </div>
        );
      }
    `;
    const validPageLayout = `
      export default function GoodPageLayoutHub() {
        return (
          <PageLayout navigation={<GroupedRouteTabsHeader groups={groups} activeTab={tab} />}>
            {renderTab()}
          </PageLayout>
        );
      }
    `;
    const validOptOut = `
      export default function GoodOptOutHub() {
        return (
          <PageLayout navigation={<TabPills tabs={TABS} activeTab={tab} onChange={setTab} />} isolateBody={false}>
            <TabPanel prefix="x" tabId={tab}>{renderTab()}</TabPanel>
          </PageLayout>
        );
      }
    `;
    const validOutlet = `
      export default function GoodOutletHub() {
        return (
          <div>
            <GroupedRouteTabsHeader groups={groups} activeTab={tab} />
            <TabbedSectionOutlet resetKey={tab}>{renderTab()}</TabbedSectionOutlet>
          </div>
        );
      }
    `;
    const validComponent = `
      export default function GoodComponentHub() {
        return (
          <div>
            <TabPills tabs={TABS} activeTab={tab} onChange={setTab} controlsIdPrefix="cmp" />
            <TabPanel prefix="cmp" tabId={tab}>{renderTab()}</TabPanel>
          </div>
        );
      }
    `;

    expect(checkTabErrorIsolation(unprotected, 'src/pages/BadHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(unprotected, 'src/components/BadComponentHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(filterChipsOnly, 'src/components/FilterBar.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(doublePageLayout, 'src/pages/DoubleHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(doubleTabPanel, 'src/pages/DoublePanelHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(validPageLayout, 'src/pages/GoodPageLayoutHub.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(validOptOut, 'src/pages/GoodOptOutHub.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(validOutlet, 'src/pages/GoodOutletHub.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(validComponent, 'src/components/GoodComponentHub.jsx')).toEqual([]);
  });
});
