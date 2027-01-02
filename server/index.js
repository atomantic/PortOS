import maintenanceRoutes from './routes/maintenance.js';
import { createInstanceAppIconRoutes } from './services/instances/instanceAppIcons.js';
import './services/databaseBootFence.js';
import express from './lib/http/index.js';
import { Server } from './lib/realtime/server.js';
import { createSocketServerOptions } from './services/bootstrap/socketOptions.js';
import { join } from 'node:path';
import { PATHS } from './lib/fileUtils.js';
import { createLazyRouter, warmLazyRouters } from './lib/lazyRouter.js';
import { scheduleModuleWarmup, stopTrackingServerModules, warmDeferredServerModules } from './lib/moduleWarmup.js';
import { defaultRequestBody } from './lib/defaultRequestBody.js';
import { isClientPage, mountAssetRoutes, mountClientDist } from './services/assetMounts.js';
import { existsSync } from 'node:fs';
import { createTailscaleServers } from '../lib/tailscale-https.js';
import { certPaths } from '../lib/certPaths.js';
import { getBuildId, getStampedIndexHtml } from './lib/buildId.js';
import { getBuildIdentity } from './lib/buildIdentity.js';
// Imported for its boot-time read: the routes that report it load lazily, possibly after a pull.
import './lib/runningVersion.js';
import { httpCompression } from './lib/httpCompression.js';
import { PORTS } from './lib/ports.js';
import { isSmokeBoot, usesInstallSidecars } from './lib/runtimeEnv.js';
import { installLocalServerKeyFetch } from './lib/localServerKeys.js';
import { installUpgradeFallback } from './lib/upgradeFallback.js';

import authRoutes from './routes/auth.js';
import { allowSocketRequest, authGate, hostControlRouteGate, publicActionRouteGate, socketAuthGate } from './services/authGate.js';
// Side-effect import (#17896): binds every late-bound service name to its module.
import './services/serviceLoaders.js';
import './services/localModelObservations.js';
import { initSocket } from './services/socket.js';
import { registerSessionRevocation } from './sessionRevocation.js';
import { remoteDesktopBroker } from './services/remoteDesktop.js';
import { revokeAllHostedSessions, revokeHostedSessionsByOwner } from './services/fableLoom/hostedSessionRegistry.js';
import { authEvents } from './services/auth.js';
import { mountEidoverseOnServer } from './services/eidoverse/eidoverseHost.js';
import { closeEidoverseProxySockets, closeEidoverseProxySocketsForSessions } from './services/eidoverse/eidoverseProxy.js';
import { bootstrapServices, runBootSequence, registerShutdownHandlers } from './services/bootstrap.js';
import { errorMiddleware } from './lib/errorHandler.js';
import { setHttpsEnabledAtBoot } from './lib/httpsState.js';
import { JSON_BODY_LIMIT } from './lib/uploadLimits.js';
import { configureTailcatIngress } from './services/tailcatIngress.js';
import { PROVIDERS_PAGE_BREADCRUMB } from './lib/navManifest.js';

// Before any service can call a local model server PortOS launched with a key.
installLocalServerKeyFetch();

const systemHealthRoutes = createLazyRouter(() => import('./routes/systemHealth.js'));
const shellBootstrapRoutes = createLazyRouter(() => import('./routes/shellBootstrap.js'));
const systemActivityRoutes = createLazyRouter(() => import('./routes/systemActivity.js'));
const managedVisitorRoutes = createLazyRouter(() => import('./routes/managedVisitors.js'));
const managedVisitorAdminRoutes = createLazyRouter(() => import('./routes/managedVisitorAdmin.js'));
const managedUntrustedRoutes = createLazyRouter(() => import('./routes/managedUntrusted.js'));
const managedUntrustedAdminRoutes = createLazyRouter(() => import('./routes/managedUntrustedAdmin.js'));
const modelComparisonRoutes = createLazyRouter(() => import('./routes/modelComparison.js'));
const modelPerformanceBenchmarkRoutes = createLazyRouter(() => import('./routes/modelPerformanceBenchmarks.js'));

const providerFallbackRoutes = createLazyRouter(() => import('./routes/providerFallbacks.js'));
const systemCapabilitiesRoutes = createLazyRouter(() => import('./routes/systemCapabilities.js'));
const gpuQuietHoursRoutes = createLazyRouter(() => import('./routes/gpuQuietHours.js'));
const systemResourcesRoutes = createLazyRouter(() => import('./routes/systemResources.js'));
const capabilitiesRoutes = createLazyRouter(() => import('./routes/capabilities.js'));
const agentContextMcpRoutes = createLazyRouter(() => import('./routes/agentContextMcp.js'));
const appsRoutes = createLazyRouter(() => import('./routes/apps/index.js'));
const workspaceContextsRoutes = createLazyRouter(() => import('./routes/workspaceContexts.js'));
const referenceReposRoutes = createLazyRouter(() => import('./routes/referenceRepos.js'));
const networkExposureRoutes = createLazyRouter(() => import('./routes/networkExposure.js'));
const logsRoutes = createLazyRouter(() => import('./routes/logs.js'));
const scaffoldRoutes = createLazyRouter(() => import('./routes/scaffold.js'));
const historyRoutes = createLazyRouter(() => import('./routes/history.js'));
const commandsRoutes = createLazyRouter(() => import('./routes/commands.js'));
const gitRoutes = createLazyRouter(() => import('./routes/git.js'));
const usageRoutes = createLazyRouter(() => import('./routes/usage.js'));
const screenshotsRoutes = createLazyRouter(() => import('./routes/screenshots.js'));
const shellRoutes = createLazyRouter(() => import('./routes/shell.js'));
const itermRoutes = createLazyRouter(() => import('./routes/iterm.js'), { featureId: 'iterm' });
const attachmentsRoutes = createLazyRouter(() => import('./routes/attachments.js'));
const clientErrorsRoutes = createLazyRouter(() => import('./routes/clientErrors.js'));
const autoFixMetricsRoutes = createLazyRouter(() => import('./routes/autoFixMetrics.js'));
const uploadsRoutes = createLazyRouter(() => import('./routes/uploads.js'));
const agentsRoutes = createLazyRouter(() => import('./routes/agents.js'));
const cosRoutes = createLazyRouter(() => import('./routes/cos.js'));
const featureAgentsRoutes = createLazyRouter(() => import('./routes/featureAgents.js'));
const memoryRoutes = createLazyRouter(() => import('./routes/memory.js'));
const userActionsRoutes = createLazyRouter(() => import('./routes/userActions.js'));
const featurePrioritiesRoutes = createLazyRouter(() => import('./routes/featurePriorities.js'));
const apiDocsRoutes = createLazyRouter(() => import('./routes/apiDocs.js'));
const browserRoutes = createLazyRouter(() => import('./routes/browser.js'));
const backupRoutes = createLazyRouter(() => import('./routes/backup.js'));
const eidoverseWorldRoutes = createLazyRouter(() => import('./routes/eidoverseWorldRoutes.js'), { featureId: 'eidoverse' });
const eidoverseTravelRoutes = createLazyRouter(() => import('./routes/eidoverseTravelRoutes.js'), { featureId: 'eidoverse' });
const databaseRoutes = createLazyRouter(() => import('./routes/database.js'));
const localLlmRoutes = createLazyRouter(() => import('./routes/localLlm.js'));
const codeReviewRoutes = createLazyRouter(() => import('./routes/codeReview.js'));
const searchRoutes = createLazyRouter(() => import('./routes/search.js'));
const dataSyncRoutes = createLazyRouter(() => import('./routes/dataSync.js'));
const instancesRoutes = createLazyRouter(() => import('./routes/instances.js'));
const settingsRoutes = createLazyRouter(() => import('./routes/settings.js'));
const updateRoutes = createLazyRouter(() => import('./routes/update.js'));
const mediaJobsRoutes = createLazyRouter(() => import('./routes/mediaJobs.js'));
const federatedMediaRoutes = createLazyRouter(() => import('./routes/federatedMedia.js'));
const peerAdministrationRoutes = createLazyRouter(() => import('./routes/peerAdministration.js'));
const peerAdminOperatorRoutes = createLazyRouter(() => import('./routes/peerAdminOperator.js'));
const humanActionRoutes = createLazyRouter(() => import('./routes/humanActions.js'));
const privacyRoutes = createLazyRouter(() => import('./routes/privacy.js'));
const dataMaintenanceRoutes = createLazyRouter(() => import('./routes/dataMaintenance.js'));
const sharingRoutes = createLazyRouter(() => import('./routes/sharing.js'));
const harnessRoutes = createLazyRouter(() => import('./routes/harnesses.js'));
const peerSyncRoutes = createLazyRouter(() => import('./routes/peerSync.js'));
const peerMediaRoutes = createLazyRouter(() => import('./routes/peerMedia.js'));
const remoteDesktopRoutes = createLazyRouter(() => import('./routes/remoteDesktop.js'));
const remoteDesktopViewerRoutes = createLazyRouter(() => import('./routes/remoteDesktopViewer.js'));
const agentActivityRoutes = createLazyRouter(() => import('./routes/agentActivity.js'));
const feedsRoutes = createLazyRouter(() => import('./routes/feeds.js'));
const catalogRoutes = createLazyRouter(() => import('./routes/catalog.js'));
const catalogSheetRoutes = createLazyRouter(() => import('./routes/catalogSheets.js'));
const tribeRoutes = createLazyRouter(() => import('./routes/tribe.js'));
const timelineRoutes = createLazyRouter(() => import('./routes/timeline.js'));
const imessageRoutes = createLazyRouter(() => import('./routes/imessage.js'), { featureId: 'imessage' });
const contactsRoutes = createLazyRouter(() => import('./routes/contacts.js'));
const signalRoutes = createLazyRouter(() => import('./routes/signal.js'), { featureId: 'signal' });
const spotifyRoutes = createLazyRouter(() => import('./routes/spotify.js'));
const youtubeRoutes = createLazyRouter(() => import('./routes/youtube.js'));
const notificationsRoutes = createLazyRouter(() => import('./routes/notifications.js'));
const brainRoutes = createLazyRouter(() => import('./routes/brain.js'));
const brainImportRoutes = createLazyRouter(() => import('./routes/brainImport.js'));
const brainResearchRoutes = createLazyRouter(() => import('./routes/brainResearch.js'));
const notesRoutes = createLazyRouter(() => import('./routes/notes.js'));
const mediaRoutes = createLazyRouter(() => import('./routes/media.js'));
const calendarRoutes = createLazyRouter(() => import('./routes/calendar.js'));
const messagesRoutes = createLazyRouter(() => import('./routes/messages.js'));
const stackerNewsRoutes = createLazyRouter(() => import('./routes/stackerNews.js'), { featureId: 'stacker-news' });
const xRoutes = createLazyRouter(() => import('./routes/x.js'), { featureId: 'x' });
const digitalTwinRoutes = createLazyRouter(() => import('./routes/digital-twin/index.js'));
const modelPersonalityRoutes = createLazyRouter(() => import('./routes/model-personality.js'));
const socialAccountsRoutes = createLazyRouter(() => import('./routes/socialAccounts.js'));
const lmstudioRoutes = createLazyRouter(() => import('./routes/lmstudio.js'));
const voiceRoutes = createLazyRouter(() => import('./routes/voice.js'));
const voicePublicRoutes = createLazyRouter(() => import('./routes/voicePublic.js'));
const insightsRoutes = createLazyRouter(() => import('./routes/insights.js'));
const stitchBrowserRoutes = createLazyRouter(() => import('./routes/stitchBrowser.js'));
const datadogRoutes = createLazyRouter(() => import('./routes/datadog.js'), { featureId: 'datadog' });
const dataManagerRoutes = createLazyRouter(() => import('./routes/dataManager.js'));
const jiraRoutes = createLazyRouter(() => import('./routes/jira.js'), { featureId: 'jira' });
const autobiographyRoutes = createLazyRouter(() => import('./routes/autobiography.js'), { featureId: 'autobiography' });
const legacyExportRoutes = createLazyRouter(() => import('./routes/legacyExport.js'));
const paletteRoutes = createLazyRouter(() => import('./routes/palette.js'));
const dashboardLayoutsRoutes = createLazyRouter(() => import('./routes/dashboardLayouts.js'));
const footageArchiveRoutes = createLazyRouter(() => import('./routes/footageArchive.js'));
const applePhotosRoutes = createLazyRouter(() => import('./routes/applePhotos.js'));
const mediaCollectionsRoutes = createLazyRouter(() => import('./routes/mediaCollections.js'));
const mediaAnnotationsRoutes = createLazyRouter(() => import('./routes/mediaAnnotations.js'));
const mediaSketchesRoutes = createLazyRouter(() => import('./routes/mediaSketches.js'));
const mediaHoldersRoutes = createLazyRouter(() => import('./routes/mediaHolders.js'));
const mediaUsageRoutes = createLazyRouter(() => import('./routes/mediaUsage.js'));
const mediaUnusedRoutes = createLazyRouter(() => import('./routes/mediaUnused.js'));
const identityRoutes = createLazyRouter(() => import('./routes/identity.js'));
// Serves both Health (`/api/meatspace/*`) and POST (`/api/meatspace/post/*`),
// so warm eagerly while either feature is enabled and skip only when both are off.
const meatspaceRoutes = createLazyRouter(() => import('./routes/meatspace.js'), { featureIds: ['health', 'post'] });
const mortallomRoutes = createLazyRouter(() => import('./routes/mortalloom.js'), { featureId: 'health' });
const reviewRoutes = createLazyRouter(() => import('./routes/review.js'));
const githubRoutes = createLazyRouter(() => import('./routes/github.js'));
const telegramRoutes = createLazyRouter(() => import('./routes/telegram.js'));
const loopsRoutes = createLazyRouter(() => import('./routes/loops.js'));
const characterRoutes = createLazyRouter(() => import('./routes/character.js'));
const toolsRoutes = createLazyRouter(() => import('./routes/tools.js'));
const dockerContainmentRoutes = createLazyRouter(() => import('./routes/dockerContainment.js'), { featureId: 'docker-containment' });
const conflictJournalRoutes = createLazyRouter(() => import('./routes/conflictJournal.js'));
const roundsRoutes = createLazyRouter(() => import('./routes/rounds.js'));
const askRoutes = createLazyRouter(() => import('./routes/ask.js'));
const moaPresetRoutes = createLazyRouter(() => import('./routes/moaPresets.js'));
const appleHealthDaysRoutes = createLazyRouter(() => import('./routes/appleHealthDays.js'), { featureId: 'health' });
const appleHealthRoutes = createLazyRouter(() => import('./routes/appleHealth.js'), { featureId: 'health' });
const avatarRoutes = createLazyRouter(() => import('./routes/avatar.js'));
const humanoidAvatarRoutes = createLazyRouter(() => import('./routes/humanoidAvatars.js'));
const imageCleanRoutes = createLazyRouter(() => import('./routes/imageClean.js'));
const genomeRoutes = createLazyRouter(() => import('./routes/genome.js'), { featureId: 'health' });
const rapidReaderRoutes = createLazyRouter(() => import('./routes/rapidReader.js'));
const imageGenRoutes = createLazyRouter(() => import('./routes/imageGen.js'));
const imageVerifierRoutes = createLazyRouter(() => import('./routes/imageVerifier.js'));
const videoGenRoutes = createLazyRouter(() => import('./routes/videoGen.js'));
const continuousVideoEpisodeRoutes = createLazyRouter(() => import('./routes/continuousVideoEpisode.js'));
const videoDownloadRoutes = createLazyRouter(() => import('./routes/videoDownload.js'));
const videoTimelineRoutes = createLazyRouter(() => import('./routes/videoTimeline.js'));
const exportReviewRoutes = createLazyRouter(() => import('./routes/exportReview/exportReview.js'));
const htmlCompositionRoutes = createLazyRouter(() => import('./routes/htmlComposition.js'));
const continuityRoutes = createLazyRouter(() => import('./routes/continuity.js'));
const productionRulesRoutes = createLazyRouter(() => import('./routes/productionRules.js'));
const creativeDirectorRoutes = createLazyRouter(() => import('./routes/creativeDirector.js'));
const creativeCommissionRoutes = createLazyRouter(() => import('./routes/creativeCommissions.js'));
const creativeSketchRoutes = createLazyRouter(() => import('./routes/creativeSketches.js'));
const gamesRoutes = createLazyRouter(() => import('./routes/games.js'));
const tabletopRoutes = createLazyRouter(() => import('./routes/tabletop.js'));
const fableLoomRoutes = createLazyRouter(() => import('./routes/fableLoom.js'));
const musicVideoRoutes = createLazyRouter(() => import('./routes/musicVideo/index.js'));
const musicVideoCharacterStyleRoutes = createLazyRouter(() => import('./routes/musicVideoCharacterStyles.js'));
const musicVideoCameoRoutes = createLazyRouter(() => import('./routes/musicVideoCameos.js'));
const spriteRoutes = createLazyRouter(() => import('./routes/sprites.js'));
const moodBoardRoutes = createLazyRouter(() => import('./routes/moodBoard.js'));
const storyboardRoutes = createLazyRouter(() => import('./routes/storyboards.js'));
const deckRoutes = createLazyRouter(() => import('./routes/decks.js'));
const explorerRoutes = createLazyRouter(() => import('./routes/explorer.js'));
const threejsModelsRoutes = createLazyRouter(() => import('./routes/threejsModels.js'));
const htmlPagesRoutes = createLazyRouter(() => import('./routes/htmlPages.js'));
const filmStylesRoutes = createLazyRouter(() => import('./routes/filmStyles.js'));
const planCoverageRoutes = createLazyRouter(() => import('./routes/film/planCoverage.js'));
const projectReviewRoutes = createLazyRouter(() => import('./routes/projectReview/projectReviews.js'));
const codeAnimationRoutes = createLazyRouter(() => import('./routes/codeAnimation.js'));
const codeAnimationExecutionRoutes = createLazyRouter(() => import('./routes/codeAnimationExecution.js'));
const imageTo3dRoutes = createLazyRouter(() => import('./routes/imageTo3d.js'));
const blenderChecksRoutes = createLazyRouter(() => import('./routes/blenderChecks.js'));
const blenderModelsRoutes = createLazyRouter(() => import('./routes/blenderModels.js'));
const worldBuilderRoutes = createLazyRouter(() => import('./routes/worldBuilder/projects.js'));
const riggingRoutes = createLazyRouter(() => import('./routes/rigging.js'), { featureId: 'rigging' });
const writersRoomRoutes = createLazyRouter(() => import('./routes/writersRoom.js'));
const universeBuilderRoutes = createLazyRouter(() => import('./routes/universeBuilder/index.js'));
const authorsRoutes = createLazyRouter(() => import('./routes/authors.js'));
const artistsRoutes = createLazyRouter(() => import('./routes/artists.js'));
const albumsRoutes = createLazyRouter(() => import('./routes/albums.js'));
const dawRoutes = createLazyRouter(() => import('./routes/daw.js'));
const tracksRoutes = createLazyRouter(() => import('./routes/tracks.js'));
const musicRoutes = createLazyRouter(() => import('./routes/music.js'));
const superColliderRoutes = createLazyRouter(() => import('./routes/superCollider.js'));
const pipelineRoutes = createLazyRouter(() => import('./routes/pipeline/index.js'));
const importerRoutes = createLazyRouter(() => import('./routes/importer.js'));
const storyBuilderRoutes = createLazyRouter(() => import('./routes/storyBuilder.js'));
const imageVideoModelsRoutes = createLazyRouter(() => import('./routes/imageVideoModels.js'));
const lorasRoutes = createLazyRouter(() => import('./routes/loras.js'));
const midiRuntimeRoutes = createLazyRouter(() => import('./routes/midiRuntime.js'));

const app = express();
const PORT = process.env.PORT || PORTS.API;
const HOST = process.env.HOST || '0.0.0.0';

// Delegates HTTPS / HTTP-mirror wiring to lib/tailscale-https.js — see there.
const { dir: CERT_DIR } = certPaths(PATHS.data);
const { server: httpServer, mirror: localHttpServer, httpsEnabled } =
  createTailscaleServers(app, { certDir: CERT_DIR, requestTimeout: 0 });
setHttpsEnabledAtBoot(httpsEnabled);

// Socket.IO with relative path support for Tailscale
const io = new Server(httpServer, createSocketServerOptions(allowSocketRequest));

// noVNC uses a standards-based WebSocket rather than Socket.IO. The broker
// accepts only short-lived session tokens issued by the authenticated API and
// forwards them to a VNC server on loopback; port 5900 is never selected from
// request input. Mount the HTTPS server and its optional loopback HTTP mirror.
remoteDesktopBroker.mountWebSocket(httpServer);
remoteDesktopBroker.mountWebSocket(localHttpServer);
registerSessionRevocation({
  authEvents,
  io,
  remoteDesktopBroker,
  revokeAllHostedSessions,
  revokeHostedSessionsByOwner,
  closeEidoverseProxySockets,
  closeEidoverseProxySocketsForSessions,
});
// Eidoverse same-origin path + root allowlist (active only after the on-demand
// host starts). Upgrade for `/ws` and `/eidoverse-host/**` on both listeners.
mountEidoverseOnServer(null, [httpServer, localHttpServer]);

// Close unclaimed upgrade sockets after a bounded timeout (replaces engine.io's
// destroyUpgrade timer so reverse proxies with slow upstreams aren't cut short).
installUpgradeFallback(httpServer);
installUpgradeFallback(localHttpServer);

// Auth gate for Socket.IO — when settings.secrets.auth.enabled is true the
// handshake must carry a valid token cookie or Authorization: Bearer header
// (set by POST /api/auth/login). No-op when auth is off.
io.use(socketAuthGate);
configureTailcatIngress({ app, io, certDir: CERT_DIR, httpsEnabled });

// Initialize socket handlers
initSocket(io);

// Build absolute paths - use centralized PATHS for data, import.meta.dirname for non-data paths
const DATA_DIR = PATHS.data;
const DATA_REFERENCE_DIR = join(import.meta.dirname, '..', 'data.reference');

// Pre-route boot: data migrations, collection schema verification, AI Toolkit
// construction + runner registration, spawner/autofixer/task-learning. Awaited
// (top-level await) because the toolkit-backed route factories below need the
// toolkit, and because migrations must land before any request can be served.
// See services/bootstrap.js for the ordering contract.
const { aiToolkit, spawnerReady } = await bootstrapServices({
  io,
  dataDir: DATA_DIR,
  dataReferenceDir: DATA_REFERENCE_DIR,
  serverDir: import.meta.dirname
});

// Middleware - allow any origin for Tailscale access
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-PortOS-Release-Render,X-PortOS-Release-Id');
  res.set('Access-Control-Allow-Credentials', 'true');
  res.set('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
// Make io available to routes
app.use(httpCompression);
app.set('io', io);

// Auth gate runs BEFORE the body parsers so unauthenticated requests to
// gated routes are rejected from the headers alone, without forcing the
// server to read and parse a 55 MB JSON body first (DoS surface).
// Public routes (login, status, health) still need a parsed body / no body,
// and they flow through to the parsers below normally. When
// settings.secrets.auth.enabled is true the gate returns 401 for everything
// except the small public set in services/authGate.js (auth status/whoami/login/
// logout + /api/system/health). No-op when auth is off.
app.use(authGate);
// Every /api write and the sensitive GETs (lib/hostControlRoutes.js) additionally
// need operator authority: a session, or a local connection on a password-free install.
app.use(hostControlRouteGate);

// Eidoverse same-origin reverse-proxy (`/eidoverse-host` + root allowlist while
// the host is active). Must sit above express.json() so
// mutating POST/PUT body streams are not consumed before proxyHttpToEidoverse pipes
// them upstream (#12068), above mountAssetRoutes so the `/eidoverse-host`
// SERVER_OWNED terminator cannot 404 proxied paths, and above the SPA fallback
// so `/version` / `/ws` are not answered with PortOS index.html.
mountEidoverseOnServer(app);

// Body limit is set slightly above the 50MB combined base64 cap enforced by sendMessageSchema
// so the Zod validation (not the body parser) is the binding constraint for attachment payloads.
// Every per-file upload cap is derived from this value — see lib/uploadLimits.js.
// Let the settings PUT schema report a consistent validation error for JSON scalars and arrays.
app.put('/api/settings', express.json({ limit: JSON_BODY_LIMIT, strict: false }));
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(defaultRequestBody);
app.use(publicActionRouteGate);

// The viewer and vendored noVNC modules are outside /api so WKWebView can load
// them without persisting the user's PortOS password. The viewer URL itself is
// gated by the one-purpose session token created below.
app.use('/remote-desktop', remoteDesktopViewerRoutes);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/avatar', avatarRoutes);
app.use('/api/humanoid-avatars', humanoidAvatarRoutes);
app.use('/api/system', systemActivityRoutes);
app.use('/api/system', systemHealthRoutes);
app.use('/api/shell', shellBootstrapRoutes);
app.use('/api/system', maintenanceRoutes);
app.use('/api/system/capabilities', systemCapabilitiesRoutes);
app.use('/api/system/gpu-quiet-hours', gpuQuietHoursRoutes);
app.use('/api/system-resources', systemResourcesRoutes);
app.use('/api/remote-desktop', remoteDesktopRoutes);
app.use('/api/capabilities', capabilitiesRoutes);
app.use('/api/agent-context', agentContextMcpRoutes);
app.use('/api/apps', appsRoutes);
app.use('/api/workspace-contexts', workspaceContextsRoutes);
app.use('/api/apps/:appId/reference-repos', referenceReposRoutes);
app.use('/api/network-exposure', networkExposureRoutes);
app.use('/api/logs', logsRoutes);
app.use('/api/scaffold', scaffoldRoutes);

// AI Toolkit routes with PortOS extensions
app.use('/api/provider-fallbacks', providerFallbackRoutes);
app.use('/api/providers/comparison', modelComparisonRoutes);
app.use('/api/models/performance/task-benchmark', modelPerformanceBenchmarkRoutes);
// Toolkit-backed routers are built on first use: their closures (localLlm, providers) are not boot-critical.
const syncProviderCatalogs = async (providers) => (await import('./services/localLlm.js')).syncLocalProviderModels({ providers });
const providerRoutes = createLazyRouter(() => import('./routes/providers.js'), { build: (module) => module.createPortOSProviderRoutes(aiToolkit, { syncProviderCatalogs }) });
const runsRoutes = createLazyRouter(() => import('./routes/runs.js'), { build: (module) => module.createPortOSRunsRoutes(aiToolkit) });
const promptsRoutes = createLazyRouter(() => import('./routes/prompts.js'), { build: (module) => module.createPortOSPromptsRoutes(aiToolkit) });
app.use('/api/providers', providerRoutes);
app.use('/api/runs', runsRoutes);
app.use('/api/prompts', promptsRoutes);

app.use('/api/history', historyRoutes);
app.use('/api/commands', commandsRoutes);
app.use('/api/git', gitRoutes);
app.use('/api/usage', usageRoutes);
app.use('/api/screenshots', screenshotsRoutes);
app.use('/api/shell', shellRoutes);
app.use('/api/iterm', itermRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/rapid-reader', rapidReaderRoutes);
app.use('/api/palette', paletteRoutes);
app.use('/api/dashboard/layouts', dashboardLayoutsRoutes);
app.use('/api/media/archive', footageArchiveRoutes);
app.use('/api/media/apple-photos', applePhotosRoutes);
app.use('/api/media/collections', mediaCollectionsRoutes);
app.use('/api/media/annotations', mediaAnnotationsRoutes);
app.use('/api/media/sketches', mediaSketchesRoutes);
app.use('/api/media/holders', mediaHoldersRoutes);
app.use('/api/media/usages', mediaUsageRoutes);
app.use('/api/media/unused', mediaUnusedRoutes);
app.use('/api/attachments', attachmentsRoutes);
app.use('/api/client-errors', clientErrorsRoutes);
app.use('/api/autofix', autoFixMetricsRoutes);
app.use('/api/backup', backupRoutes);
app.use('/api/legacy-export', legacyExportRoutes);
app.use('/api/eidoverse/world', eidoverseWorldRoutes);
app.use('/api/eidoverse/travel', eidoverseTravelRoutes);
app.use('/api/managed-visitors/v1', managedVisitorRoutes);
app.use('/api/managed-visitor-admin', managedVisitorAdminRoutes);
app.use('/api/managed-untrusted/v1', managedUntrustedRoutes);
app.use('/api/managed-untrusted-admin', managedUntrustedAdminRoutes);
app.use('/api/database', databaseRoutes);
app.use('/api/uploads', uploadsRoutes);
app.use('/api/image-clean', imageCleanRoutes);
// Run event ledger (must be before /api/agents to avoid route conflicts)
app.use('/api/agents/activity', agentActivityRoutes);
// Existing running agents routes (process management)
app.use('/api/agents', agentsRoutes);
app.use('/api/cos', cosRoutes);
app.use('/api/feature-agents', featureAgentsRoutes);
app.use('/api/feeds', feedsRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/catalog', catalogSheetRoutes);
app.use('/api/memory', memoryRoutes);
app.use('/api/tribe', tribeRoutes);
app.use('/api/user-actions', userActionsRoutes);
app.use('/api/feature-priorities', featurePrioritiesRoutes);
app.use('/api/timeline', timelineRoutes);
app.use('/api/imessage', imessageRoutes);
app.use('/api/contacts', contactsRoutes);
app.use('/api/signal', signalRoutes);
app.use('/api/spotify', spotifyRoutes);
app.use('/api/youtube', youtubeRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/brain/import', brainImportRoutes);
app.use('/api/brain/research', brainResearchRoutes);
app.use('/api/brain', brainRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/messages', messagesRoutes);
app.use('/api/stacker-news', stackerNewsRoutes);
app.use('/api/x', xRoutes);
app.use('/api/digital-twin/social-accounts', socialAccountsRoutes);
app.use('/api/meatspace/genome', genomeRoutes);
app.use('/api/digital-twin/identity', identityRoutes);
app.use('/api/digital-twin/autobiography', autobiographyRoutes);
app.use('/api/digital-twin', digitalTwinRoutes);
app.use('/api/model-personality', modelPersonalityRoutes);
app.use('/api/lmstudio', lmstudioRoutes);
app.use('/api/local-llm', localLlmRoutes);
app.use('/api/code-review', codeReviewRoutes);
// Public, externally-callable TTS surface. Mounted BEFORE the main voice
// router for readability; Express matches the more specific `/api/voice/public`
// regardless of order since `voiceRoutes` defines no `/public/*` paths. This
// mount is the only voice surface `authGate` will re-open when exposed — the
// main `/api/voice` router (config/whisper/etc.) stays fully gated.
app.use('/api/voice/public', voicePublicRoutes);
app.use('/api/voice', voiceRoutes);
app.use('/api/api-docs', apiDocsRoutes);
app.use('/api/browser', browserRoutes);
app.use('/api/data', dataManagerRoutes);
app.use('/api/datadog', datadogRoutes);
app.use('/api/jira', jiraRoutes);
app.use('/api/apple-health', appleHealthDaysRoutes);
app.use('/api/health', appleHealthRoutes);
app.use('/api/insights', insightsRoutes);
app.use('/api/stitch-browser', stitchBrowserRoutes);
app.use('/api/instances', instancesRoutes);
app.use('/api/sync', dataSyncRoutes);
app.use('/api/meatspace', meatspaceRoutes);
app.use('/api/mortalloom', mortallomRoutes);
app.use('/api/review', reviewRoutes);
app.use('/api/human-actions', humanActionRoutes);
app.use('/api/github', githubRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/telegram', telegramRoutes);
app.use('/api/update', updateRoutes);
app.use('/api/loops', loopsRoutes);
app.use('/api/character', characterRoutes);
app.use('/api/tools', toolsRoutes);
app.use('/api/image-gen', imageGenRoutes);
app.use('/api/image-verifier', imageVerifierRoutes);
app.use('/api/video-gen', videoGenRoutes);
app.use('/api/continuous-video', continuousVideoEpisodeRoutes);
app.use('/api/devtools/video-download', videoDownloadRoutes);
app.use('/api/video-timeline', videoTimelineRoutes);
app.use('/api/export-reviews', exportReviewRoutes);
app.use('/api/html-composition', htmlCompositionRoutes);
app.use('/api/media-jobs', mediaJobsRoutes);
app.use('/api/federation/media/v1', federatedMediaRoutes);
app.use('/api/federation/admin/v1', peerAdministrationRoutes);
app.use('/api/peer-administration', peerAdminOperatorRoutes);
app.use('/api/continuity', continuityRoutes);
app.use('/api/production-rules', productionRulesRoutes);
app.use('/api/creative-director', creativeDirectorRoutes);
app.use('/api/creative-commission', creativeCommissionRoutes);
app.use('/api/creative-sketches', creativeSketchRoutes);
app.use('/api/games', gamesRoutes);
app.use('/api/tabletop', tabletopRoutes);
app.use('/api/fableloom', fableLoomRoutes);
// Before the project router so `/character-styles` is not read as a project id.
app.use('/api/music-video/character-styles', musicVideoCharacterStyleRoutes);
app.use('/api/music-video', musicVideoCameoRoutes);
app.use('/api/music-video', musicVideoRoutes);
app.use('/api/sprites', spriteRoutes);
app.use('/api/mood-boards', moodBoardRoutes);
app.use('/api/storyboards', storyboardRoutes);
app.use('/api/decks', deckRoutes);
app.use('/api/explorer', explorerRoutes);
app.use('/api/threejs-models', threejsModelsRoutes);
app.use('/api/html-pages', htmlPagesRoutes);
app.use('/api/film-styles', filmStylesRoutes);
app.use('/api/plan-coverage', planCoverageRoutes);
app.use('/api/project-reviews', projectReviewRoutes);
app.use('/api/code-animation/execution', codeAnimationExecutionRoutes);
app.use('/api/code-animation', codeAnimationRoutes);
app.use('/api/image-to-3d', imageTo3dRoutes);
app.use('/api/blender-checks', blenderChecksRoutes);
app.use('/api/blender-models', blenderModelsRoutes);
app.use('/api/world-builder', worldBuilderRoutes);
app.use('/api/rigging', riggingRoutes);
app.use('/api/privacy', privacyRoutes);
app.use('/api/writers-room', writersRoomRoutes);
app.use('/api/universe-builder', universeBuilderRoutes);
app.use('/api/authors', authorsRoutes);
app.use('/api/artists', artistsRoutes);
app.use('/api/albums', albumsRoutes);
app.use('/api/tracks', tracksRoutes);
app.use('/api/daw', dawRoutes);
app.use('/api/music/supercollider', superColliderRoutes);
app.use('/api/docker-containment', dockerContainmentRoutes);
app.use('/api/music', musicRoutes);
app.use('/api/pipeline', pipelineRoutes);
app.use('/api/conflict-journal', conflictJournalRoutes);
app.use('/api/importer', importerRoutes);
app.use('/api/story-builder', storyBuilderRoutes);
app.use('/api/image-video/models', imageVideoModelsRoutes);
app.use('/api/loras', lorasRoutes);
app.use('/api/data-maintenance', dataMaintenanceRoutes);
app.use('/api/sharing', sharingRoutes);
app.use('/api/rounds', roundsRoutes);
app.use('/api/midi-runtime', midiRuntimeRoutes);
app.use('/api/harnesses', harnessRoutes);
app.use('/api/peer-sync', peerSyncRoutes);
app.use('/api/peer-media', peerMediaRoutes);
app.use('/api/ask', askRoutes);
app.use('/api/moa-presets', moaPresetRoutes);


// Asset static mounts, then a terminating 404 for every server-owned prefix so
// an extensionless `/data/…` or a mistyped `/api/…` can no longer fall through
// to the SPA fallback below and be answered with index.html and a 200 (#4688).
// Both lists live in lib/assetRoutePrefixes.js, which `server/test/guards/repo/dev-proxy-drift.test.js`
// reads as data. This call also terminates unmatched API requests, so API
// routers must be registered before it. The drift guard holds that ordering.
app.use('/instance-icon', createInstanceAppIconRoutes());
mountAssetRoutes(app);

// Serve built client UI (production mode — no Vite dev server needed)
const CLIENT_DIST = join(import.meta.dirname, '..', 'client', 'dist');
if (existsSync(CLIENT_DIST)) {
  // Hashed `/assets/**` as immutable, the rest of dist/ revalidated per load,
  // and no index short-circuit on `/` — that path has to reach the splat
  // handler below so the meta-tag injection runs. See services/assetMounts.js.
  mountClientDist(app, CLIENT_DIST);
  // SPA fallback: serve index.html for page navigations only
  // Skip asset requests (.js, .css, etc.) so stale chunk requests get a proper 404
  // instead of index.html with text/html MIME type. We serve the stamped HTML
  // string (with <meta name="portos-build-id"> injected) instead of sendFile
  // so the bundled JS can read its own build id at boot. Re-read per request —
  // a `npm run build` between server start and the request rewrites index.html
  // with new chunk filenames; a stale snapshot would tell the browser to load
  // chunks that no longer exist on disk.
  app.get('/{*splat}', (req, res, next) => {
    if (!isClientPage(req.path)) {
      return next();
    }
    // index.html embeds the current build's hashed asset filenames. After a
    // rebuild + restart, a browser still holding a cached copy would point at
    // chunks that no longer exist on disk (the `index-CwBEDqDF.css` class of
    // 404). `no-cache` lets the browser keep the file but forces an etag
    // revalidation on every navigation, so a fresh build is picked up on the
    // very next request without a hard refresh.
    res.set('Cache-Control', 'no-cache');
    const stampedIndexHtml = getStampedIndexHtml();
    if (stampedIndexHtml) {
      res.type('html').send(stampedIndexHtml);
    } else {
      res.sendFile(join(CLIENT_DIST, 'index.html'));
    }
  });
  console.log(`📦 Serving built UI from client/dist (build ${getBuildId()})`);
}

// 404 handler (API routes that didn't match)
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    code: 'NOT_FOUND'
  });
});

// Error middleware (must be last)
app.use(errorMiddleware);

// Warm the build-identity cache (one git spawn, no output) so the boot banner
// and the first socket handshake read it synchronously rather than waiting on
// git (#4694). Fire-and-forget and outside the request lifecycle, so it carries
// its own catch; nothing downstream depends on when it lands.
getBuildIdentity().catch((err) => console.error(`❌ Build identity probe failed: ${err.message}`));

// Install shutdown handlers before advertising readiness to the smoke parent.
registerShutdownHandlers({ io, httpServer, localHttpServer });
if (isSmokeBoot() && process.send) {
  httpServer.once('listening', () => {
    // The smoke binds port 0 (#12543); report the port the kernel assigned.
    process.send({ type: 'portos:smoke-ready', port: httpServer.address()?.port });
  });
}

// Shrink the window in which a checkout update can mix module revisions.
// Early requests still use their router's shared first-load promise.
// Feature gating reads stored overrides, group toggles, and registry defaults
// without running detectors — probes like rigging's Blender import run on
// request only, and config detectors would import the very feature services
// warmup is skipping. Untouched detector-backed features and corrupt settings
// fail open so auto-enabled features keep mixed-revision protection.
scheduleModuleWarmup(httpServer, async ({ signal } = {}) => {
  const [{ getSettingsWithStatus }, { shouldWarmInstanceFeature }] = await Promise.all([
    import('./services/settings.js'),
    import('./lib/instanceFeatureRegistry.js'),
  ]);
  if (signal?.aborted) return;
  const { corrupt, settings } = await getSettingsWithStatus().catch((error) => {
    console.error(`❌ Warmup settings read failed: ${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')}`);
    return { corrupt: true, settings: {} };
  });
  if (signal?.aborted) return;
  const isFeatureEnabled = (featureId) => shouldWarmInstanceFeature(featureId, settings, { corrupt });
  await warmLazyRouters({ isFeatureEnabled, signal });
  if (signal?.aborted) return;
  const { warmMediaBootHooks, warmOtherBootHooks } = await import('./services/bootHooks.js');
  await warmMediaBootHooks({ isFeatureEnabled, signal });
  if (signal?.aborted) return;
  await warmOtherBootHooks({ signal });
  if (signal?.aborted) return;
  await warmDeferredServerModules({ signal });
}, { onDone: stopTrackingServerModules });

// Post-route boot: background service inits + schedulers, then the ordered
// instance/sync/media-queue/DB chain that ends in httpServer.listen(). Not
// awaited — boot proceeds in the background and any fatal step exits the
// process itself. See services/bootstrap.js.
if (!usesInstallSidecars()) {
  console.log('⏭️ Shared runner, browser, Whisper, JEV, llama-server, Splash, mkserve, realtime voice and Slotstream are disabled by default on this isolated server. Set PORTOS_SHARED_SIDECARS=1 to opt in.');
}
runBootSequence({ io, httpServer, localHttpServer, httpsEnabled, port: PORT, host: HOST, spawnerReady });

// Opt-in listener only: restores host configuration without generating tokens.
// The boot smoke (#8343) opens no listener beyond the API server it probes.
if (!isSmokeBoot()) {
  // Local runtime probes and public release metadata only; no installer or AI calls.
  import('./services/runtimeUpdateReview.js').then(({ startRuntimeUpdateReview }) => startRuntimeUpdateReview())
    .catch((err) => console.error(`❌ Runtime update checks could not start: ${err.message}`));
  // Event-driven notifications for parked Music Video runs (#10156); zero provider calls.
  import('./services/musicVideo/attentionNotifier.js').then(({ initMusicVideoAttentionNotifier }) => initMusicVideoAttentionNotifier())
    .catch((err) => console.error(`❌ Music video attention notifier could not start: ${err.message}`));
  // Reminders for scheduled human action steps (Brain threads); zero provider calls.
  import('./services/humanActionReminders.js').then(({ initHumanActionReminders }) => initHumanActionReminders())
    .catch((err) => console.error(`❌ Human action reminders could not start: ${err.message}`));
  // Sends the approved message drafts the user gave a time; zero provider calls.
  import('./services/messageScheduledSends.js').then(({ initMessageScheduledSends }) => initMessageScheduledSends())
    .catch((err) => console.error(`❌ Scheduled message sends could not start: ${err.message}`));
  // The notification for captures that need a decision; zero provider calls.
  import('./services/brain/captureReviewAlert.js').then(({ initCaptureReviewAlert }) => initCaptureReviewAlert())
    .catch((err) => console.error(`❌ Capture review notification could not start: ${err.message}`));
  // Opt-in (Start with PortOS): replays the saved llama-server launch line; a local process start, no model call.
  import('./services/llamaServerAutoStart.js').then(({ autoStartLlamaServer }) => autoStartLlamaServer())
    .catch((err) => console.error(`❌ llama-server auto-start could not load: ${err.message}`));
  import('./services/fleetLlmHost.js').then(({ startFleetLlmHost, describeFleetHostError }) => startFleetLlmHost().catch((err) => {
    console.error(`❌ Dedicated model host listener could not start (${describeFleetHostError(err)}); open ${PROVIDERS_PAGE_BREADCRUMB} → Model host setup.`);
  }))
    .catch((err) => console.error(`❌ Dedicated model host listener could not load: ${err.message}`));
  // Local file scan only (no provider calls): keeps each provider app's own usage
  // history (Claude Code, Codex, Grok) current for the Usage report and peers
  // even when the usage page is never opened.
  import('./services/nativeUsageHistory.js').then(({ startNativeUsageRefresh }) => startNativeUsageRefresh())
    .catch((err) => console.error(`❌ Native usage history refresh could not start: ${err.message}`));
}
