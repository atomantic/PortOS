/**
 * Static ES-module import scanning — one parser for every import-graph guard.
 *
 * Guards use it to prove the request-validation graph never reaches native dependencies (sharp/ffmpeg).
 *
 * **Static imports only.** `await import('./x.js')` is deferred to call time,
 * so it can neither produce a load-time cycle nor drag a native dependency into
 * a module's initialization graph — matching on it would report false
 * positives. The line-anchored patterns also mean a specifier mentioned inside
 * a comment is not matched, because a comment line never starts with
 * `import`/`export`.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const isAsciiWordChar = (code) => (
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95
);

const isSpaceChar = (code) => (
  code <= 32
    ? (code === 32 || (code >= 9 && code <= 13))
    : (code >= 0xa0 && (
      code === 0xa0 || code === 0xfeff || code === 0x1680 || code === 0x2028 || code === 0x2029
      || code === 0x202f || code === 0x205f || code === 0x3000 || (code >= 0x2000 && code <= 0x200a)
    ))
);

function findLineBreak(src, from, hasOtherLineBreaks) {
  if (!hasOtherLineBreaks) return src.indexOf('\n', from);
  let best = src.indexOf('\n', from);
  for (const ch of ['\r', '\u2028', '\u2029']) {
    const idx = src.indexOf(ch, from);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

function advancePastLineBreak(src, brk) {
  if (brk === -1) return src.length;
  if (src.charCodeAt(brk) === 13 && src.charCodeAt(brk + 1) === 10) return brk + 2;
  return brk + 1;
}

function scanBareImportsInRange(src, start, endLimit, hasOtherLineBreaks, bareOut) {
  let pos = start;
  while (pos < endLimit) {
    let i = pos;
    while (i < endLimit && isSpaceChar(src.charCodeAt(i))) i += 1;
    if (i >= endLimit) break;
    if (src.charCodeAt(i) === 105 && src.startsWith('import', i) && !isAsciiWordChar(src.charCodeAt(i + 6))) {
      let k = i + 6;
      while (k < src.length && isSpaceChar(src.charCodeAt(k))) k += 1;
      const quote = src.charCodeAt(k);
      if (quote === 39 || quote === 34) {
        let end = k + 1;
        while (end < src.length && src.charCodeAt(end) !== 39 && src.charCodeAt(end) !== 34) end += 1;
        if (end > k + 1 && end < src.length) {
          bareOut.push(src.slice(k + 1, end));
          const brk = findLineBreak(src, end, hasOtherLineBreaks);
          pos = brk === -1 ? endLimit : advancePastLineBreak(src, brk);
          continue;
        }
      }
    }
    const brk = findLineBreak(src, i, hasOtherLineBreaks);
    pos = brk === -1 ? endLimit : advancePastLineBreak(src, brk);
  }
}

/**
 * Every module specifier in `src`, in source order, verbatim (relative
 * specifiers keep their `./` / `../` prefix; bare package specifiers come
 * through as written). Duplicates are preserved — callers that want a set
 * build one. The file reader and the base/head import-growth guard both call
 * this so a specifier-shape fix cannot land in only one walker.
 *
 * Single-pass line scanner equivalent to:
 *   `/^\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/gm`
 * followed by:
 *   `/^\s*import\s*['"]([^'"]+)['"]/gm`
 * Avoiding two full-file regex passes and `[^;]*?` scans on every `export`
 * declaration cuts parse time across the server suite ~3x.
 */
export function staticImportSpecifiersFromSource(src) {
  const len = src.length;
  const hasOtherLineBreaks = src.includes('\r') || src.includes('\u2028') || src.includes('\u2029');
  const fromOut = [];
  const bareOut = [];
  let pos = 0;

  while (pos < len) {
    let i = pos;
    let code = src.charCodeAt(i);
    if (isSpaceChar(code)) {
      while (i < len && isSpaceChar(src.charCodeAt(i))) i += 1;
      if (i >= len) break;
      code = src.charCodeAt(i);
    }

    const isImport = code === 105 && src.startsWith('import', i) && !isAsciiWordChar(src.charCodeAt(i + 6));
    const isExport = !isImport && code === 101 && src.startsWith('export', i) && !isAsciiWordChar(src.charCodeAt(i + 6));
    if (isImport || isExport) {
      const afterKeyword = i + 6;
      if (isImport) {
        let k = afterKeyword;
        while (k < len && isSpaceChar(src.charCodeAt(k))) k += 1;
        const quote = src.charCodeAt(k);
        if (quote === 39 || quote === 34) {
          let end = k + 1;
          while (end < len && src.charCodeAt(end) !== 39 && src.charCodeAt(end) !== 34) end += 1;
          if (end > k + 1 && end < len) {
            bareOut.push(src.slice(k + 1, end));
            if (src.charCodeAt(end + 1) === 59) {
              pos = advancePastLineBreak(src, findLineBreak(src, end, hasOtherLineBreaks));
              continue;
            }
          }
        }
      }

      const semi = src.indexOf(';', afterKeyword);
      const limit = semi === -1 ? len : semi;
      let fromIdx = src.indexOf('from', afterKeyword);
      let matched = false;
      while (fromIdx !== -1 && fromIdx < limit) {
        let k = fromIdx + 4;
        while (k < len && isSpaceChar(src.charCodeAt(k))) k += 1;
        const quote = src.charCodeAt(k);
        if (quote === 39 || quote === 34) {
          let end = k + 1;
          while (end < len && src.charCodeAt(end) !== 39 && src.charCodeAt(end) !== 34) end += 1;
          if (end > k + 1 && end < len) {
            fromOut.push(src.slice(k + 1, end));
            const firstBrk = findLineBreak(src, afterKeyword, hasOtherLineBreaks);
            if (firstBrk !== -1 && firstBrk < end) {
              const nextLineStart = advancePastLineBreak(src, firstBrk);
              const bareHint = src.indexOf('import', nextLineStart);
              if (bareHint !== -1 && bareHint < end) {
                scanBareImportsInRange(src, nextLineStart, end, hasOtherLineBreaks, bareOut);
              }
            }
            pos = advancePastLineBreak(src, findLineBreak(src, end, hasOtherLineBreaks));
            matched = true;
            break;
          }
        }
        fromIdx = src.indexOf('from', fromIdx + 4);
      }
      if (matched) continue;
    }

    pos = advancePastLineBreak(src, findLineBreak(src, i, hasOtherLineBreaks));
  }

  if (bareOut.length === 0) return fromOut;
  for (let idx = 0; idx < bareOut.length; idx += 1) fromOut.push(bareOut[idx]);
  return fromOut;
}

/** `staticImportSpecifiersFromSource` for a file on disk. */
export function staticImportSpecifiers(file) {
  return staticImportSpecifiersFromSource(readFileSync(file, 'utf-8'));
}

/**
 * Walk the static import graph from `entry`, following relative specifiers that
 * resolve to a file on disk.
 *
 * @returns {{files: Set<string>, packages: Set<string>}} `files` — absolute
 *   paths of every module reachable from `entry` (including `entry` itself);
 *   `packages` — every BARE specifier hit anywhere in that closure, which is
 *   what a "this graph must not reach <dependency>" guard asserts against.
 *
 * A relative specifier that does not resolve to an existing path (an
 * extensionless import, a directory index) is skipped rather than throwing —
 * these guards assert a negative ("nothing here reaches sharp"), so a resolver
 * gap must not be able to make the walk *look* clean. Pair every such guard
 * with a positive control that pins a known-reaching entry point.
 *
 * `specifiers(file)` and `exists(path)` default to a fresh disk read per call; a
 * suite walking many entries over an unchanging tree passes memoized ones.
 */
export function staticImportClosure(entry, { specifiers = staticImportSpecifiers, exists = existsSync } = {}) {
  const files = new Set();
  const packages = new Set();
  const walk = (file) => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of specifiers(file)) {
      if (!spec.startsWith('.')) { packages.add(spec); continue; }
      const next = resolve(dirname(file), spec);
      if (exists(next)) walk(next);
    }
  };
  walk(entry);
  return { files, packages };
}

/**
 * True when `specifier` names `pkg` or a subpath of it (`sharp` matches both
 * `sharp` and `sharp/lib/x`), so a dependency guard can't be sidestepped by
 * importing a deep path.
 */
export function specifierMatchesPackage(specifier, pkg) {
  return specifier === pkg || specifier.startsWith(`${pkg}/`);
}

/**
 * A relative path as a graph key: always `/`-separated, whatever the platform.
 *
 * The keys are minted by two different mechanisms — `listModuleFiles` builds
 * them by concatenating directory entry names, while `buildStaticImportGraph`
 * derives them from a resolved absolute path via `path.relative`. On POSIX both
 * yield `identity/goals.js`; on Windows `path.relative` yields
 * `identity\\goals.js`, so every edge into a subdirectory module missed the
 * `known` lookup and was silently dropped. That does not fail loudly — it makes
 * an acyclicity guard pass VACUOUSLY on Windows while a "leaf must import the
 * declaring module" assertion fails. Both mints go through here so they cannot
 * drift again.
 */
export function toModuleKey(relPath) {
  return relPath.split(sep).join('/');
}

/**
 * Every non-test `.js` file under `rootDir`, keyed by its path relative to that
 * directory (`identity.js`, `identity/goals.js`). The walk recurses: scanning
 * only top-level files leaves a hole big enough to drive a cycle back through,
 * because a subdirectory module can import back up.
 */
export function listModuleFiles(rootDir, dir = rootDir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = toModuleKey(prefix ? `${prefix}/${entry.name}` : entry.name);
    if (entry.isDirectory()) out.push(...listModuleFiles(rootDir, join(dir, entry.name), rel));
    else if (entry.name.endsWith('.js') && !entry.name.includes('.test.')) out.push(rel);
  }
  return out;
}

/**
 * The STATIC import graph of every non-test module under `rootDir`, as
 * `Map<relPath, relPath[]>`. Specifiers are resolved relative to the importing
 * file and re-keyed against `rootDir`, so `./x.js` from a subdirectory and
 * `../x.js` from a sibling land on the same node; anything resolving outside
 * `rootDir` is dropped, because these guards ask about one directory's internal
 * shape. Static edges only — see the module header for why `import()` is out.
 */
export function buildStaticImportGraph(rootDir) {
  const files = listModuleFiles(rootDir);
  const known = new Set(files);
  const graph = new Map();
  for (const file of files) {
    const abs = join(rootDir, file);
    const deps = new Set();
    for (const spec of staticImportSpecifiers(abs)) {
      if (!spec.startsWith('.')) continue;
      const rel = toModuleKey(relative(rootDir, resolve(dirname(abs), spec)));
      if (known.has(rel)) deps.add(rel);
    }
    graph.set(file, [...deps]);
  }
  return graph;
}

/**
 * Every static import cycle in `graph`, each rendered as `a.js -> b.js -> a.js`
 * so a failure message names the whole ring rather than one edge. Depth-first
 * with an on-stack marker: a dep already on the stack closes a cycle, and the
 * slice from its first appearance is that cycle.
 */
export function findImportCycles(graph) {
  const cycles = new Set();
  const stack = [];
  const state = new Map(); // 1 = on stack, 2 = done
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      if (state.get(dep) === 1) {
        cycles.add(stack.slice(stack.indexOf(dep)).concat(dep).join(' -> '));
      } else if (!state.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of graph.keys()) if (!state.has(node)) visit(node);
  return [...cycles];
}

/**
 * Every cyclic strongly-connected component of `graph`, as sorted member lists,
 * themselves sorted — the traversal-order-INVARIANT form of "what is mutually
 * import-dependent here". A component is returned when it holds more than one
 * module, or when a single module imports itself.
 *
 * `findImportCycles` answers a different question and cannot be baselined. Its
 * depth-first walk reports the rings it happens to close from whichever node it
 * enters a component through, so the SAME graph yields a different set of rings
 * depending on where the walk starts — and the walk starts wherever
 * `readdirSync` put the first file, which is OS/filesystem order, not
 * alphabetical. That is fine for an "is this empty?" assertion (emptiness is
 * order-independent) and wrong for a baseline list, which would go red on
 * another machine over a graph nobody touched.
 *
 * Tarjan's algorithm instead partitions the graph: the components are a
 * property of the edges alone, so a baseline keyed on them means the same thing
 * on every machine. Closing a NEW ring either mints a component or pulls
 * modules into an existing one — both change this output. Removing one shrinks
 * or deletes a component, which changes it too, so a stale baseline entry
 * cannot survive the fix it was waiting for.
 */
export function findImportCycleComponents(graph) {
  const index = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;

  const visit = (node) => {
    index.set(node, counter);
    lowlink.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);

    for (const dep of graph.get(node) || []) {
      if (!index.has(dep)) {
        visit(dep);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(dep)));
      } else if (onStack.has(dep)) {
        lowlink.set(node, Math.min(lowlink.get(node), index.get(dep)));
      }
    }

    if (lowlink.get(node) !== index.get(node)) return;
    const members = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      members.push(member);
    } while (member !== node);
    // A one-module component is cyclic only when it imports itself; every
    // acyclic module is also a one-module component, and those are not findings.
    const selfImporting = members.length === 1 && (graph.get(node) || []).includes(node);
    if (members.length > 1 || selfImporting) components.push(members.sort());
  };

  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  // Components partition the nodes, so the first member of each is unique and
  // orders them totally. Compared by code point rather than `localeCompare`:
  // locale-dependent order is exactly the machine-to-machine variation this
  // function exists to keep out of a baseline.
  return components.sort((a, b) => {
    if (a[0] === b[0]) return 0;
    return a[0] < b[0] ? -1 : 1;
  });
}
