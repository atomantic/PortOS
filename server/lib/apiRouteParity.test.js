/**
 * Client ↔ server API route parity.
 *
 * `client/src/services/api*.js` is where the browser mostly learns which URL a feature
 * lives at, and each wrapper's co-located test asserts the wrapper produced the
 * string the wrapper produces. Nothing compared those strings to the routes
 * `server/index.js` actually mounts, so renaming an `app.use('/api/<x>', …)`
 * prefix — or moving a handler between routers — left the whole client suite
 * green while the feature 404'd in the browser (#5716).
 *
 * The reverse direction is checked too (#16393): a mounted route that no client
 * wrapper reaches must sit in `apiRouteCallerAllowlist.js` under the caller class
 * that justifies it, so an uncalled route is a decision rather than an accident.
 *
 * This closes that boundary by diffing static scans of the real tree:
 * `apiRouteGraph.js` for the mounted server routes (the inventory the API
 * Explorer serves), `clientApiPaths.js` for the paths the client wrappers
 * request, and `serverPeerApiPaths.js` for the paths this server requests from
 * other PortOS installs (#21509). All are derived fresh from source here, so no
 * side can be a stale copy of the tree it describes.
 */

import { describe, it, expect } from 'vitest';
import { parse } from '@babel/parser';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApiRouteCatalog } from './apiRouteGraph.js';
import { findUncalledServerRoutes, findUnmountedClientPaths, findWrapperCallsPassingMethod, scanClientApiPaths } from '../test/helpers/clientApiPaths.js';
import { scanServerPeerApiPaths } from '../test/helpers/serverPeerApiPaths.js';
import { OPERATOR_SCRIPT_CALLER_FILES, ROUTE_CALLER_CLASSES, UNCALLED_ROUTE_ALLOWLIST } from './apiRouteCallerAllowlist.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Call sites whose path this scanner cannot fold to a literal, each with the
 * reason. An entry is a review signal, not a silent skip: the scan's unresolved
 * set must equal this list EXACTLY, so a wrapper shape the scanner stops
 * understanding fails the suite instead of quietly shrinking the guard.
 *
 * Keyed by file plus the expression text — never by line number, so an edit
 * above a call site does not churn this list (root AGENTS.md, "Generated
 * manifests are addressed by content, never by position").
 */
const CALLER_SUPPLIED_PATH_SITES = [
  // `fetchByIds(path, ids)` is the shared id-batching wrapper; its path comes
  // from callers across client/src, outside the scanned services directory.
  { file: 'client/src/services/apiBatch.js', expression: '`${path}?${params}`' },
];

/**
 * Services-pass call sites whose LAST segment is chosen at run time from a closed set of server literals
 * (`controlFaceTime(action)` posts to `/facetime/call`, `/hangup` or `/probe`), so the forward check sees a
 * `:p` where the server mounts literals and cannot prove them. The unmounted set must equal this list EXACTLY:
 * a new site that fails the forward check is a real mismatch, and a listed one that starts matching must leave.
 * The server routes behind them sit in the `client-dynamic` class when the reverse scan cannot reach them.
 */
const DYNAMIC_SEGMENT_SITES = [
  { file: 'client/src/services/apiVoice.js', expression: '`/voice/facetime/${action}`', path: '/api/voice/facetime/:p' },
  // `fineTunePath(profileId, jobId)` also folds its no-job branch, which a cancel or promote never takes.
  // Only that synthetic path is exempt: the real `/fine-tune/:p/cancel` path still has to be mounted.
  { file: 'client/src/services/apiVoice.js', expression: '`${fineTunePath(profileId, jobId)}/cancel`', path: '/api/voice/profiles/:p/fine-tune/cancel' },
  { file: 'client/src/services/apiVoice.js', expression: '`${fineTunePath(profileId, jobId)}/promote`', path: '/api/voice/profiles/:p/fine-tune/promote' },
];
// What `controlFaceTime(action)` can reach: the forward check cannot see these, so pin that they stay mounted.
const FACETIME_ACTIONS = ['call', 'hangup', 'probe'];

/**
 * Mounted methods that the scanner has reported since it started counting a literal `method:` before a spread
 * (#23002) and that nothing calls: no client wrapper, script, agent prompt, documented external API or peer. Each
 * sat unseen beside a live wrapper on the same path. They are handlers to remove, not callers to justify, and
 * removing one is a breaking change under docs/FEATURE_REMOVAL.md, so this list is a backlog and not an allowlist.
 * The removal step is handed to #23075 and #23076, which each delete their own contiguous block below.
 * The uncalled, un-allowlisted set must equal it EXACTLY: a new dead route fails the suite, and a route that gains a
 * caller or is removed must leave the list.
 */
const UNCALLED_ROUTE_BACKLOG = [
  // GET entries: tracked in #23075 (allowlist the ones agents or peers use, remove the rest).
  'GET /api/agents/:pid',
  'GET /api/albums/:id',
  'GET /api/artists/:id',
  'GET /api/authors/:id',
  'GET /api/brain/ideas/idealoom/lists/:id',
  'GET /api/brain/youtube/ingests/:videoId',
  'GET /api/calendar/accounts/:id/subcalendars',
  'GET /api/catalog/ingredients/:id/relations',
  'GET /api/catalog/scraps',
  'GET /api/cos/schedule/task/:taskType',
  'GET /api/cos/templates',
  'GET /api/fableloom/sessions/:sessionId',
  'GET /api/git/:appId',
  'GET /api/music-video/:id/dev-artifacts',
  'GET /api/music-video/:id/dev-artifacts/:artifactId',
  'GET /api/pipeline/series/:id/seasons',
  'GET /api/privacy/orgs/:id',
  'GET /api/privacy/subjects/:id',
  'GET /api/privacy/vault/:id',
  'GET /api/prompts/variables/:key',
  'GET /api/providers/services/:slug',
  'GET /api/stacker-news/accounts/:id',
  'GET /api/tools/:id',
  'GET /api/tribe/people/:id',
  'GET /api/writers-room/works/:id/versions/:draftId',
  'GET /api/x/accounts/:id',
  // Mutating entries: tracked in #23076 (wire the missing controls, remove the redundant handlers).
  'PUT /api/cos/templates/:id',
  'PUT /api/digital-twin/identity/chronotype',
  'PUT /api/imessage/blocklist',
  'PATCH /api/loras/:filename',
  'PUT /api/meatspace/activities/:index',
  'POST /api/meatspace/blood',
  'POST /api/meatspace/body',
  'POST /api/meatspace/epigenetic',
  'POST /api/meatspace/workouts',
  'DELETE /api/review/items/:id',
  'DELETE /api/story-builder/:id',
  'DELETE /api/tools/:id',
  'DELETE /api/usage',
];

const allowlistEntries = Object.values(UNCALLED_ROUTE_ALLOWLIST).flat();
const routeKey = ({ method, path }) => `${method} ${path}`;
const expandRoutes = (routes) => routes.flatMap(({ path, methods }) =>
  methods.map((method) => ({ path, method })));
const covers = (entry, route) => entry === route.path || entry === routeKey(route);
const unlistedUncalled = (routes) => routes.filter((route) => !allowlistEntries.some((entry) => covers(entry, route))).map(routeKey);

// These are the transports actually used by the listed scripts. Parse their call
// expressions so comments, prose, and standalone path constants cannot pass.
const propertyValue = (object, key) => object?.properties?.find((property) =>
  !property.computed && (property.key?.name ?? property.key?.value) === key)?.value;

function scriptRequestKey({ callee, arguments: [input, options] }) {
  const stream = callee.object?.name === 'client' && callee.property?.name === 'stream';
  const request = ['read', 'fetch'].includes(callee.name)
    || (callee.operator === '??' && callee.right.name === 'requestApi');
  if (!stream && !request) return null;

  const url = stream ? propertyValue(input, 'path') : input;
  const method = stream ? propertyValue(input, 'method')?.value
    : options ? propertyValue(options, 'method')?.value : 'GET';
  const urlText = url?.type === 'TemplateLiteral'
    ? url.quasis.map((part) => part.value.cooked).join(':p').replace(/^:p(?=\/api\/)/, '')
    : url?.value;
  if (typeof urlText !== 'string' || !urlText.startsWith('/api/') || typeof method !== 'string') return null;
  return `${method.toUpperCase()} ${urlText.split(/[?#]/, 1)[0]}`;
}

function scriptRequestKeys(source) {
  const keys = new Set();
  function visit(node) {
    if (!node?.type) return;
    if (node.type === 'CallExpression') {
      const key = scriptRequestKey(node);
      if (key) keys.add(key);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(visit);
      else visit(child);
    }
  }
  visit(parse(source, { sourceType: 'module' }).program);
  return keys;
}

const describeSite = (site) => `${site.file}: ${site.expression}`;
const describeSitePath = (site) => `${describeSite(site)} → ${site.path}`;

const catalog = getApiRouteCatalog();
const serverPaths = catalog.routes.map((route) => route.path);
const { paths: clientPaths, unresolved, referenced } = scanClientApiPaths({ repoRoot: REPO_ROOT });
const peerCallSites = scanServerPeerApiPaths({ repoRoot: REPO_ROOT });
// A route is called when a client call site OR a peer call site (provenance `peer-call-site`) reaches it.
// Each side is kept separately so the allowlist check can say which kind of caller made an entry stale.
const uncalledBy = (callSites) => new Set(expandRoutes(findUncalledServerRoutes(catalog.routes, callSites)).map(routeKey));
const clientUncalled = uncalledBy(referenced);
const peerUncalled = uncalledBy(peerCallSites);
const uncalledRoutes = expandRoutes(findUncalledServerRoutes(catalog.routes, [...referenced, ...peerCallSites]));

describe('client ↔ server API route parity', () => {
  it('resolves every client API path to a mounted server route', () => {
    // Guards against a vacuously green run: a scan that stopped finding call
    // sites would report zero mismatches below.
    expect(clientPaths.length).toBeGreaterThan(1000);
    expect(clientPaths.map((entry) => entry.path)).toContain('/api/settings/features/:p');

    const unmounted = findUnmountedClientPaths(clientPaths, serverPaths);
    expect([...new Set(unmounted.map(describeSitePath))].sort())
      .toEqual(DYNAMIC_SEGMENT_SITES.map(describeSitePath).sort());
    expect(FACETIME_ACTIONS.filter((action) => !serverPaths.includes(`/api/voice/facetime/${action}`)),
      'facetime actions the client can post that the server no longer mounts').toEqual([]);
  });

  it('declares every call site whose path it cannot resolve', () => {
    expect(unresolved.map(describeSite).sort())
      .toEqual(CALLER_SUPPLIED_PATH_SITES.map(describeSite).sort());
  });

  it('reports the client wrappers stranded by a renamed server mount prefix', () => {
    const renamed = serverPaths.map((route) =>
      route.replace(/^\/api\/games(?=\/|$)/, '/api/games-renamed'));
    expect(renamed).not.toEqual(serverPaths);

    const declared = new Set(DYNAMIC_SEGMENT_SITES.map(describeSitePath));
    const stranded = findUnmountedClientPaths(clientPaths, renamed).filter((site) => !declared.has(describeSitePath(site)));
    expect(stranded.length).toBeGreaterThan(0);
    // The failure has to name BOTH sides for a human to act on it: the client
    // module still pointing at the old prefix, and the path it now 404s on.
    expect([...new Set(stranded.map((site) => site.file))]).toContain('client/src/services/apiGames.js');
    expect(stranded.every((site) => site.path.startsWith('/api/games'))).toBe(true);
  });

  // ── reverse direction: mounted routes with no client caller ────────────────

  it('has a client caller or a justified allowlist entry for every mounted method', () => {
    expect(
      unlistedUncalled(uncalledRoutes).filter((key) => !UNCALLED_ROUTE_BACKLOG.includes(key)),
      'mounted methods with no production caller: delete the handler and any unused wrapper, or cite its caller in apiRouteCallerAllowlist.js',
    ).toEqual([]);
  });

  it('keeps the dead-route backlog exact: every entry is still mounted, uncalled and not allowlisted', () => {
    expect(new Set(UNCALLED_ROUTE_BACKLOG).size, 'duplicate entries').toBe(UNCALLED_ROUTE_BACKLOG.length);
    expect(UNCALLED_ROUTE_BACKLOG.filter((key) => !unlistedUncalled(uncalledRoutes).includes(key)),
      'backlog entries that gained a caller, an allowlist entry or were unmounted: delete them').toEqual([]);
  });

  it('keeps the allowlist honest: every entry covers only mounted, uncalled methods', () => {
    const allowlisted = (route) => allowlistEntries.some((entry) => covers(entry, route));
    expect(new Set(allowlistEntries).size, 'duplicate entries').toBe(allowlistEntries.length);
    expect(Object.keys(UNCALLED_ROUTE_ALLOWLIST).filter((callerClass) => !ROUTE_CALLER_CLASSES[callerClass])).toEqual([]);
    expect(allowlistEntries.filter((entry) => !catalog.routes.some((route) => covers(entry, route))),
      'entries for methods or paths that are no longer mounted').toEqual([]);
    expect(catalog.routes.filter((route) => allowlistEntries.filter((entry) => covers(entry, route)).length > 1).map(routeKey),
      'methods covered by multiple entries').toEqual([]);
    expect(catalog.routes.filter((route) => allowlisted(route) && !clientUncalled.has(routeKey(route))).map(routeKey),
      'allowlisted methods a client now calls').toEqual([]);
    expect(catalog.routes.filter((route) => allowlisted(route) && !peerUncalled.has(routeKey(route))).map(routeKey),
      'allowlisted methods a peer call site now covers (provenance peer-call-site): delete the entry').toEqual([]);
  });

  it('derives peer callers from the server\'s peer request call sites', () => {
    // Guards against a vacuously green run: a peer scan that stopped finding call sites would leave
    // every federation route uncalled, which this suite would then demand be re-allowlisted by hand.
    expect(peerCallSites.length).toBeGreaterThan(40);
    expect(peerCallSites).toContainEqual(expect.objectContaining({ method: 'GET', path: '/api/catalog/sync', file: 'server/services/dataSync/deltaSync.js' }));
    expect(peerUncalled.has('GET /api/catalog/sync')).toBe(false);
  });

  it('reports a peer route as uncalled once its last call site is deleted (peer-extractor bypass probe)', () => {
    const file = 'server/services/dataSync/deltaSync.js';
    const transportFile = 'server/services/dataSync/peerSyncHttp.js';
    const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const transportSource = readFileSync(path.join(REPO_ROOT, transportFile), 'utf8');
    // The issue's acceptance criterion pins the real call site, so this edits the live module rather than a fixture
    // (the scanner's fixture coverage lives in serverPeerApiPaths.test.js). If the request moves or gains a caller
    // elsewhere, update the pattern or the file: the failure says which assertion no longer holds.
    const callSite = /fetchPeer\(peer, `\/api\/catalog\/sync\?[^`]*`\)/g;
    expect(source.match(callSite)?.length, 'catalog sync call sites in deltaSync.js').toBeGreaterThan(0);
    expect(peerCallSites.filter((site) => site.path === '/api/catalog/sync').map((site) => site.file)).toEqual([file]);
    const rescanned = scanServerPeerApiPaths({
      sources: { [file]: source.replace(callSite, 'null'), [transportFile]: transportSource },
    }).filter((site) => site.file === file);
    const callSites = [...peerCallSites.filter((site) => site.file !== file), ...rescanned];
    // The rest of the module's call sites still resolve, so only the deleted caller's route goes uncalled.
    expect(rescanned.length).toBeGreaterThanOrEqual(4);
    const uncalled = unlistedUncalled(expandRoutes(findUncalledServerRoutes(catalog.routes, [...referenced, ...callSites])))
      .filter((key) => !UNCALLED_ROUTE_BACKLOG.includes(key));
    expect(uncalled).toEqual(['GET /api/catalog/sync']);
  });

  it('requires a first-party script request with the matching HTTP method for each operator-script route', () => {
    const requests = new Set(OPERATOR_SCRIPT_CALLER_FILES.flatMap((file) =>
      [...scriptRequestKeys(readFileSync(path.join(REPO_ROOT, file), 'utf8'))]));
    const uncovered = catalog.routes
      .filter((route) => UNCALLED_ROUTE_ALLOWLIST['operator-script'].some((entry) => covers(entry, route)))
      .map(routeKey)
      .filter((key) => !requests.has(key.replace(/\/:[\w]+/g, '/:p')));
    expect(uncovered, 'cite and register a calling script or remove the unused route').toEqual([]);
  });

  it('does not treat prose, comments, URL values or the wrong HTTP method as script callers', () => {
    const keys = scriptRequestKeys([
      "// fetch('/api/probe/ignored');",
      'const docs = "fetch(\'/api/probe/quoted\')";',
      "const unused = '/api/probe/unused';",
      "fetch('/api/probe/unknown-method', { method });",
      'fetch(`${base}/api/probe/${encodeURIComponent(id)}`, { method: "POST" });',
    ].join('\n'));
    expect([...keys]).toEqual(['POST /api/probe/:p']);
    expect(keys.has('GET /api/probe/:p')).toBe(false);
  });

  // ── bypass probes ─────────────────────────────────────────────────────────
  // Each proves the matcher still reports a real mismatch. Stub either scanner
  // to return nothing and its probe goes red, so neither extractor can degrade
  // into a permanently-passing parity assertion.

  it('reports an unmounted client path (client-extractor bypass probe)', () => {
    const scanned = scanClientApiPaths({
      sources: {
        'apiProbe.js': [
          "import { request } from './apiCore.js';",
          "const thing = (id, rest = '') => `/definitely-not-mounted/${encodeURIComponent(id)}${rest}`;",
          'export const getProbe = (id) => request(thing(id));',
          "export const listProbe = () => request('/sync/checksum-probe');",
          'export const streamProbe = () => fetch(`${API_BASE}/sync/stream-probe`);',
        ].join('\n'),
      },
    });

    expect(scanned.paths.map((entry) => entry.path))
      .toEqual(['/api/definitely-not-mounted/:p', '/api/sync/checksum-probe', '/api/sync/stream-probe']);
    const mounted = ['/api/sync/checksum-probe', '/api/sync/stream-probe'];
    expect(findUnmountedClientPaths(scanned.paths, mounted).map((site) => site.path))
      .toEqual(['/api/definitely-not-mounted/:p']);
  });

  it('checks every route supplied by an imported API factory callback', () => {
    const factory = 'export function createFilmApi(pathOf) { return { render: id => request(`${pathOf(id)}/render`, { method: "POST" }) }; }';
    const { paths, referenced, unresolved } = scanClientApiPaths({
      sources: {
        'apiFilm.js': factory,
        'apiTrackFilm.js': "import { createFilmApi } from './apiFilm.js'; export const tracks = createFilmApi(id => `/tracks/${id}/film`);",
        'apiShowFilm.js': "import { createFilmApi } from './apiFilm.js'; export const shows = createFilmApi((id) => `/shows/${id}/film`);",
        'pages/Probe.jsx': [
          "import { tracks } from '../services/apiTrackFilm.js';",
          "import { shows } from '../services/apiShowFilm.js';",
          'tracks.render(id); shows.render(id);',
        ].join('\n'),
      },
    });
    expect(unresolved).toEqual([]);
    expect(referenced).toEqual([
      { path: '/api/tracks/:p/film/render', method: 'POST' },
      { path: '/api/shows/:p/film/render', method: 'POST' },
    ]);
    expect(findUnmountedClientPaths(paths, ['/api/tracks/:id/film/render']).map(site => site.path))
      .toEqual(['/api/shows/:p/film/render']);
  });

  it('builds a populated server route table covering a known route (server-extractor bypass probe)', () => {
    expect(catalog.routes.length).toBeGreaterThan(1000);
    expect(catalog.mounts).toContain('/api/sync');
    expect(serverPaths).toContain('/api/sync/:category/checksum');
    // An empty table must strand every client path rather than pass silently.
    expect(findUnmountedClientPaths(clientPaths, []).length).toBe(clientPaths.length);
  });

  it('reports a mounted route with no client caller and no allowlist entry (reverse bypass probe)', () => {
    const probe = [
      { method: 'GET', path: '/api/definitely-uncalled-probe' },
      { method: 'POST', path: '/api/definitely-uncalled-probe' },
      { method: 'GET', path: '/api/probe-called/:id' },
      { method: 'GET', path: '/api/probe-docs/*docPath' },
    ];
    const probeClient = [{ path: '/api/probe-called/:p' }, { path: '/api/probe-docs/:p/:p' }];
    const uncalled = findUncalledServerRoutes(probe, probeClient);
    expect(uncalled).toEqual([{ path: '/api/definitely-uncalled-probe', methods: ['GET', 'POST'] }]);
    expect(unlistedUncalled(expandRoutes(uncalled)))
      .toEqual(['GET /api/definitely-uncalled-probe', 'POST /api/definitely-uncalled-probe']);
    // An empty client scan must leave every mounted route uncalled rather than pass silently.
    expect(findUncalledServerRoutes(catalog.routes, []).length).toBeGreaterThan(1000);
  });

  // ── widened client scan (#18656): each call shape marks a route reached; a mention does not ──

  const scanProbe = (sources) => scanClientApiPaths({ sources });
  const reachedBy = (sources) => scanProbe(sources).referenced.map(({ path }) => path);

  it('marks a route reached from a URL builder, api.<verb>, request and a component fetch/EventSource (call-shape bypass probes)', () => {
    const scanned = scanProbe({
      'apiProbe.js': [
        "import api from './apiCore';",
        "import { API_BASE } from './apiCore';",
        'export const probeStreamUrl = (id) => `${API_BASE}/probe-builder/${encodeURIComponent(id)}/stream`;',
        "export const sendProbe = (id) => api.post(`/probe-verb/${id}/send`, {});",
      ].join('\n'),
      'components/ProbePanel.jsx': [
        "import { probeStreamUrl, sendProbe } from '../services/apiProbe';",
        "const load = () => fetch('/api/probe-component/list');",
        'const open = (id) => new EventSource(`/api/probe-events/${id}`);',
        "const ask = () => request('/probe-request/ask');",
        'const icon = (base, id) => `${base}/api/probe-icon/${id}`;',
        "const forward = () => api.get('/probe-page/read');",
        'const render = id => sendProbe(probeStreamUrl(id));',
      ].join('\n'),
    });
    expect(scanned.referenced.map(({ path }) => path)).toEqual(expect.arrayContaining([
      '/api/probe-builder/:p/stream', '/api/probe-verb/:p/send', '/api/probe-component/list',
      '/api/probe-events/:p', '/api/probe-request/ask', '/api/probe-icon/:p', '/api/probe-page/read',
    ]));
    // The services pass folds api.<verb> and request the same way, and reports them to the forward check.
    expect(scanned.paths.map((entry) => entry.path)).toContain('/api/probe-verb/:p/send');
    const server = [
      { method: 'GET', path: '/api/probe-component/list' },
      { method: 'GET', path: '/api/probe-events/:id' },
      { method: 'GET', path: '/api/probe-never-called' },
    ];
    expect(findUncalledServerRoutes(server, scanned.referenced).map((route) => route.path))
      .toEqual(['/api/probe-never-called']);
  });

  it('does not let unused exports supply a caller for a mounted method', () => {
    const probe = [
      { method: 'GET', path: '/api/probe/dead' },
      { method: 'GET', path: '/api/probe/dead-url' },
      { method: 'GET', path: '/api/probe/helper' },
      { method: 'GET', path: '/api/probe/called' },
    ];
    const { referenced, paths } = scanProbe({
      'apiProbe.js': [
        "const requestProbe = (path) => request(path);",
        "export const dead = () => requestProbe('/probe/dead');",
        "export const deadUrl = () => '/api/probe/dead-url';",
        "export function helper() { return request('/probe/helper'); }",
        "export const live = () => Promise.all([helper(), request('/probe/called')]);",
      ].join('\n'),
      'apiProbeBarrel.js': "export { live as load, dead } from './apiProbe.js';",
      'pages/Probe.jsx': "import * as probe from '../services/apiProbeBarrel'; probe.load();",
      'pages/Probe.test.jsx': "import { dead } from '../services/apiProbe'; dead();",
    });

    expect(findUncalledServerRoutes(probe, referenced).map(({ path }) => path))
      .toEqual(['/api/probe/dead', '/api/probe/dead-url']);
    expect(paths.map(({ path }) => path)).toContain('/api/probe/dead');
  });

  it.each([
    ['request default', 'apiProbe.js', 'request(`/probe/${id}`)'],
    ['request options without a method', 'apiProbe.js', "request(`/probe/${id}`, { headers: { method: 'DELETE' } })"],
    ['API verb', 'pages/Probe.jsx', 'api.get(`/probe/${id}`)'],
    ['direct fetch', 'pages/Probe.jsx', 'fetch(`/api/probe/${id}`)'],
    ['API_BASE fetch', 'apiProbe.js', 'fetch(`${API_BASE}/probe/${id}`)'],
    ['EventSource', 'pages/Probe.jsx', 'new EventSource(`/api/probe/${id}`, options)'],
  ])('reports an uncalled DELETE next to a GET reached by %s', (_name, file, call) => {
    const probe = [{ method: 'GET', path: '/api/probe/:id' }, { method: 'DELETE', path: '/api/probe/:id' }];
    const scanned = scanProbe({ [file]: `const load = (id) => ${call};` });
    expect(findUncalledServerRoutes(probe, scanned.referenced)).toEqual([{ path: '/api/probe/:id', methods: ['DELETE'] }]);
  });

  // `readMethod` keeps a literal `method:` over a later spread (a later key wins in JavaScript, so a spread COULD
  // override it; `findWrapperCallsPassingMethod` below is what makes the assumption true), takes a literal that
  // follows a spread, and gives up on a spread with no literal before it or on a computed key.
  it.each([
    ['request(`/probe/${id}`, options)', 'apiProbe.js', 'GET'],
    ['request(`/probe/${id}`, options)', 'pages/Probe.jsx', null],
    ['request(`/probe/${id}`, opts)', 'apiProbe.js', 'GET'],
    ['request(`/probe/${id}`, { ...options })', 'apiProbe.js', null],
    ["fetch(`/api/probe/${id}`, { method })", 'apiProbe.js', null],
    ["request(`/probe/${id}`, { method: 'GET', ...options })", 'apiProbe.js', 'GET'],
    ["request(`/probe/${id}`, { method: 'DELETE', ...options })", 'apiProbe.js', 'DELETE'],
    ["request(`/probe/${id}`, { ...options, 'method': 'delete' })", 'apiProbe.js', 'DELETE'],
    ["request(`/probe/${id}`, { method: 'DELETE', ...options, method: 'PATCH' })", 'apiProbe.js', 'PATCH'],
    ["request(`/probe/${id}`, { method: verb, ...options })", 'apiProbe.js', null],
    ["request(`/probe/${id}`, { method: 'DELETE', [key]: 1 })", 'apiProbe.js', null],
    ["request(`/probe/${id}`, { method: 'DELETE', get method() { return verb; } })", 'apiProbe.js', null],
    ["api.get(`/probe/${id}`, { method: 'DELETE' })", 'apiProbe.js', 'DELETE'],
    ["api.post(`/probe/${id}`, { method: 'DELETE' })", 'apiProbe.js', 'POST'],
    ["api.post(`/probe/${id}`, body, { ...options })", 'apiProbe.js', null],
  ])('resolves the method for %s in %s as %s', (call, file, method) => {
    const probe = [{ method: 'GET', path: '/api/probe/:id' }, { method: 'DELETE', path: '/api/probe/:id' }];
    const scanned = scanProbe({ [file]: `const send = (id, options, opts) => ${call};` });
    expect(scanned.referenced).toEqual([{ path: '/api/probe/:p', method }]);
    if (method === null) expect(findUncalledServerRoutes(probe, scanned.referenced)).toEqual([]);
  });

  it('keeps a local options object unknown: only a wrapper parameter named options is forwarded', () => {
    const scanned = scanProbe({ 'apiProbe.js': "const options = { method: 'DELETE' };\nconst send = (id) => request(`/probe/${id}`, options);" });
    expect(scanned.referenced).toEqual([{ path: '/api/probe/:p', method: null }]);
  });

  it('reports a DELETE handler beside a PATCH-only wrapper that spreads options (#23002)', () => {
    const probe = [{ method: 'PATCH', path: '/api/probe/:id' }, { method: 'DELETE', path: '/api/probe/:id' }, { method: 'GET', path: '/api/probe/:id' }];
    const scanned = scanProbe({
      'apiProbe.js': [
        "export const patchProbe = (id, data, options = {}) => request(`/probe/${id}`, { method: 'PATCH', body: JSON.stringify(data), ...options });",
        'export const getProbe = (id, options) => request(`/probe/${id}`, options);',
      ].join('\n'),
      'pages/Probe.jsx': "import { patchProbe, getProbe } from '../services/apiProbe';\nexport const run = () => [patchProbe, getProbe];",
    });
    expect(findUncalledServerRoutes(probe, scanned.referenced)).toEqual([{ path: '/api/probe/:id', methods: ['DELETE'] }]);
  });

  it('finds a wrapper caller that passes its own method, and only that (the guard behind the literal-method rule)', () => {
    const sources = {
      'services/apiProbe.js': [
        'export const patchProbe = (id, data, options = {}) => request(`/probe/${id}`, { method: "PATCH", ...options });',
        'export function getProbe(id, options) { return request(`/probe/${id}`, options); }',
        'export const mergeProbe = (id, data) => request(`/probe/${id}/merge`, { method: "POST", body: JSON.stringify(data) });',
        'export const sameFile = (id, options) => getProbe(id, { method: "DELETE" });',
        'export const passThrough = (id, options) => getProbe(id, { silent: true, ...options });',
      ].join('\n'),
      'components/Bad.jsx': [
        "import { patchProbe, getProbe as load, mergeProbe } from '../services/apiProbe';",
        "import * as probes from '../services/apiProbe';",
        "import { helper } from '../lib/helper';",
        "const a = () => patchProbe(id, data, { method: 'DELETE' });",
        "const b = () => load(id, { 'method': 'POST', silent: true });",
        "const c = () => helper(id, { method: 'DELETE' });",
        "const d = () => patchProbe(id, { method: 'squash' }, { silent: true });",
        "const e = () => patchProbe(id, data, { silent: true, headers: { method: 'x' } });",
        "const f = () => mergeProbe(id, { method: 'squash' });",
        "const g = () => probes.getProbe(id, { method: 'DELETE' });",
        "const o = { method: 'DELETE' };",
        "const h = () => patchProbe(id, data, o);",
        "const spreadOptions = { ...o, silent: true };",
        "const i = () => patchProbe(id, data, { ...spreadOptions });",
        "const j = () => patchProbe(id, data, { silent: true, ...options });",
        "const k = () => patchProbe(id, data, unknownOptions);",
        "const l = () => patchProbe(id, data, { silent: true });",
      ].join('\n'),
    };
    // Named import (a, b, h, i), namespace import (g) and a same-module call (apiProbe.js:4); the call name is the wrapper's.
    expect(findWrapperCallsPassingMethod({ sources }).map(({ file, call, line }) => `${file.split('/').pop()}:${call}:${line}`).sort()).toEqual([
      'Bad.jsx:getProbe:10', 'Bad.jsx:getProbe:5', 'Bad.jsx:patchProbe:12', 'Bad.jsx:patchProbe:14', 'Bad.jsx:patchProbe:4',
      'apiProbe.js:getProbe:4',
    ]);
  });

  it('has no client call site that passes a method to a service wrapper', () => {
    expect(findWrapperCallsPassingMethod({ repoRoot: REPO_ROOT }),
      'a wrapper caller overrides the wrapper method through options; add a dedicated wrapper instead').toEqual([]);
  });

  it('does not let a component literal reach the forward check, and reads no unresolved site from one', () => {
    const scanned = scanProbe({ 'pages/Help.jsx': "const url = '/api/probe-help/not-mounted';" });
    expect(scanned.referenced).toEqual([{ path: '/api/probe-help/not-mounted', method: null }]);
    expect(scanned.paths).toEqual([]);
    expect(scanned.unresolved).toEqual([]);
    expect(findUnmountedClientPaths(scanned.paths, [])).toEqual([]);
  });

  it('treats comments, logs, comparisons, prose, tests and fixtures as mentions, not calls (mention probes)', () => {
    const mentions = {
      'components/Mentions.jsx': [
        "// fetch('/api/probe-comment/one')",
        "/* const x = '/api/probe-block-comment/one'; */",
        "console.log('/api/probe-log/one');",
        "console.warn(`calling /api/probe-log/${id}`);",
        "const help = 'GET /api/probe-prose/one returns the list';",
        "const gone = '/api/probe-trailing-prose/one is gone';",
        "if (url.startsWith('/api/probe-startswith/')) return;",
        "if (url === '/api/probe-equals/one') return;",
        "switch (url) { case '/api/probe-case/one': break; }",
        "const docs = <code>GET /api/probe-jsx-text/one</code>;",
        "const bare = '/api/';",
        "console.log(\"api.get('/probe-quoted-verb/one')\");",
        "const example = \"request('/probe-quoted-request/one')\";",
        "const tail = `/api/${kind}-gen/${id}/events`;",
      ].join('\n'),
      'components/Mentions.test.jsx': "fetch('/api/probe-in-test/one');",
      'test/fixtureMocks.jsx': "const url = '/api/probe-fixture/one';",
    };
    expect(reachedBy(mentions)).toEqual([]);
    // Control: the same literal as a real URL value IS seen, so the probe is not vacuous.
    expect(reachedBy({ 'components/Real.jsx': "const url = '/api/probe-control/one';" })).toEqual(['/api/probe-control/one']);
  });

  it('does not count a client id wrapper as a caller of a static sibling route (sibling-param bypass probe, #18655)', () => {
    const probe = [
      { method: 'GET', path: '/api/probe/:id' },
      { method: 'GET', path: '/api/probe/static' },
      { method: 'GET', path: '/api/probe/:id/child' },
      { method: 'GET', path: '/api/probe/static/child' },
      { method: 'GET', path: '/api/probe-alone/static' },
    ];
    // `:p` is a fully dynamic client segment: it reaches the param routes, and a literal
    // only when no mounted sibling has a param at that position.
    const uncalled = findUncalledServerRoutes(probe, [{ path: '/api/probe/:p' }, { path: '/api/probe/:p/child' }, { path: '/api/probe-alone/:p' }]);
    expect(uncalled.map((route) => route.path)).toEqual(['/api/probe/static', '/api/probe/static/child']);
    // A wrapper that names the literal does reach it.
    expect(findUncalledServerRoutes(probe, [{ path: '/api/probe/:p' }, { path: '/api/probe/static' }, { path: '/api/probe/:p/child' }, { path: '/api/probe/static/child' }, { path: '/api/probe-alone/:p' }]))
      .toEqual([]);
  });
});
