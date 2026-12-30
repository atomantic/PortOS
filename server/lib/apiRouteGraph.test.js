import { afterEach, describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildApiRouteCatalog, scanRouteGraph } from './apiRouteGraph.js';

const tempRoots = [];
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-api-route-graph-'));
  tempRoots.push(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const write = (root, path, source) => {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, source, 'utf8');
};

describe('API route graph scanner', () => {
  it('records the imported schema each handler validates its whole body or query with', () => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      import widgetsRoutes from './routes/widgets.js';
      app.use('/api/widgets', widgetsRoutes);
    `);
    write(root, 'server/lib/widgetValidation.js', 'export const widgetSchema = {};');
    write(root, 'server/routes/widgets.js', `
      import { Router } from './http/index.js';
      import { widgetSchema, listQuerySchema as widgetListQuery } from '../lib/widgetValidation.js';
      const router = Router();
      router.get('/', (req, res) => res.json(validateRequest(widgetListQuery, req.query)));
      router.post('/', (req, res) => { const parsed = widgetSchema.safeParse(req.body); });
      router.patch('/:id', (req, res) => { const { password: _p, ...body } = req.body || {}; validateRequest(widgetSchema.partial(), body); });
      router.put('/:id/notes', async (req, res) => {
        const { noteSchema } = await import('../lib/widgetValidation.js');
        validateRequest(noteSchema, req.body ?? {});
      });
      router.post('/:id/form', (req, res) => validateRequest(widgetSchema, coerce(req.body)));
      router.post('/:id/kind', (req, res) => validateRequest(schemaFor(req.params.id), req.body));
      router.delete('/:id', (req, res) => { use(req.body.reason); });
      export default router;
    `);

    const inputs = Object.fromEntries(scanRouteGraph({ repoRoot: root }).routes
      .map((route) => [`${route.method} ${route.path}`, route.declarations[0].inputs]));
    const module = 'server/lib/widgetValidation.js';
    expect(inputs).toEqual({
      'GET /api/widgets': [{ in: 'query', module, export: 'listQuerySchema', modifiers: [] }],
      'POST /api/widgets': [{ in: 'body', module, export: 'widgetSchema', modifiers: [] }],
      'PATCH /api/widgets/:id': [{ in: 'body', module, export: 'widgetSchema', modifiers: ['partial'] }],
      'PUT /api/widgets/:id/notes': [{ in: 'body', module, export: 'noteSchema', modifiers: [] }],
      // A reshaped input or a computed schema is validated but cannot be published as-is.
      'POST /api/widgets/:id/form': [{ in: 'body', expression: 'widgetSchema' }],
      'POST /api/widgets/:id/kind': [{ in: 'body', expression: 'schemaFor(req.params.id)' }],
      'DELETE /api/widgets/:id': [],
    });
  });

  it.each(['', ', { helper }'])('resolves mounts and aliases with default imports followed by %s', (named) => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      import widgetsRoutes${named} from './routes/widgets.js';
      app.use('/api/widgets', widgetsRoutes);
      app.use('/api/legacy-widgets', widgetsRoutes);
    `);
    write(root, 'server/routes/widgets.js', `
      import { Router } from './http/index.js';
      import childRoutes${named} from './widgets-child.js';
      const router = Router();
      const setupRouter = Router();
      router.get('/', handler);
      setupRouter.post('/run/:runId', handler);
      router.use('/setup', setupRouter);
      router.use('/child', childRoutes);
      export default router;
    `);
    write(root, 'server/routes/widgets-child.js', `
      import { Router } from './http/index.js';
      const router = Router();
      router.patch('/:id', handler);
      export default router;
    `);

    const catalog = buildApiRouteCatalog({ repoRoot: root });
    expect(catalog.routes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /api/legacy-widgets',
      'PATCH /api/legacy-widgets/child/:id',
      'POST /api/legacy-widgets/setup/run/:runId',
      'GET /api/widgets',
      'PATCH /api/widgets/child/:id',
      'POST /api/widgets/setup/run/:runId',
    ]);
    expect(catalog.stats).toEqual({ mounts: 2, operations: 6, declarations: 3, sourceFiles: 2 });
  });

  it('discovers routes behind lazy mounts, including a one-line build factory', () => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      const plainRoutes = createLazyRouter(() => import('./routes/plain.js'), { featureId: 'plain' });
      const builtRoutes = createLazyRouter(() => import('./routes/built.js'), { build: (module) => module.createBuilt(toolkit, { sync }) });
      app.use('/api/plain', plainRoutes);
      app.use('/api/built', builtRoutes);
    `);
    for (const [name, verb] of [['plain', 'get'], ['built', 'post']]) {
      write(root, `server/routes/${name}.js`, `
        const router = Router();
        router.${verb}('/item', handler);
        export default router;
      `);
    }
    const { routes } = buildApiRouteCatalog({ repoRoot: root });
    expect(routes.map(({ method, path }) => `${method} ${path}`)).toEqual(['POST /api/built/item', 'GET /api/plain/item']);
  });

  it('deduplicates the same operation while retaining every declaration source', () => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      import routes from './routes/index.js';
      app.use('/api/demo', routes);
    `);
    write(root, 'server/routes/index.js', `
      import { Router } from './http/index.js';
      import first from './first.js';
      import second from './second.js';
      const router = Router();
      router.use(first);
      router.use(second);
      export default router;
    `);
    for (const name of ['first', 'second']) {
      write(root, `server/routes/${name}.js`, `
        import { Router } from './http/index.js';
        const router = Router();
        router.get('/status', handler);
        export default router;
      `);
    }

    const catalog = buildApiRouteCatalog({ repoRoot: root });
    expect(catalog.routes).toHaveLength(1);
    expect(catalog.routes[0].sources).toEqual(['server/routes/first.js', 'server/routes/second.js']);
    expect(catalog.stats.declarations).toBe(2);
  });

  it('follows named factory returns and composed toolkit router properties', () => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      import unusedDefault, { createRuns } from './routes/runs.js';
      import { createProviders } from './routes/providers.js';
      app.use('/api/runs', createRuns(toolkit));
      app.use('/api/providers', createProviders(toolkit));
    `);
    write(root, 'server/routes/runs.js', `
      export function createRuns(toolkit) { return toolkit.routes.runs; }
    `);
    write(root, 'server/routes/providers.js', `
      import { Router } from './http/index.js';
      export function createProviders(toolkit) {
        const router = Router();
        router.get('/readiness', handler);
        router.use('/', toolkit.routes.providers);
        return router;
      }
    `);
    write(root, 'server/lib/aiToolkit/routes/runs.js', `
      import { Router } from './http/index.js';
      export function createRunsRoutes() {
        const router = Router();
        router.get('/:id', handler);
        router.post('/:id/stop', handler);
        return router;
      }
    `);
    write(root, 'server/lib/aiToolkit/routes/providers.js', `
      import { Router } from './http/index.js';
      export function createProvidersRoutes() {
        const router = Router();
        router.delete('/:id', handler);
        router.post('/:id/test', handler);
        return router;
      }
    `);

    const operations = buildApiRouteCatalog({ repoRoot: root }).routes
      .map(({ method, path }) => `${method} ${path}`);
    expect(operations).toEqual([
      'DELETE /api/providers/:id',
      'POST /api/providers/:id/test',
      'GET /api/providers/readiness',
      'GET /api/runs/:id',
      'POST /api/runs/:id/stop',
    ]);
  });

  it('discovers routes and request schemas registered via mountSeriesSseRoutes', () => {
    const root = makeRoot();
    write(root, 'server/index.js', `
      import pipelineRoutes from './routes/pipeline/index.js';
      app.use('/api/pipeline', pipelineRoutes);
    `);
    write(root, 'server/lib/sampleValidation.js', 'export const runSchema = {}; export const fixSchema = {};');
    write(root, 'server/routes/pipeline/index.js', `
      import { Router } from '../../lib/http/index.js';
      import { runSchema, fixSchema } from '../../lib/sampleValidation.js';
      import { mountSeriesSseRoutes } from './shared.js';
      const router = Router();
      mountSeriesSseRoutes(router, {
        basePath: '/series/:id/completeness',
        startPath: '/series/:id/completeness/stream',
        schema: runSchema,
        mapBody: (body) => ({ mode: body.mode }),
        start: runner.start,
        attach: runner.attach,
        isActive: runner.isActive,
        cancel: runner.cancel,
        notActiveMessage: 'none',
      });
      mountSeriesSseRoutes(router, {
        basePath: '/series/:id/review/fix',
        schema: fixSchema,
        start: runner.startFix,
        attach: runner.attachFix,
        isActive: runner.isFixActive,
        notActiveMessage: 'none',
      });
      export default router;
    `);

    const scan = scanRouteGraph({ repoRoot: root });
    expect(scan.routes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/pipeline/series/:id/completeness/cancel',
      'GET /api/pipeline/series/:id/completeness/progress',
      'GET /api/pipeline/series/:id/completeness/status',
      'POST /api/pipeline/series/:id/completeness/stream',
      'POST /api/pipeline/series/:id/review/fix',
      'GET /api/pipeline/series/:id/review/fix/progress',
      'GET /api/pipeline/series/:id/review/fix/status',
    ]);
    const inputs = Object.fromEntries(scan.routes.map((r) => [`${r.method} ${r.path}`, r.declarations[0].inputs]));
    expect(inputs['POST /api/pipeline/series/:id/completeness/stream']).toEqual([
      { in: 'body', module: 'server/lib/sampleValidation.js', export: 'runSchema', modifiers: [] },
    ]);
    expect(inputs['POST /api/pipeline/series/:id/review/fix']).toEqual([
      { in: 'body', module: 'server/lib/sampleValidation.js', export: 'fixSchema', modifiers: [] },
    ]);
  });
});
