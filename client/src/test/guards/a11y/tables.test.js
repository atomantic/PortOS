/**
 * Accessibility conventions: data tables, header scopes, non-empty headers, and table names.
 * Shared scanner: `src/test/a11yScan*.js`; rule overview in `a11yScanCore.js`.
 */
import { describe, it, expect } from 'vitest';
import { trackedJsxFiles, maskedSourceOf, forEachOpeningTag, lineOf } from '../../a11yScanCore.js';
import {
  attributeValue,
  normalizedAttributeValue,
  hasUsableElementText,
  hasUsableAccessibleNameAttribute,
  maskComments,
} from '../../a11yScanNames.js';

const VALID_TH_SCOPES = new Set(['col', 'row', 'colgroup', 'rowgroup']);
const DATA_TABLE_PRIMITIVE = 'src/components/ui/DataTable.jsx';

const hasSpread = (tag) => /\{\s*\.\.\./.test(tag);

// Static string literal inside a JSX attribute (`scope="col"` / `scope={'col'}`),
// versus a dynamic expression (`scope={resolvedScope}`). Static values must be
// one of the four valid HTML scope keywords; dynamic expressions are accepted
// when non-empty.
const hasValidScope = (tag) => {
  if (hasSpread(tag)) return true;
  const raw = attributeValue(tag, 'scope');
  if (raw === null) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const quoted = (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    || (trimmed.startsWith('`') && trimmed.endsWith('`') && !trimmed.includes('${'));
  const isLiteralAttr = /\bscope\s*=\s*["']/.test(tag);
  if (isLiteralAttr || quoted) {
    return VALID_TH_SCOPES.has(normalizedAttributeValue(trimmed));
  }
  return !/^(?:undefined|null|false|true)$/i.test(trimmed);
};

const tableHasCaption = (src, tableNode) => {
  const end = tableNode.matchingClose?.index ?? src.length;
  for (const caption of forEachOpeningTag(src, 'caption')) {
    if (caption.index <= tableNode.index || caption.index >= end) continue;
    if (caption.parent === tableNode && hasUsableElementText(src, caption)) return true;
  }
  return false;
};

const tableHasAccessibleName = (src, tableNode) => (
  hasSpread(tableNode.tag)
  || hasUsableAccessibleNameAttribute(tableNode.tag, 'aria-label')
  || hasUsableAccessibleNameAttribute(tableNode.tag, 'aria-labelledby')
  || tableHasCaption(src, tableNode)
);

const dataTableHasAccessibleName = (node) => (
  hasSpread(node.tag)
  || hasUsableAccessibleNameAttribute(node.tag, 'caption')
  || hasUsableAccessibleNameAttribute(node.tag, 'ariaLabel')
  || hasUsableAccessibleNameAttribute(node.tag, 'ariaLabelledBy')
  || hasUsableAccessibleNameAttribute(node.tag, 'aria-label')
  || hasUsableAccessibleNameAttribute(node.tag, 'aria-labelledby')
);

// Legacy already-scoped tables that do not yet declare a <caption>, aria-label,
// or aria-labelledby (WCAG 2.2 SC 1.3.1, W3C H39). This allowlist only shrinks:
// new tables should use `components/ui/DataTable.jsx` (or add a caption /
// aria-labelledby) and each file must be removed here as its table is named.
const UNNAMED_TABLES_ALLOWLIST = new Set([
  'src/components/cos/MarkdownOutput.jsx',
  'src/components/cos/PersistentMindContextBreakdown.jsx',
  'src/components/dataManager/CosStoragePanel.jsx',
  'src/components/film/refine/FilmReferenceFrames.jsx',
  'src/components/insights/PortosMetricsOutputs.jsx',
  'src/components/meatspace/post/DrillQuestionReview.jsx',
  'src/components/meatspace/post/PostFunnel.jsx',
  'src/components/meatspace/post/PostHistory.jsx',
  'src/components/meatspace/tabs/BodyTab.jsx',
  'src/components/meatspace/tabs/ExportTab.jsx',
  'src/components/meatspace/tabs/SubstanceLogTabShell.jsx',
  'src/components/models/DecisionEngineControls.jsx',
  'src/components/models/EmbeddingHeadPanel.jsx',
  'src/components/models/GuardCandidateCard.jsx',
  'src/components/models/JevPanel.jsx',
  'src/components/musicVideo/shot/ShotSheetPanel.jsx',
  'src/components/settings/ModelCapabilityTests.jsx',
  'src/components/settings/ModelThroughputReport.jsx',
  'src/components/universe/CastIntegrityPanel.jsx',
  'src/components/usage/ClaudeCodeModelTokensCard.jsx',
  'src/components/usage/FleetUsageCard.jsx',
  'src/components/usage/MonthlyUsageCard.jsx',
  'src/components/usage/SubscriptionSavingsCard.jsx',
  'src/pages/DataManager.jsx',
]);

describe('a11y conventions: tables', () => {
  it('gives every <th> an explicit scope attribute (WCAG 1.3.1)', () => {
    const unscopedIn = (src) => {
      if (!src.includes('<th')) return [];
      const out = [];
      for (const node of forEachOpeningTag(src, 'th')) {
        if (!hasValidScope(node.tag)) out.push(lineOf(src, node.index));
      }
      return out;
    };

    // Self-test probes: prove the walk rejects missing/invalid scopes and accepts valid ones.
    expect(unscopedIn('<table><thead><tr><th>Name</th></tr></thead></table>')).toEqual([1]);
    expect(unscopedIn('<table><thead><tr><th className="p-2">Name</th></tr></thead></table>')).toEqual([1]);
    expect(unscopedIn('<table><thead><tr><th scope="">Name</th></tr></thead></table>')).toEqual([1]);
    expect(unscopedIn('<table><thead><tr><th scope="invalid">Name</th></tr></thead></table>')).toEqual([1]);
    expect(unscopedIn('<table><thead><tr><th scope="col">Name</th><th scope="colgroup">Group</th></tr></thead></table>')).toEqual([]);
    expect(unscopedIn('<table><tbody><tr><th scope="row">Row</th><th scope="rowgroup">Group</th></tr></tbody></table>')).toEqual([]);
    expect(unscopedIn('<table><thead><tr><th scope={resolvedScope}>Name</th></tr></thead></table>')).toEqual([]);
    expect(unscopedIn('<DataTable caption="X"><DataTableHead><tr><DataTableHeaderCell>Name</DataTableHeaderCell></tr></DataTableHead></DataTable>')).toEqual([]);
    expect(unscopedIn(maskComments('{/* <th>Name</th> */}'))).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      const src = maskedSourceOf(file);
      for (const line of unscopedIn(src)) offenders.push(`${file}:${line}`);
    }
    expect(
      offenders,
      `<th> without a valid scope attribute — add scope="col" or scope="row", or use <DataTableHeaderCell> from components/ui/DataTable.jsx (WCAG 1.3.1, H63):\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('gives every <th> and <DataTableHeaderCell> non-empty accessible text (WCAG 1.3.1)', () => {
    const emptyHeadersIn = (src) => {
      const out = [];
      if (src.includes('<th')) {
        for (const node of forEachOpeningTag(src, 'th')) {
          if (!hasUsableElementText(src, node)) out.push(lineOf(src, node.index));
        }
      }
      if (src.includes('<DataTableHeaderCell')) {
        for (const node of forEachOpeningTag(src, 'DataTableHeaderCell')) {
          if (!hasUsableElementText(src, node)) out.push(lineOf(src, node.index));
        }
      }
      return out;
    };

    // Self-test probes: reject empty, whitespace-only, self-closing, and aria-hidden-only headers.
    expect(emptyHeadersIn('<table><thead><tr><th scope="col" /></tr></thead></table>')).toEqual([1]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col"></th></tr></thead></table>')).toEqual([1]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col">   </th></tr></thead></table>')).toEqual([1]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col"><Icon aria-hidden="true" /></th></tr></thead></table>')).toEqual([1]);
    expect(emptyHeadersIn('<DataTable caption="X"><DataTableHead><tr><DataTableHeaderCell /></tr></DataTableHead></DataTable>')).toEqual([1]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col">Name</th></tr></thead></table>')).toEqual([]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col"><span className="sr-only">Actions</span></th></tr></thead></table>')).toEqual([]);
    expect(emptyHeadersIn('<table><thead><tr><th scope="col" aria-label="Actions" /></tr></thead></table>')).toEqual([]);
    expect(emptyHeadersIn('<DataTable caption="X"><DataTableHead><tr><DataTableHeaderCell><span className="sr-only">Actions</span></DataTableHeaderCell></tr></DataTableHead></DataTable>')).toEqual([]);
    expect(emptyHeadersIn(maskComments('{/* <th scope="col" /> */}'))).toEqual([]);

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      const src = maskedSourceOf(file);
      for (const line of emptyHeadersIn(src)) offenders.push(`${file}:${line}`);
    }
    expect(
      offenders,
      `Empty table header cell — add visible text or <span className="sr-only">Actions</span> so screen readers do not announce a nameless column (WCAG 1.3.1):\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('gives every <table> and <DataTable> an accessible name (WCAG 1.3.1)', () => {
    const unnamedTablesIn = (src) => {
      const out = [];
      if (src.includes('<table')) {
        for (const node of forEachOpeningTag(src, 'table')) {
          if (!tableHasAccessibleName(src, node)) out.push(lineOf(src, node.index));
        }
      }
      if (src.includes('<DataTable')) {
        for (const node of forEachOpeningTag(src, 'DataTable')) {
          if (!dataTableHasAccessibleName(node)) out.push(lineOf(src, node.index));
        }
      }
      return out;
    };

    // Self-test probes: reject unnamed <table> and <DataTable>, accept caption / aria-label / aria-labelledby.
    expect(unnamedTablesIn('<table><thead><tr><th scope="col">A</th></tr></thead></table>')).toEqual([1]);
    expect(unnamedTablesIn('<table><caption /><thead><tr><th scope="col">A</th></tr></thead></table>')).toEqual([1]);
    expect(unnamedTablesIn('<DataTable><tbody><tr><td>A</td></tr></tbody></DataTable>')).toEqual([1]);
    expect(unnamedTablesIn('<table><caption className="sr-only">Scores</caption></table>')).toEqual([]);
    expect(unnamedTablesIn('<table aria-label="Scores"></table>')).toEqual([]);
    expect(unnamedTablesIn('<table aria-labelledby="scores-heading"></table>')).toEqual([]);
    expect(unnamedTablesIn('<DataTable caption="Scores"><tbody><tr><td>A</td></tr></tbody></DataTable>')).toEqual([]);
    expect(unnamedTablesIn('<DataTable ariaLabel="Scores"><tbody><tr><td>A</td></tr></tbody></DataTable>')).toEqual([]);
    expect(unnamedTablesIn('<DataTable ariaLabelledBy="scores-heading"><tbody><tr><td>A</td></tr></tbody></DataTable>')).toEqual([]);
    expect(unnamedTablesIn(maskComments('{/* <table></table> */}'))).toEqual([]);

    // Pin that the shared DataTable primitive still renders a <table>.
    expect(
      [...forEachOpeningTag(maskedSourceOf(DATA_TABLE_PRIMITIVE), 'table')].length,
      `${DATA_TABLE_PRIMITIVE} no longer renders <table> — has the primitive changed shape?`,
    ).toBeGreaterThanOrEqual(1);

    // Anti-staleness check: every allowlisted file must still contain an unnamed table.
    for (const allowed of UNNAMED_TABLES_ALLOWLIST) {
      const src = maskedSourceOf(allowed);
      expect(
        unnamedTablesIn(src).length,
        `${allowed} no longer has an unnamed <table> — remove it from UNNAMED_TABLES_ALLOWLIST`,
      ).toBeGreaterThanOrEqual(1);
    }

    const offenders = [];
    for (const file of trackedJsxFiles()) {
      if (file === DATA_TABLE_PRIMITIVE || UNNAMED_TABLES_ALLOWLIST.has(file)) continue;
      const src = maskedSourceOf(file);
      for (const line of unnamedTablesIn(src)) offenders.push(`${file}:${line}`);
    }
    expect(
      offenders,
      `<table> or <DataTable> without an accessible name — use <DataTable caption="…"> (or ariaLabelledBy) from components/ui/DataTable.jsx, or add <caption className="sr-only"> / aria-labelledby (WCAG 1.3.1, H39):\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
