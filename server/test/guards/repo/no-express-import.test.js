import { describe, expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

// Regression guard (#20743): express and its 60-package tree were replaced by
// the owned framework in server/lib/http/. A source that imports or requires
// `express` again would bring the tree back (and fail at runtime, since the
// package is no longer installed). The check reads module syntax, not text,
// so the scaffold generators in server/routes/scaffold*.js, whose template
// strings write an Express import into managed apps that keep
// their own Express dependency, pass without an exemption.

const PACKAGE = 'express';
const SOURCE_PATHSPECS = ['server', 'scripts', 'autofixer', 'lib', 'browser']
  .flatMap((dir) => ['js', 'mjs', 'cjs'].map((ext) => `:(glob)${dir}/**/*.${ext}`));

// `require('x')`, `requireFromServer('x')`, `module.require('x')`, a curried
// `createRequire(url)('x')`, or a dynamic `import('x')` (Babel's `Import` callee).
const isLoader = (callee) => callee?.type === 'Import'
  || callee?.type === 'CallExpression'
  || (callee?.type === 'Identifier' && /require/i.test(callee.name))
  || (callee?.type === 'MemberExpression' && callee.property?.name === 'require');

const isPackage = (node) => (node?.type === 'StringLiteral' && (node.value === PACKAGE || node.value.startsWith(`${PACKAGE}/`)));

/** Line numbers of every static/dynamic import, re-export or require-style call that names the package. */
export function expressReferences(source) {
  const { program } = parseGuardSource(source);
  const lines = [];
  const visit = (node) => {
    if (!node || typeof node.type !== 'string') return;
    const sourceNode = (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') ? node.source : null;
    let callArg = null;
    if (node.type === 'ImportExpression') callArg = node.source;
    else if (node.type === 'CallExpression' && isLoader(node.callee)) callArg = node.arguments[0];
    if (isPackage(sourceNode) || isPackage(callArg)) lines.push(source.slice(0, node.start).split('\n').length);
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  };
  visit(program);
  return [...new Set(lines)];
}

describe('no source imports express', () => {
  it('detects every import form and ignores template text', () => {
    const q = (s) => `'${s}'`;
    const source = [
      `import a from ${q(PACKAGE)};`,
      `import { Router } from ${q(PACKAGE)};`,
      `export { json } from ${q(PACKAGE)};`,
      `const b = await import(${q(PACKAGE)});`,
      `const c = require(${q(PACKAGE)});`,
      `const d = createRequire(import.meta.url)(${q(PACKAGE)});`,
      `const e = \`import x from ${q(PACKAGE)};\`;`,
      `const f = { type: ${q(PACKAGE)} };`,
      `expect(kind).toBe(${q(PACKAGE)});`,
    ].join('\n');
    expect(expressReferences(source)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('finds none in server, scripts, autofixer, lib or browser sources', () => {
    const corpus = guardCorpus();
    const offenders = [];
    const files = trackedFiles(REPO_ROOT, SOURCE_PATHSPECS);
    expect(files).toContain('server/index.js');
    for (const file of files) {
      const text = corpus.read(file);
      if (!text.includes(`'${PACKAGE}`) && !text.includes(`"${PACKAGE}`)) continue;
      for (const line of expressReferences(text)) offenders.push(`${file}:${line}`);
    }
    expect(offenders).toEqual([]);
  });
});
