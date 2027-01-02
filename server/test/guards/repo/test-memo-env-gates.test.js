/**
 * Rule: a memoizable test file that gates `describe`, `it`, or `test` with
 *   `.runIf` or `.skipIf` on a `process.env.<NAME>` flag (directly or via a
 *   module-level `const` binding) must opt out with `// test-memo: never`,
 *   register `<NAME>` in `TEST_MEMO_NEVER_ENV` (when opt-in exercises live or
 *   external state), or register `<NAME>` in `TEST_MEMO_ENV` (or
 *   `PORTOS_TEST_PYTHON`) when both default and opt-in paths are deterministic.
 *   Otherwise default runs and opt-in runs collide on the same memo key and
 *   cached skips hide opt-in test failures.
 * Fix: add `// test-memo: never` to host- or externally-dependent suites,
 *   register live/external opt-in flags in `TEST_MEMO_NEVER_ENV`, or register
 *   deterministic flags in `TEST_MEMO_ENV` (`scripts/lib/testMemo/constants.js`).
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAlwaysRunTests } from '../../../../scripts/lib/ciPlanRules.js';
import { resolveDbTestFiles } from '../../../../scripts/lib/dbTestFiles.js';
import { parseGuardSource, readText, REPO_ROOT, trackedFiles, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';
import { isGuardCheck, isGuardTest } from '../../../../scripts/lib/guardScanners.js';
import { computeTestMemoKeys } from '../../../../scripts/lib/testMemo/analyzer.js';
import { NEVER_MARKER, TEST_MEMO_ENV, TEST_MEMO_NEVER, TEST_MEMO_NEVER_ENV } from '../../../../scripts/lib/testMemo/constants.js';
import { createDiskFs } from '../../../../scripts/lib/testMemo.js';
import { listRepositoryFiles } from '../../../../scripts/lib/testMemoRunner.js';

const ALLOWED_ENV_GATES = new Set([...TEST_MEMO_ENV, ...Object.keys(TEST_MEMO_NEVER_ENV), 'PORTOS_TEST_PYTHON']);
const SUITE_ROOTS = new Set(['describe', 'it', 'test']);
const GATE_METHODS = new Set(['runIf', 'skipIf']);

const isProcessEnv = (node) => node?.type === 'MemberExpression'
  && !node.computed
  && node.object?.type === 'Identifier'
  && node.object.name === 'process'
  && node.property?.type === 'Identifier'
  && node.property.name === 'env';

const isEnvObject = (node, envAliases) => isProcessEnv(node)
  || (node?.type === 'Identifier' && envAliases.has(node.name));

function extractEnvRead(node, envAliases) {
  if (node?.type !== 'MemberExpression' && node?.type !== 'OptionalMemberExpression') return null;
  if (!isEnvObject(node.object, envAliases)) return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed && node.property?.type === 'StringLiteral') return node.property.value;
  return null;
}

const isTestFastLifecycleComparison = (node, envAliases) => {
  if (node?.type !== 'BinaryExpression' || !['===', '==', '!==', '!='].includes(node.operator)) return false;
  const leftEnv = extractEnvRead(node.left, envAliases);
  const rightEnv = extractEnvRead(node.right, envAliases);
  return (leftEnv === 'npm_lifecycle_event' && node.right?.type === 'StringLiteral' && node.right.value === 'test:fast')
    || (rightEnv === 'npm_lifecycle_event' && node.left?.type === 'StringLiteral' && node.left.value === 'test:fast');
};

function collectEnvVarsInExpr(expr, constEnvDeps, envAliases) {
  const vars = new Set();
  if (!expr) return vars;
  const visit = (root) => walkBabelAst(root, (node) => {
    // server/vitest.config.js normalizes npm_lifecycle_event === 'test:fast' into keyed VITEST_FAST.
    if (isTestFastLifecycleComparison(node, envAliases)) return false;
    const envName = extractEnvRead(node, envAliases);
    if (envName) {
      vars.add(envName);
      return false;
    }
    if ((node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') && !node.computed) {
      visit(node.object);
      return false;
    }
    if (node.type === 'ObjectProperty' && !node.computed && !node.shorthand) {
      visit(node.value);
      return false;
    }
    if (node.type === 'Identifier') {
      const deps = constEnvDeps.get(node.name);
      if (deps) for (const dep of deps) vars.add(dep);
    }
    return true;
  });
  visit(expr);
  return vars;
}

function collectModuleConstEnvDeps(program) {
  const constEnvDeps = new Map();
  const envAliases = new Set();
  for (const statement of program.body) {
    const decl = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue;
    for (const declarator of decl.declarations) {
      if (!declarator.init) continue;
      if (declarator.id.type === 'Identifier') {
        if (isEnvObject(declarator.init, envAliases)) {
          envAliases.add(declarator.id.name);
          continue;
        }
        const deps = collectEnvVarsInExpr(declarator.init, constEnvDeps, envAliases);
        if (deps.size > 0) constEnvDeps.set(declarator.id.name, deps);
      } else if (declarator.id.type === 'ObjectPattern' && isEnvObject(declarator.init, envAliases)) {
        for (const prop of declarator.id.properties) {
          if (prop.type !== 'ObjectProperty') continue;
          const envName = !prop.computed && prop.key.type === 'Identifier' ? prop.key.name
            : prop.key.type === 'StringLiteral' ? prop.key.value : null;
          const binding = prop.value.type === 'Identifier' ? prop.value.name
            : prop.value.type === 'AssignmentPattern' && prop.value.left.type === 'Identifier' ? prop.value.left.name : null;
          if (envName && binding) constEnvDeps.set(binding, new Set([envName]));
        }
      }
    }
  }
  return { constEnvDeps, envAliases };
}

function isSuiteGateCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const { callee } = node;
  if (callee?.type !== 'MemberExpression' || callee.computed || callee.property?.type !== 'Identifier') return false;
  if (!GATE_METHODS.has(callee.property.name)) return false;
  let root = callee.object;
  while (root?.type === 'MemberExpression' && !root.computed) root = root.object;
  return root?.type === 'Identifier' && SUITE_ROOTS.has(root.name);
}

/** Unkeyed `process.env.<NAME>` flags gating `.runIf`/`.skipIf` in `source`. */
function findUnkeyedEnvGates(source, { plugins = [] } = {}) {
  if (NEVER_MARKER.test(source)) return [];
  const ast = parseGuardSource(source, { plugins });
  const { constEnvDeps, envAliases } = collectModuleConstEnvDeps(ast.program);
  const unkeyed = new Set();
  walkBabelAst(ast.program, (node) => {
    if (!isSuiteGateCall(node)) return true;
    const vars = collectEnvVarsInExpr(node.arguments[0], constEnvDeps, envAliases);
    for (const name of vars) {
      if (!ALLOWED_ENV_GATES.has(name)) unkeyed.add(name);
    }
    return true;
  });
  return [...unkeyed].sort();
}

// Scans the tracked tree, so it is automatically registered under server/test/guards/repo/.
describe('test-memo env gates', () => {
  it('flags direct and const-bound unkeyed env gates and allows keyed or opted-out suites', () => {
    expect(findUnkeyedEnvGates("it.skipIf(process.env.UNKEYED_FLAG !== '1')('x', () => {});"))
      .toEqual(['UNKEYED_FLAG']);
    expect(findUnkeyedEnvGates("describe.runIf(process.platform === 'win32' && process.env.UNKEYED_WIN)('x', () => {});"))
      .toEqual(['UNKEYED_WIN']);
    expect(findUnkeyedEnvGates("test.skipIf(!process.env['UNKEYED_BRACKET'])('x', () => {});"))
      .toEqual(['UNKEYED_BRACKET']);
    expect(findUnkeyedEnvGates("const flag = process.env.UNKEYED_CONST === '1';\ndescribe.skipIf(!flag)('x', () => {});"))
      .toEqual(['UNKEYED_CONST']);
    expect(findUnkeyedEnvGates("const raw = process.env.UNKEYED_CHAIN;\nconst enabled = Boolean(raw);\nit.runIf(enabled)('x', () => {});"))
      .toEqual(['UNKEYED_CHAIN']);
    expect(findUnkeyedEnvGates("const { UNKEYED_DESTRUCTURED: flag } = process.env;\nit.skipIf(!flag)('x', () => {});"))
      .toEqual(['UNKEYED_DESTRUCTURED']);
    expect(findUnkeyedEnvGates("it.skipIf(process.env.npm_lifecycle_event === 'custom')('x', () => {});"))
      .toEqual(['npm_lifecycle_event']);

    for (const allowed of [
      "it.skipIf(process.env.PORTOS_INBOX_BENCHMARK !== '1')('x', () => {});",
      "const auditCdp = process.env.PORTOS_AUDIT_CDP;\ndescribe.skipIf(!auditCdp)('x', () => {});",
      "const py = process.env.PORTOS_TEST_PYTHON;\nit.skipIf(!py)('x', () => {});",
      "const fast = process.env.npm_lifecycle_event === 'test:fast';\ndescribe.skipIf(fast)('x', () => {});",
      "// test-memo: never\ndescribe.runIf(process.env.UNKEYED_OPTED_OUT)('x', () => {});",
      "it('reads env only inside body', () => { expect(process.env.UNKEYED_BODY).toBeUndefined(); });",
      "describe.skipIf(process.platform === 'win32')('platform only', () => {});",
    ]) {
      expect(findUnkeyedEnvGates(allowed), allowed).toEqual([]);
    }
  });

  it('requires every memoizable env-gated test suite to key its flag or declare test-memo: never', () => {
    const allTests = trackedFiles(REPO_ROOT, ['*.test.js', '*.test.jsx', '*.test.mjs'])
      .filter((rel) => !rel.startsWith('lib/slashdo/') && !isGuardCheck(rel));
    const alwaysRun = new Set(getAlwaysRunTests());
    const dbTests = new Set(resolveDbTestFiles(allTests));

    const suspectsByScope = new Map();
    for (const rel of allTests) {
      if (isGuardTest(rel) || alwaysRun.has(rel) || TEST_MEMO_NEVER[rel]) continue;
      const source = readText(join(REPO_ROOT, rel));
      if (!/\.(?:runIf|skipIf)\s*\(/.test(source) || !/\bprocess\.env\b/.test(source)) continue;
      const unkeyed = findUnkeyedEnvGates(source, {
        plugins: rel.endsWith('.jsx') || rel.startsWith('client/') ? ['jsx'] : [],
      });
      if (unkeyed.length === 0) continue;
      const scope = rel.startsWith('client/') ? 'client' : dbTests.has(rel) ? 'db' : 'server';
      if (!suspectsByScope.has(scope)) suspectsByScope.set(scope, []);
      suspectsByScope.get(scope).push({ rel, unkeyed });
    }

    const offenders = [];
    if (suspectsByScope.size > 0) {
      const fs = createDiskFs(REPO_ROOT, nodeFs, nodePath);
      let repoFiles = null;
      const listFiles = () => (repoFiles ??= listRepositoryFiles(REPO_ROOT));
      for (const [scope, suspects] of suspectsByScope) {
        const verdicts = computeTestMemoKeys(suspects.map(({ rel }) => rel), {
          fs,
          scope,
          listFiles,
          planBeforeClientSetup: true,
        });
        for (const { rel, unkeyed } of suspects) {
          if (!verdicts.get(rel)?.floor.memoizable) continue;
          for (const name of unkeyed) {
            offenders.push(`${rel}: gates test execution on unkeyed process.env.${name}. Add \`// test-memo: never\`, register ${name} in TEST_MEMO_NEVER_ENV (for live/external opt-in), or register ${name} in TEST_MEMO_ENV (for deterministic flags) in scripts/lib/testMemo/constants.js.`);
          }
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
