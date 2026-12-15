/**
 * Which HTTP requests need operator authority (#8716, #16018).
 *
 * `hostControlRouteGate` in services/authGate.js applies `requireHostControl`
 * to every request `isHostControlRoute` names: an operator session when a
 * password is set (a signed-in human or a PortOS-spawned agent's
 * `PORTOS_API_TOKEN` session), or a local connection when none is. A peer
 * credential (scoped token or legacy Basic) never qualifies, and a remote
 * LAN/tailnet caller on a password-free install is refused (#8226).
 *
 * The policy is default-deny for writes: every `/api/*` request whose method is
 * not GET, HEAD or OPTIONS needs host control, except the explicit non-operator
 * surfaces below, each of which applies its own admission:
 *   - ALWAYS_PUBLIC_API_PATHS (login, logout, guest travel; lib/apiAccessPolicy.js);
 *   - the federation surface (PEER_API_SURFACE) and the one-time Basic pair
 *     bootstrap (PEER_BASIC_BOOTSTRAP_SURFACE), which authGate confines peer
 *     credentials to and whose handlers check the peer's own grants;
 *   - the managed-app visitor broker (`/api/managed-visitors/v1`), whose app
 *     credentials work only for a local same-origin app (services/managedVisitors.js);
 *   - the managed untrusted-content API (`/api/managed-untrusted/v1`), whose `mu1_`
 *     credentials work only for a local same-origin app (services/managedUntrustedCredentials.js);
 *   - the opt-in public API prefixes under `/api/` (lib/apiRegistry.js), whose
 *     routers require host control themselves while the API is not exposed.
 *
 * Reads stay open unless listed in HOST_CONTROL_GET_ROUTES: a GET that streams
 * live capture, reveals sealed records, exports private archives or host listings,
 * exposes private communications or search results, steers or reads the signed-in
 * managed browser, or runs a process per request. A GET that only needs host
 * control for part of its answer checks `requestHasHostControl` in
 * its handler instead (GET /api/browser strips page and download listings).
 * The socket twin is HOST_CONTROL_SOCKET_EVENTS in lib/socketAccessPolicy.js; voice and
 * palette tools that reach these operations without HTTP carry `hostControl: true`.
 *
 * Patterns are `METHOD /path` with Express-style `:param` (one segment) and
 * `*name` (the rest of the path). Matching is case-insensitive and tolerates
 * trailing slashes, as Express routing does, so a request cannot reach a listed
 * handler by a spelling this list does not match. HEAD follows GET.
 */

import { isAlwaysPublicApiPath, isPeerApiRequestAllowed, isPeerBasicBootstrapRequest } from './apiAccessPolicy.js';
import { API_REGISTRY } from './apiRegistry.js';
import { escapeRegExp } from './textUtils.js';

export const HOST_CONTROL_GET_ROUTES = Object.freeze([
  'GET /api/system/gpu-quiet-hours',
  // Managed credential inventory includes private scopes and app identifiers.
  'GET /api/managed-untrusted-admin',
  'GET /api/managed-visitor-admin',
  // Private review queues, pending message drafts, and migration diagnostics (#23349).
  'GET /api/review/*path',
  // Timeline personal history: GPS coordinates, browsing URLs, and correspondents (#23349).
  'GET /api/timeline/*path',
  // AI toolkit run prompts and completions (#23349).
  'GET /api/runs',
  'GET /api/runs/*path',
  // Private "Ask Yourself" conversations (#23349).
  'GET /api/ask',
  'GET /api/ask/*path',
  // Brain records, workbench drafts/prompts, and imported archives (#23349);
  // PEER_API_SURFACE federation pull routes take precedence.
  'GET /api/brain/*path',
  // Private memories and graph (#23349); /api/memory/sync stays on PEER_API_SURFACE.
  'GET /api/memory',
  'GET /api/memory/*path',
  // Personal health, identity, substance, and POST cognitive records (#23135, #23349).
  'GET /api/meatspace',
  'GET /api/meatspace/*path',
  'GET /api/health/correlation',
  'GET /api/health/metrics/available',
  'GET /api/health/metrics/latest',
  'GET /api/health/metrics/:metricName',
  'GET /api/health/metrics/:metricName/daily',
  'GET /api/digital-twin/autobiography',
  'GET /api/digital-twin/autobiography/config',
  'GET /api/digital-twin/autobiography/prompt',
  'GET /api/digital-twin/autobiography/prompt/:id',
  'GET /api/digital-twin/autobiography/stories',
  'GET /api/digital-twin/autobiography/suggestions',
  'GET /api/digital-twin/autobiography/themes',
  'GET /api/digital-twin/documents',
  'GET /api/digital-twin/documents/:id',
  'GET /api/digital-twin/identity',
  'GET /api/digital-twin/identity/chronotype',
  'GET /api/digital-twin/identity/chronotype/energy-schedule',
  'GET /api/digital-twin/identity/cross-insights',
  'GET /api/digital-twin/identity/goals',
  'GET /api/digital-twin/identity/goals/tree',
  'GET /api/digital-twin/identity/longevity',
  'GET /api/insights/genome-health',
  'GET /api/insights/goal-scorecard',
  'GET /api/insights/goal-scorecard/rules',
  'GET /api/insights/goal-scorecard/settings',
  'GET /api/insights/narrative',
  'GET /api/insights/themes',
  // Messages, calendar, contacts and Tribe contain the operator's private records (#23134).
  'GET /api/messages/accounts',
  'GET /api/messages/accounts/:id/bridge/slack/channels',
  'GET /api/messages/inbox',
  'GET /api/messages/drafts',
  'GET /api/messages/selectors',
  'GET /api/messages/thread/:accountId/:threadId',
  'GET /api/messages/debug/token-status',
  'GET /api/messages/:accountId/:messageId',
  'GET /api/imessage/status',
  'GET /api/imessage/conversations',
  'GET /api/imessage/conversations/:chatKey/events',
  'GET /api/imessage/blocklist',
  'GET /api/imessage/stats',
  'GET /api/signal/status',
  'GET /api/signal/conversations',
  'GET /api/signal/blocklist',
  'GET /api/calendar/accounts',
  'GET /api/calendar/agenda',
  'GET /api/calendar/events',
  'GET /api/calendar/google/auth/status',
  'GET /api/calendar/review/:date',
  'GET /api/calendar/debug/token-status',
  'GET /api/contacts/status',
  'GET /api/contacts/suggest-tribe',
  'GET /api/tribe/people',
  'GET /api/tribe/care',
  'GET /api/tribe/duplicate-identifiers',
  'GET /api/tribe/outreach',
  'GET /api/tribe/people/:id/touchpoints',
  'GET /api/tribe/people/:id/memories',
  // Cross-source search includes private Brain, memory, Tribe and Obsidian records.
  'GET /api/search',
  // Live camera and microphone feeds (#11272) and host device enumeration (#19025).
  // This diagnostic fetches credentialed peer manifests and bypasses share filters (#23137).
  'GET /api/peer-sync/integrity',
  'GET /api/media/video',
  'GET /api/media/audio',
  'GET /api/media/devices',
  // Tailcat serve capabilities (the remote ingress and its bearer address) and device trust.
  'GET /api/instances/peers/tailcat/serve',
  'GET /api/instances/peers/tailcat/devices',
  // Managed app detail probes and private operator files and run output.
  'GET /api/apps/:id',
  'GET /api/uploads',
  'GET /api/uploads/:filename',
  'GET /api/attachments/:filename',
  'GET /api/screenshots/:filename',
  'GET /api/feature-agents/:id/output',
  // Progress of a forge sign-in the operator started on the host.
  'GET /api/apps/:id/forge-auth/refresh/:jobId/events',
  // Reads files and planning metadata from managed host repositories (#19495).
  'GET /api/apps/:id/documents',
  'GET /api/apps/:id/documents/*docPath',
  'GET /api/apps/:id/vite-host-check',
  'GET /api/cos/mind/responsibilities/rehearsal',
  // The Persistent Mind's trajectory, curated memories, journal and workspace probes are
  // machine-local. `/mind`, `/mind/runtime` and `/mind/visibility` stay readable to a
  // direct loopback monitor through authGate's status allowlist, where `/mind` omits
  // the conversation (#23091).
  'GET /api/cos/mind',
  'GET /api/cos/mind/stream',
  'GET /api/cos/mind/context',
  'GET /api/cos/mind/journal',
  'GET /api/cos/mind/signals',
  'GET /api/cos/mind/tools',
  'GET /api/cos/mind/runtime',
  'GET /api/cos/mind/visibility',
  'GET /api/cos/mind/maintainer',
  'GET /api/cos/mind/maintainer/watchdog',
  'GET /api/cos/mind/reflection',
  // A CoS agent record and its full prompt.txt, including machine-local runs (#23091).
  'GET /api/cos/agents/:id',
  'GET /api/cos/agents/:id/prompt',
  'GET /api/cos/gsd/projects',
  'GET /api/cos/gsd/projects/:appId',
  'GET /api/cos/gsd/projects/:appId/phases',
  'GET /api/cos/gsd/projects/:appId/documents/:docName',
  // Runs host process, forge and runtime probes (#19495).
  'GET /api/commands/processes',
  'GET /api/apps/:id/issues',
  'GET /api/apps/:id/pull-requests',
  'GET /api/apps/:id/work-items',
  'GET /api/apps/:id/lane-health',
  'GET /api/apps/:id/repository-sources',
  'GET /api/apps/:id/removal-preview',
  'GET /api/apps/:id/quality-schedule',
  'GET /api/devtools/video-download/yt-dlp',
  'GET /api/midi-runtime/install',
  'GET /api/music/setup/runtime-install',
  'GET /api/music/suno/status',
  'GET /api/remote-desktop/status',
  // Forge probes and private repository, account, inbox and audit data (#23136).
  'GET /api/github/repos',
  'GET /api/github/secrets',
  'GET /api/github/status',
  'GET /api/github/accounts',
  'GET /api/github/accounts/:id/status',
  'GET /api/github/notifications',
  'GET /api/github/notifications/:accountId/:threadId',
  'GET /api/github/notifications/:accountId/:threadId/deployment',
  'GET /api/github/automations',
  'GET /api/github/automations/activity',
  'GET /api/github/automations/rules',
  'GET /api/github/audit-changes',
  'GET /api/github/audit/:accountId',
  // Jira and OpenClaw use stored credentials and return private records.
  'GET /api/jira/instances',
  'GET /api/jira/instances/:id/projects',
  'GET /api/jira/instances/:instanceId/tickets/:ticketId',
  'GET /api/jira/instances/:instanceId/tickets/:ticketId/transitions',
  'GET /api/jira/instances/:instanceId/my-sprint-tickets/:projectKey',
  'GET /api/jira/instances/:instanceId/board-columns/:projectKey',
  'GET /api/jira/instances/:instanceId/boards/:boardId/sprints',
  'GET /api/jira/instances/:instanceId/epics/:epicKey/children',
  'GET /api/jira/instances/:instanceId/projects/:projectKey/boards',
  'GET /api/jira/instances/:instanceId/issues/:issueKey',
  'GET /api/jira/instances/:instanceId/projects/:projectKey/epics',
  'GET /api/jira/reports',
  'GET /api/jira/reports/:appId/:date',
  'GET /api/openclaw/status',
  'GET /api/openclaw/sessions',
  'GET /api/openclaw/sessions/:id/messages',
  // Host probes and private storage inventory. Match exact paths before categories.
  'GET /api/database/status',
  'GET /api/database/maintenance/status',
  'GET /api/data',
  'GET /api/data/backups',
  'GET /api/data/retired',
  'GET /api/data/cos/storage',
  'GET /api/data/:category',
  'GET /api/network-exposure/status',
  // Host version, iTerm and Python probes; image/video setup also return host paths (#20300).
  'GET /api/local-llm/llama-server/update-status',
  'GET /api/iterm/status',
  'GET /api/image-gen/setup/python',
  'GET /api/image-gen/setup/flux2-status',
  'GET /api/image-gen/setup/flux2-install',
  'GET /api/video-gen/status',
  'GET /api/video-gen/runway-creative/status',
  'GET /api/video-gen/setup/runtime-status',
  'GET /api/video-gen/setup/runtime-install',
  // Reattaches to an operator's download, including its live file names and logs.
  'GET /api/video-gen/models/:modelId/download/progress',
  'GET /api/local-llm/install/status',
  'GET /api/music/supercollider/status',
  // Private performance directions and their saved briefs.
  'GET /api/catalog/voice-designs',
  'GET /api/catalog/voice-designs/:id',
  'GET /api/catalog/ingredients/:id/idea-review',
  'GET /api/voice/status',
  // Consented performer transcripts, source filenames, consent records and fine-tune runs (#22848).
  'GET /api/voice/profiles',
  'GET /api/voice/profiles/:id',
  'GET /api/voice/studio/profiles',
  'GET /api/voice/profiles/:id/fine-tune',
  'GET /api/voice/profiles/:id/fine-tune/:jobId',
  // Inspects host git repositories and enumerates live PTY shell sessions and host paths.
  'GET /api/workspace-contexts',
  'GET /api/workspace-contexts/:appId',
  // Both reads materialize generated HTML on demand.
  'GET /api/html-pages/runs/:id/pages/:index/file',
  'GET /api/html-pages/runs/:id/pages/:index/path',
  // Raw backup archives export private records and credentials (#8772).
  'GET /api/backup/snapshots/:snapshotId/download',
  // Household records, subject-scoped counts and account links expose private data.
  'GET /api/privacy/subjects',
  'GET /api/privacy/subjects/:id/consents',
  'GET /api/privacy/status',
  'GET /api/privacy/vault',
  'GET /api/privacy/logins',
  'GET /api/privacy/orgs',
  'GET /api/privacy/orgs/:id/holdings',
  'GET /api/privacy/social-account-links',
  'GET /api/privacy/changes',
  'GET /api/privacy/changes/:id',
  'GET /api/privacy/broker-cases',
  'GET /api/privacy/scan/status',
  // Broker evidence and digest search URLs reveal sealed identity data (#18851).
  'GET /api/privacy/broker-cases/:id/evidence',
  'GET /api/privacy/optout/digest',
  // Raw CoS recordings contain machine-local terminal output (#18851).
  'GET /api/data/cos/storage/recording/:date/:id',
  // The directory picker lists any readable host directory, not a PortOS record.
  'GET /api/scaffold/directories',
  // Obsidian vault reads scan arbitrary host directories and return note contents (#19729).
  'GET /api/notes/detect',
  'GET /api/notes/vaults',
  'GET /api/notes/vaults/:id/scan',
  'GET /api/notes/vaults/:id/note',
  'GET /api/notes/vaults/:id/search',
  'GET /api/notes/vaults/:id/tags',
  'GET /api/notes/vaults/:id/folders',
  'GET /api/notes/vaults/:id/graph',
  // Status of a Topaz upscale, part of the gated host upscale workflow (#11076).
  'GET /api/video-gen/upscale/topaz/jobs/:jobId/status',
  // DCP packaging progress, reports and the package's host location.
  'GET /api/music-video/dcp/:jobId/events',
  'GET /api/music-video/:id/dcp/:artifactId/report',
  'GET /api/music-video/:id/dcp/:artifactId/location',
  // PDF export probes or launches the browser and materializes files on disk.
  'GET /api/music-video/pdf-export/availability',
  'GET /api/music-video/:id/dev-artifacts/:artifactId/pdf',
  // Probes local editing media and serves a private package.
  'GET /api/music-video/:id/otio/preflight',
  'GET /api/music-video/:id/otio/:jobId/events',
  'GET /api/music-video/:id/otio/:jobId/download',
  // Active local motion-guide capture and progress.
  'GET /api/music-video/:id/scenes/:sceneId/greybox-motion',
  'GET /api/music-video/:id/scenes/:sceneId/greybox-motion/:jobId/events',
  // Discovers host applications for the code-animation runtime.
  'GET /api/code-animation/execution/blender-candidates',
  // Fleet reads probe host topology and fan out to paired peers (#23413).
  'GET /api/providers/fleet-host/usage',
  'GET /api/providers/fleet-peer-hosts',
  'GET /api/sync/tombstones/status',
  // Private integration data, including YouTube's signed-in browser check (#23413).
  'GET /api/x/*path',
  'GET /api/stacker-news/*path',
  // Spotify's cross-site browser callback is separately admitted by one-use OAuth state.
  'GET /api/spotify/liked-songs',
  'GET /api/spotify/playlists',
  'GET /api/spotify/status',
  'GET /api/youtube/*path',
  'GET /api/datadog/*path',
  'GET /api/settings/credentials',
  // Which binaries, args and endpoints a provider can run with (#8721).
  'GET /api/providers/:id/execution-options',
  // The managed browser carries the operator's signed-in sessions and saves
  // downloads silently, so listing its pages/downloads or reading its PM2 logs
  // is operator work (#12488, #18224); browser and harness update checks belong
  // to the gated installers (#8798).
  'GET /api/browser/update-preflight',
  'GET /api/browser/downloads/:name',
  'GET /api/browser/logs',
  // Browser configuration includes private host filesystem paths.
  'GET /api/browser/config',
  'GET /api/harnesses/update-reference',
  // The private FableLoom package an export produced.
  'GET /api/fableloom/:id/export/:jobId/download',
  // Reads the Signal Safe Storage keychain secret and the database it decrypts.
  'GET /api/signal/setup-check',
  // Open the TCC-protected chat.db and AddressBook databases and return host paths (#18279).
  'GET /api/imessage/setup-check',
  'GET /api/contacts/setup-check',
  // Decodes the song master with ffmpeg; the client shows a refusal as unavailable.
  'GET /api/music-video/:id/dependency-impact',
  // Re-encodes the video with ffmpeg on every request (#13156).
  'GET /api/video-gen/history/:id/sharing-download',
  // The local recovery command checks private runner process and workspace identities.
  'GET /api/system/maintenance/runner-owner/:agentId',
  // Spawns `pm2 logs` per request or streams live PM2 output (#18224).
  'GET /api/logs/:processName',
  'GET /api/apps/:id/logs',
  // Runs `brew update --quiet` and host runtime probes on `fresh=1` or cache miss (#18224).
  'GET /api/update/software/homebrew',
  // Reads host Homebrew support and live activity blockers for unattended software maintenance.
  'GET /api/update/software/auto',
  // Enumerates host processes and exposes full command lines and agent prompts (#19170).
  'GET /api/agents',
  // Host runtime probes and repository inspection (#19025).
  'GET /api/git/submodules/status',
  'GET /api/rigging/readiness',
  'GET /api/capabilities/getting-started',
  'GET /api/image-gen/setup/moss-install',
  'GET /api/voice/facetime/status',
  'GET /api/voice/avatar/status',
  'GET /api/voice/realtime/status',
  'GET /api/voice/qwen3/status',
  'GET /api/local-llm/conversational-gemma/status',
  'GET /api/update/software',
  'GET /api/update/node-runtime',
  'GET /api/docker-containment/status',
  // Spawns bun/pm2 probes and fans out credentialed peer probes (#21365).
  'GET /api/eidoverse/travel/destinations',
  'GET /api/eidoverse/world/status',
  // Host-probing, directory-creating, and path-disclosing GET routes (#21919).
  'GET /api/update/auto',
  'GET /api/rigging/clips',
  'GET /api/voice/llm/residency',
  'GET /api/image-gen/setup/check',
  'GET /api/image-gen/setup/install',
]);

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MANAGED_VISITOR_BROKER = /^\/api\/managed-visitors\/v1(?:\/|$)/;
const MANAGED_UNTRUSTED_API = /^\/api\/managed-untrusted\/v1(?:\/|$)/;
const PUBLIC_API_PREFIXES = Object.freeze(API_REGISTRY
  .flatMap((entry) => entry.publicPrefixes)
  .filter((prefix) => prefix.startsWith('/api/')));

const compileRoute = (route) => {
  const [method, path] = route.split(' ');
  const body = path.split('/').slice(1).map((segment) => {
    if (segment.startsWith(':')) return '[^/]+';
    if (segment.startsWith('*')) return '.+';
    return escapeRegExp(segment);
  }).join('/');
  // A mount can consume one slash before its root handler accepts another.
  return { route, method, pattern: new RegExp(`^/${body}/*$`, 'i') };
};

const COMPILED_GET_ROUTES = HOST_CONTROL_GET_ROUTES.map(compileRoute);

// The authenticated operator releases these actions. Some routes also accept
// ordinary draft or queue updates, so check their intent after JSON parsing.
// Tool-surface guards use the entire route, including mixed-purpose routes.
const approves = (body) => body?.state === 'approved';
export const PUBLIC_ACTION_ROUTES = Object.freeze([
  ['POST /api/messages/drafts/:id/approve'],
  ['PUT /api/messages/drafts/:id', (body) => body?.status === 'approved'],
  ['POST /api/review/queue/resolve', (body) => typeof body?.id === 'string' && body.id.startsWith('drafts:')],
  ['POST /api/messages/drafts/:id/send'],
  ['POST /api/stacker-news/actions/:id/review', approves],
  ['POST /api/stacker-news/actions/:id/execute'],
  ['POST /api/x/drafts/:id/review', approves],
  ['POST /api/music-video/:id/festival-variants/:variantId/publish/:destination'],
  ['POST /api/eidoverse/world/resident/connect'],
]);

const COMPILED_PUBLIC_ACTION_ROUTES = PUBLIC_ACTION_ROUTES.map(([route, when]) => ({
  ...compileRoute(route), when,
}));

export const isPublicActionRoute = (method, path, body) => COMPILED_PUBLIC_ACTION_ROUTES.some(
  (entry) => entry.method === method.toUpperCase() && entry.pattern.test(path)
    && (body === undefined || !entry.when || entry.when(body)),
);

const isApiPath = (path) => path === '/api' || path.startsWith('/api/');

/**
 * Whether a write to `path` belongs to a non-operator surface with its own
 * admission. `method` is uppercase and `path` lowercase.
 */
const isOpenWriteSurface = (method, path) => {
  return isAlwaysPublicApiPath(path.replace(/\/+$/, ''))
    || isPeerApiRequestAllowed(method, path)
    || isPeerBasicBootstrapRequest(method, path)
    || MANAGED_VISITOR_BROKER.test(path)
    || MANAGED_UNTRUSTED_API.test(path)
    || PUBLIC_API_PREFIXES.some((prefix) => path.startsWith(prefix));
};

/** The HOST_CONTROL_GET_ROUTES entry a GET/HEAD `method path` matches, or null. */
export const hostControlGetRouteFor = (method, path) => {
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  const verb = method.toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') return null;
  // Federation pull routes on PEER_API_SURFACE (e.g. /api/apps/quality-federation,
  // /api/brain/sync, /api/brain/reconcile/{checksum,snapshot,manifest}, /api/memory/sync)
  // enforce their own peer-pull authorization rather than host-control operator authority.
  if (isPeerApiRequestAllowed(verb, path.toLowerCase())) return null;
  return COMPILED_GET_ROUTES.find((entry) => entry.pattern.test(path))?.route ?? null;
};

/** Whether `method path` (an Express `req.method` / `req.path`) needs operator authority. */
export const isHostControlRoute = (method, path) => {
  if (typeof method !== 'string' || typeof path !== 'string') return false;
  const verb = method.toUpperCase();
  if (READ_METHODS.has(verb)) return hostControlGetRouteFor(verb, path) !== null;
  const lower = path.toLowerCase();
  return isApiPath(lower) && !isOpenWriteSurface(verb, lower);
};
