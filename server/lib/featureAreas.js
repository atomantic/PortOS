// Catalog of PortOS feature areas: which routes, nav sections and source globs belong to which area, so usage can be turned into a priority tier per area.
//
// Pure data and lookups, no I/O (same shape as navManifest.js and instanceFeatureRegistry.js). An area is optional
// when it carries an `instanceFeatureId` (a Settings > Features toggle owns it). Platform essentials keep a
// P2 learned floor regardless of visits.
//
// Resolution rules:
//   - `areaForNavPath` tries the longest `navPathPrefixes` match, then the nav command's `feature`, then its
//     section via `navSections`; a path no area owns is `null`.
//   - `areasForFile` returns every area whose `codeGlobs` match a repo-relative path. A file in no area is shared
//     code. Globs of two areas must not claim the same tracked file (guarded in featureAreaCatalog.test.js): an audit
//     drops a dormant area by subtracting its globs, which would take a shared file away from the other area too.
//
// path.posix.matchesGlob matches case-insensitively on macOS and Windows but case-sensitively on Linux, so a glob must
// give the same answer either way: no letter ranges (`[A-Z]`), and carve a sibling out with `!(Prefix*)` instead.
//
// API traffic is deliberately NOT a field here: dashboard widgets and sidebar badges call most feature APIs on every
// load, and a password-free install cannot tell an agent's request from a human's. Usage is page dwell on a nav route.
//
// test/guards/repo/featureAreaCatalog.test.js is the contract: every nav path resolves, every instance feature has an area (or is listed in
// INSTANCE_FEATURES_WITHOUT_AREA), every glob still matches a tracked file, and feature-layer directories
// are either owned or explicitly shared.
import { posix } from 'node:path';
import { getNavCommandForPath } from './navManifest.js';

const area = ({ navSections = [], navPathPrefixes = [], codeGlobs, ...rest }) => Object.freeze({
  ...rest,
  navSections: Object.freeze([...navSections]),
  navPathPrefixes: Object.freeze([...navPathPrefixes]),
  codeGlobs: Object.freeze([...codeGlobs]),
});

// `cos-task-templates` is a form toggle inside Chief of Staff with no code of its own to rank.
export const INSTANCE_FEATURES_WITHOUT_AREA = Object.freeze(['cos-task-templates']);

// Feature-layer directories intentionally used across areas. Add a reason when introducing a shared directory.
export const SHARED_CODE_DIRS = Object.freeze({
  'server/services/mediaPlacement': 'Files an upload from the media routes onto a Music Video or Film shot.',
  'server/services/portosMetrics': 'Builds the PortOS Metrics report read by Insights, agents and the Persistent Mind; only its Stitch reporter belongs to the stitch-loop area.',
  'client/src/components/featureUsage': 'Records page dwell across all ranked areas.',
  'client/src/components/graphCanvas': 'Provides canvas and drag controls for several graph editors.',
  'client/src/components/greebles': 'Provides theme-aware canvas telemetry instruments across dashboard, health, CoS, usage, and federation views.',
  'client/src/components/icons': 'Provides icons to the entire client.',
  'client/src/components/install': 'Provides runtime installation dialogs across creation and provider pages.',
  'client/src/components/integrations': 'Shares integration management UI between DataDog and Jira.',
  'client/src/components/micrographics': 'Provides miniature chart primitives to multiple surfaces.',
  'client/src/components/shotStudio': 'Shares visual take bins, cut-window offset scrubbing, and shot preview controls between Film and Music Video.',
  'client/src/components/videoEditor': 'Shares the timeline workspace and recording controls between Film and Music Video.',
  'client/src/components/ui': 'Provides reusable UI primitives across the client.',
  'server/services/optionalRuntimes': 'Provisions locked on-demand runtimes for messaging and remote desktop.',
  'server/services/promptRunner': 'Runs prompts for consumers across feature areas.',
  'server/services/socket': 'Bridges realtime events from multiple feature areas.',
  'server/services/tuiPromptRunner': 'Runs terminal-provider prompts for multiple feature areas.',
});

// Single feature-layer files intentionally shared across areas. Add a reason when introducing one.
export const SHARED_CODE_FILES = Object.freeze({
  'server/routes/clientErrors.js': 'Collects browser-side error reports from every client page.',
  'server/routes/commands.js': 'Executes host and PM2 commands across developer and system views.',
  'server/routes/featurePriorities.js': 'Serves priority tiers and records focused page dwell across all ranked areas.',
  'server/routes/logs.js': 'Streams PM2 logs for registered processes across areas.',
  'server/routes/palette.js': 'Serves the global command palette manifest and dispatches palette actions.',
  'server/routes/tools.js': 'Manages the onboard tools registry shared across agent surfaces.',
  'client/src/routes/lazyDomainRoutes.jsx': 'Wraps the domain route modules in lazy loading with a shell-shaped Suspense boundary for App.jsx.',
  'client/src/routes/RedirectWithSearch.jsx': 'Preserves query and hash on hand-written redirects across App.jsx and route modules.',
  'server/sockets/logs.js': 'Streams PM2 logs per socket for registered processes across areas.',
  'server/sockets/processes.js': 'Shares one PM2 process sampling loop across socket viewers.',
  'client/src/pages/NotFound.jsx': 'Renders the catch-all 404 route for every unmatched path.',
  'client/src/services/actionFeedback.js': 'Marks pending action buttons and counts in-flight requests for every client request.',
  'client/src/services/apiAppShell.js': 'Serves the always-mounted application shell reads and actions.',
  'client/src/services/apiBatch.js': 'Batch-fetches records by id through list routes for any client service.',
  'client/src/services/apiBlenderFilm.js': 'Builds the Blender film API shared by Music Video and Code Animation.',
  'client/src/services/apiTakeRepairPins.js': 'Reads and writes the take repair pins shared by Film and Music Video shots.',
  'client/src/services/apiCommands.js': 'Dispatches CLI commands for developer and system views.',
  'client/src/services/apiCore.js': 'Provides the request layer every client API module builds on.',
  'client/src/services/apiDownload.js': 'Reads binary export attachments for any feature page.',
  'client/src/services/apiNavNames.js': 'Loads sidebar sub-nav names and app navigation metadata across feature areas.',
  'client/src/services/apiPlanCoverage.js': 'Calls the read-only Plan coverage API shared by the Film and Music Video editors.',
  'client/src/services/apiSystem.js': 'Groups system, usage, update and settings-slice calls consumed by several areas.',
  'client/src/services/appUrls.js': 'Computes candidate launch URLs for apps from page context.',
  'client/src/services/databaseStatus.js': 'Tracks PostgreSQL availability across HTTP and socket error channels for the global outage banner.',
  'client/src/services/domIndex.js': 'Indexes interactable DOM elements for voice accessibility mode on every page.',
  'client/src/services/executionSelectionCache.js': 'Hands a saved execution selection to model hooks while provider lists refresh.',
  'client/src/services/navReadInvalidation.js': 'Clears shared nav read snapshots when record events make them stale.',
  'client/src/services/shellBootstrap.js': 'Shares the initial shell response with its live owners at startup.',
  'client/src/services/socket.js': 'Owns the shared Socket.IO connection used by every realtime feature.',
  'client/src/services/socketWriteOrigin.js': 'Tags a write with its originating tab so the change broadcast is not refetched there.',
  'client/src/services/staleBuildToast.jsx': 'Shows a sticky toast when the server build differs from the client build.',
  'client/src/services/uiInteract.js': 'Executes voice ui_click, ui_fill and ui_select commands against the live DOM.',
});

const LOCAL_RUNTIME_SETTINGS_COMPONENTS = [
  'HardwareLlmRecommendation*',
  'LlamaServerCard*',
  'LocalLlmBackendCard*',
  'LocalLlmRuntimesView*',
  'LocalPersistentMindSetupCard*',
  'Mtplx*',
  'RuntimeServersCard*',
  'SlotstreamServerCard*',
  'SpecDecodeWeightRow*',
  'localRuntimeDescriptors*',
  'useRuntimeDownloadProgress*',
];

export const FEATURE_AREAS = Object.freeze([
  // Optional areas: one per instance feature that owns code.
  area({
    id: 'post', label: 'POST', instanceFeatureId: 'post',
    codeGlobs: [
      'server/lib/post/**',
      'server/lib/db/schema/post.js',
      'server/routes/meatspacePost*',
      'server/services/meatspace/meatspacePost*',
      'server/services/meatspace/meatspacePostMemory/**',
      'server/services/{postActivityStreak,postRunDb,postRunStore,postTrainingLogStore}*',
      'client/src/pages/Post.jsx',
      'client/src/components/meatspace/post/**',
      'client/src/components/meatspace/tabs/PostTab.jsx',
      'client/src/lib/post!(gres*)',
      'client/src/services/apiPostFunnel.js',
    ],
  }),
  area({
    id: 'stitch-loop', label: 'Stitch Loop reporting', instanceFeatureId: 'stitch-loop',
    codeGlobs: [
      'server/services/portosMetrics/stitchReporting*',
      'server/runtimes/stitch/**',
    ],
  }),
  area({
    id: 'autobiography', label: 'Autobiography', instanceFeatureId: 'autobiography',
    codeGlobs: [
      'server/{routes,services}/autobiography*',
      'client/src/components/digital-twin/tabs/AutobiographyTab.jsx',
    ],
  }),
  area({
    id: 'datadog', label: 'DataDog', instanceFeatureId: 'datadog',
    codeGlobs: [
      'server/{routes,services}/datadog*',
      'client/src/pages/DataDog.jsx',
      'client/src/components/apps/tabs/DatadogTab.jsx',
    ],
  }),
  area({
    id: 'jira', label: 'JIRA', instanceFeatureId: 'jira',
    codeGlobs: [
      'server/{lib,routes,services}/jira*',
      'client/src/pages/Jira*',
      'client/src/services/apiJira.js',
      'client/src/components/apps/JiraConfigPanel.jsx',
      'client/src/components/apps/tabs/JiraTab.jsx',
      'scripts/ops/jira-*',
    ],
  }),
  area({
    id: 'eidoverse', label: 'Eidoverse', instanceFeatureId: 'eidoverse',
    codeGlobs: [
      'server/{lib,routes,services}/eidoverse*',
      'server/lib/eidoverse/**',
      'server/services/eidoverse*/**',
      'server/sockets/eidoverse*',
      'client/src/pages/Eidoverse*',
      'client/src/components/eidoverse/**',
      'client/src/components/musicVideo/EidoverseVideoPanel.jsx',
      'client/src/{lib,hooks}/{eidoverse,useEidoverse}*',
      'scripts/eidoverse*',
      'scripts/lib/eidoverse*',
    ],
  }),
  area({
    id: 'decision-classifiers', label: 'Decision classifiers', instanceFeatureId: 'decision-classifiers',
    navPathPrefixes: ['/models/decision-classifiers'],
    codeGlobs: [
      'server/{lib,services}/jev*',
      'server/{lib,services}/layaMlx*',
      'server/lib/decisionClassifiers*',
      'server/lib/decisionClassifiers/**',
      'client/src/components/models/{Jev,LayaMlx,DecisionClassifiers}*',
      'client/src/lib/jev*',
      'scripts/{jev-corpus,setup-jev}.js',
      'scripts/ml/*{jev,laya}*',
    ],
  }),
  area({
    id: 'gsd', label: 'GSD', instanceFeatureId: 'gsd',
    codeGlobs: [
      'server/routes/gsd*',
      'server/services/gsd*',
      'client/src/components/gsd/**',
      'client/src/components/{apps,cos}/tabs/Gsd*',
      'client/src/services/apiGSD.js',
    ],
  }),
  area({
    id: 'health', label: 'Health (MeatSpace)', instanceFeatureId: 'health',
    codeGlobs: [
      'server/lib/{meatspace,appleHealth,genome,curatedGenome}*',
      'server/routes/meatspace!(Post*)',
      'server/routes/{appleHealth,genome,mortalloom}*',
      'server/services/meatspace/!(meatspacePost*)',
      'server/services/{appleHealth,clinvar,epigenetic,genome,mortalLoom}*',
      'server/services/mortalLoom/**',
      'client/src/pages/MeatSpace.jsx',
      'client/src/components/meatspace/!(post|tabs)',
      'client/src/components/meatspace/tabs/!(PostTab*)',
      'client/src/components/meatspace/tabs/*/**',
      'client/src/components/{MortalLoomBanner,DeathClockCountdown,useDeathClock}*',
      'client/src/components/dashboard/builtins/MeatSpaceStreakWidget.jsx',
      'client/src/components/settings/MortalLoomTab.jsx',
      'client/src/components/insights/GenomeHealthTab.jsx',
      'client/src/services/api{Health,Meatspace,MortalLoom}.js',
    ],
  }),
  area({
    id: 'iterm', label: 'iTerm2 sessions', instanceFeatureId: 'iterm',
    navPathPrefixes: ['/shell/iterm'],
    codeGlobs: [
      'server/{lib,routes,services,sockets}/iterm*',
      'client/src/components/shell/{Iterm*,useItermSession}*',
    ],
  }),
  area({
    id: 'rigging', label: 'Rigging', instanceFeatureId: 'rigging',
    codeGlobs: [
      'server/{lib,routes}/rigging*',
      'server/{lib,services}/rigging/**',
      'client/src/components/settings/RiggingRuntimeCard.jsx',
      'client/src/lib/rigging*',
      'client/src/services/apiRigging.js',
      'scripts/ml/*rigging*',
    ],
  }),
  area({
    id: 'docker-containment', label: 'Docker containment', instanceFeatureId: 'docker-containment',
    codeGlobs: [
      'server/{lib,routes,services}/dockerContainment*',
      'server/lib/dockerContainment/**',
      'client/src/components/settings/{DockerContainmentCard.jsx,DockerContainmentSettings.jsx,dockerContainmentForm.js}',
      'client/src/services/apiDockerContainment.js',
    ],
  }),
  area({
    id: 'facetime', label: 'FaceTime Audio', instanceFeatureId: 'facetime',
    codeGlobs: [
      'server/services/voice/facetimeBridge*',
      'server/native/facetime-ax/**',
      'scripts/setup-facetime.js',
      'client/src/pages/VoiceCallHost.jsx',
      'client/src/components/settings/voice/VoiceFaceTimeSection.jsx',
    ],
  }),
  area({
    id: 'imessage', label: 'iMessage', instanceFeatureId: 'imessage',
    codeGlobs: [
      'server/{routes,services}/imessage*',
      'client/src/components/messages/IMessage*',
    ],
  }),
  area({
    id: 'signal', label: 'Signal', instanceFeatureId: 'signal',
    codeGlobs: [
      'server/{lib,routes,services}/signal*',
      'client/src/components/messages/Signal*',
    ],
  }),
  area({
    id: 'x', label: 'X', instanceFeatureId: 'x',
    codeGlobs: [
      'server/{routes,services}/x.*',
      'server/lib/x/**',
      'server/services/x/**',
      'server/services/xBrowser*',
      'server/{lib,services}/xSaved*',
      'server/services/xSaved/**',
      'client/src/components/x/**',
      'server/integrations/x/**',
      'server/lib/xPostMedia*',
      'server/lib/db/schema/x.js',
      'client/src/pages/X.jsx',
      'client/src/services/apiX.js',
    ],
  }),
  area({
    id: 'stacker-news', label: 'Stacker News', instanceFeatureId: 'stacker-news',
    codeGlobs: [
      'server/{routes,services}/stackerNews*',
      'server/integrations/stackerNews/**',
      'server/lib/db/schema/stackerNews.js',
      'client/src/pages/StackerNews.jsx',
      'client/src/services/apiStackerNews.js',
    ],
  }),

  // Always-installed areas.
  area({
    id: 'dashboard', label: 'Dashboard', navPathPrefixes: ['/', '/dashboard'],
    platformEssential: true,
    codeGlobs: [
      'server/routes/{dashboardLayouts,dailyDriver}*',
      'server/services/{activeProcessing,dashboardEvents,dashboardLayouts}*',
      'client/src/pages/Dashboard*',
      'client/src/services/apiDashboard.js',
      'client/src/components/dashboard/!(builtins|widgets)',
      'client/src/components/dashboard/widgets/**',
      'client/src/components/dashboard/builtins/!(MeatSpaceStreakWidget*)',
    ],
  }),
  area({
    id: 'sync', label: 'Federation and sync', navPathPrefixes: ['/sync', '/peers', '/instances'],
    platformEssential: true,
    codeGlobs: [
      'server/routes/{conflictJournal,dataSync,federatedMedia,instances,peer}*',
      'server/services/{conflictJournal,dataSync,federatedMedia,instances,peer,recordMerge,sync,tailcat}*',
      'server/services/{dataSync,federatedMedia,instances,peer}/**',
      'server/lib/{federatedMedia,federation,sync}*',
      'server/lib/peer/**',
      'client/src/pages/{Instances,SyncView}*',
      'client/src/services/api{Instances,PeerSync,SyncReview}.js',
      'client/src/components/{federatedMedia,instances,sync}/**',
      'client/src/components/{MediaImage,useSharingNotifications}*',
    ],
  }),
  area({
    id: 'system', label: 'System resources',
    platformEssential: true,
    navPathPrefixes: ['/system-resources', '/system/resources', '/system-health', '/import'],
    codeGlobs: [
      'server/services/folderAccessHealth.js',
      'server/routes/{gpuQuietHours,maintenance,systemActivity,systemCapabilities,systemHealth,systemResources}*',
      'server/services/{gpuReservation,gpuQuietHours,healthAlert,healthCritical,maintenance,systemActivity,systemHealth,systemResources}*',
      'server/lib/systemResources*',
      'client/src/pages/SystemHealth*',
      'client/src/components/system-resources/**',
      'client/src/components/{MaintenanceBanner,NetworkSetupGuide}*',
    ],
  }),
  area({
    id: 'music-video', label: 'Music video',
    navPathPrefixes: ['/music-video'],
    codeGlobs: [
      'server/routes/{musicVideo,filmRoutes,filmStyles,continuousVideoEpisode}*',
      'server/routes/musicVideo/**',
      'server/lib/{musicVideo,shot,previousShotNote}*',
      'server/lib/musicVideo/**',
      'server/lib/shotTest/**',
      'server/services/{musicVideo,previz}*',
      'server/services/musicVideo/**',
      'server/services/film/**/!(filmTakeHook*).*',
      'server/services/devArtifacts/**',
      'client/src/components/devArtifacts/**',
      'server/services/audioMidiTranscription*',
      'client/src/pages/MusicVideo*',
      'client/src/pages/useOpenMusicVideoProject*',
      'client/src/routes/MusicVideoRoutes.jsx',
      'client/src/components/musicVideo/!(EidoverseVideoPanel*)',
      'client/src/components/musicVideo/*/**',
      'client/src/{hooks,lib}/{useMusicVideo,musicVideo,useFilm,filmLook,shot}*',
      'client/src/services/apiMusicVideo*.js',
    ],
  }),
  area({
    id: 'film', label: 'Film',
    navPathPrefixes: ['/film'],
    codeGlobs: [
      'server/routes/film/**',
      'server/routes/filmBundle*',
      'server/lib/film/**',
      'server/services/writersRoom/film*',
      'server/services/writersRoom/filmBundle/**',
      'server/services/writersRoom/film/**',
      'client/src/pages/Film*',
      'client/src/components/film/**',
      'client/src/components/shotTest/**',
      'client/src/lib/filmScript*',
      'client/src/lib/{filmClipLanes,filmLibrarySummary,filmShotPrompt}*',
      'server/services/film/filmTakeHook*',
      'client/src/services/apiFilmDevelopment.js',
      'client/src/services/apiFilm.js',
      'server/services/filmLook/**',
      'client/src/services/apiFilmStyles.js',
      // Request review on Film and Music Video projects.
      'server/{routes,lib,services}/projectReview/**',
      'client/src/components/projectReview/**',
      'client/src/services/apiProjectReviews.js',
    ],
  }),
  area({
    id: 'media-gen', label: 'Media generation',
    navPathPrefixes: ['/media', '/video', '/html-pages', '/code-animation', '/sprites', '/3d', '/world-builder'],
    codeGlobs: [
      'server/routes/{image,media,video,htmlPages,htmlComposition,codeAnimation,sprites,threejs,loras,runwayCreative,footageArchive}*',
      'server/routes/videoGen/**',
      'server/lib/{mediaModels,threejs,codeAnimation,grok,footageArchive,video,image}/**',
      'server/services/footageArchive/**',
      'server/lib/{media,threejs,sprite,html,lora,flux,runway,higgsfield,grok,fal,photoreal}*',
      'server/services/{image,media,video,htmlPages,codeAnimation,lora,sprite,threejs,runway,higgsfield,fal,grok}*',
      'server/services/{imageGen,imageTo3d,mediaCollections,mediaJobQueue,mediaJobRetry,mediaAssetIndex,mediaPrompt,videoGen,videoInspection,videoTimeline,htmlPages,htmlComposition,codeAnimation,sprites,threejsModels,blenderModels,blenderWorkspace,generatedPreview,runwayCreative}/**',
      'server/services/blenderInstaller*',
      // Export review judges a Media History export, shared by Film cuts and Music Video finals.
      'server/{routes,services}/exportReview/**',
      'client/src/components/exportReview/**',
      'client/src/services/apiExportReview.js',
      'server/routes/blenderModels*',
      'server/{lib,routes,services}/worldBuilder/**',
      'client/src/{lib/worldBuilder,pages/WorldBuilder,routes/WorldBuilderRoutes,services/apiWorldBuilder}*',
      'client/src/components/worldBuilder/**',
      'server/{lib,routes}/continuity*',
      'server/lib/continuity/**',
      'server/services/continuityAudit/**',
      'server/services/{civitaiSuggestions,collectionVideoFiles,externalMediaCollection,galleryImageDeletion,hostedRenderRemoteDelete,photorealTextures,renderActivity,sceneExtractor}*',
      'client/src/components/continuity/**',
      'client/src/pages/{BlenderModelDetail,GifGen,useTimelinePlayback,useTimelineProjectData,useTimelineRenderJob}*',
      'client/src/pages/{Media,Image,Video,HtmlPage,CodeAnimation,Sprites,Threejs,Loras,PromptFromMedia,RunwayCreative,AvatarStudio,FootageArchive}*',
      'client/src/routes/{CodeAnimationRoutes,MediaRoutes,ThreeDRoutes}.jsx',
      'client/src/services/api{BlenderModels,CodeAnimation,ContinuousVideo,Continuity,FalImageCatalog,HtmlPages,ImageTo3d,ImageVideo,Media,MediaJobs,RunwayCatalog,RunwayCreative,Sprites,ThreejsModels,VideoDownload,VivixCatalog,VivixLive}.js',
      'client/src/components/{imageGen,videoGen,media,htmlPages,codeAnimation,sprites,threejsModels,graph3d,loras,blenderModels,video}/**',
      'client/src/{hooks,lib}/{useImage,useVideo,image,video,threejs,sprite,blender,glb,lora}*',
    ],
  }),
  area({
    id: 'story-studio', label: 'Story studio',
    navPathPrefixes: [
      '/start-story', '/story-builder', '/rounds', '/writers-room', '/pipeline', '/sharing',
      '/importer', '/authors', '/universes', '/decks', '/mood-boards', '/storyboards', '/voices', '/fableloom', '/game', '/tabletop',
    ],
    codeGlobs: [
      'server/services/canonUsage.js',
      'server/routes/{pipeline,universeBuilder}/**',
      'server/routes/{pipeline,rounds,writersRoom,storyBuilder,universeBuilder,storyboards,decks,moodBoard,fableLoom,games,importer,authors,sharing}*',
      'server/lib/{story,storyboard,universe,fable,series,editorial,manuscript,deck,mood,pipeline,writers,rounds,bible}*',
      'server/lib/{editorial,fableLoom,pipeline,story,storyboard,universe}/**',
      'server/services/{pipeline,rounds,writersRoom?*,storyBuilder,universe,storyboard,deck,mood,fableLoom,games,importer,authors,sharing,bible,series}*',
      'server/services/{pipeline,storyBuilder,storyBuilderStore,universeBuilder,storyboards,moodBoard,fableLoom,games,importer,authors,sharing}/**',
      'server/sockets/fableLoomHosted.js',
      'client/src/routes/{FableLoomRoutes,PipelineRoutes,RoundsRoutes,UniverseRouteRedirect,UniversesRoutes}.jsx',
      'server/services/writersRoom/!(film*)',
      'server/services/writersRoom/search/**',
      'client/src/pages/{Pipeline,Rounds,RoundEditor,RoundsGuide,WritersRoom,StoryBuilder,Storyboard,Universe,Deck,Mood,FableLoom,Game,Importer,Authors,Sharing,StartStory}*',
      'client/src/components/{pipeline,writers-room,storyBuilder,universe,universeBuilder,storyboards,decks,moodBoard,fableloom,games,sharing}/**',
      'client/src/components/importer/**',
      'server/services/{duplicateDetection,roundReferenceAudioImport}*',
      'server/routes/tabletop*',
      'server/lib/tabletop/**',
      'server/services/tabletop/**',
      'client/src/pages/Tabletop*',
      'client/src/components/tabletop/**',
      'client/src/lib/tabletop*',
      'client/src/services/apiTabletop*',
      'client/src/services/api{Authors,Decks,FableLoom,Games,Importer,MoodBoard,Pipeline*,Rounds,Sharing,StoryBuilder,Storyboards,UniverseBuilder,WritersRoom}.js',
      'server/lib/print/**',
      'client/src/lib/printLayout*',
      'client/src/components/print/**',
    ],
  }),
  area({
    id: 'creative-director', label: 'Creative director',
    navPathPrefixes: ['/creative-director', '/creative-commission'],
    codeGlobs: [
      'server/routes/{creativeDirector,creativeCommissions}*',
      'server/lib/creative/**',
      'server/services/creative*',
      'server/services/{creativeDirector,creativeCommissions,creative}/**',
      'client/src/pages/Creative*',
      'client/src/components/{creative-director,creative-commission,creative}/**',
      'client/src/lib/creative*',
      'client/src/services/apiCreative*.js',
    ],
  }),
  area({
    id: 'catalog', label: 'Catalog',
    navPathPrefixes: ['/catalog', '/casting', '/explorer'],
    codeGlobs: [
      'server/routes/catalog*',
      'server/routes/catalog/**',
      'server/lib/catalog/**',
      'server/lib/{catalog,cast}*',
      'server/lib/greybox/**',
      'server/services/catalog*/**',
      'server/lib/db/schema/catalog*',
      'client/src/pages/Catalog*',
      'client/src/routes/CatalogRoutes.jsx',
      'client/src/components/{catalog,castIntegrity}/**',
      'client/src/components/CatalogCastPanel.jsx',
      'client/src/lib/{catalog,cast,greybox}*',
      'server/services/greybox*',
      'server/routes/explorer*',
      'server/{lib,services}/conceptExplorer/**',
      'client/src/pages/Explorer*',
      'client/src/components/explorer/**',
      'client/src/services/apiExplorer.js',
      'client/src/services/apiCatalog*.js',
      'client/src/services/canonCatalogContext.js',
    ],
  }),
  area({
    id: 'music', label: 'Music',
    navPathPrefixes: ['/music', '/songbook'],
    codeGlobs: [
      'server/routes/daw*',
      'server/services/sunoBrowser/**',
      'server/lib/daw/**',
      'server/services/dawSessions/**',
      'client/src/services/apiDaw*',
      'client/src/services/api{Albums,Artists,Music,Songbook,TrackMidi,Tracks}.js',
      'server/routes/music!(Video*)',
      'server/routes/{albums,artists,tracks,trackLyrics,trackMidi,midiRuntime,superCollider,sunoMcp}*',
      'server/lib/music!(Video*)',
      'server/lib/{song,midi,chiptune,suno,distrokid,beatGrid,lyric,wav,album,artist,track}*',
      'server/lib/music/**',
      'server/lib/songSynth/**',
      'server/services/music!(Video*)',
      'server/services/music/**',
      'server/services/{albums,artists,tracks,audioGen,chiptune,sunoShareLink,superCollider,track}*',
      'server/services/{albums,artists,audioGen,lyricAlignment,trackAudioIntel,tracks,sunoMcp,stemSeparation}/**',
      'client/src/pages/Music!(Video*)',
      'client/src/pages/SongBook*',
      'client/src/routes/SongbookRoutes.jsx',
      'client/src/components/{music,songbook,songs}/**',
      'client/src/lib/music!(Video*)',
      'client/src/lib/{song,drum,chord,piano,beat,wave,sing,chiptune,midi,metronome,pitch}*',
    ],
  }),
  area({
    id: 'brain', label: 'Brain', navSections: ['Brain'],
    codeGlobs: [
      'server/routes/{brain,memory,notes,feeds,rapidReader,spotify,youtube,timeline,search}*',
      'server/lib/brain*',
      'server/lib/{memory,spaced}*',
      'server/lib/humanActivity/**',
      'server/services/{feeds,rapidReader,spotify,youtube,ytdlp,thread,obsidian,localMemory,contextMemory,idealoom}*',
      'server/services/{brain,memory,spotify,humanActivity}/**',
      'server/services/humanActivity.js',
      'client/src/pages/{Brain,Wiki,Timeline,RapidReader}*',
      'client/src/components/{brain,notes,threads,timeline,wiki}/**',
      'client/src/components/{OfflineNotesNotice,RapidReader,useYoutubeIngest}*',
      'client/src/lib/{brain,rapid}*',
      'client/src/services/apiBrain*.js',
      'client/src/services/api{Memory,Notes,RapidReader,Timeline}.js',
      'server/services/{chatgptImport,chatgptZipImport,search,searchLocal,takeoutLocationImport}*',
    ],
  }),
  area({
    id: 'tribe', label: 'Tribe',
    navPathPrefixes: ['/tribe'],
    codeGlobs: [
      'server/routes/tribe*',
      'server/lib/tribe*',
      'server/lib/db/schema/tribe.js',
      'server/services/tribe*',
      'server/services/tribe/**',
      'client/src/pages/Tribe*',
      'client/src/components/tribe/**',
      'client/src/lib/tribe*',
      'client/src/services/apiTribe.js',
    ],
  }),
  area({
    id: 'calendar', label: 'Calendar', navSections: ['Calendar'],
    codeGlobs: [
      'server/services/googleOAuthAutoConfig.js',
      'server/routes/calendar*',
      'server/lib/calendar*',
      'server/services/calendar*',
      'client/src/pages/Calendar*',
      'client/src/components/calendar/**',
      'client/src/services/apiCalendar.js',
    ],
  }),
  area({
    id: 'digital-twin', label: 'Digital twin and identity', navSections: ['Identity', 'Goals'],
    codeGlobs: [
      'server/services/feedbackLoop.js',
      'server/routes/{digital-twin,identity,character,avatar,ask,insights,privacy,legacyExport}*',
      'server/routes/digital-twin/**',
      'server/lib/{digital,persona,character,avatar,privacy,identity,insights,goal}*',
      'server/lib/digitalTwin/**',
      'server/services/{twin,identity,character,avatar,ask,insights,goal,taste,timeCapsule}*',
      'server/services/{digitalTwin,identity,layeredIntelligence,privacy}/**',
      'client/src/pages/{DigitalTwin,Character,Ask,Insights,Privacy,Goals}*',
      'client/src/components/digital-twin/!(tabs)',
      'client/src/components/digital-twin/tabs/!(Autobiography*)',
      'client/src/components/insights/!(GenomeHealthTab*)',
      'client/src/components/{persona,character,privacy,goals}/**',
      'client/src/services/api{Ask,DigitalTwin,Goals,Privacy}.js',
      'server/services/layeredIntelligence*',
      'server/{lib,routes,services}/socialAccounts*',
    ],
  }),
  area({
    id: 'messages', label: 'Messages', navSections: ['Comms'],
    codeGlobs: [
      'server/routes/{messages,message,contacts,telegram}*',
      'server/lib/{message,telegram}*',
      'server/lib/messages/**',
      'server/services/{message,contacts,telegram,gmail,discord,whatsapp}*',
      'server/services/messageBridges/**',
      'client/src/pages/Messages*',
      'client/src/components/messages/!(IMessage*|Signal*)',
      'client/src/services/api{Contacts,Messages}.js',
    ],
  }),
  area({
    id: 'cos', label: 'Chief of Staff', navSections: ['Chief of Staff'],
    platformEssential: true,
    navPathPrefixes: ['/review'],
    codeGlobs: [
      'server/services/{blockedSystemInvestigation,checkoutOwnership,cleanupOnlyCompletion,dependencyManifestProbe,detachedReviewMergeTarget,explicitSpawnBudgetReset,forkReviewMergeTarget,mainHealthClosure,pendingMergeRecovery,privateSecurityAssessment,publicReviewProviderSelection,publicReviewSpawnInput,publicationValidation,requiredCiMigrationReview,runtimeVerification,supersededCheckoutBackup,workflow}.js',
      'server/routes/cos!(Mind*)',
      'server/routes/{agent,attachments,featureAgents,runs,review,codeReview,humanActions}*',
      'server/lib/{cos,task,audit,autonomous,agent,reviewer,slashdo,claim,issue,release}*',
      'server/lib/{cos,agent,agentGuard}/**',
      'server/services/cos/**',
      'autofixer/**',
      'server/sockets/agentProcesses.js',
      'server/services/{featureAgents,issueWatcher,issueReconcile,codeReview,autoFix,automationOptimizer,blockedClaim,blockedIssue,blockedPr,heldCheckout,deliveryRecovery,opencodeTask,onDemand,orchestrationProfiles,prConflictReview,subAgentSpawner}*',
      'server/services/issueWatcher/**',
      'server/routes/{autoFixMetrics,sourceWatches,userActions}*',
      'server/services/{sourceWatch,userAction,adHocDecision,decisionLog}*',
      'client/src/components/ActionQueuePreview*',
      'server/services/{taskLearning,taskPromptDefaults,autonomousJobs,agent,agentTuiSpawning,branchReconcile,worktree,scheduledHandlers,skills}/**',
      'server/services/{prDo,prProbe,prRemediation,prReviewer,prView,prWatcher}*',
      'server/services/prReviewer/**',
      'server/services/prWatcher/**',
      'server/services/{task,autonomous,branch,claim,review,worktree,merge,release,swarm,investigation,workItems,humanAction,deepAudit,auditFindings,perpetualWork}*',
      'client/src/pages/{ChiefOfStaff,Agents,AgentsPage,FeatureAgent,Review}*',
      'client/src/components/cos/!(tabs|mind|Mind*|mindContextViews*|PersistentMind*)',
      'client/src/components/cos/dashboard/**',
      'client/src/components/cos/tabs/!(Gsd*|Mind*)',
      'client/src/components/cos/tabs/!(Mind*)/**',
      'client/src/components/{agents,feature-agents,review}/**',
      'client/src/lib/{cos,agent,reviewer}*',
      'client/src/services/api{Agents,Review,Runs}.js',
      'server/cos-runner/**',
    ],
  }),
  area({
    id: 'persistent-mind', label: 'Persistent Mind',
    navPathPrefixes: ['/cos/mind'],
    codeGlobs: [
      'server/{lib,services}/persistent/**',
      'server/routes/{cosMindRoutes,mindToolRecipeRoutes}*',
      'server/{lib,services}/mindToolRecipe*',
      'server/lib/db/schema/mindToolRecipes.js',
      'client/src/components/cos/{Mind*,mindContextViews*,PersistentMind*}',
      'client/src/components/cos/mind/**',
      'client/src/components/cos/tabs/Mind*',
    ],
  }),
  area({
    id: 'apps-devtools', label: 'Apps and developer tools',
    platformEssential: true,
    navSections: ['Dev Tools', 'Apps'], navPathPrefixes: ['/apps', '/templates'],
    codeGlobs: [
      'server/services/streamingDetect.js',
      'server/routes/{scaffold,git,github,history,loops,dataManager,dataMaintenance,referenceRepos,workspaceContexts,managed,apiDocs}*',
      'server/routes/apps/**',
      'server/sockets/apps.js',
      'server/services/{git,github,appRuntime}/**',
      'server/services/app!(leHealth*)',
      'server/services/{git,forge,repo,pm2,loops,dataManager,managed,xcode,workspaceContext,wslProjectPlacement}*',
      'server/lib/app!(leHealth*)',
      'server/lib/{git,forge,repo,scaffold}*',
      'server/lib/{git,github}/**',
      'server/{routes,services}/{runner,remoteDesktop,screenshots,uploads}*',
      'server/services/{dataMaintenance,dataIntrospection,history,referenceRepos}*',
      'client/src/pages/{DevToolsDashboard,OperatorLedger,Templates,Uploads}*',
      'client/src/routes/{AppsRoutes,DevToolsRoutes}.jsx',
      'server/lib/{prDisposition,prHandbackPolicy,prReview}*',
      'client/src/pages/{Apps,AppDetail,CreateApp,GitHub,History,Loops,DataManager,Runner,Processes,Workspace,ApiExplorer,Ambient,Security}*',
      'client/src/components/apps/!(JiraConfigPanel*|tabs)',
      'client/src/components/apps/tabs/!(Datadog*|Gsd*|Jira*)',
      'client/src/components/apps/tabs/*/**',
      'client/src/components/apps/editAppTabs/**',
      'client/src/components/apps/maintenance/**',
      'client/src/services/api{Apps,Git,Github,Loops,ManagedUntrusted,ReferenceRepos,Scaffold}.js',
      'client/src/components/{github,dataManager,runner}/**',
    ],
  }),
  area({
    id: 'models-ai', label: 'Models and AI providers', navSections: ['Models'],
    navPathPrefixes: ['/ai'],
    codeGlobs: [
      'server/routes/{providers,provider,harnesses,model,quotaBurn,usage,moaPresets}*',
      'server/routes/providers/**',
      'server/routes/localLlm.*',
      'server/routes/localLlm/!(backendRoutes*|playgroundRoutes*)',
      'server/lib/local!(Memory*|Endpoint*|LlmConcurrency*|LlmDisk*|PersistentMindRecommendation*|ProviderRuntime*)',
      'server/lib/{provider,model,usage,codex,llm,subscription,aiToolkit}*',
      'server/lib/{aiToolkit,provider,quota}/**',
      'server/services/{provider,aiProvider,ai,harness,model,quota,codex,claude,subscription,embeddings,fleet,moa}*',
      'server/services/local!(Memory*|DaemonLaunchConfig*|LlmBackendInstall*|LlmMigration*|LlmPlayground*|PersistentMindSetup*|Runtime*)',
      'server/services/{codexAppServer,localLlm,provider,quotaBurn,usage}/**',
      'client/src/pages/{Models,AIProviders,Quota,Usage}*',
      'client/src/routes/{AiRoutes,ModelsRoutes}.jsx',
      'client/src/components/models/!(Jev*|LayaMlx*|DecisionClassifiers*)',
      'client/src/components/{providers,quotaBurn,usage}/**',
      'client/src/{lib,hooks}/{local,quota,usage,provider}*',
      'client/src/lib/providers/**',
      'server/services/{agy,audioModels,codingTrial,compositeProviders,decision!(Log*),embedding,geminiWebSession,hf,huggingFace,nativeUsage,observedContextWindows,portosModelBenchmarks,visionCli,visionTest}*',
      'client/src/components/{DefaultModel,FeatureProviderPicker,ModelSelect,ProviderModelSelector}*',
      'client/src/services/api{DefaultModel,Harnesses,LocalLlm,ProviderListCache,Providers,QuotaBurn}.js',
    ],
  }),
  area({
    id: 'local-llm-runtimes', label: 'Local LLM Runtimes',
    navPathPrefixes: ['/models/llms-runtimes', '/models/llms/runtimes', '/local-llm/playground'],
    codeGlobs: [
      'server/routes/{lmstudio,localLlmProgress,localLlmRuntimes}*',
      'server/routes/localLlm/{backendRoutes,playgroundRoutes}*',
      'server/lib/{llamaCpp,lmstudio,managedRuntimeApps,mkserve,mtplx,ollama,sglang,slotstream,specDecode,splash,vllm}*',
      'server/lib/{localEndpoint,localLlmConcurrency,localLlmDisk,localPersistentMindRecommendation,localProviderRuntime}*',
      'server/services/{llama,lmStudio,mkserve,mtplx,ollama,omlx,sglang,slotstream,specDecode,splash,vllm}*',
      'server/services/{lmStudio,ollama}/**',
      'server/services/{localDaemonLaunchConfig,localLlmBackendInstall,localLlmMigration,localLlmPlayground,localPersistentMindSetup,localRuntime}*',
      'client/src/pages/LocalLlmPlayground*',
      'client/src/components/localLlm/**',
      `client/src/components/settings/{${LOCAL_RUNTIME_SETTINGS_COMPONENTS.join(',')}}`,
      'scripts/install-ollama.sh',
    ],
  }),
  area({
    id: 'voice', label: 'Voice',
    navPathPrefixes: ['/settings/voice'],
    codeGlobs: [
      'server/routes/voice*',
      'server/lib/speech*',
      'server/lib/voice/**',
      'server/services/voice/!(facetimeBridge*)',
      'server/services/voice/*/**',
      'server/sockets/voice*',
      'server/sockets/voice/**',
      'client/src/pages/Voice!(CallHost*)',
      'client/src/components/voice/**',
      'client/src/services/voice*',
      'client/src/services/apiVoice*.js',
      'client/src/services/browserLlm.js',
      'client/src/components/settings/voice/!(VoiceFaceTimeSection*)',
      'client/src/components/VoiceExemplarEditor*',
    ],
  }),
  area({
    id: 'browser', label: 'PortOS Browser',
    navPathPrefixes: ['/browser'],
    codeGlobs: [
      'server/routes/browser*',
      'browser/**',
      'client/src/components/browser/**',
      'server/services/browser*',
      'server/services/browser/**',
      'server/lib/browser/**',
      'client/src/pages/Browser*',
    ],
  }),
  area({
    id: 'shell', label: 'Shell',
    platformEssential: true,
    navPathPrefixes: ['/shell'],
    codeGlobs: [
      'server/routes/shell*',
      'server/lib/shell*',
      'server/services/shell*',
      'server/sockets/shell*',
      'client/src/pages/Shell*',
      'client/src/services/apiShell.js',
      'client/src/components/shell/!(Iterm*|useItermSession*)',
    ],
  }),
  area({
    id: 'settings-core', label: 'Settings and platform', navSections: ['Settings'],
    platformEssential: true,
    codeGlobs: [
      'server/services/{interruptedRunRecovery,orphanedPartialGc,requestedCollectionHook}.js',
      'server/routes/auth!(ors*)',
      'server/routes/{settings,backup,database,capabilities,update,network,ports,platform,notifications}*',
      'server/lib/{backup,database,pg,settings,credential,security,secret,update,ports,instance}*',
      'server/lib/backup/**',
      'server/lib/databaseMaintenance/**',
      'server/lib/db/extensions.js',
      'server/lib/db/schema/{core,index,syncFeed}.*',
      'server/services/auth!(ors*)',
      'server/services/{settings,backup,database,db,cert,credential,update,instanceFeatures,instanceIdentity,bootstrap,boot,software,autoUpdate,ports}*',
      'server/services/backup/**',
      'server/services/bootstrap/**',
      'server/services/software/**',
      'server/routes/{prompts,skills}*',
      'server/services/{promptService,stageRunner}*',
      'server/services/promptSections/**',
      'client/src/pages/PromptManager*',
      'client/src/themes/**',
      'client/src/styles/**',
      'client/src/components/{Theme*,useTheme*}',
      'client/src/components/{prompts,onboarding,setup}/**',
      'server/services/{gettingStarted,setupRecipeObservations,automaticUpdateReservationRecovery,capabilitiesSnapshot,homebrewUpgrades,installState,portosSelfUpdate,postgresRuntime,recommendedLocalSetup}*',
      'client/src/components/{SetupBanner,backupSnapshotStatus,UpdateBanners,useUpdateChecker}*',
      'client/src/pages/{Settings,Login,Capability}*',
      `client/src/components/settings/!(DockerContainment*|dockerContainmentForm.js|Rigging*|MortalLoom*|voice|${LOCAL_RUNTIME_SETTINGS_COMPONENTS.join('|')})`,
      'client/src/components/settings/{assessments,library}/**',
      'client/src/services/api{Auth,Database,Prompts,Skills}.js',
    ],
  }),
]);

const AREA_BY_ID = new Map(FEATURE_AREAS.map((entry) => [entry.id, entry]));
const AREA_BY_INSTANCE_FEATURE = new Map(FEATURE_AREAS.filter((entry) => entry.instanceFeatureId).map((entry) => [entry.instanceFeatureId, entry]));
const AREA_BY_SECTION = new Map(FEATURE_AREAS.flatMap((entry) => entry.navSections.map((section) => [section, entry])));
// Longest prefix first, so `/shell/iterm` outranks `/shell` and a drill-down never lands on its parent's area.
const PREFIX_OWNERS = FEATURE_AREAS
  .flatMap((entry) => entry.navPathPrefixes.map((prefix) => ({ prefix, entry })))
  .sort((a, b) => b.prefix.length - a.prefix.length);

export const getFeatureArea = (id) => AREA_BY_ID.get(id) ?? null;
export const isOptionalFeatureArea = (entry) => Boolean(entry?.instanceFeatureId);

const barePath = (pathname) => {
  const bare = String(pathname ?? '').split(/[?#]/)[0];
  return bare.replace(/\/+$/, '') || (bare ? '/' : '');
};

export function areaForNavPath(pathname) {
  const path = barePath(pathname);
  if (!path) return null;
  const prefixed = PREFIX_OWNERS.find(({ prefix }) => path === prefix || path.startsWith(`${prefix}/`));
  if (prefixed) return prefixed.entry;
  const command = getNavCommandForPath(path);
  if (!command) return null;
  return AREA_BY_INSTANCE_FEATURE.get(command.feature) ?? AREA_BY_SECTION.get(command.section) ?? null;
}

// path.posix.matchesGlob recompiles its pattern on every call, so matching every glob against a 14k-file tree is
// seconds of work. Expanding braces up front and bucketing each pattern by its literal directory prefix lets a file
// consult only the patterns whose directory is one of its own ancestors.
function expandBraces(glob) {
  const open = glob.indexOf('{');
  if (open === -1) return [glob];
  let depth = 0;
  const parts = [];
  let start = open + 1;
  for (let index = open; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '{') depth += 1;
    else if (char === '}' || (char === ',' && depth === 1)) {
      if (char === '}') depth -= 1;
      if (char === ',' || depth === 0) {
        parts.push(glob.slice(start, index));
        start = index + 1;
      }
      if (depth === 0) return parts.flatMap((part) => expandBraces(`${glob.slice(0, open)}${part}${glob.slice(index + 1)}`));
    }
  }
  throw new Error(`Unbalanced braces in feature area glob: ${glob}`);
}

// The directory part of a glob before its first wildcard, with the trailing slash ('' when the glob starts with one).
const literalPrefix = (glob) => {
  const magic = glob.search(/[*?[\]()!]/);
  const literal = magic === -1 ? glob : glob.slice(0, magic);
  return literal.slice(0, literal.lastIndexOf('/') + 1);
};

/** Brace-free patterns for one catalog glob, each with the literal directory prefix a matching file must start with. */
export const expandCodeGlob = (glob) => expandBraces(glob).map((pattern) => ({ glob: pattern, prefix: literalPrefix(pattern) }));

// matchesGlob recompiles its pattern on every call, so a few hundred wildcard globs times a 14k-file tree dominated the
// cost. Globs built only from literal characters, `*`, `?` and a trailing `/**` compile once to an equivalent RegExp
// (minimatch rules: a wildcard never matches a leading dot or crosses a slash; `**` skips dot-segments). Anything else
// (brackets, extglobs, a mid-path `**`) keeps using matchesGlob, and featureAreaCatalog.test.js pins the equivalence.
const SIMPLE_SEGMENT = /^[A-Za-z0-9_.*?-]+$/;
const segmentSource = (segment) => {
  const body = [...segment].map((char) => (char === '*' ? '[^/]*' : char === '?' ? '[^/]' : char === '.' ? '\\.' : char)).join('');
  return /^[*?]/.test(segment) ? '(?!\\.)' + body : body;
};
// Node's matchesGlob folds case on Windows and macOS; mirror it so the fast path never disagrees with the fallback.
const GLOB_FLAGS = process.platform === 'win32' || process.platform === 'darwin' ? 'i' : '';
const compileCodeGlob = (glob) => {
  const deep = glob.endsWith('/**');
  const segments = (deep ? glob.slice(0, -3) : glob).split('/');
  if (!segments.every((segment) => SIMPLE_SEGMENT.test(segment) && !segment.includes('**'))) return null;
  const tail = deep ? '/(?:(?!\\.)[^/]+(?:/(?!\\.)[^/]+)*/?)?' : '';
  return new RegExp('^' + segments.map(segmentSource).join('/') + tail + '$', GLOB_FLAGS);
};

const REGEX_BY_GLOB = new Map();
export const matchesCodeGlob = (file, glob) => {
  if (!REGEX_BY_GLOB.has(glob)) REGEX_BY_GLOB.set(glob, compileCodeGlob(glob));
  const regex = REGEX_BY_GLOB.get(glob);
  return regex ? regex.test(file) : posix.matchesGlob(file, glob);
};

const PATTERNS_BY_PREFIX = new Map();
for (const entry of FEATURE_AREAS) {
  for (const codeGlob of entry.codeGlobs) {
    for (const { glob, prefix } of expandCodeGlob(codeGlob)) {
      if (!PATTERNS_BY_PREFIX.has(prefix)) PATTERNS_BY_PREFIX.set(prefix, []);
      PATTERNS_BY_PREFIX.get(prefix).push({ entry, glob });
    }
  }
}

const ancestorPrefixes = (file) => {
  const prefixes = [''];
  for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) prefixes.push(file.slice(0, slash + 1));
  return prefixes;
};

export function areasForFile(repoRelativePath) {
  const file = String(repoRelativePath ?? '').replaceAll('\\', '/');
  const owners = new Set();
  for (const prefix of ancestorPrefixes(file)) {
    for (const { entry, glob } of PATTERNS_BY_PREFIX.get(prefix) ?? []) {
      if (!owners.has(entry) && matchesCodeGlob(file, glob)) owners.add(entry);
    }
  }
  return FEATURE_AREAS.filter((entry) => owners.has(entry));
}
