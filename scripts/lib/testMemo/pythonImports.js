/** Follow a Python sidecar’s sibling imports into the test inputs. */

import { posix } from 'node:path';

/** A Python sidecar's sibling imports are inputs too (one directory, resolvable names only). */
export function addPythonImports(r, target, seen = new Set()) {
  if (seen.has(target)) return;
  seen.add(target);
  r.resolved.inputs.add(target);
  const text = r.a.fs.read(target)?.toString('utf8') ?? '';
  const dir = posix.dirname(target);
  for (const line of text.split('\n')) {
    for (const name of pythonImportNames(r, target, line)) {
      const relative = name.startsWith('.');
      const head = name.replace(/^\.+/, '').split('.')[0];
      const candidate = [`${dir}/${head}.py`, `${dir}/${head}/__init__.py`].find((rel) => r.a.fs.kind(rel) === 'file');
      if (candidate) addPythonImports(r, candidate, seen);
      else if (relative) r.resolved.unresolvedInputs.push(`python import ${name} in ${target} does not resolve`);
    }
  }
}

/** The module names one line of a Python file imports. */
function pythonImportNames(r, target, line) {
  const m = /^\s*(?:from\s+(\.*[\w.]*)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/.exec(line);
  const names = m ? (m[1] !== undefined ? [m[1]] : m[2].split(',')).map((part) => part.trim()).filter(Boolean) : [];
  // `importlib.import_module('x')` is a sibling import; a non-literal name may reach any module.
  if (/^\s*#/.test(line)) return names;
  for (const call of line.matchAll(/\bimport_module\s*\(\s*(?:(['"])([\w.]+)\1(?=\s*[,)])|)/g)) {
    if (call[2] !== undefined) names.push(call[2]);
    else r.resolved.unresolvedInputs.push(`python import_module with a non-literal name in ${target}`);
  }
  return names;
}
