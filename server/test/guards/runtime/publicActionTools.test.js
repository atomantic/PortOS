import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT, workingTreeFiles } from '../../../../scripts/lib/guardCorpus.js';
import { getApiRouteCatalog } from '../../../lib/apiRouteGraph.js';
import { isHostControlRoute, isPublicActionRoute, PUBLIC_ACTION_ROUTES } from '../../../lib/hostControlRoutes.js';

const toolRoots = [
  'server/services/cos/tools/',
  'server/services/cos/cosToolRegistry.js',
  'server/services/agent/agentContextMcp.js',
  'server/routes/agentContextMcp.js',
  'server/services/voice/tools',
  'server/services/creative/toolRegistry.js',
  'server/lib/aiToolkit/',
];
const methods = [...new Set(PUBLIC_ACTION_ROUTES.map(([route]) => route.split(' ')[0]))];
const effects = [
  'approveDraft', 'updateDraft', 'resolveQueueItem', 'sendDraft',
  'createOutboxEntry', 'sendOutboxEntry', 'updateActionState', 'executeApprovedAction',
  'reviewDraft', 'publishFestivalVariant',
].map((name) => new RegExp(`\\b${name}\\b`));

function publicActionMappings(source) {
  // Cover templated and concrete HTTP paths, as well as calls through the
  // backing service from in-process tools that never make an HTTP request.
  const paths = [...source.matchAll(/['"`](\/api\/[^'"`]+)['"`]/g)].map(([, path]) =>
    path.replace(/\$\{[^}]+\}/g, ':arg').split('?')[0]);
  return [
    ...paths.filter((path) => methods.some((method) => isPublicActionRoute(method, path))),
    ...effects.filter((effect) => effect.test(source)).map((effect) => effect.source),
  ];
}

// test-memo: never — scans the current tool source, including new untracked tool files.
describe('public action tool boundary', () => {
  it('keeps the public-action list tied to mounted host-control routes', () => {
    const mounted = new Set(getApiRouteCatalog().routes.map(({ method, path }) => `${method} ${path}`));
    for (const [route] of PUBLIC_ACTION_ROUTES) {
      expect(mounted.has(route), route).toBe(true);
      expect(isHostControlRoute(...route.split(' ')), route).toBe(true);
    }
  });

  it('keeps approval and release operations out of semantic, MCP and voice tool sources', () => {
    const paths = workingTreeFiles(REPO_ROOT, ['server/**/*.js']).filter((path) => !path.endsWith('.test.js'));
    const sources = new Set();
    for (const root of toolRoots) {
      const matches = paths.filter((path) => path.startsWith(root));
      expect(matches.length, root).toBeGreaterThan(0);
      for (const match of matches) sources.add(match);
    }
    for (const path of sources) expect(publicActionMappings(readText(join(REPO_ROOT, path))), path).toEqual([]);
  });

  it('detects a planted route mapping and a direct service call', () => {
    expect(publicActionMappings('const tool = { path: `/api/messages/drafts/${id}/send` };'))
      .toContain('/api/messages/drafts/:arg/send');
    expect(publicActionMappings('const tool = { run: sendDraft };')).toHaveLength(1);
    expect(publicActionMappings('const tool = { path: "/api/messages/drafts" };')).toEqual([]);
  });
});
