/** Static contracts stay in the guard suite, apart from behavioral unit tests. */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { guardCorpus, readText, REPO_ROOT, walkBabelAst } from '../../../../scripts/lib/guardCorpus.js';

const read = (path) => readText(join(REPO_ROOT, path));
const withoutComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('behavioral tests keep static source contracts in guards', () => {
  it('keeps unavailable reason exhaustiveness out of source-regex unit assertions', () => {
    const source = read('server/services/imageTo3d/targets.test.js');
    expect(source).not.toMatch(/readFileSync\s*\(|reasonCodesInSource/);
  });

  it('keeps the hosted FableLoom session registry independent of voice and media services', () => {
    const source = guardCorpus().parseAst('server/services/fableLoom/hostedSessionRegistry.js', { tokens: false });
    const dependencies = [];
    walkBabelAst(source, (node) => {
      if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
        if (node.source) dependencies.push(node.source.value);
      }
      if (node.type === 'ImportExpression' || (node.type === 'CallExpression' && node.callee.type === 'Import')) {
        dependencies.push((node.source ?? node.arguments[0]).value);
      }
    });
    expect(dependencies.sort()).toEqual([
      '../../lib/fableLoom/fableLoomPlayback.js',
      '../../lib/lifecycle/shutdownHooks.js',
      'node:crypto',
    ]);
  });

  it('keeps database route ownership assertions in this guard suite', () => {
    const source = read('server/routes/database.js');
    expect(source).toContain("from '../services/dbAdmin.js'");
    expect(source).not.toMatch(/childProcess|from '(?:node:)?fs'|from '(?:node:)?fs\/promises'|from '\.\.\/lib\/db\.js'/);
    expect(source).not.toMatch(/\b(?:execFile|spawn|query|mkdirSync|createReadStream)\s*\(/);
  });

  it('keeps scheduled-step dispatch on the eligibility-gated path', () => {
    const source = withoutComments(read('server/services/scheduledStepInvoke.js'));
    expect(source).toMatch(/triggerOnDemandTask\s*\(/);
    expect(source).not.toMatch(/forceSpawnTask\s*\(/);
    expect(source).not.toMatch(/reviveBlockedTask\s*\(/);
    expect(source).not.toContain("'./cos/cos.js'");
  });

  it('keeps source scanning out of the scheduled-step behavior test', () => {
    expect(read('server/services/scheduledStepInvoke.test.js')).not.toMatch(/readFileSync\s*\(/);
  });
});
