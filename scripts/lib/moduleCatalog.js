/** Defines module catalog directories and parses source headers and export names. */

export const COMPONENT_CATALOG_DIRS = Object.freeze(['client/src/components', 'client/src/components/ui']);

export const CATALOG_ROOTS = Object.freeze([
  'lib', 'server/lib', 'scripts/lib', 'client/src/lib', 'client/src/hooks', 'client/src/services', ...COMPONENT_CATALOG_DIRS,
]);

// Search can also see directories that do not contain modules, such as snapshots.
export const CATALOG_DIRS = Object.freeze([
  'lib',
  'scripts/lib',
  'scripts/lib/testMemo',
  'server/lib',
  'server/lib/acp',
  'server/lib/agent',
  'server/lib/agentGuard',
  'server/lib/aiToolkit',
  'server/lib/aiToolkit/routes',
  'server/lib/backup',
  'server/lib/catalog',
  'server/lib/codeAnimation',
  'server/lib/conceptExplorer',
  'server/lib/continuity',
  'server/lib/cos',
  'server/lib/databaseMaintenance',
  'server/lib/daw',
  'server/lib/db',
  'server/lib/db/schema',
  'server/lib/digitalTwin',
  'server/lib/dockerContainment',
  'server/lib/decisionClassifiers',
  'server/lib/editorial',
  'server/lib/editorial/checkInfra',
  'server/lib/editorial/checks',
  'server/lib/eidoverse',
  'server/lib/fableLoom',
  'server/lib/ffmpeg',
  'server/lib/footageArchive',
  'server/lib/messages',
  'server/lib/uv',
  'server/lib/primitives',
  'server/lib/print',
  'server/lib/github',
  'server/lib/grok',
  'server/lib/harmony',
  'server/lib/http',
  'server/lib/huggingFace',
  'server/lib/lifecycle',
  'server/lib/loops',
  'server/lib/maintenance',
  'server/lib/mediaModels',
  'server/lib/music',
  'server/lib/musicVideo',
  'server/lib/musicVideo/routeValidation',
  'server/lib/persistent',
  'server/lib/periodicSync',
  'server/lib/pi',
  'server/lib/provider',
  'server/lib/provider/transcriptUsage',
  'server/lib/realtime',
  'server/lib/schema',
  'server/lib/schemaVersions',
  'server/lib/setupScript',
  'server/lib/sharing',
  'server/lib/skills',
  'server/lib/socketContracts',
  'server/lib/songSynth',
  'server/lib/tabletop',
  'server/lib/threejs',
  'server/lib/voice',
  'client/src/lib',
  'client/src/lib/dnd',
  'client/src/lib/providers',
  'client/src/lib/router',
  'client/src/lib/three',
  'client/src/hooks',
  'client/src/services',
  ...COMPONENT_CATALOG_DIRS,
]);

// The root library cannot import the scripts-side catalog.
export const moduleSummaryTestPath = (dir) => dir === 'lib'
  ? 'scripts/rootLib.moduleSummaries.test.js'
  : `${dir}/moduleSummaries.test.js`;

export const isCatalogModuleFile = (name) => /\.jsx?$/.test(name) && !/\.(?:test|spec|fixture)\.jsx?$/.test(name);

export const SUMMARY_MAX = 200;

// Lines that may precede the header without being it: shebangs, tool
// directives and string directives.
const DIRECTIVE_RE = /^(?:#!|\/\/\s*(?:@vitest|biome-ignore|eslint|@ts-|prettier|@jsx)|\/\*\s*(?:eslint|global|@jsx)|['"]use )/;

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

/** The header's first paragraph, whitespace-collapsed; '' when there is none. */
export function moduleSummary(source) {
  const text = leadingCommentLines(source);
  if (!text) return '';
  let i = 0;
  while (i < text.length && !text[i].trim()) i++;
  const para = [];
  for (; i < text.length && text[i].trim() && !/^@\w/.test(text[i].trim()); i++) para.push(text[i].trim());
  return para.join(' ').replace(/\s+/g, ' ').trim();
}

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
