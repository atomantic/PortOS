/**
 * Load Express routers on demand and warm them after the server starts listening.
 * The router is the module's default export, or `build(module)` for a router factory.
 */
import { warmModuleLoads } from './moduleWarmup.js';

const routerLoads = [];

export function createLazyRouter(load, { featureId, featureIds, build } = {}) {
  let pending;
  const getRouter = () => {
    pending ??= load().then(module => (build ? build(module) : module.default)).catch(error => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
  const meta = featureIds?.length ? { featureIds } : featureId ? { featureId } : null;
  routerLoads.push(meta ? ['Lazy router', getRouter, meta] : ['Lazy router', getRouter]);
  return async (req, res, next) => {
    const router = await getRouter();
    return router(req, res, next);
  };
}

export const warmLazyRouters = (options) => warmModuleLoads(routerLoads, options);
