import { Children, Fragment, cloneElement, isValidElement } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

// Route ranking over App.jsx's REAL route tree (#20676). App renders with
// <Routes> stubbed so the route elements are captured instead of rendered;
// each route then gets a probe element naming it, and a URL is matched against
// the whole tree. Expectations were taken from react-router 8.5.3, the package
// the owned router replaced, so a ranking difference routes to the wrong page
// here before it does in the app.

const captured = vi.hoisted(() => ({ routes: null }));
vi.mock('./lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, Routes: ({ children }) => { captured.routes = children; return null; } };
});
vi.mock('./services/apiAppShell.js', () => ({ getSettings: vi.fn(), updateSettings: vi.fn(), getSelfInstance: vi.fn() }));
vi.mock('./services/shellBootstrap.js', () => ({ readShellBootstrap: () => new Promise(() => {}) }));
vi.mock('./hooks/useDocumentTitle.js', () => ({ default: () => {} }));
vi.mock('./components/featureUsage/useFeatureUsageBeacon', () => ({ default: () => {} }));

import App from './App.jsx';
import AiRoutes from './routes/AiRoutes';
import AppsRoutes from './routes/AppsRoutes';
import CatalogRoutes from './routes/CatalogRoutes';
import CodeAnimationRoutes from './routes/CodeAnimationRoutes';
import DevToolsRoutes from './routes/DevToolsRoutes';
import FableLoomRoutes from './routes/FableLoomRoutes';
import ModelsRoutes from './routes/ModelsRoutes';
import MusicVideoRoutes from './routes/MusicVideoRoutes';
import MediaRoutes from './routes/MediaRoutes';
import PipelineRoutes from './routes/PipelineRoutes';
import RoundsRoutes from './routes/RoundsRoutes';
import SongbookRoutes from './routes/SongbookRoutes';
import ThreeDRoutes from './routes/ThreeDRoutes';
import UniversesRoutes from './routes/UniversesRoutes';
import WorldBuilderRoutes from './routes/WorldBuilderRoutes';

// Each domain module mounted from App.jsx as `<Route path="<prefix>/*" />`. The
// ranking below is asserted over the whole flattened table, so every module's
// routes are spliced back in under their prefix.
const DOMAIN_MODULES = {
  ai: AiRoutes,
  apps: AppsRoutes,
  catalog: CatalogRoutes,
  'code-animation': CodeAnimationRoutes,
  devtools: DevToolsRoutes,
  fableloom: FableLoomRoutes,
  models: ModelsRoutes,
  'music-video': MusicVideoRoutes,
  pipeline: PipelineRoutes,
  universes: UniversesRoutes,
  media: MediaRoutes,
  '3d': ThreeDRoutes,
  rounds: RoundsRoutes,
  songbook: SongbookRoutes,
  'world-builder': WorldBuilderRoutes,
};
const mountedPrefixes = [];

let router;
let routeTree;
const patterns = [];

const joinPattern = (parent, path) => (path.startsWith('/') ? path : `${parent.replace(/\/$/, '')}/${path}`);

function RouteProbe({ label, Outlet }) {
  return <><span data-route={label} /><Outlet /></>;
}

// The same tree with every element replaced by a probe naming its route:
// a path pattern, `<parent>#index`, or `<parent>#layout` for a pathless route.
function probeTree(children, parent = '') {
  return Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    if (child.type === Fragment) return <>{probeTree(child.props.children, parent)}</>;
    const { path, index } = child.props;
    const full = path == null ? parent : joinPattern(parent, path);
    const label = index ? `${parent || '/'}#index` : path == null ? `${parent || '/'}#layout` : full;
    // A route with children is reached through them; only leaves are probed.
    if ((path != null || index) && !child.props.children) patterns.push({ label, pattern: index ? parent || '/' : full });
    return cloneElement(
      child,
      { element: <RouteProbe label={label} Outlet={router.Outlet} /> },
      child.props.children ? probeTree(child.props.children, full) : undefined,
    );
  });
}

// A module's routes with `prefix` restored. Its `*` fallback is dropped: App's
// own catch-all is what the flat table had. A shell left with no routes goes too.
function prefixRoutes(children, prefix) {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return [child];
    const { path, index, children: nested } = child.props;
    if (path === '*') return [];
    if (path == null && !index) {
      const inner = prefixRoutes(nested, prefix);
      return inner.length ? [cloneElement(child, undefined, inner)] : [];
    }
    // `path="/"` is a module's own layout route over its index and children.
    return [cloneElement(child, { path: index || path === '/' ? prefix : `${prefix}/${path}`, index: undefined })];
  });
}

function expandDomainModules(children) {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return [child];
    if (child.type === Fragment) return [<Fragment key={child.key}>{expandDomainModules(child.props.children)}</Fragment>];
    const prefix = child.props.path?.endsWith('/*') ? child.props.path.slice(0, -2) : null;
    if (prefix && DOMAIN_MODULES[prefix]) {
      mountedPrefixes.push(prefix);
      return prefixRoutes(DOMAIN_MODULES[prefix]().props.children, prefix);
    }
    return [child.props.children ? cloneElement(child, undefined, expandDomainModules(child.props.children)) : child];
  });
}

// A URL for a pattern whose params cannot collide with a static segment.
const sampleUrls = (pattern) => {
  const segments = pattern.split('/');
  const optional = segments.filter((s) => s.endsWith('?')).length;
  const urls = [];
  for (let present = optional; present >= 0; present -= 1) {
    let kept = 0;
    urls.push(segments.flatMap((segment) => {
      if (segment === '*') return ['rest', 'of', 'path'];
      const optionalSegment = segment.endsWith('?');
      if (optionalSegment && (kept += 1) > present) return [];
      const name = segment.replace(/\?$/, '');
      return [name.startsWith(':') ? `sample-${name.slice(1)}` : name];
    }).join('/') || '/');
  }
  return urls;
};

async function leafFor(memoryRouter, url) {
  await act(async () => { await memoryRouter.navigate(url); });
  const probes = [...document.querySelectorAll('[data-route]')].map((node) => node.dataset.route);
  return probes.at(-1);
}

const renderRouteTable = () => {
  const memoryRouter = router.createMemoryRouter(router.createRoutesFromElements(routeTree));
  render(<router.RouterProvider router={memoryRouter} />);
  return memoryRouter;
};

describe('App.jsx route ranking', () => {
  beforeAll(async () => {
    router = await vi.importActual('./lib/router/index.js');
    const { unmount } = render(<router.MemoryRouter><App /></router.MemoryRouter>);
    unmount();
    routeTree = probeTree(expandDomainModules(captured.routes));
  });

  it('splices in every domain module App.jsx mounts', () => {
    expect([...mountedPrefixes].sort()).toEqual(Object.keys(DOMAIN_MODULES).sort());
  });

  it('captures the whole route table', () => {
    expect(patterns.length).toBeGreaterThan(240);
  });

  it('routes a URL built from every route pattern to that route', async () => {
    const memoryRouter = renderRouteTable();
    const misrouted = [];
    for (const { label, pattern } of patterns) {
      for (const url of sampleUrls(pattern)) {
        const leaf = await leafFor(memoryRouter, url);
        if (leaf !== label) misrouted.push(`${url} → ${leaf} (expected ${label})`);
      }
    }
    expect(misrouted).toEqual([]);
  });

  it.each([
    ['/', '/#index'],
    ['/ai/presets/new', '/ai/presets/new'],
    ['/ai/presets/new-preset', '/ai/presets/:presetId'],
    ['/ai/presets/moa/m1', '/ai/presets/moa/:moaId'],
    ['/shell/iterm', '/shell/iterm'],
    ['/shell/iterm/s1', '/shell/iterm/:itermSessionId'],
    ['/shell/s1', '/shell/:sessionId'],
    ['/music/daw/code/synth/track-1/take-1', '/music/daw/code/:language/:trackId/:renderId'],
    ['/music/code/synth/track-1/take-1', '/music/code/:language/:trackId/:renderId'],
    ['/catalog/casting', '/catalog/casting'],
    ['/catalog/character/c1', '/catalog/:type/:id'],
    ['/casting/c1', '/casting/:id/:tab?'],
    ['/casting/c1/looks', '/casting/:id/:tab?'],
    ['/models/llms-runtimes', '/models/llms-runtimes/:recordId?'],
    ['/models/llms-runtimes/r1', '/models/llms-runtimes/:recordId?'],
    ['/models/performance/results/k1', '/models/performance/results/:assessmentKey'],
    ['/models/performance/by-task', '/models/performance/:view'],
    ['/models/llms/jev/tasks', '/models/llms/jev/:taskView'],
    ['/models/llms/r1', '/models/:tab/:recordId'],
    ['/code-animation/production', '/code-animation/production'],
    ['/code-animation/production/p1', '/code-animation/production/:projectId'],
    ['/code-animation/production/films/f1', '/code-animation/production/films/:filmId/:tab?/:shotId?'],
    ['/code-animation/production/films/f1/shots/s1', '/code-animation/production/films/:filmId/:tab?/:shotId?'],
    ['/code-animation/gallery', '/code-animation/gallery'],
    ['/code-animation/j1', '/code-animation/:jobId'],
    ['/media', '/media#index'],
    ['/media/collections/c1/sync', '/media/collections/:id/sync'],
    ['/3d', '/3d#index'],
    ['/3d/threejs/m1', '/3d/threejs/:id'],
    ['/3d/blender/m1', '/3d/blender/:id/:tab?'],
    ['/3d/m1', '/3d/:id'],
    ['/feature-agents/create', '/feature-agents/create'],
    ['/feature-agents/a1', '/feature-agents/:id'],
    ['/universes/new', '/universes/new'],
    ['/universes/u1/canon', '/universes/:universeId/canon'],
    ['/brain/links/l1/scan-report', '/brain/links/:id/scan-report'],
    ['/brain/memory/note/n1', '/brain/:tab/:recordType/:recordId'],
    ['/pipeline/series/s1/manuscript/i1/notes', '/pipeline/series/:seriesId/manuscript/*'],
    ['/pipeline/issues/i1', '/pipeline/issues/:issueId'],
    ['/pipeline/issues/i1/idea', '/pipeline/issues/:issueId/:stage'],
    ['/music-video/p1/board/panel/x', '/music-video/:projectId/:stage/panel/:panelId'],
    ['/music-video/p1/scene/s1', '/music-video/:projectId/scene/:sceneId'],
    ['/fableloom/l1/e1/outline', '/fableloom/:loomId/:episodeId/outline'],
    ['/fableloom/l1/e1/n1', '/fableloom/:loomId/:episodeId/:nodeId'],
    // Case-insensitive, trailing-slash tolerant, and unknown paths reach NotFound.
    ['/APPS/', '/apps'],
    ['/apps/My%20App/git', '/apps/:appId/:tab'],
    ['/no/such/page', '/*'],
  ])('%s → %s', async (url, label) => {
    expect(await leafFor(renderRouteTable(), url)).toBe(label);
  });
});
