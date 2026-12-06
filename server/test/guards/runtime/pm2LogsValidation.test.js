import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mayHavePm2LogRead, parseStrictRuntimeAst } from '../../guardSources.js';
import { readText, REPO_ROOT } from '../../../../scripts/lib/guardCorpus.js';
import { appLogsQuerySchema } from '../../../lib/sharedSchemas.js';

const routeFiles = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const filepath = join(directory, entry.name);
  if (entry.isDirectory()) return routeFiles(filepath);
  return entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [filepath] : [];
});

const nodesWithin = (node) => {
  const nodes = [];
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value.type === 'string') nodes.push(value);
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'loc' && key !== 'comments' && key !== 'tokens') visit(child);
    }
  };
  visit(node);
  return nodes;
};

const unvalidatedPm2LogReads = (program) => {
  return nodesWithin(program).flatMap((node) => {
    if (node.type !== 'CallExpression'
      || node.callee?.type !== 'MemberExpression'
      || node.callee.property?.name !== 'get'
      || node.callee.object?.type !== 'Identifier'
      || node.arguments.length < 2) return [];

    const handlerNodes = nodesWithin(node.arguments[node.arguments.length - 1]);
    const pm2LogReads = handlerNodes.filter((child) => child.type === 'CallExpression'
      && child.callee?.type === 'MemberExpression'
      && child.callee.object?.name === 'pm2Service'
      && child.callee.property?.name === 'getLogs');
    if (pm2LogReads.length === 0) return [];

    const validatesLinesBeforeRead = handlerNodes.some((child) => child.type === 'CallExpression'
      && child.callee?.type === 'Identifier'
      && child.callee.name === 'validateRequest'
      && (['logsQuerySchema', 'appLogsQuerySchema'].includes(child.arguments[0]?.name)
        || (child.arguments[0]?.type === 'CallExpression'
          && child.arguments[0].callee?.property?.name === 'pick'
          && child.arguments[0].callee?.object?.name === 'logsQuerySchema'))
      && child.start < Math.min(...pm2LogReads.map(({ start }) => start)));
    return validatesLinesBeforeRead ? [] : [{ start: node.start }];
  });
};

const scanSource = (source, path = null) =>
  unvalidatedPm2LogReads(parseStrictRuntimeAst(path, source).program);

describe('PM2 log route validation', () => {
  it('validates the bounded lines query in every route handler that reads PM2 logs', () => {
    const routesDirectory = join(REPO_ROOT, 'server/routes');
    const files = routeFiles(routesDirectory);
    let candidates = 0;
    const callSites = files.flatMap((filepath) => {
      const source = readText(filepath);
      if (!mayHavePm2LogRead(source)) return [];
      candidates += 1;
      return scanSource(source, filepath).map(({ start }) => ({
        file: filepath.slice(routesDirectory.length), start,
      }));
    });

    expect(candidates).toBeGreaterThan(0);
    expect(callSites).toEqual([]);
  });

  it('keeps appLogsQuerySchema enforcing the bounded lines query constraint', () => {
    expect(appLogsQuerySchema.safeParse({ lines: '50' }).success).toBe(true);
    expect(appLogsQuerySchema.safeParse({ lines: '5001' }).success).toBe(false);
    expect(appLogsQuerySchema.safeParse({ lines: '0' }).success).toBe(false);
  });

  it('does not inherit validation from a neighboring route or code after the PM2 call', () => {
    const precedingValidatedRoute = `
      router.get('/validated', asyncHandler(async (req, res) => {
        const { lines } = validateRequest(logsQuerySchema, req.query);
        res.json({ lines });
      }));
      router.get('/unvalidated', asyncHandler(async (req, res) => {
        const logs = await pm2Service.getLogs('worker', req.query.lines);
        res.json({ logs });
      }));
    `;
    const validationAfterRead = `
      router.get('/unvalidated', asyncHandler(async (req, res) => {
        const logs = await pm2Service.getLogs('worker', req.query.lines);
        const { lines } = validateRequest(logsQuerySchema, req.query);
        res.json({ logs, lines });
      }));
    `;

    expect(scanSource(precedingValidatedRoute)).toHaveLength(1);
    expect(scanSource(validationAfterRead)).toHaveLength(1);
  });
});
