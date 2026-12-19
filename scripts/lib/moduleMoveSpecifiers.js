/**
 * Locates every module specifier in a JavaScript source by its literal's source offsets and re-emits a specifier for a moved importer or target.
 *
 * Discovery walks the Babel AST (comments, template text and regex literals cannot fake a site), so the move tool splices edits by offset and leaves the rest of
 * the file byte-identical. Resolution reuses the repository module graph's resolver; emission preserves the original form (extension kept or dropped,
 * directory index kept, query suffix kept) and always uses POSIX separators.
 */

import { posix } from 'node:path';
import { parseGuardSource, walkBabelAst } from './guardCorpus.js';
import { resolveModuleCandidates } from './moduleGraph.js';

/** Files the move tool parses for specifiers. */
export const JS_SOURCE_RE = /\.(?:js|jsx|mjs|cjs)$/i;

const VITEST_OBJECTS = new Set(['vi', 'vitest']);
const VITEST_METHODS = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);
const RELATIVE_RE = /^\.\.?(?:[/\\]|$)/;
const QUERY_RE = /[?#].*$/;
const EXTENSION_RE = /\.(?:js|jsx|mjs|cjs|json)$/i;

export const isRelativeSpecifier = (spec) => RELATIVE_RE.test(spec);

/** The literal text a node holds when it is a plain string or an expression-free template, with the offsets of its inner text. */
function literalOf(node, source) {
  if (!node) return null;
  let value;
  if (node.type === 'StringLiteral') value = node.value;
  else if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) value = node.quasis[0].value.cooked;
  else return null;
  const start = node.start + 1;
  const end = node.end - 1;
  // An escaped literal cannot be spliced by offset without re-escaping; its decoded value differs from its text.
  return typeof value === 'string' && source.slice(start, end) === value ? { spec: value, start, end } : null;
}

const isImportMetaUrl = (node) => node?.type === 'MemberExpression' && node.object?.type === 'MetaProperty'
  && node.object.meta?.name === 'import' && node.object.property?.name === 'meta' && node.property?.name === 'url';

/** The kind of specifier site a node is, with its literal argument, or null. */
function siteOf(node) {
  switch (node.type) {
    case 'ImportDeclaration': return node.source && { kind: 'import', literal: node.source };
    case 'ExportAllDeclaration':
    case 'ExportNamedDeclaration': return node.source && { kind: 'export-from', literal: node.source };
    case 'ImportExpression': return { kind: 'dynamic-import', literal: node.source };
    case 'CallExpression': {
      const { callee } = node;
      if (callee.type === 'Import') return { kind: 'dynamic-import', literal: node.arguments[0] };
      if (callee.type === 'Identifier' && callee.name === 'require') return { kind: 'require', literal: node.arguments[0] };
      if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'Identifier'
        && VITEST_OBJECTS.has(callee.object.name) && VITEST_METHODS.has(callee.property.name)) {
        return { kind: `vi.${callee.property.name}`, literal: node.arguments[0] };
      }
      return null;
    }
    case 'NewExpression':
      return node.callee.type === 'Identifier' && node.callee.name === 'URL' && isImportMetaUrl(node.arguments[1])
        ? { kind: 'new-url', literal: node.arguments[0] } : null;
    default: return null;
  }
}

/**
 * Every specifier site in `source`, in source order: `{ kind, spec, start, end }` where `start`/`end` bound the specifier text inside its quotes.
 * Throws when the source cannot be parsed.
 */
export function collectSpecifierSites(source) {
  const { program } = parseGuardSource(source, { plugins: ['jsx'] });
  const sites = [];
  walkBabelAst(program, (node) => {
    const site = siteOf(node);
    const literal = site && literalOf(site.literal, source);
    if (literal) sites.push({ kind: site.kind, ...literal });
  });
  return sites.sort((a, b) => a.start - b.start);
}

/** The repo-relative file a relative `spec` written in `fromRel` names among `known`, or null. */
export function resolveSpecifier(fromRel, spec, known) {
  // The shared resolver does not know that `./dir/` names the directory's index, as Vite and Node do.
  const tail = spec.match(QUERY_RE)?.[0] ?? '';
  return resolveModuleCandidates(fromRel, `${spec.slice(0, spec.length - tail.length).replace(/(?<=.)\/+$/, '')}${tail}`, known)[0] ?? null;
}

const dotted = (relative) => (RELATIVE_RE.test(relative) ? relative : `./${relative}`);

/**
 * The specifier that, written in `newFromRel`, names `newTarget` in the same form the old specifier named `oldTarget` from `oldFromRel`:
 * an exact file stays exact, an extensionless one stays extensionless, a directory index stays a directory, and a `?query` or `#hash` tail is kept.
 */
export function reemitSpecifier({ spec, oldFromRel, oldTarget, newFromRel, newTarget }) {
  const tail = spec.match(QUERY_RE)?.[0] ?? '';
  const base = spec.slice(0, spec.length - tail.length);
  const oldPath = posix.normalize(posix.join(posix.dirname(oldFromRel), base.replaceAll('\\', '/'))).replace(/(?<=.)\/$/, '');
  let shown = newTarget;
  let trailingSlash = false;
  if (oldTarget === oldPath) {
    shown = newTarget;
  } else if (oldTarget.startsWith(`${oldPath}/index.`)) {
    const asDirectory = /^index\.[a-z]+$/i.test(posix.basename(newTarget));
    shown = asDirectory ? posix.dirname(newTarget) : newTarget;
    trailingSlash = asDirectory && /[/\\]$/.test(base);
  } else if (EXTENSION_RE.test(newTarget)) {
    shown = newTarget.replace(EXTENSION_RE, '');
  }
  const relative = posix.relative(posix.dirname(newFromRel), shown);
  const emitted = relative === '' ? '.' : dotted(relative);
  return `${emitted}${trailingSlash && emitted !== '.' ? '/' : ''}${tail}`;
}

/** A relative specifier naming `rawTarget` (a repo-relative path that resolves to no tracked file) from `newFromRel`. */
export function emitRawSpecifier(spec, rawTarget, newFromRel) {
  const tail = spec.match(QUERY_RE)?.[0] ?? '';
  const relative = posix.relative(posix.dirname(newFromRel), rawTarget);
  return `${relative === '' ? '.' : dotted(relative)}${tail}`;
}

/** The repo-relative path an unresolved relative `spec` written in `fromRel` points at. */
export function rawTargetOf(fromRel, spec) {
  const base = spec.replace(QUERY_RE, '').replaceAll('\\', '/');
  return posix.normalize(posix.join(posix.dirname(fromRel), base));
}

/** Apply non-overlapping `{ start, end, text }` edits to `source` by offset. */
export function applyEdits(source, edits) {
  let result = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}
