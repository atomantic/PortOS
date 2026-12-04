import { expect, it } from 'vitest';
import { guardCorpus, parseGuardSource, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';

function usesRecursiveReaddir(ast) {
  let found = false;
  walkBabelAst(ast, node => {
    if (node.type !== 'CallExpression') return;
    const method = node.callee.type === 'MemberExpression' ? node.callee.property : node.callee;
    if (!['readdir', 'readdirSync'].includes(method.name ?? method.value)) return;
    const options = node.arguments[1];
    if (options?.type !== 'ObjectExpression') return;
    found ||= options.properties.some(property => property.type === 'ObjectProperty'
      && (property.key.name ?? property.key.value) === 'recursive'
      && property.value.type === 'BooleanLiteral' && property.value.value);
  });
  return found;
}

it('detects recursive readdir with either spelling and ignores separate recursive operations', () => {
  expect(usesRecursiveReaddir(parseGuardSource("fs.readdir(root, { withFileTypes: true, 'recursive': true });"))).toBe(true);
  expect(usesRecursiveReaddir(parseGuardSource('readdirSync(root, { recursive: true });'))).toBe(true);
  expect(usesRecursiveReaddir(parseGuardSource('for (const entry of readdirSync(root)) rm(entry, { recursive: true });'))).toBe(false);
});

it('walks Babel AST nodes depth-first, ignores tokens/metadata, and prunes on false', () => {
  const ast = parseGuardSource('const a = 1; function f() { return b(2); }', { tokens: true });
  const types = [];
  walkBabelAst(ast, (node) => {
    types.push(node.type);
    if (node.type === 'VariableDeclaration') return false;
  });
  expect(types).toContain('File');
  expect(types).toContain('Program');
  expect(types).toContain('VariableDeclaration');
  expect(types).not.toContain('VariableDeclarator');
  expect(types).toContain('CallExpression');
});

it('uses walkTree for recursive directory reads in server and scripts code', () => {
  const corpus = guardCorpus();
  const violations = corpus.workingTree(['server', 'scripts'])
    .filter(path => /\.[cm]?js$/.test(path) && !/\.test\.[cm]?js$/.test(path))
    .filter(path => {
      const source = corpus.read(path);
      return source.includes('readdir') && source.includes('recursive')
        && usesRecursiveReaddir(corpus.parseAst(path, { tokens: false }));
    });
  expect(violations).toEqual([]);
});
