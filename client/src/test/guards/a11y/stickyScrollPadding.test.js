/**
 * Rule: Any component rendering a `sticky top-0` header/bar or `fixed bottom-0` dock must pair it with scroll padding (`--port-sticky-top-offset` / `--port-sticky-bottom-offset`, `scroll-pt-*` / `scroll-pb-*`, `scrollPaddingTop` / `scrollPaddingBottom`, `useStickyTopOffset`, or `data-sticky-bottom`) so browser focus-scrolling keeps focused controls clear of sticky/fixed chrome (WCAG 2.2 SC 2.4.11, Technique C43).
 * Fix: Set `[--port-sticky-top-offset:...]` or `scroll-pt-*` on the owning scroll container, or attach `useStickyTopOffset()` on the sticky bar when an ancestor owns scrolling (and `data-sticky-bottom="..."` on a viewport-fixed bottom dock).
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test client sources (comments masked); verifies declaration pairing, not rendered pixel heights at runtime.
 */

import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { lineOf, maskComments, stringLiterals } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');

// Side-rail grid columns that stick beside a sibling column rather than
// overlaying scrolling controls above them.
const SIDE_RAIL_ALLOWLIST = new Set([
  'src/pages/DataManager.jsx',
  'src/components/videoTimeline/TimelineProposalDrawer.jsx',
  'src/components/brain/tabs/InboxTab.jsx',
  'src/components/worldBuilder/WorldSceneWorkspace.jsx',
]);

const STICKY_TOKEN = /(?:^|:)sticky$/;
const TOP_ZERO_TOKEN = /(?:^|:)top-0$/;
const FIXED_TOKEN = /(?:^|:)fixed$/;
const BOTTOM_ZERO_TOKEN = /(?:^|:)bottom-0$/;

const HAS_TOP_SCROLL_PADDING = /(?:^|[\s'"`{:])(?:(?:sm|md|lg|xl|2xl|max-(?:sm|md|lg|xl|2xl)):)*(?:scroll-pt-[\w[\]()+-]+|\[--port-sticky-top-offset:[^\]]+\])|\bscrollPaddingTop\b|\buseStickyTopOffset\b/;
const HAS_BOTTOM_SCROLL_PADDING = /(?:^|[\s'"`{:])(?:(?:sm|md|lg|xl|2xl|max-(?:sm|md|lg|xl|2xl)):)*(?:scroll-pb-[\w[\]()+-]+|\[--port-sticky-bottom-offset:[^\]]+\])|\bscrollPaddingBottom\b|\bdata-sticky-bottom\b/;

function violationsIn(rawSource, file) {
  if (SIDE_RAIL_ALLOWLIST.has(file)) return [];
  const source = maskComments(rawSource);
  const literals = stringLiterals(source);
  const violations = [];

  const stickyTopMatch = literals.find(({ value }) => {
    const tokens = value.split(/\s+/).filter(Boolean);
    return tokens.some((t) => STICKY_TOKEN.test(t)) && tokens.some((t) => TOP_ZERO_TOKEN.test(t));
  });
  if (stickyTopMatch && !HAS_TOP_SCROLL_PADDING.test(source)) {
    violations.push(
      `${file}:${lineOf(source, stickyTopMatch.index)} — sticky top-0 without paired top scroll-padding (--port-sticky-top-offset, scroll-pt-*, scrollPaddingTop, or useStickyTopOffset)`,
    );
  }

  const fixedBottomMatch = literals.find(({ value }) => {
    const tokens = value.split(/\s+/).filter(Boolean);
    return tokens.some((t) => FIXED_TOKEN.test(t)) && tokens.some((t) => BOTTOM_ZERO_TOKEN.test(t));
  });
  if (fixedBottomMatch && !HAS_BOTTOM_SCROLL_PADDING.test(source)) {
    violations.push(
      `${file}:${lineOf(source, fixedBottomMatch.index)} — fixed bottom-0 without paired bottom scroll-padding (--port-sticky-bottom-offset, scroll-pb-*, scrollPaddingBottom, or data-sticky-bottom)`,
    );
  }

  return violations;
}

const findViolations = (file) =>
  violationsIn(readText(join(CLIENT_ROOT, file)), file);

describe('sticky and fixed bar scroll-padding conventions (WCAG 2.2 SC 2.4.11)', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);

  it('defines scroll-padding offset tokens in tokens.css and binds owner-scoped resets in index.css', () => {
    const tokensCss = readText(join(CLIENT_ROOT, 'src/styles/tokens.css'));
    const indexCss = readText(join(CLIENT_ROOT, 'src/index.css'));
    const pageLayout = readText(join(CLIENT_ROOT, 'src/components/PageLayout.jsx'));

    expect(tokensCss).toContain('--port-sticky-top-offset: 0px;');
    expect(tokensCss).toContain('--port-sticky-bottom-offset: 0px;');
    expect(indexCss).toContain('@property --port-sticky-top-offset');
    expect(indexCss).toContain('@property --port-sticky-owner-top-offset');
    expect(indexCss).toContain('inherits: false;');
    expect(indexCss).toContain('var(--port-sticky-top-offset, 0px)');
    expect(indexCss).toContain('var(--port-sticky-owner-top-offset, 0px)');
    expect(indexCss).toContain('scroll-padding-bottom: var(--port-sticky-bottom-offset, 0px);');
    expect(indexCss).toContain('[data-shell="padded"]');
    expect(indexCss).toContain('[data-page-layout-body]');
    expect(indexCss).toContain('[data-sticky-scroll-owner]');
    expect(indexCss).not.toContain(':has([data-sticky-top');
    expect(pageLayout).toContain('data-page-layout-body');
  });

  it('flags sticky top-0 and fixed bottom-0 without scroll padding and clears valid forms', () => {
    // Missing scroll-padding -> flagged
    expect(violationsIn('<div className="sticky top-0 z-10">Bar</div>', 'probe.jsx')).toHaveLength(1);
    expect(violationsIn('<div className="lg:sticky lg:top-0">Bar</div>', 'probe.jsx')).toHaveLength(1);
    expect(violationsIn('<section className="fixed bottom-0 inset-x-0">Dock</section>', 'probe.jsx')).toHaveLength(1);
    expect(violationsIn('<nav className="max-md:fixed max-md:bottom-0">Nav</nav>', 'probe.jsx')).toHaveLength(1);

    // Paired top scroll-padding -> cleared
    expect(violationsIn('<div className="overflow-y-auto scroll-pt-16"><div className="sticky top-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('<div className="overflow-y-auto [--port-sticky-top-offset:4rem]"><div className="sticky top-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('<div className="overflow-y-auto lg:[--port-sticky-top-offset:8rem]"><div className="lg:sticky lg:top-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('<div style={{ scrollPaddingTop: "3rem" }}><div className="sticky top-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('const ref = useStickyTopOffset(); <div ref={ref} className="sticky top-0" />', 'probe.jsx')).toEqual([]);

    // Paired bottom scroll-padding -> cleared
    expect(violationsIn('<div className="max-md:scroll-pb-[calc(5rem+env(safe-area-inset-bottom))]"><nav className="max-md:fixed max-md:bottom-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('<div className="[--port-sticky-bottom-offset:4.5rem]"><section className="fixed bottom-0" /></div>', 'probe.jsx')).toEqual([]);
    expect(violationsIn('<section data-sticky-bottom="dock" className="fixed bottom-0" />', 'probe.jsx')).toEqual([]);

    // Comments are ignored
    expect(violationsIn('// example: className="sticky top-0 fixed bottom-0"', 'probe.jsx')).toEqual([]);
  });

  it('pairs every sticky top-0 and fixed bottom-0 component with scroll padding', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => findViolations(file))).toEqual([]);
  });
});
