/**
 * Mounted API routes that no client code reaches, each with the caller class that justifies keeping it.
 *
 * "Reaches" is what `clientApiPaths.js` sees: service wrappers plus every non-test client file's `api.<verb>(`,
 * `request(`, `fetch`, `EventSource` and URL-builder literals, so "the scanner cannot see the client call" is
 * never a class; only a segment built at run time is (`client-dynamic`). Peer requests this server makes to
 * other installs are derived the same way by `serverPeerApiPaths.js` (provenance `peer-call-site`).
 *
 * `apiRouteParity.test.js` checks every mounted method and rejects entries that become
 * unmounted or gain a client caller. Use a bare path when all its methods have the
 * same non-client caller class. Use `METHOD /path` for an individual method.
 * Cite the caller when adding an entry; delete a route nothing calls.
 */

export const ROUTE_CALLER_CLASSES = Object.freeze({
  peer: 'Called by another PortOS install over the federation or sync channel, never by this install\'s browser.',
  'companion-app': 'Documented in docs/COMPANION_APP_API.md for the native companion client.',
  'agent-facing': 'Named in an agent skill, prompt template or generated agent prompt that tells a spawned agent to call it.',
  'external-client': 'Third-party clients of an externally callable API.',
  'oauth-callback': 'The redirect target of a third-party OAuth flow; the browser arrives here from the provider.',
  'operator-script': 'Invoked by first-party operator tooling with a call site checked by API route parity.',
  'operator-workflow': 'Required by a specific supported manual setup, recovery, or data-management workflow. Cite the workflow and why the operation is needed.',
  'client-dynamic': 'Called from client code that builds a path segment at run time; the entry\'s comment names the call site.',
  'server-emitted-url': 'Requested through a URL that the server returns in response data. Cite the producer and the consuming workflow.',
  'legacy-client-compat': 'Kept for a client build that predates the current routes: a deployed client/dist can lag the server across an upgrade.',
});

// These sources are parsed by route parity and select that check when edited.
export const OPERATOR_SCRIPT_CALLER_FILES = Object.freeze([
  'scripts/contained-run.js',
  'scripts/ops/reconcile-maintenance-reservations.mjs',
  'scripts/portos-acp.js',
]);

export const UNCALLED_ROUTE_ALLOWLIST = Object.freeze({
  // Routes a peer call site names are derived by `serverPeerApiPaths.js` and must not be listed here.
  // What remains is a call whose path is built at run time; the comment names that call site.
  peer: Object.freeze([
    // server/services/federatedMedia/inputAssets.js: the executor lends a `requestJson(path)` callback that stages
    // conditioning assets, so the path reaches `peerFetch` through an injected function the scan cannot follow.
    '/api/federation/media/v1/assets',
    '/api/federation/media/v1/assets/:id',
    // server/services/syncOrchestrator.js fetchHostedInventory: builds `/api/sync/${category}/${kind}-inventory`
    // with `category` from a run-time list, so the scan cannot tell this literal from the `:category` sibling.
    '/api/sync/mediaCollections/image-inventory',
  ]),
  'companion-app': Object.freeze([
    '/api/auth/whoami',
    '/api/remote-desktop/sessions',
    '/api/remote-desktop/status',
  ]),
  'external-client': Object.freeze([
    // docs/features/managed-visitors.md: a managed app's backend calls the visitor broker over loopback.
    '/api/managed-visitors/v1/admissions',
    '/api/managed-visitors/v1/admissions/cancel',
    '/api/managed-visitors/v1/capabilities',
    '/api/managed-visitors/v1/sessions/:id/actions',
    '/api/managed-visitors/v1/sessions/:id/leave',
    '/api/managed-visitors/v1/sessions/:id/observations',
    // docs/MANAGED_UNTRUSTED_API.md: a managed app's backend calls the untrusted-content API over loopback.
    '/api/managed-untrusted/v1/analyze',
    '/api/managed-untrusted/v1/classify-batch',
    '/api/managed-untrusted/v1/repo-scan',
    '/api/managed-untrusted/v1/repo-scan/:id',
    '/api/managed-untrusted/v1/status',
    '/api/voice/public/engines',
    '/api/voice/public/voices',
  ]),
  'agent-facing': Object.freeze([
    // .agents/skills/portos-music-video and portos-film: an agent compares its next request with a shot's repair pin before rerendering
    // (#25126). The editors diff the same pin client-side with server/lib/film/takeRepair/takeRepairPin.js.
    'POST /api/music-video/:id/scenes/:sceneId/take-repair-pin/compare',
    'POST /api/writers-room/works/:id/film/shots/:shotId/take-repair-pin/compare',
    // .agents/skills/portos-film and portos-look-development: an agent changes one shot's or the film's finishing settings.
    'PATCH /api/writers-room/works/:id/versions/:draftId/finishing',
    // .agents/skills/portos-film: an agent looks up which shot a number the owner said stands for.
    'GET /api/writers-room/works/:id/versions/:draftId/shots',
    // .agents/skills/portos-film/editing.md: an agent cuts, joins, moves or retimes shots as the page's own shot actions do.
    'POST /api/writers-room/works/:id/versions/:draftId/shot-edits',
    // .agents/skills/portos-film/editing.md: an agent looks at a shot after changing its effects.
    'POST /api/writers-room/works/:id/film/preview',
    // .agents/skills/portos-api: an agent asks the user to take over one browser tab.
    'POST /api/browser/help-requests',
    // docs/API.md: minimized tool discovery resource for agents.
    'GET /api/api-docs/tools.min.json',
    // server/routes/apps/launchVideos.js includes the render URL in its launch-video agent prompt.
    'POST /api/html-composition/render',
    // server/services/autonomousJobs/automationOptimizerJob.js: the optimizer agent reads its inventory and submits its plan.
    'GET /api/cos/automation-optimizer/inventory',
    'POST /api/cos/automation-optimizer/plan',
    // server/services/projectReview/projectReviewPrompts.js: the director review agent submits its findings or changes.
    'POST /api/project-reviews/:kind/:targetId/:reviewId/report',
    // .agents/skills/portos-film: a session the owner is already in files its ideas for the owner to accept.
    'POST /api/project-reviews/:kind/:targetId/suggestions',
    // server/services/xSavedPrompts.js buildXSavedStylePrompt: the style-study agent records its prompt and test render.
    'POST /api/x/accounts/:id/saved/:remoteId/style-studies/:studyId/result',
    // server/lib/apiOperationContracts.js: a public OpenAPI operation exposed to agents through the API tool resource.
    '/api/apps/:id/logs',
    '/api/browser/health',
    '/api/code-review/cli-outcome',
    '/api/code-review/local',
    '/api/cos/agents/:id/security-scan',
    '/api/cos/claim-ownership',
    '/api/cos/claim-selection',
    '/api/cos/merge-handoff',
    // server/lib/agentPermissionHook/claude/permissionRequest.mjs: a run's hook opens its request and polls for the answer.
    'POST /api/cos/permission-requests',
    'POST /api/cos/permission-requests/:id/poll',
    // docs/internal/COS_GITHUB_CI_WAIT.md: claim agents propose; only a confirmed operator applies.
    'POST /api/review/required-ci-migrations',
    '/api/cos/tasks/:id/challenge',
    // Compact queue reads for the prompts of custom System Tasks jobs.
    '/api/cos/tasks/internal',
    '/api/cos/tasks/user',
    '/api/creative-director/:id/plan',
    '/api/creative-director/:id/treatment',
    // server/services/catalog/catalogMetaHumanBuild.js supplies these URLs to the queued modeling agent.
    'POST /api/catalog/ingredients/:id/media/metahuman-build/:runId/check',
    'GET /api/catalog/ingredients/:id/media/metahuman-build/:runId/surface',
    'POST /api/catalog/ingredients/:id/media/metahuman-build/:runId/complete',
    // .agents/skills/portos-blender-model and the 3D task prompt (lib/blenderAgentReadiness.js): checks made for an agent.
    'POST /api/blender-checks',
    'GET /api/blender-checks/:id',
    'GET /api/blender-checks/:id/files/:file',
    'POST /api/blender-checks/:id/cancel',
    '/api/datadog/instances/:id',
    '/api/jira/instances/:id',
    '/api/jira/instances/:id/tickets',
    // server/services/eidoverse/eidoverseControllerDefinitions/riddleLedger.controller.js advertises this action.
    'POST /api/eidoverse/world/controllers/:id/riddle',
    '/api/jira/instances/:instanceId/epics/:epicKey/children',
    '/api/jira/instances/:instanceId/sprints/:sprintId/issues',
    '/api/jira/instances/:instanceId/tickets/:ticketId',
    '/api/jira/instances/:instanceId/tickets/:ticketId/comments',
    '/api/jira/instances/:instanceId/tickets/:ticketId/labels',
    '/api/providers/comparison/import',
    // server/services/taskPromptDefaults/catalog/{claimJira,maintenance}.js: Jira triage records operator follow-ups.
    'POST /api/review/todo',
    // server/services/xSavedPrompts.js (buildXSavedStylePrompt) and server/lib/apiOperationContracts.js: local inspection for downloaded videos.
    'POST /api/devtools/video-download/downloads/:id/analysis',
    // docs/API_TOOL_CONTRACT.md and docs/features/agent-context.md document the MCP endpoint local agents call.
    '/api/agent-context/mcp',
    // #27010: Chief of Staff and external agents (scripts/portos-api.js) submit atomic, revision-checked DAW session edits.
    'POST /api/daw/sessions/:id/edits',
  ]),
  'oauth-callback': Object.freeze([
    '/api/calendar/google/oauth/callback',
    '/api/spotify/oauth/callback',
  ]),
  'operator-script': Object.freeze([
    // scripts/portos-acp.js subscribes to the Persistent Mind SSE feed.
    'GET /api/cos/mind/stream',
    // scripts/contained-run.js submits a contained command.
    'POST /api/docker-containment/run',
    // scripts/ops/reconcile-maintenance-reservations.mjs confirms terminal runner ownership.
    'GET /api/system/maintenance/runner-owner/:agentId',
  ]),
  'operator-workflow': Object.freeze([
    // The bounded ZIP export endpoints are documented for operators needing a conventional non-ZIP64 archive.
    'GET /api/daw/sessions/:id/bundle',
    'GET /api/writers-room/works/:id/film-bundle',
    // docs/API.md: inspect workspace status through the API Explorer.
    'POST /api/git/status',
    // Operator inspection of pending unverified peer announcements without the full /api/instances snapshot.
    'GET /api/instances/peers/discoveries',
    // docs/features/tailcat-peers.md: inspect devices without the management snapshot.
    'GET /api/instances/peers/tailcat/devices',
    // Manual health records entered through the API or an agent: no page has a form for them, and panels
    // otherwise arrive through the Apple Health and MortalLoom imports. #22716 repaired the blood route as
    // that API contract (flat numeric analytes).
    'POST /api/meatspace/blood',
    'POST /api/meatspace/epigenetic',
    // Dedicated Apple Health day erasure operation.
    'DELETE /api/apple-health/days/:date',
    // docs/internal/CODE_ANIMATION_PACKAGES.md: stage owner-supplied audio into a package revision.
    'POST /api/code-animation/projects/:id/sound-assets',
    // docs/features/development-watchdog.md: read the last saved maintenance scan.
    'GET /api/cos/mind/maintainer/watchdog',
    // docs/STORAGE.md: advisory backend migration check.
    'POST /api/database/maintenance/preflight',
    // docs/features/eidoverse.md: remove an owned foundation after withdrawing its publication.
    'DELETE /api/eidoverse/world/foundations/:id',
    // docs/features/managed-visitors.md: list, provision, and revoke app visitor credentials.
    'GET /api/managed-visitor-admin',
    'DELETE /api/managed-visitor-admin/:appId/credential',
    'POST /api/managed-visitor-admin/:appId/credential',
    // docs/features/privacy-center.md: erase historical Twin and imported Signal records.
    'POST /api/privacy/twin-history/cleanup',
    'POST /api/signal/blocklist/handles',
    // docs/features/app-wizard.md: raw scaffold request for explicit ports and forge provisioning.
    'POST /api/scaffold',
  ]),
  'client-dynamic': Object.freeze([
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/damage',
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/event',
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/rest',
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/sync/jira',
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/sync/tasks',
    // client/src/pages/CharacterSheet.jsx: charPost builds `/character${path}`.
    '/api/character/xp',
    // client/src/components/integrations/IntegrationInstancesPage.jsx: `api.post(`${apiBase}/instances`, payload)` creates an instance.
    'POST /api/datadog/instances',
    'POST /api/jira/instances',
    // client/src/components/integrations/IntegrationInstancesPage.jsx: builds `${apiBase}/instances/${instanceId}/test`.
    '/api/datadog/instances/:id/test',
    // client/src/components/integrations/IntegrationInstancesPage.jsx: builds `${apiBase}/instances/${instanceId}/test`.
    '/api/jira/instances/:id/test',
    // client/src/hooks/useMediaJobSse.js: builds `/api/${kind}-gen/${jobId}/events`.
    '/api/image-gen/:jobId/events',
    // client/src/hooks/useModelDownloadStatus.js: builds `/api/${kind}-gen/models/${modelId}/download`.
    '/api/image-gen/models/:modelId/download',
  ]),
  'server-emitted-url': Object.freeze([
    // Returned as avatar.modelUrl by humanoidAvatarService.js and loaded by GlbViewer in HumanoidAvatarEditor.jsx.
    'GET /api/humanoid-avatars/:id/model.glb',
    // services/footageArchive/catalog.js emits a same-origin URL for native video controls and download.
    'GET /api/media/archive/:id/video',
    // services/footageArchive/catalog.js emits posterUrl for the local card image.
    'GET /api/media/archive/:id/poster',
    // services/catalog/catalogPhotoreal.js returns blendUrl for the download in PhotorealSceneStatus.jsx.
    'GET /api/catalog/ingredients/:id/photoreal/blend',
    // services/musicVideo/composition/documentPreview.js returns URL bindings for composition document assets.
    'GET /api/music-video/:id/composition/document/file',
    // services/superColliderRender.js returns audioUrl for the preview player in SuperColliderStage.jsx.
    'GET /api/music/supercollider/renders/:jobId/audio',
  ]),
  'legacy-client-compat': Object.freeze([
    // Pre-#24848 Music Video and storyboard builds fetch media for each linked ingredient.
    'GET /api/catalog/ingredients/:id/media',
    // A client build from before POST /api/media/usages/lookup fetches the whole index here on mount.
    'GET /api/media/usages',
    // Older media galleries still fetch the full holders map.
    'GET /api/media/holders',
  ]),
});
