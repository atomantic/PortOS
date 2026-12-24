/**
 * Rule: in a test file, a `catch` block that asserts needs the `try` block to fail
 *   when nothing throws. Otherwise a call that resolves skips every assertion and
 *   the test passes (#24028).
 * Fix: prefer `await expect(promise).rejects.toMatchObject({…})` or
 *   `expect(fn).toThrow(expect.objectContaining({…}))`. If `try`/`catch` is needed,
 *   end the `try` with `expect.unreachable()`, `expect.fail()` or a `throw`, or
 *   declare `expect.assertions(n)` in the test.
 * What this guard cannot see:
 *   - Promise `.catch((e) => expect(…))` chains, and assertions made through a helper.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { parseGuardSource, readText, REPO_ROOT, trackedFiles, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';

const isExpectMember = (node, names) => node?.type === 'CallExpression'
  && node.callee.type === 'MemberExpression'
  && node.callee.object.name === 'expect'
  && names.includes(node.callee.property.name);

const some = (root, match) => {
  let found = false;
  walkBabelAst(root, (node) => {
    found ||= match(node);
    return !found;
  });
  return found;
};

const callsExpect = (node) => node.type === 'CallExpression' && node.callee.name === 'expect';

const failsWhenNothingThrows = (statement) => statement.type === 'ThrowStatement'
  || (statement.type === 'ExpressionStatement' && isExpectMember(statement.expression, ['unreachable', 'fail']));

const isFunction = (node) => /FunctionExpression$|^FunctionDeclaration$/.test(node.type);

/** 1-based lines of each `try` whose asserting `catch` can be skipped silently. */
function silentPassCatches(source, plugins) {
  const lines = [];
  // `expect.assertions(n)` counts for the function that declares it and anything nested in it.
  const visit = (root, counted) => walkBabelAst(root, (node) => {
    if (node !== root && isFunction(node)) {
      visit(node, counted || some(node.body, (child) => isExpectMember(child, ['assertions'])));
      return false;
    }
    if (!counted && node.type === 'TryStatement' && node.handler
      && some(node.handler.body, callsExpect)
      && !node.block.body.some(failsWhenNothingThrows)) {
      lines.push(source.slice(0, node.start).split('\n').length);
    }
    return true;
  });
  visit(parseGuardSource(source, { plugins }).program, false);
  return lines;
}

describe('silent-pass catch assertions', () => {
  it('flags only a try whose asserting catch can be skipped', () => {
    const wrap = (body) => `it('x', async () => {\n${body}\n});`;
    const asserting = 'catch (e) { expect(e.status).toBe(409); }';
    expect(silentPassCatches(wrap(`try { await run(); } ${asserting}`))).toEqual([2]);
    expect(silentPassCatches(wrap(`expect.hasAssertions(); try { await run(); } ${asserting} expect(1).toBe(1);`))).toEqual([2]);
    expect(silentPassCatches(wrap(`try { if (x) { throw new Error('x'); } await run(); } ${asserting}`))).toEqual([2]);
    for (const safe of [
      `try { await run(); expect.unreachable(); } ${asserting}`,
      `try { run(); throw new Error('expected throw'); } ${asserting}`,
      `expect.assertions(1); try { await run(); } ${asserting}`,
      'try { await run(); } catch { cleanUp(); }',
    ]) expect(silentPassCatches(wrap(safe)), safe).toEqual([]);
  });

  it('finds none in the tracked tests', () => {
    const offenders = trackedFiles(REPO_ROOT, ['*.test.js', '*.test.jsx', '*.test.mjs']).flatMap((rel) => {
      const source = readText(join(REPO_ROOT, rel));
      // Only a `try { ... } catch` in a file that calls `expect(` can trip this rule.
      if (!/\btry\s*\{/.test(source) || !/\bcatch\b/.test(source) || !/\bexpect\s*\(/.test(source)) return [];
      return silentPassCatches(source, rel.endsWith('.jsx') || rel.startsWith('client/') ? ['jsx'] : []).map((line) => `${rel}:${line}`);
    });
    expect(offenders).toEqual([]);
  });
});
