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
 * Reads are declared once per mount in READ_ACCESS_BY_MOUNT (#23660): an
 * 'operator' mount gates every GET and HEAD under it, apart from the short
 * OPERATOR_MOUNT_OPEN_READS exception list; an 'open' mount leaves reads open
 * except the HOST_CONTROL_GET_ROUTES entries under it. Gate a read that streams
 * live capture, reveals sealed records, exports private archives or host listings,
 * exposes private communications or search results, steers or reads the signed-in
 * managed browser, spends a stored key, or runs a process per request. One that peers or remote
 * status views must keep reading reuses its last probe for them instead;
 * server/routes/openGetRouteProbes.test.js fails an open GET that does neither. A GET that only needs
 * host control for part of its answer checks `requestHasHostControl` in its handler instead
 * (GET /api/browser strips page and download listings).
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

/**
 * Read access per `app.use('/api/...')` mount in server/index.js (#23660).
 * 'operator' gates every GET and HEAD under the mount, so a new read there needs no
 * further edit; 'open' leaves reads open except the HOST_CONTROL_GET_ROUTES entries.
 * A path belongs to its longest matching mount, so a nested mount declares its own
 * access. hostControlCoverage.test.js fails, naming the mount, when a mount that
 * serves a GET is missing here.
 */
export const READ_ACCESS_BY_MOUNT = Object.freeze({
  '/api/agent-context': 'open',
  // Host processes with full command lines and agent prompts (#19170).
  '/api/agents': 'operator',
  // Run-event stats, projections and run detail from private agent runs (#23946).
  '/api/agents/activity': 'operator',
  '/api/albums': 'open',
  '/api/api-docs': 'open',
  '/api/apps': 'open',
  '/api/apps/:appId/reference-repos': 'operator',
  '/api/artists': 'open',
  // Private "Ask Yourself" conversations (#23349).
  '/api/ask': 'operator',
  // Private operator files.
  '/api/attachments': 'operator',
  '/api/auth': 'open',
  '/api/authors': 'open',
  '/api/autofix': 'open',
  '/api/avatar': 'open',
  '/api/humanoid-avatars': 'open',
  '/api/backup': 'open',
  // Measurements and renders of the user's own unpublished characters.
  '/api/blender-checks': 'operator',
  '/api/blender-models': 'open',
  // Brain records, workbench drafts/prompts and imported archives (#23349).
  '/api/brain': 'operator',
  '/api/brain/import': 'operator',
  '/api/brain/research': 'operator',
  '/api/browser': 'open',
  // Messages, calendar, contacts and Tribe hold the operator's private records (#23134).
  '/api/calendar': 'operator',
  // Setup posture probes tailscale, PM2 and provider CLIs and reports genome, account and network metadata (#24418).
  '/api/capabilities': 'operator',
  '/api/catalog': 'open',
  // The event log quotes task and ticket text, and the unrounded age gives the birth date (#26188).
  '/api/character': 'operator',
  '/api/code-animation': 'open',
  '/api/code-animation/execution': 'open',
  // Reviewer identity and defaults reads probe forge hosts and local CLIs (#23947).
  '/api/code-review': 'operator',
  '/api/commands': 'open',
  // Full snapshots of both versions of a record, with an artist's contact details (#26292).
  '/api/conflict-journal': 'operator',
  '/api/contacts': 'operator',
  '/api/continuity': 'open',
  '/api/continuous-video': 'open',
  '/api/cos': 'open',
  // Music runs quote Digital Twin taste and listening history, and feedback holds the user's own notes (#26473).
  '/api/creative-commission': 'operator',
  // Cards stay open; the handler leaves a directive's goal and plan step args out (#26473).
  '/api/creative-director': 'open',
  // Sketches quote private notes, boards and the user's own reactions.
  '/api/creative-sketches': 'operator',
  '/api/dashboard/layouts': 'open',
  // Private storage inventory and raw CoS recordings (#18851).
  '/api/data': 'operator',
  '/api/data-maintenance': 'open',
  '/api/database': 'operator',
  '/api/datadog': 'operator',
  // Unpublished DAW arrangements, embedded Suno sources and bounce job events.
  '/api/daw': 'operator',
  '/api/decks': 'open',
  '/api/devtools/video-download': 'open',
  // Private records and complete Time Capsule snapshots.
  '/api/digital-twin': 'operator',
  '/api/digital-twin/autobiography': 'operator',
  '/api/digital-twin/identity': 'operator',
  '/api/digital-twin/social-accounts': 'operator',
  '/api/docker-containment': 'operator',
  '/api/eidoverse/travel': 'operator',
  '/api/eidoverse/world': 'open',
  '/api/explorer': 'open',
  // Reviews of the user's own rendered exports; starting one and the contact sheet are writes.
  '/api/export-reviews': 'open',
  '/api/fableloom': 'open',
  // Agent persona prompts, goals, constraints, branch names and run history (#24003).
  '/api/feature-agents': 'operator',
  '/api/feature-priorities': 'open',
  '/api/federation/media/v1': 'operator',
  // Subscriptions hold full feed addresses (which can carry a token), and the articles and read state (#27449).
  '/api/feeds': 'operator',
  '/api/film-styles': 'open',
  '/api/games': 'open',
  '/api/git': 'operator',
  // Forge probes and private repository, account, inbox and audit data (#23136).
  '/api/github': 'operator',
  '/api/harnesses': 'open',
  '/api/health': 'operator',
  // Shell command lines, host workspace paths and command output (#23650).
  '/api/history': 'operator',
  '/api/html-composition': 'open',
  '/api/html-pages': 'open',
  '/api/human-actions': 'operator',
  '/api/image-clean': 'open',
  '/api/image-gen': 'open',
  '/api/image-to-3d': 'open',
  '/api/image-video/models': 'open',
  // TCC-protected chat.db and AddressBook reads and host paths (#18279).
  '/api/imessage': 'operator',
  '/api/importer': 'open',
  '/api/insights': 'operator',
  // Peer IDs, hosts, Tailcat forwards and a `tailscale status --json` spawn (#24000);
  // peer probes stay admitted through PEER_API_SURFACE (sync-status, announce, sync-categories).
  '/api/instances': 'operator',
  '/api/iterm': 'operator',
  // Stored credentials and private records.
  '/api/jira': 'operator',
  '/api/legacy-export': 'operator',
  '/api/local-llm': 'open',
  '/api/logs': 'operator',
  '/api/loops': 'operator',
  '/api/loras': 'open',
  // Managed credential inventory: private scopes and app identifiers.
  '/api/managed-untrusted-admin': 'operator',
  '/api/managed-untrusted/v1': 'open',
  '/api/managed-visitor-admin': 'operator',
  '/api/managed-visitors/v1': 'open',
  // Personal health, identity, substance and POST cognitive records (#23135, #23349).
  '/api/meatspace': 'operator',
  '/api/meatspace/genome': 'operator',
  // Live camera and microphone feeds (#11272) and host devices (#19025).
  '/api/media': 'operator',
  '/api/media-jobs': 'open',
  '/api/media/annotations': 'open',
  // Opens Photos on the host and lists private albums.
  '/api/media/apple-photos': 'operator',
  '/api/media/archive': 'open',
  '/api/media/collections': 'open',
  '/api/media/holders': 'open',
  '/api/media/sketches': 'open',
  '/api/media/unused': 'open',
  '/api/media/usages': 'open',
  // Private memories and graph (#23349).
  '/api/memory': 'operator',
  '/api/messages': 'operator',
  '/api/midi-runtime': 'operator',
  '/api/moa-presets': 'open',
  '/api/model-personality': 'open',
  '/api/models/performance/task-benchmark': 'open',
  '/api/mood-boards': 'open',
  // Host iCloud paths and health counts; status can also start a download (#24001).
  '/api/mortalloom': 'operator',
  '/api/music': 'open',
  '/api/music-video': 'open',
  '/api/music-video/character-styles': 'open',
  '/api/music/supercollider': 'open',
  '/api/network-exposure': 'operator',
  // Obsidian vaults: arbitrary host directories and note contents (#19729).
  '/api/notes': 'operator',
  '/api/notifications': 'operator',
  '/api/palette': 'open',
  '/api/peer-administration': 'open',
  // The integrity diagnostic fetches credentialed peer manifests (#23137).
  '/api/peer-sync': 'operator',
  '/api/pipeline': 'open',
  '/api/privacy': 'operator',
  '/api/production-rules': 'open',
  // Director review findings and run state for Film and Music Video projects, as open as the projects themselves.
  '/api/project-reviews': 'open',
  '/api/prompts': 'open',
  '/api/provider-fallbacks': 'open',
  '/api/providers': 'open',
  '/api/providers/comparison': 'open',
  // Saved texts are private documents the user pasted or fetched, and their titles and sources (#27449).
  '/api/rapid-reader': 'operator',
  '/api/remote-desktop': 'operator',
  // Review queues, pending message drafts and migration diagnostics (#23349).
  '/api/review': 'operator',
  '/api/rigging': 'operator',
  '/api/rounds': 'open',
  // AI toolkit run prompts and completions (#23349).
  '/api/runs': 'operator',
  '/api/scaffold': 'open',
  '/api/screenshots': 'operator',
  // Cross-source search over Brain, memory, Tribe and Obsidian records.
  '/api/search': 'operator',
  '/api/settings': 'open',
  '/api/sharing': 'operator',
  '/api/shell': 'open',
  // The Signal Safe Storage keychain secret and the database it decrypts.
  '/api/signal': 'operator',
  '/api/spotify': 'operator',
  '/api/sprites': 'open',
  '/api/stacker-news': 'operator',
  '/api/stitch-browser': 'operator',
  '/api/story-builder': 'open',
  '/api/storyboards': 'open',
  '/api/sync': 'operator',
  '/api/system': 'open',
  '/api/system-resources': 'open',
  '/api/system/capabilities': 'open',
  '/api/system/gpu-quiet-hours': 'operator',
  '/api/tabletop': 'open',
  // The private Telegram bot and chat posture (#24004).
  '/api/telegram': 'operator',
  '/api/threejs-models': 'open',
  // GPS coordinates, browsing URLs and correspondents (#23349).
  '/api/timeline': 'operator',
  '/api/tools': 'open',
  '/api/tracks': 'open',
  '/api/tribe': 'operator',
  '/api/universe-builder': 'open',
  // Fork URLs, update logs and live agent state; the status read also clears stale locks (#24004).
  '/api/update': 'operator',
  '/api/uploads': 'operator',
  '/api/usage': 'open',
  '/api/user-actions': 'operator',
  '/api/video-gen': 'open',
  '/api/video-timeline': 'open',
  '/api/voice': 'open',
  '/api/voice/public': 'open',
  // Host git repositories, live PTY sessions and host paths.
  '/api/workspace-contexts': 'operator',
  '/api/world-builder': 'open',
  '/api/writers-room': 'open',
  // Private integration data (#23413).
  '/api/x': 'operator',
  // Includes the signed-in managed-browser check (#23413).
  '/api/youtube': 'operator',
});

/**
 * Reads under an 'operator' mount that stay open, ahead of the mount declaration:
 * PEER_API_SURFACE pulls (lib/apiAccessPolicy.js) and ALWAYS_PUBLIC_API_PATHS apply
 * their own admission and are checked first; authGate's loopback status allowlist
 * (`isLoopbackStatusRequest`) is applied over this module; and these OAuth redirects
 * complete a flow the operator started, admitted by one-use state in a cross-site
 * browser navigation that carries no PortOS session.
 */
const OPERATOR_MOUNT_OPEN_READS = Object.freeze([
  'GET /api/calendar/google/oauth/callback',
  'GET /api/spotify/oauth/callback',
]);

export const HOST_CONTROL_GET_ROUTES = Object.freeze([
  // Managed app detail probes.
  'GET /api/apps/:id',
  // Runs `git remote get-url` on the host, and returns private reviewer usernames (#24003).
  'GET /api/apps/:id/work-tracker',
  'GET /api/apps/:id/claim-reviewers',
  // Per-app task settings, with reviewer names and labels (#26292).
  'GET /api/apps/:id/task-types',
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
  // Recipes follow the Mind settings gate; tasks and job notepads carry prompts and private notes (#23737).
  'GET /api/cos/mind/recipes',
  'GET /api/cos/mind/recipes/:recipeId',
  'GET /api/cos/tasks',
  'GET /api/cos/tasks/user',
  'GET /api/cos/tasks/internal',
  'GET /api/cos/tasks/:id',
  // Saved task text (#26292).
  'GET /api/cos/templates/popular',
  'GET /api/cos/jobs/:id/notepad',
  'GET /api/cos/jobs/:id/notepad/:key',
  // A CoS agent record and its full prompt.txt, including machine-local runs (#23091).
  'GET /api/cos/agents/:id',
  'GET /api/cos/agents/:id/prompt',
  // Live process stats, job prompts and commands, and task, incident and branch detail (#23946).
  'GET /api/cos/agents/:id/stats',
  'GET /api/apps/:id/agents',
  'GET /api/cos/jobs',
  'GET /api/cos/actionable-insights',
  'GET /api/cos/recent-tasks',
  'GET /api/cos/activity/today',
  // Branch-reconcile and the optimizer inventory return host checkout paths (#24475).
  'GET /api/cos/schedule/branch-reconcile',
  'GET /api/cos/automation-optimizer/inventory',
  'GET /api/cos/activity/while-away',
  // Scheduled-task prompts, with the user's own edits (#26188).
  'GET /api/cos/schedule/task/:taskType/prompt',
  // Live and held permission requests carry machine-local worktree paths, operations and checkpoints.
  'GET /api/cos/permission-requests',
  // Runs host process, forge and runtime probes (#19495).
  'GET /api/commands/processes',
  'GET /api/apps/:id/issues',
  'GET /api/apps/:id/fork-issues',
  'GET /api/apps/:id/upstream-issues',
  'GET /api/apps/:id/pull-requests',
  'GET /api/apps/:id/upstream-pull-requests',
  'GET /api/apps/:id/pull-requests/:number/repair-resolution',
  'GET /api/apps/:id/upstream-contributions',
  'GET /api/apps/:id/upstream-screen',
  'GET /api/apps/:id/work-items',
  'GET /api/apps/:id/lane-health',
  'GET /api/apps/:id/repository-sources',
  'GET /api/apps/:id/git-checkout',
  'GET /api/apps/:id/removal-preview',
  'GET /api/apps/:id/quality-schedule',
  'GET /api/devtools/video-download/yt-dlp',
  // Live progress and the completed entry, which carries the local file path (#23737).
  'GET /api/devtools/video-download/:jobId/events',
  'GET /api/music/setup/runtime-install',
  'GET /api/music/suno/status',
  // Host version and Python probes; image/video setup also return host paths (#20300).
  'GET /api/local-llm/llama-server/update-status',
  'GET /api/image-gen/setup/python',
  'GET /api/image-gen/setup/flux2-status',
  'GET /api/image-gen/setup/flux2-install',
  // Installed targets probe host python, xcrun and xcode-select per request (#24478).
  'GET /api/image-to-3d/targets/:targetId/install',
  'GET /api/video-gen/status',
  'GET /api/video-gen/runway-creative/status',
  // Spends the stored Vivix key on every call.
  'GET /api/video-gen/vivix-live/voices',
  'GET /api/video-gen/setup/runtime-status',
  'GET /api/video-gen/setup/runtime-install',
  // Reattaches to an operator's download, including its live file names and logs.
  'GET /api/video-gen/models/:modelId/download/progress',
  'GET /api/local-llm/install/status',
  'GET /api/music/supercollider/status',
  // Native Film bundles include private scripts, Catalog metadata and media.
  'GET /api/writers-room/works/:id/film-bundle',
  'GET /api/writers-room/works/:id/film-bundle-stream',
  // Spawns uncached ffprobe and ffmpeg processes per clip shot on every request.
  'GET /api/writers-room/works/:id/film/start-check',
  // Runs uncached sharp/SVG/blur image-treatment rendering on every request.
  'GET /api/writers-room/works/:id/film/shots/:shotId/image-treatment',
  // Active local render of a shot's 3D blocking and its progress.
  'GET /api/writers-room/works/:id/film/shots/:shotId/blocking-render',
  'GET /api/writers-room/works/:id/film/shots/:shotId/blocking-render/:jobId/events',
  'GET /api/code-animation/films/:id/bundle-stream',
  'GET /api/code-animation/films/:id/video-history',
  'GET /api/music-video/:id/bundle-check',
  'GET /api/music-video/:id/film-copy',
  'GET /api/music-video/:id/bundle-stream',
  // Uncached in-memory ZIP compression of up to 1,024 composition document files (128 MiB).
  'GET /api/music-video/:id/composition/document/export',
  // Stages scene .glb models into a temp directory and streams a ZIP archive.
  'GET /api/world-builder/projects/:id/scene/asset-pack',
  // Private performance directions and their saved briefs.
  'GET /api/catalog/voice-designs',
  'GET /api/catalog/voice-designs/:id',
  'GET /api/catalog/ingredients/:id/idea-review',
  // Reads two models of up to 128 MiB from a modeling run's workspace and measures them.
  'GET /api/catalog/ingredients/:id/media/metahuman-build/:runId/surface',
  'GET /api/voice/status',
  // Consented performer transcripts, source filenames, consent records and fine-tune runs (#22848).
  'GET /api/voice/profiles',
  'GET /api/voice/profiles/:id',
  'GET /api/voice/studio/profiles',
  'GET /api/voice/profiles/:id/fine-tune',
  'GET /api/voice/profiles/:id/fine-tune/:jobId',
  // Both reads materialize generated HTML on demand.
  'GET /api/html-pages/runs/:id/pages/:index/file',
  'GET /api/html-pages/runs/:id/pages/:index/path',
  // Raw backup archives export private records and credentials (#8772).
  'GET /api/backup/snapshots/:snapshotId/download',
  // The directory picker lists any readable host directory, not a PortOS record.
  'GET /api/scaffold/directories',
  // Status of a Topaz upscale, part of the gated host upscale workflow (#11076).
  'GET /api/video-gen/upscale/topaz/jobs/:jobId/status',
  // DCP packaging progress, reports and the package's host location.
  'GET /api/music-video/dcp/:jobId/events',
  'GET /api/music-video/:id/dcp/:artifactId/report',
  'GET /api/music-video/:id/dcp/:artifactId/location',
  // PDF export probes or launches the browser and materializes files on disk.
  'GET /api/music-video/pdf-export/availability',
  'GET /api/music-video/:id/dev-artifacts/:artifactId/pdf',
  // Uncached multi-page PDF assembly and in-memory image conversion per request.
  'GET /api/decks/:id/print.pdf',
  'GET /api/tabletop/:id/print.pdf',
  'GET /api/pipeline/series/:id/seasons/:seasonId/volume.pdf',
  'GET /api/pipeline/issues/:id/comic.pdf',
  'GET /api/pipeline/series/:id/export/interior.pdf',
  // Probes local editing media and serves a private package.
  'GET /api/music-video/:id/otio/preflight',
  'GET /api/music-video/:id/otio/:jobId/events',
  'GET /api/music-video/:id/otio/:jobId/download',
  // Active local motion-guide capture and progress.
  'GET /api/music-video/:id/scenes/:sceneId/greybox-motion',
  'GET /api/music-video/:id/scenes/:sceneId/greybox-motion/:jobId/events',
  // Shot-code render logs record the resolved host command path and full stdout/stderr.
  'GET /api/music-video/:id/shot-code/jobs/:jobId/log',
  // Discovers host applications for the code-animation runtime.
  'GET /api/code-animation/execution/blender-candidates',
  // Edit suggestions carry the director's request and the full prompt that was sent (#27861).
  'GET /api/video-timeline/projects/:id/proposals',
  'GET /api/video-timeline/releases/:id/portrait-design',
  // Spawns ffprobe/ffmpeg for local media inspection on cache misses.
  'GET /api/video-timeline/waveform',
  'GET /api/tracks/library/beats',
  // Freshly probes the exact replacement MP4 before offering storage retirement.
  'GET /api/video-timeline/projects/:id/storage/earlier',
  // Fleet reads probe host topology and fan out to paired peers (#23413).
  'GET /api/providers/fleet-host/usage',
  'GET /api/providers/fleet-peer-hosts',
  'GET /api/settings/credentials',
  // Probes the host Python runtime and lists unshared local model inventory (#24422).
  'GET /api/settings/media-share-candidates',
  // Which binaries, args and endpoints a provider can run with (#8721), and the launch wrappers' commands (#26189).
  'GET /api/providers/:id/execution-options',
  'GET /api/providers/bootstraps',
  // Masked key fingerprints, host env var names, bound origins and pool usage telemetry.
  'GET /api/providers/services/:slug/credential-pool',
  // The managed browser carries the operator's signed-in sessions and saves
  // downloads silently, so listing its pages/downloads or reading its PM2 logs
  // is operator work (#12488, #18224); browser and harness update checks belong
  // to the gated installers (#8798).
  'GET /api/browser/update-preflight',
  'GET /api/browser/downloads/:name',
  'GET /api/browser/logs',
  // Every read probes the live CDP endpoint and reports its connection details and last error (#27763).
  'GET /api/browser/health',
  // Why an agent needs the user on a signed-in tab.
  'GET /api/browser/help-requests',
  // Browser configuration includes private host filesystem paths.
  'GET /api/browser/config',
  // Filled post drafts: a picture of the signed-in account page, and each read may reconnect to its tab (#26131).
  'GET /api/music-video/:id/making-of/x-drafts',
  'GET /api/music-video/:id/publish/drafts',
  'GET /api/harnesses/update-reference',
  // The private FableLoom package an export produced.
  'GET /api/fableloom/:id/export/:jobId/download',
  // Decodes the song master with ffmpeg; the client shows a refusal as unavailable.
  'GET /api/music-video/:id/dependency-impact',
  // Extracts a shot slice from the final render with ffmpeg on cache misses; sibling POST final-preview requires host control.
  'GET /api/music-video/:id/scenes/:sceneId/final-preview',
  // Runs uncached sharp/SVG/blur image-treatment rendering (and optional WebP encoding) on every request.
  'GET /api/music-video/:id/scenes/:sceneId/image-treatment',
  // Probes the final render or shot clip with ffprobe; sibling publish-kit actions require host control.
  'GET /api/music-video/:id/publish-kit/crop-preview',
  'GET /api/music-video/:id/publish-kit/frame-source',
  'GET /api/music/code/samples/:filename',
  // Re-encodes the video with ffmpeg on every request (#13156).
  'GET /api/video-gen/history/:id/sharing-download',
  // The local recovery command checks private runner process and workspace identities.
  'GET /api/system/maintenance/runner-owner/:agentId',
  // Spawns `pm2 logs` per request or streams live PM2 output (#18224).
  'GET /api/apps/:id/logs',
  // Host runtime probes and repository inspection (#19025).
  'GET /api/humanoid-avatars/mpfb2/status',
  'GET /api/image-gen/setup/moss-install',
  'GET /api/voice/facetime/status',
  'GET /api/voice/facetime/software',
  'GET /api/voice/avatar/status',
  'GET /api/voice/avatar/callable/status',
  'GET /api/voice/avatar/callable/assets/*path',
  'GET /api/voice/realtime/status',
  'GET /api/voice/qwen3/status',
  // Nine host filesystem checks under the Auk runtime home (#24422).
  'GET /api/voice/studio/status',
  'GET /api/local-llm/conversational-gemma/status',
  // Spawns the host `mtplx forge discover` CLI and makes outbound Hugging Face lookups per request.
  'GET /api/local-llm/mtplx/models/search',
  // Live Hugging Face and Civitai searches spend stored tokens, bust caches, or write repo metadata cache.
  'GET /api/local-llm/huggingface-search',
  'GET /api/loras/suggestions',
  'GET /api/loras/search',
  'GET /api/loras/search/video',
  // Spawns bun/pm2 probes and fans out credentialed peer probes (#21365).
  'GET /api/eidoverse/world/status',
  // Host-probing, directory-creating, and path-disclosing GET routes (#21919).
  'GET /api/voice/llm/residency',
  'GET /api/image-gen/setup/check',
  'GET /api/image-gen/setup/install',
  // Both run nvidia-smi on every request on CUDA hosts.
  'GET /api/system/gpu-telemetry',
  'GET /api/system/processing',
  'GET /api/system/health/file-descriptors',
  // Each call spends a stored key or spawns a CLI, and only operator pages use them (#25250):
  // the paid ElevenLabs account listing, `agy models`, and an API provider's `/models`.
  'GET /api/writers-room/works/:id/film/elevenlabs',
  'GET /api/image-gen/agy/models',
  'GET /api/providers/:id/vision-health',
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

// Extract the normalized two-segment static prefix (`/api/<seg2>`) so mount and
// GET-route lookups jump straight to their bucket in O(1) instead of scanning
// ~300 compiled RegExps linearly on every request.
const twoSegmentPrefix = (path) => {
  if (typeof path !== 'string' || path.charCodeAt(0) !== 47) return null;
  const s1 = path.indexOf('/', 1);
  if (s1 <= 1) return null;
  const s2 = path.indexOf('/', s1 + 1);
  const end = s2 === -1 ? path.length : s2;
  if (end <= s1 + 1) return null;
  return path.slice(0, end).toLowerCase();
};

const indexByTwoSegmentPrefix = (entries, pathOf) => {
  const buckets = new Map();
  const fallback = [];
  for (const entry of entries) {
    const raw = pathOf(entry);
    const prefix = twoSegmentPrefix(raw);
    if (!prefix || prefix.includes(':') || prefix.includes('*')) {
      fallback.push(entry);
      continue;
    }
    let list = buckets.get(prefix);
    if (!list) {
      list = [];
      buckets.set(prefix, list);
    }
    list.push(entry);
  }
  return { buckets, fallback };
};

const findInIndexed = (index, path) => {
  const prefix = twoSegmentPrefix(path);
  const bucket = prefix ? index.buckets.get(prefix) : null;
  if (bucket) {
    for (const entry of bucket) {
      if (entry.pattern.test(path)) return entry;
    }
  }
  for (const entry of index.fallback) {
    if (entry.pattern.test(path)) return entry;
  }
  return null;
};

const COMPILED_GET_ROUTES = HOST_CONTROL_GET_ROUTES.map(compileRoute);
const INDEXED_GET_ROUTES = indexByTwoSegmentPrefix(COMPILED_GET_ROUTES, (entry) => entry.route.split(' ')[1]);
const COMPILED_OPERATOR_MOUNT_OPEN_READS = OPERATOR_MOUNT_OPEN_READS.map(compileRoute);

// Longest mount first, so a nested mount wins over the mount that contains it.
const COMPILED_MOUNTS = Object.keys(READ_ACCESS_BY_MOUNT)
  .map((mount) => {
    const body = mount.split('/').slice(1).map((segment) => (
      segment.startsWith(':') ? '[^/]+' : escapeRegExp(segment)
    )).join('/');
    return { mount, depth: mount.split('/').length, pattern: new RegExp(`^/${body}(?:/|$)`, 'i') };
  })
  .sort((a, b) => b.depth - a.depth);
const INDEXED_MOUNTS = indexByTwoSegmentPrefix(COMPILED_MOUNTS, (entry) => entry.mount);

// The authenticated operator releases these actions. Some routes also accept
// ordinary draft or queue updates, so check their intent after JSON parsing.
// Tool-surface guards use the entire route, including mixed-purpose routes.
const approves = (body) => body?.state === 'approved';
export const PUBLIC_ACTION_ROUTES = Object.freeze([
  ['POST /api/messages/drafts/:id/approve'],
  ['PUT /api/messages/drafts/:id', (body) => body?.status === 'approved'],
  ['POST /api/review/queue/resolve', (body) => typeof body?.id === 'string' && body.id.startsWith('drafts:')],
  ['POST /api/messages/drafts/:id/send'],
  ['POST /api/messages/newsletters/unsubscribe'],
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

/** The READ_ACCESS_BY_MOUNT key whose mount serves `path`, or null. */
export const readAccessMountFor = (path) => (
  typeof path === 'string' ? findInIndexed(INDEXED_MOUNTS, path)?.mount ?? null : null
);

/** The HOST_CONTROL_GET_ROUTES entry a GET/HEAD `method path` matches, or null. */
export const hostControlGetRouteFor = (method, path) => {
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  const verb = method.toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') return null;
  // Federation pull routes on PEER_API_SURFACE (e.g. /api/apps/quality-federation,
  // /api/brain/sync, /api/brain/reconcile/{checksum,snapshot,manifest}, /api/memory/sync)
  // enforce their own peer-pull authorization rather than host-control operator authority.
  if (isPeerApiRequestAllowed(verb, path.toLowerCase())) return null;
  return findInIndexed(INDEXED_GET_ROUTES, path)?.route ?? null;
};

const isOperatorRead = (verb, path) => {
  const lower = path.toLowerCase();
  if (isPeerApiRequestAllowed(verb, lower) || isAlwaysPublicApiPath(lower.replace(/\/+$/, ''))) return false;
  if (READ_ACCESS_BY_MOUNT[readAccessMountFor(path)] === 'operator') {
    return !COMPILED_OPERATOR_MOUNT_OPEN_READS.some((entry) => entry.pattern.test(path));
  }
  return findInIndexed(INDEXED_GET_ROUTES, path) !== null;
};

/** Whether `method path` (an Express `req.method` / `req.path`) needs operator authority. */
export const isHostControlRoute = (method, path) => {
  if (typeof method !== 'string' || typeof path !== 'string') return false;
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return isOperatorRead(verb, path);
  if (READ_METHODS.has(verb)) return false;
  const lower = path.toLowerCase();
  return isApiPath(lower) && !isOpenWriteSurface(verb, lower);
};
