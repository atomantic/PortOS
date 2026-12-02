import { describe, expect, it } from 'vitest';
import { traverseFast } from '@babel/types';
import { guardCorpus } from '../../../../scripts/lib/guardCorpus.js';

// Capability chat tests share the playground path. Their other probes and
// coding trials use direct transports, which have no provider-failure hook.
const PROBE_MODULES = new Set([
  'server/services/htmlPages/index.js',
  'server/services/localLlmPlayground.js',
  'server/services/localModelAgentBenchmark.js',
  'server/services/modelCapabilityTests.js',
  'server/services/codingTrialHarness.js',
  'server/services/codingTrials.js',
  'server/services/opencodeTask.js',
]);
const PROBE_SOURCE_NAMES = ['html-pages-bench', 'local-llm-playground', 'local-model-benchmark', 'model-capability-test', 'coding-trial'];
const PROBE_SOURCE = new RegExp(`^(?:${PROBE_SOURCE_NAMES.join('|')})(?:$|[:-])`);
const RUN_CALLS = new Set([
  'runPromptThroughProvider', 'executeCliRun', 'executeApiRun', 'executeTuiRun',
  'executeApiCompletionRun', 'failRunRecord', 'finalizeRunRecord',
]);

const propertyValue = (object, key) => object?.properties?.findLast((property) => (
  property.type === 'ObjectProperty' && !property.computed && (property.key.name ?? property.key.value) === key
))?.value;

function sourceValue(node, constants) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral') return node.quasis[0].value.cooked;
  return constants.get(node?.name);
}

describe('provider probes', () => {
  it('keeps failures on the probe result and out of the provider-failure hook', () => {
    const corpus = guardCorpus();
    const offenders = [];
    const files = corpus.workingTree(['server/**/*.js']).filter((file) => !file.endsWith('.test.js'));
    for (const file of files) {
      const isProbeModule = PROBE_MODULES.has(file);
      if (!isProbeModule) {
        const text = corpus.read(file);
        if (!PROBE_SOURCE_NAMES.some((source) => text.includes(source))) continue;
      }
      const ast = corpus.parseAst(file, { tokens: false });
      const constants = new Map();
      const calls = [];
      traverseFast(ast, (node) => {
        if (node.type === 'VariableDeclarator' && node.init?.type === 'StringLiteral') {
          constants.set(node.id.name, node.init.value);
        }
        if (node.type === 'CallExpression' && RUN_CALLS.has(node.callee.name ?? node.callee.property?.name)) calls.push(node);
      });
      for (const call of calls) {
        const [options] = call.arguments;
        const source = propertyValue(options, 'source') ?? propertyValue(options, 'label');
        if (!isProbeModule && !PROBE_SOURCE.test(sourceValue(source, constants) ?? '')) continue;
        const success = propertyValue(options, 'success');
        const callee = call.callee.name ?? call.callee.property.name;
        if (callee === 'finalizeRunRecord' && success?.type === 'BooleanLiteral' && success.value) continue;
        const reporting = propertyValue(options, 'reportFailure');
        if (reporting?.type !== 'BooleanLiteral' || reporting.value !== false) {
          offenders.push(`${file}: ${callee} requires reportFailure: false`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
