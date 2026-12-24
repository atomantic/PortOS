import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as contextMcp from './agentContextMcp.js';
import { runAgentContextEval } from './agentContextEval.js';

const fixturePath = fileURLToPath(new URL('../../test/fixtures/agent-context-eval.json', import.meta.url));
const loadSuite = async () => JSON.parse(await readFile(fixturePath, 'utf8'));

describe('agentContextEval', () => {
  it('runs the fixture-backed public contract without live data or LLM access', async () => {
    const report = await runAgentContextEval(await loadSuite());

    expect(report).toMatchObject({
      kind: 'portos-agent-context-eval',
      reportVersion: 1,
      suite: 'agent-context-public-contract',
      failureThreshold: 0,
      passed: true,
      counts: { pass: 10, fail: 0, error: 0, skip: 1 },
    });
    expect(report.cases).toHaveLength(11);
    expect(report.cases.every((result) => result.source && result.tool)).toBe(true);
    expect(report.cases.find((result) => result.id === 'stale-source-signaling')).toMatchObject({ status: 'pass' });
    expect(report.cases.find((result) => result.id === 'localized-profile')).toMatchObject({ status: 'skip' });
  });

  it('reports malformed tool text as a parity finding', async () => {
    const suite = await loadSuite();
    suite.cases = [suite.cases.find(({ expect }) => expect.contentParity)];
    const createContract = contextMcp.createAgentContextContract;
    const mock = vi.spyOn(contextMcp, 'createAgentContextContract').mockImplementation((options) => {
      const contract = createContract(options);
      return {
        ...contract,
        callTool: async (...args) => ({
          ...await contract.callTool(...args),
          content: [{ type: 'text', text: '{' }],
        }),
      };
    });
    try {
      const report = await runAgentContextEval(suite);
      expect(report.cases[0]).toMatchObject({
        status: 'fail',
        findings: expect.arrayContaining(['Text tool output is invalid JSON']),
      });
    } finally {
      mock.mockRestore();
    }
  });

  it('applies the configurable failure threshold to fail and error results', async () => {
    const suite = await loadSuite();
    suite.cases[0].expect.equals[0].value = 999;

    const strict = await runAgentContextEval(suite);
    const tolerant = await runAgentContextEval(suite, { failureThreshold: 1 });

    expect(strict).toMatchObject({ passed: false, counts: { fail: 1, error: 0 } });
    expect(tolerant).toMatchObject({ passed: true, failureThreshold: 1, counts: { fail: 1, error: 0 } });
  });
});
