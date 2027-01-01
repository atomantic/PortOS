/** Defines module catalog directories and parses source headers and export names. */

export const COMPONENT_CATALOG_DIRS = Object.freeze(['client/src/components', 'client/src/components/ui']);

export const CATALOG_ROOTS = Object.freeze([
  'lib', 'server/lib', 'scripts/lib', 'client/src/lib', 'client/src/hooks', 'client/src/services', ...COMPONENT_CATALOG_DIRS,
]);

// Feature trees (every component folder, pages, routes, socket handlers) that `--dir` can search but the default search leaves out (they would swamp shared-module results).
export const OPT_IN_SEARCH_ROOTS = Object.freeze(['client/src/components', 'client/src/pages', 'server/routes', 'server/sockets']);

// Service areas whose modules are summary-guarded too: whole trees, plus the Writers Room film files by filename prefix.
export const SERVICE_SUMMARY_DIRS = Object.freeze(['server/services/musicVideo']);
// Browser-side document templates are served byte for byte and digest-pinned, so a header edit would change their identity.
export const SERVICE_SUMMARY_EXCLUDED_DIRS = Object.freeze(['server/services/musicVideo/documentTemplates']);
export const SERVICE_SUMMARY_FILE_GUARDS = Object.freeze([{ dir: 'server/services/writersRoom', prefix: 'film' }]);

// Test doubles and fixtures are not reusable helpers; `scripts/audit/areas.js` and `featureAreaCatalog.test.js` exclude the same names.
export const isCatalogModuleFile = (name) => /\.jsx?$/.test(name)
  && !/\.(?:test|spec|fixture|testFixtures)\.jsx?$/.test(name)
  && !/^__.*Fixture\.jsx?$/.test(name)
  && !/^_.*Mocks\.jsx?$/.test(name);

// Operator scripts that `lib-catalog --scripts` indexes (top level of each, not their subfolders).
export const SCRIPT_CATALOG_DIRS = Object.freeze(['scripts', 'scripts/ops']);
export const isCatalogScriptFile = (name) => /\.(?:js|mjs|sh|ps1)$/.test(name)
  && !/\.(?:test|testFixtures)\.(?:js|mjs|sh|ps1)$/.test(name);

// Longest summary a catalog listing prints. Search still reads the whole header.
export const SUMMARY_MAX = 200;

/** A summary cut for printing: whole when it fits, else its first sentence, else cut at a word with "…". */
export function displaySummary(summary) {
  if (summary.length <= SUMMARY_MAX) return summary;
  // A sentence ends before a capital or a code span, so "e.g. this" does not end one.
  const sentence = summary.match(/^.+?[.!?](?=\s+[A-Z`])/)?.[0];
  if (sentence && sentence.length <= SUMMARY_MAX) return sentence;
  const space = summary.lastIndexOf(' ', SUMMARY_MAX - 1);
  return `${summary.slice(0, space > 0 ? space : SUMMARY_MAX - 1)}…`;
}

// Lines that may precede the header without being it: shebangs, tool
// directives and string directives.
const DIRECTIVE_RE = /^(?:#!|\/\/\s*(?:@vitest|biome-ignore|eslint|@ts-|prettier|@jsx)|\/\*\s*(?:eslint|global|@jsx)|['"]use )/;

// A file header belongs above the imports. Placed below them it reads as a stray block and
// `moduleSummary` sees no summary. A block that directly precedes a declaration documents that
// declaration instead, so only a block followed by something else (or another import) counts.
const DECLARATION_START_RE = /^(?:export\b|const\b|let\b|var\b|function\b|async\b|class\b|default\b)/;

/** 1-based line of a JSDoc file header displaced below the leading imports, or 0. */
export function displacedHeaderLine(source) {
  const lines = source.split('\n');
  let i = 0;
  let sawImport = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (!/^import[\s{]/.test(line)) break;
    sawImport = true;
    while (i < lines.length && !/;\s*$/.test(lines[i])) i++;
  }
  if (!sawImport || !/^\/\*\*/.test(lines[i] ?? '')) return 0;
  let end = i;
  while (end < lines.length && !lines[end].includes('*/')) end++;
  let next = end + 1;
  while (next < lines.length && !lines[next].trim()) next++;
  const following = lines[next] ?? '';
  return DECLARATION_START_RE.test(following) ? 0 : i + 1;
}

/** The text lines of a source file's leading comment, or null when it has none. */
export function leadingCommentLines(source) {
  const lines = source.split('\n');
  let i = 0;
  while (i < lines.length && (lines[i].trim() === '' || DIRECTIVE_RE.test(lines[i].trim()))) i++;
  const first = lines[i]?.trim() ?? '';
  if (first.startsWith('/*')) {
    let end = i;
    while (end < lines.length && !lines[end].includes('*/')) end++;
    const body = lines.slice(i, end + 1).join('\n').replace(/^\s*\/\*+!?/, '').replace(/\*\/[\s\S]*$/, '');
    return body.split('\n').map((line) => line.replace(/^\s*\* ?/, ''));
  }
  if (first.startsWith('//')) {
    const out = [];
    for (; i < lines.length && lines[i].trim().startsWith('//'); i++) out.push(lines[i].trim().replace(/^\/\/ ?/, ''));
    return out;
  }
  return null;
}

/** A script's header lines: `#` comments (or a `<# #>` block) for shell and PowerShell, JavaScript comments otherwise. */
export function scriptHeaderLines(name, source) {
  if (!/\.(?:sh|ps1)$/.test(name)) return leadingCommentLines(source) ?? [];
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || lines[i].startsWith('#!'))) i++;
  if (lines[i]?.startsWith('<#')) {
    const block = lines.slice(i).join('\n');
    return block.slice(2, block.indexOf('#>')).split('\n').map((line) => line.trim()).filter((line) => !/^\.[A-Z]+$/.test(line));
  }
  const out = [];
  for (; i < lines.length && lines[i].startsWith('#'); i++) {
    if (!lines[i].startsWith('#Requires')) out.push(lines[i].replace(/^# ?/, ''));
  }
  return out;
}

function firstParagraph(text) {
  let i = 0;
  while (i < text.length && !text[i].trim()) i++;
  const para = [];
  for (; i < text.length && text[i].trim() && !/^@\w/.test(text[i].trim()); i++) para.push(text[i].trim());
  return para.join(' ').replace(/\s+/g, ' ').trim();
}

/** The header's first paragraph, whitespace-collapsed; '' when there is none. */
export const moduleSummary = (source) => firstParagraph(leadingCommentLines(source) ?? []);

export const scriptSummary = (name, source) => firstParagraph(scriptHeaderLines(name, source));

/** Top-level names a module exports, in source order. */
export function exportedNames(source) {
  const names = [];
  const add = (name) => { if (name && !names.includes(name)) names.push(name); };
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) add(m[1]);
  if (/^export\s+default\b/m.test(source)) add('default');
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    const specifiers = m[1].replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
    for (const part of specifiers.split(',')) add(part.trim().split(/\s+as\s+/).pop()?.trim());
  }
  for (const m of source.matchAll(/^export\s+\*\s+as\s+([A-Za-z0-9_$]+)/gm)) add(m[1]);
  for (const m of source.matchAll(/^export\s+\*\s+from\s+['"]([^'"]+)['"]/gm)) add(`* from ${m[1]}`);
  return names;
}
