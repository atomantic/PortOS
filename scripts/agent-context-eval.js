#!/usr/bin/env node
// Evaluate the agent instruction context against its fixture (`npm run eval:agent-context`).

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultFixture = resolve(repoRoot, 'server/test/fixtures/agent-context-eval.json');

const parseArgs = (args) => {
  let fixture = defaultFixture;
  let failureThreshold = 0;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--fixture') {
      if (!args[index + 1] || args[index + 1].startsWith('-')) throw new Error('--fixture requires a path');
      fixture = resolve(args[index + 1]);
      index += 1;
    } else if (argument.startsWith('--fixture=')) {
      const path = argument.slice('--fixture='.length);
      if (!path) throw new Error('--fixture requires a path');
      fixture = resolve(path);
    } else if (argument === '--failure-threshold') {
      if (!args[index + 1]) throw new Error('--failure-threshold requires a value');
      failureThreshold = Number(args[index + 1]);
      index += 1;
    } else if (argument.startsWith('--failure-threshold=')) {
      failureThreshold = Number(argument.slice('--failure-threshold='.length));
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!Number.isInteger(failureThreshold) || failureThreshold < 0) {
    throw new Error('--failure-threshold must be a non-negative integer');
  }
  return { fixture, failureThreshold };
};

const main = async () => {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: node scripts/agent-context-eval.js [--fixture <path>] [--failure-threshold <count>]');
    return null;
  }
  const { fixture, failureThreshold } = parseArgs(args);
  const suite = JSON.parse(await readFile(fixture, 'utf8'));
  const { runAgentContextEval } = await import('../server/services/agent/agentContextEval.js');
  return runAgentContextEval(suite, { failureThreshold });
};

main().then((report) => {
  if (!report) return;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.passed ? 0 : 1;
}).catch((error) => {
  process.stdout.write(`${JSON.stringify({
    kind: 'portos-agent-context-eval',
    reportVersion: 1,
    passed: false,
    error: error.message,
  }, null, 2)}\n`);
  process.exitCode = 1;
});
