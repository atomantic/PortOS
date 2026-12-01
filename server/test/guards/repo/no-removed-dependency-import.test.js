import { describe, expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

// Read module syntax so managed-app templates and quoted examples can still
// mention their own dependencies without looking like PortOS imports.
const REMOVED_PACKAGES = ['express', 'zod'];
const SOURCE_PATHSPECS = ['server', 'scripts', 'autofixer', 'lib', 'browser']
  .flatMap((dir) => ['js', 'mjs', 'cjs'].map((ext) => `:(glob)${dir}/**/*.${ext}`));

// `require('x')`, `requireFromServer('x')`, `module.require('x')`, a curried
// `createRequire(url)('x')`, or a dynamic `import('x')` (Babel's `Import` callee).
const isLoader = (callee) => callee?.type === 'Import'
  || callee?.type === 'CallExpression'
  || (callee?.type === 'Identifier' && /require/i.test(callee.name))
  || (callee?.type === 'MemberExpression' && callee.property?.name === 'require');

const isPackage = (node, packageName) => (node?.type === 'StringLiteral' && (node.value === packageName || node.value.startsWith(`${packageName}/`)));

/** Line numbers of every static/dynamic import, re-export or require-style call that names the package. */
function packageReferences(source, packageName) {
  const { program } = parseGuardSource(source);
  const lines = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    const sourceNode = (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') ? node.source : null;
    let callArg = null;
    if (node.type === 'ImportExpression') callArg = node.source;
    else if (node.type === 'CallExpression' && isLoader(node.callee)) callArg = node.arguments[0];
    if (isPackage(sourceNode, packageName) || isPackage(callArg, packageName)) lines.push(source.slice(0, node.start).split('\n').length);
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(program);
  return [...new Set(lines)];
}

describe.each(REMOVED_PACKAGES)('no source imports %s', (packageName) => {
  it('detects every import form and ignores template text', () => {
    const q = (s) => `'${s}'`;
    const source = [
      `import a from ${q(packageName)};`,
      `import { Router } from ${q(packageName)};`,
      `export { json } from ${q(packageName)};`,
      `const b = await import(${q(packageName)});`,
      `const c = require(${q(packageName)});`,
      `const d = createRequire(import.meta.url)(${q(packageName)});`,
      `const e = \`import x from ${q(packageName)};\`;`,
      `const f = { type: ${q(packageName)} };`,
      `expect(kind).toBe(${q(packageName)});`,
    ].join('\n');
    expect(packageReferences(source, packageName)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('finds none in server, scripts, autofixer, lib or browser sources', () => {
    const corpus = guardCorpus();
    const offenders = [];
    const files = trackedFiles(REPO_ROOT, SOURCE_PATHSPECS);
    expect(files).toContain('server/index.js');
    for (const file of files) {
      const text = corpus.read(file);
      if (!text.includes(`'${packageName}`) && !text.includes(`"${packageName}`)) continue;
      for (const line of packageReferences(text, packageName)) offenders.push(`${file}:${line}`);
    }
    expect(offenders).toEqual([]);
  });
});
