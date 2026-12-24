/**
 * Rule: Every multi-tab page under `client/src/pages/` must isolate its tab outlets
 * inside `PageLayout` (with `navigation` and without `isolateBody={false}`),
 * `TabPanel` (without `isolate={false}`), `TabbedSectionOutlet`, or `SectionErrorBoundary`,
 * and pages combining outer and inner boundaries must opt out at the outer layer to avoid
 * double-wrapping.
 * Fix: Use `PageLayout` with `navigation`, `TabPanel`, or `TabbedSectionOutlet` around tab
 * outlets, and pass `isolateBody={false}` / `isolate={false}` when an inner boundary owns isolation.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test `client/src/pages/*.jsx` modules (comments masked).
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');
const PAGE_FILE_RE = /^src\/pages\/[^/]+\.jsx$/;

// Tab navigation primitives that identify a multi-tab page workspace.
const TAB_NAV_RE = /<(?:TabPills|GroupedRouteTabsHeader|RouteTabsHeader|[A-Z]\w*TabsHeader)\b/;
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
  return tags.some((attrs) => !/\bisolate=\{\s*false\s*\}/.test(attrs));
}

export function checkTabErrorIsolation(rawSource, file) {
  const source = maskComments(rawSource);
  if (!TAB_NAV_RE.test(source)) return [];

  const hasPageLayoutIsolation = hasActivePageLayoutIsolation(source);
  const hasTabPanelIsolation = hasActiveTabPanelIsolation(source);
  const hasExplicitBoundary = SECTION_BOUNDARY_RE.test(source);

  const violations = [];

  if (!hasPageLayoutIsolation && !hasTabPanelIsolation && !hasExplicitBoundary) {
    violations.push(
      `${file}: multi-tab page renders tab outlets outside PageLayout, TabPanel, TabbedSectionOutlet, or SectionErrorBoundary`,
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

describe('multi-tab page error isolation conventions', () => {
  const pageFiles = trackedSourceFiles(CLIENT_ROOT).filter((file) => PAGE_FILE_RE.test(file));

  it('scans a populated client/src/pages directory', () => {
    expect(pageFiles.length).toBeGreaterThan(50);
  });

  it('requires every multi-tab page to isolate tab outlets without double-wrapping', () => {
    const violations = pageFiles.flatMap((file) =>
      checkTabErrorIsolation(readText(join(CLIENT_ROOT, file)), file),
    );
    expect(violations).toEqual([]);
  });

  it('rejects an unprotected multi-tab page and double-wrapped boundaries while clearing valid patterns', () => {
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

    expect(checkTabErrorIsolation(unprotected, 'src/pages/BadHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(doublePageLayout, 'src/pages/DoubleHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(doubleTabPanel, 'src/pages/DoublePanelHub.jsx')).toHaveLength(1);
    expect(checkTabErrorIsolation(validPageLayout, 'src/pages/GoodPageLayoutHub.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(validOptOut, 'src/pages/GoodOptOutHub.jsx')).toEqual([]);
    expect(checkTabErrorIsolation(validOutlet, 'src/pages/GoodOutletHub.jsx')).toEqual([]);
  });
});
