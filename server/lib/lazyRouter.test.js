import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from './http/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_FEATURE_IDS, shouldWarmInstanceFeature } from './instanceFeatureRegistry.js';
import { request } from './testHelper.js';

describe('lazy route mounts', () => {
  let createLazyRouter;
  let warmLazyRouters;

  beforeEach(async () => {
    vi.resetModules();
    ({ createLazyRouter, warmLazyRouters } = await import('./lazyRouter.js'));
  });

  afterEach(() => vi.restoreAllMocks());

  it('shares the first load while preserving upstream gates, mount paths and fallthrough', async () => {
    const app = express();
    const router = express.Router();
    router.get('/hit', (req, res) => res.json({ path: req.baseUrl + req.path }));
    const bothAdmitted = Promise.withResolvers();
    let admitted = 0;
    const load = vi.fn(async () => {
      await bothAdmitted.promise;
      return { default: router };
    });
    app.use('/feature', (req, res, next) => req.get('x-allow') ? next() : res.sendStatus(403));
    app.use('/feature', (_req, _res, next) => {
      if (++admitted === 2) bothAdmitted.resolve();
      next();
    });
    app.use('/feature', createLazyRouter(load));
    app.use('/feature', (_req, res) => res.sendStatus(204));
    expect((await request(app).get('/feature/hit')).status).toBe(403);
    expect(load).not.toHaveBeenCalled();
    const [hit, miss] = await Promise.all(
      ['hit', 'miss'].map(path => request(app).get('/feature/' + path).set('x-allow', '1')),
    );
    expect(hit.body).toEqual({ path: '/feature/hit' });
    expect(miss.status).toBe(204);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('builds a factory router from the loaded module once and reuses it', async () => {
    const load = vi.fn(async () => ({ createRoutes: (label) => (_req, res) => res.json({ label }) }));
    const build = vi.fn((module) => module.createRoutes('built'));
    const app = express();
    app.use('/feature', createLazyRouter(load, { build }));
    expect((await request(app).get('/feature')).body).toEqual({ label: 'built' });
    expect((await request(app).get('/feature')).body).toEqual({ label: 'built' });
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('forwards a failed import to the error middleware and allows another request to load it', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValue({ default: (_req, res) => res.sendStatus(204) });
    const app = express();
    app.use('/feature', createLazyRouter(load));
    app.use((error, _req, res, _next) => res.status(500).json({ message: error.message }));
    expect((await request(app).get('/feature')).body).toEqual({ message: 'load failed' });
    expect((await request(app).get('/feature')).status).toBe(204);
  });

  it('serves both warmed routers from the loaded revision after their files change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-lazy-router-'));
    const features = ['first', 'second'];
    const source = revision => `export default (_req, res) => res.json({ revision: '${revision}' });`;
    try {
      const app = express();
      for (const feature of features) {
        const file = join(dir, feature + '.mjs');
        await writeFile(file, source('boot'));
        const url = pathToFileURL(file).href;
        app.use('/' + feature, createLazyRouter(() => import(/* @vite-ignore */ url)));
      }
      await warmLazyRouters();
      for (const feature of features) {
        await writeFile(join(dir, feature + '.mjs'), source('updated'));
      }
      for (const feature of features) {
        expect((await request(app).get('/' + feature)).body).toEqual({ revision: 'boot' });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('shares the in-flight warmup with a request and yields before starting the next router', async () => {
    const app = express();
    const loadStarted = Promise.withResolvers();
    const releaseLoad = Promise.withResolvers();
    const requestAdmitted = Promise.withResolvers();
    const loaded = { default: (_req, res) => res.sendStatus(204) };
    let yielded = false;
    let yieldedBeforeSecondLoad;
    const first = vi.fn(async () => {
      loadStarted.resolve();
      await releaseLoad.promise;
      setImmediate(() => { yielded = true; });
      return loaded;
    });
    const second = vi.fn(async () => {
      yieldedBeforeSecondLoad = yielded;
      return loaded;
    });
    app.use('/first', (_req, _res, next) => {
      next();
      requestAdmitted.resolve();
    }, createLazyRouter(first));
    app.use('/second', createLazyRouter(second));

    const warming = warmLazyRouters();
    await loadStarted.promise;
    const response = request(app).get('/first').then(result => result);
    await requestAdmitted.promise;
    releaseLoad.resolve();
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();

    expect((await response).status).toBe(204);
    await warming;
    expect(yieldedBeforeSecondLoad).toBe(true);
    expect((await request(app).get('/second')).status).toBe(204);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it('logs one warmup failure and continues loading later routers', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = vi.fn().mockRejectedValue(new Error('module could not link\nmissing export'));
    const healthy = vi.fn().mockResolvedValue({ default: (_req, res) => res.sendStatus(204) });
    const app = express();
    app.use('/failed', createLazyRouter(failed));
    app.use('/healthy', createLazyRouter(healthy));

    await warmLazyRouters();

    expect(log).toHaveBeenCalledExactlyOnceWith('❌ module: Lazy router warmup failed: module could not link missing export');
    expect(failed).toHaveBeenCalledOnce();
    expect((await request(app).get('/healthy')).status).toBe(204);
    expect(healthy).toHaveBeenCalledOnce();
  });

  it('skips eager warmup for disabled feature routers while still loading them on demand', async () => {
    const enabled = vi.fn().mockResolvedValue({ default: (_req, res) => res.json({ feature: 'enabled' }) });
    const disabled = vi.fn().mockResolvedValue({ default: (_req, res) => res.json({ feature: 'disabled' }) });
    const sharedDisabled = vi.fn().mockResolvedValue({ default: (_req, res) => res.json({ feature: 'shared-disabled' }) });
    const sharedPartial = vi.fn().mockResolvedValue({ default: (_req, res) => res.json({ feature: 'shared-partial' }) });
    const always = vi.fn().mockResolvedValue({ default: (_req, res) => res.json({ feature: 'always' }) });
    const app = express();
    app.use('/enabled', createLazyRouter(enabled, { featureId: 'jira' }));
    app.use('/disabled', createLazyRouter(disabled, { featureId: 'docker-containment' }));
    app.use('/shared-disabled', createLazyRouter(sharedDisabled, { featureIds: ['docker-containment', 'rigging'] }));
    app.use('/shared-partial', createLazyRouter(sharedPartial, { featureIds: ['docker-containment', 'jira'] }));
    app.use('/always', createLazyRouter(always));

    const isFeatureEnabled = vi.fn(async (featureId) => featureId === 'jira');
    await warmLazyRouters({ isFeatureEnabled });

    expect(enabled).toHaveBeenCalledOnce();
    expect(sharedPartial).toHaveBeenCalledOnce();
    expect(always).toHaveBeenCalledOnce();
    expect(disabled).not.toHaveBeenCalled();
    expect(sharedDisabled).not.toHaveBeenCalled();

    // Still loads on demand if requested directly or enabled later without restart.
    expect((await request(app).get('/disabled')).body).toEqual({ feature: 'disabled' });
    expect(disabled).toHaveBeenCalledOnce();
    expect((await request(app).get('/disabled')).body).toEqual({ feature: 'disabled' });
    expect(disabled).toHaveBeenCalledOnce();
    expect((await request(app).get('/shared-disabled')).body).toEqual({ feature: 'shared-disabled' });
    expect(sharedDisabled).toHaveBeenCalledOnce();
  });

  it('tags server/index.js lazy routers with canonical feature IDs, covers Health mounts, and avoids boot detectors', async () => {
    const serverIndexPath = join(import.meta.dirname, '..', 'index.js');
    const source = await readFile(serverIndexPath, 'utf8');
    const routerEntries = [...source.matchAll(
      /createLazyRouter\(\(\) => import\('([^']+)'\)(?:,\s*\{([^}]+)\})?\)/g,
    )].map(([, routePath, rawOptions]) => {
      const featureIds = rawOptions
        ? [...rawOptions.matchAll(/'([^']+)'/g)].map(match => match[1])
        : [];
      return { routePath, featureIds };
    });

    const tagged = routerEntries.filter(entry => entry.featureIds.length > 0);
    expect(tagged.length).toBeGreaterThanOrEqual(17);
    const canonical = new Set(INSTANCE_FEATURE_IDS);
    const unknown = tagged.flatMap(entry => entry.featureIds.filter(id => !canonical.has(id)));
    expect(unknown).toEqual([]);

    const byPath = new Map(routerEntries.map(entry => [entry.routePath, entry.featureIds]));
    for (const healthRoute of [
      './routes/meatspace.js',
      './routes/mortalloom.js',
      './routes/appleHealth.js',
      './routes/appleHealthDays.js',
      './routes/genome.js',
    ]) {
      expect(byPath.get(healthRoute), healthRoute).toContain('health');
    }

    // Post-listen warmup must gate from stored settings + registry defaults via
    // shouldWarmInstanceFeature, never by calling instanceFeatures.js detectors.
    const warmupBlock = source.slice(source.indexOf('scheduleModuleWarmup('), source.indexOf('runBootSequence('));
    expect(warmupBlock).toContain('shouldWarmInstanceFeature');
    expect(warmupBlock).not.toContain('instanceFeatures.js');
  });

  it('warms untouched detector-backed routers (iterm/rigging) via shouldWarmInstanceFeature and skips them when disabled', async () => {
    const iterm = vi.fn().mockResolvedValue({ default: (_req, res) => res.sendStatus(204) });
    const rigging = vi.fn().mockResolvedValue({ default: (_req, res) => res.sendStatus(204) });
    const containment = vi.fn().mockResolvedValue({ default: (_req, res) => res.sendStatus(204) });
    createLazyRouter(iterm, { featureId: 'iterm' });
    createLazyRouter(rigging, { featureId: 'rigging' });
    createLazyRouter(containment, { featureId: 'docker-containment' });

    await warmLazyRouters({
      isFeatureEnabled: (featureId) => shouldWarmInstanceFeature(featureId, {
        instanceFeatures: { rigging: { enabled: false } },
      }),
    });

    expect(iterm).toHaveBeenCalledOnce();
    expect(rigging).not.toHaveBeenCalled();
    expect(containment).not.toHaveBeenCalled();
  });
});
