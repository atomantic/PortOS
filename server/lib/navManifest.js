// Single source of truth for nav (`⌘K` palette + voice).
//
// Add an entry when you add a page. Also `getNavPageForPath(pathname)` → `{ label, section, breadcrumb
// }` for the most specific command that owns a route (`null` for one nothing declares) — how
// user-facing copy NAMES a page it links to, instead of typing "Models → LLMs" beside the link and
// stranding it on the next move (#7414). `expandPageToken(text, runtime)` expands a `{page}` token in
// `text` using `getNavPageForPath(runtime?.manageUrl)`, falling back to generic prose rather than
// shipping a literal `{page}` (#7419).
//
// Single source of truth for PortOS navigation. Consumed by the sidebar,
// legacy route redirects, and (via navSearchMetadata.js) voice/Cmd+K search.
// Entry: { id, path, label, section, tabId?, tabGroup?, navGroup?, parentPath?, tabLabel?, previousPaths?, preservePreviousPathSuffix? }.
// Search aliases and keywords live in `server/lib/navSearchMetadata.js` keyed by `id`.
// See .agents/skills/portos-add-page/SKILL.md for the contract.
//
// `previousPaths` lists every path this page has ANSWERED TO BEFORE — including
// its parameterized drill-downs as React Router patterns (a deep link into a
// detail view is exactly the kind of bookmark that breaks silently; a trailing
// `/*` covers a whole retired subtree). Bookmarks, stale palette history, and
// links held by other installs all still say the old path, so a move that drops the redirect 404s them — and nothing else notices,
// because every other guard here only looks at where a route points now. Declaring
// the old path IS the redirect: the shell registers its route pattern and
// loads its destination when matched (carrying trailing segments, query and hash unless
// `preservePreviousPathSuffix: false`), and the sidebar migrates stored pins with
// the same pattern match (client/src/lib/previousPaths.js).

import { createNavRouteLookups } from '../../lib/navRouteLookups.js';
import { PORTOS_APP_ID } from './appIdentity.js';
import { DECISION_CLASSIFIERS_PATH } from './decisionClassifiers/paths.js';
import { LOCAL_MODEL_ENGINES, TABS, WORKSPACES } from './ui/copyGlossary.js';

// Sections whose every page belongs to one optional instance feature, so a page
// added there inherits the gate with no edit. A single page inside an otherwise
// ungated section (DataDog, JIRA) carries `feature` on its own entry instead.
// Keys must be real section labels and values must be ids declared in
// server/lib/instanceFeatureRegistry.js — navManifest.test.js fails on both
// kinds of drift, because a stale key here would silently un-gate a section
// with every other assertion still green.
export const SECTION_FEATURE = new Map([
  [WORKSPACES.health.label, 'health'],
  [WORKSPACES.brainTraining.label, 'post'],
]);

// Optional top-level sidebar domains whose visibility can be tailored by
// missions or Settings > Features without altering functional instance features.
// Keys must be real section labels and values must be ids declared in
// NAV_DOMAINS in server/lib/instanceFeatureRegistry.js.
export const SECTION_DOMAIN = new Map([
  ['Brain', 'brain'],
  ['Calendar', 'calendar'],
  [WORKSPACES.chiefOfStaff.label, 'cos'],
  ['Comms', 'comms'],
  ['Create', 'create'],
  ['Dev Tools', 'devtools'],
  [WORKSPACES.health.label, 'health'],
  ['Models', 'models'],
  ['Identity', 'identity'],
  [WORKSPACES.brainTraining.label, 'brain-training'],
]);

export const PROVIDERS_PAGE_PATH = '/ai/presets';
export const ABUSE_GUARD_PAGE_PATH = '/models/llms/abuse';
const CODE_REVIEWERS_PAGE_PATH = '/models/code-reviewers';
const EMBEDDINGS_PAGE_PATH = '/models/embeddings';

const RAW_NAV_COMMANDS = [
  { id: 'nav.dashboard', path: '/', label: 'Dashboard', section: 'Main' },
  { id: 'nav.review-hub', path: '/review', label: 'Review Hub', section: 'Main' },
  { id: 'nav.eidoverse.guest', path: '/eidoverse/guest', label: 'Eidoverse Guest', section: 'Main', feature: 'eidoverse' },
  { id: 'nav.eidoverse.solo', path: '/eidoverse/solo', label: 'Eidoverse World Only', section: 'Main', feature: 'eidoverse' },
  { id: 'nav.eidoverse', path: '/eidoverse', label: 'Eidoverse', section: 'Main', feature: 'eidoverse', previousPaths: ['/openworld', '/openworld/*', '/city', '/city/*'], preservePreviousPathSuffix: false },
  { id: 'nav.apps', path: '/apps', label: 'Apps', section: 'Main' },
  { id: 'nav.apps.create', path: '/apps/create', label: 'Create App', section: 'Main', parentPath: '/apps' },
  { id: 'nav.apps.issues', path: '/apps/issues', label: 'App Issues', section: 'Main', parentPath: '/apps' },
  { id: 'nav.apps.pull-requests', path: '/apps/pull-requests', label: 'App Pull Requests', section: 'Main', parentPath: '/apps' },
  { id: 'nav.apps.git', path: '/apps/git', label: 'App Git', section: 'Main', parentPath: '/apps' },
  { id: 'nav.apps.stitch', path: '/apps/stitch', label: 'Stitch', section: 'Main', parentPath: '/apps' },
  // Submodules are per-app (a tab on the app detail page), so this entry is
  // explicitly PortOS's own — the only repo whose app id is a fixed constant.
  // Every other app reaches its tab from /apps/<id>/submodules.
  { id: 'nav.apps.submodules', path: `/apps/${PORTOS_APP_ID}/submodules`, label: 'PortOS Submodules', section: 'Main', parentPath: '/apps', previousPaths: ['/devtools/submodules'] },
  { id: 'nav.templates', path: '/templates', label: 'Templates', section: 'Main' },

  { id: 'nav.catalog', path: '/catalog', label: 'Catalog', section: 'Create', navGroup: 'Media' },
  { id: 'nav.catalog.ingest', path: '/catalog/ingest', label: 'Catalog Ingest', section: 'Create' },
  { id: 'nav.catalog.deleted', path: '/catalog?view=deleted', label: 'Catalog Recently Deleted', section: 'Create' },
  { id: 'nav.catalog.settings', path: '/catalog?settings=1', label: 'Catalog Types', section: 'Create', previousPaths: ['/settings/catalog'] },
  { id: 'nav.create.voice-designs', path: '/catalog/voices', label: 'Voices', section: 'Create', parentPath: '/catalog' },
  { id: 'nav.create.casting', path: '/catalog/casting', label: 'Casting', section: 'Create', parentPath: '/catalog', previousPaths: ['/casting'] },
  // ⌘K / voice only — no sidebar row: reached from the Casting, Environments and Objects headers.
  { id: 'nav.create.casting-import', path: '/casting/import', label: 'Import Cast from Music Videos', section: 'Create' },
  { id: 'nav.create.environments', path: '/catalog/environments', label: 'Environments', section: 'Create', parentPath: '/catalog', previousPaths: ['/environments'] },
  { id: 'nav.create.objects', path: '/catalog/objects', label: 'Objects', section: 'Create', parentPath: '/catalog', previousPaths: ['/objects'] },
  { id: 'nav.media', path: '/media', label: 'Media Gen', section: 'Create', navGroup: 'Media', previousPaths: ['/create/media'] },
  { id: 'nav.media.image', path: '/media/image', parentPath: '/media', label: 'Image', section: 'Create', tabGroup: 'media', tabId: 'image', navGroup: 'Generate', previousPaths: ['/image-gen'] },
  { id: 'nav.media.video', path: '/media/video', parentPath: '/media', label: 'Generate Video', tabLabel: 'Video', section: 'Create', tabGroup: 'media', tabId: 'video', navGroup: 'Generate', previousPaths: ['/video-gen', '/video/generate'] },
  { id: 'nav.media.avatar-studio', path: '/media/avatar-studio', parentPath: '/media', label: 'Avatar Studio', tabLabel: 'Avatar', section: 'Create', tabGroup: 'media', tabId: 'avatar-studio', navGroup: 'Generate' },
  // Retired as a standalone Media Gen tab; Runway now lives inside Video Gen's Runway backend lane.
  { id: 'nav.media.runway', path: '/media/video?backend=runway', label: 'Runway Creative', section: 'Create', previousPaths: ['/media/runway'] },
  { id: 'nav.media.gif', path: '/media/gif', parentPath: '/media', label: 'Animated GIF', tabLabel: 'GIF', section: 'Create', tabGroup: 'media', tabId: 'gif', navGroup: 'Generate' },
  { id: 'nav.media.prompt', path: '/media/prompt', parentPath: '/media', label: 'Prompt from Media', tabLabel: 'Prompt from Media', section: 'Create', tabGroup: 'media', tabId: 'prompt', navGroup: 'Tools' },
  { id: 'nav.media.pages', path: '/html-pages', label: 'HTML Pages', section: 'Create', navGroup: 'Production', previousPaths: ['/media/pages'], tabGroup: 'html-pages', tabId: 'create', tabLabel: 'Create' },
  { id: 'nav.media.pages.runs', path: '/html-pages/runs', label: 'HTML Pages Runs', section: 'Create', parentPath: '/html-pages', tabGroup: 'html-pages', tabId: 'runs', tabLabel: 'Runs' },
  { id: 'nav.media.pages.gallery', path: '/html-pages/gallery', label: 'HTML Pages Gallery', section: 'Create', parentPath: '/html-pages', tabGroup: 'html-pages', tabId: 'gallery', tabLabel: 'Gallery' },
  { id: 'nav.media.annotate', path: '/media/annotate', parentPath: '/media', label: 'Annotate', section: 'Create', tabGroup: 'media', tabId: 'annotate', navGroup: 'Tools', previousPaths: ['/annotate', '/annotate/:mediaKey'] },
  { id: 'nav.media.timeline', path: '/media/timeline', parentPath: '/media', label: 'Media Timeline', tabLabel: 'Timeline', section: 'Create', tabGroup: 'media', tabId: 'timeline', navGroup: 'Tools' },
  { id: 'nav.media.publish', path: '/media/publish', parentPath: '/media', label: 'Media Publish', tabLabel: 'Publish', section: 'Create', tabGroup: 'media', tabId: 'publish', navGroup: 'Tools' },
  // Consolidated with Media Library (/media/history) via its persisted Grid/Timeline toggle.
  { id: 'nav.media.gallery', path: '/media/history?view=gallery', label: 'Media Gallery', section: 'Create', previousPaths: ['/media/gallery'] },
  { id: 'nav.media.history', path: '/media/history', parentPath: '/media', label: 'Media History', section: 'Create', tabGroup: 'media', tabId: 'history', tabLabel: 'Library', navGroup: 'Library', previousPaths: ['/media-history'] },
  { id: 'nav.media.archive', path: '/media/archive', parentPath: '/media', label: 'Footage Archive', section: 'Create', tabGroup: 'media', tabId: 'archive', tabLabel: 'Archive', navGroup: 'Library' },
  { id: 'nav.media.collections', path: '/media/collections', parentPath: '/media', label: 'Collections', section: 'Create', tabGroup: 'media', tabId: 'collections', navGroup: 'Library' },
  // Hub row: `/code-animation` redirects to Run (CodeAnimation.jsx), so the sidebar nests Run, Gallery and Production under it.
  { id: 'nav.create.code-animation', path: '/code-animation', label: 'Code Animation', section: 'Create', navGroup: 'Production' },
  { id: 'nav.create.code-animation.run', path: '/code-animation/run', label: 'Code Animation Run', section: 'Create', parentPath: '/code-animation', tabGroup: 'code-animation', tabId: 'run', tabLabel: 'Run' },
  { id: 'nav.create.code-animation.gallery', path: '/code-animation/gallery', label: 'Code Animation Gallery', section: 'Create', parentPath: '/code-animation', tabGroup: 'code-animation', tabId: 'gallery', tabLabel: 'Gallery' },
  { id: 'nav.create.code-animation.production', path: '/code-animation/production', label: 'Code Animation Production', section: 'Create', parentPath: '/code-animation', tabGroup: 'code-animation', tabId: 'production', tabLabel: 'Production' },
  { id: 'nav.create.creative-director', path: '/creative-director', label: 'Creative Director', section: 'Create', navGroup: 'Production', previousPaths: ['/video', '/video/:id', '/video/:id/:tab', '/video/:id/:tab/:sceneId', '/media/creative-director', '/media/creative-director/:id', '/media/creative-director/:id/:tab', '/media/creative-director/:id/:tab/:sceneId'] },
  { id: 'nav.create.creative-commission', path: '/creative-commission', label: 'Creative Commissions', section: 'Create', parentPath: '/creative-director' },
  { id: 'nav.create.creative-commission.new', path: '/creative-commission/new', label: 'New Creative Commission', section: 'Create' },
  { id: 'nav.create.film', path: '/film', label: 'Film', section: 'Create', navGroup: 'Production' },
  { id: 'nav.create.fableloom', path: '/fableloom', label: 'FableLoom', section: 'Create', parentPath: '/writers-room' },
  { id: 'nav.create.game', path: '/game', label: 'Game', section: 'Create', navGroup: 'Production' },
  { id: 'nav.create.music-video', path: '/music-video', label: 'Music Video', section: 'Create', navGroup: 'Production', previousPaths: ['/media/music-video', '/media/music-video/:projectId', '/media/music-video/*'] },
  { id: 'nav.create.music-video.new', path: '/music-video?new=project', label: 'New Music Video', section: 'Create' },
  { id: 'nav.create.music-video.setup', path: '/music-video/setup', label: 'Music Video Song', section: 'Create' },
  { id: 'nav.create.music-video.cast-sets', path: '/music-video/cast-sets', label: 'Music Video Look', section: 'Create' },
  { id: 'nav.create.music-video.board', path: '/music-video/board', label: 'Music Video Storyboard', section: 'Create' },
  { id: 'nav.create.music-video.previz', path: '/music-video/previz', label: 'Music Video Previz', section: 'Create' },
  { id: 'nav.create.music-video.produce', path: '/music-video/produce', label: 'Music Video Shots', section: 'Create' },
  { id: 'nav.create.music-video.review', path: '/music-video/review', label: 'Music Video Final Render', section: 'Create' },
  { id: 'nav.create.music-video.publish', path: '/music-video/publish', label: 'Music Video Publish', section: 'Create' },
  { id: 'nav.create.music-video.editor', path: '/music-video/editor', label: 'Music Video Editor', section: 'Create' },
  { id: 'nav.create.music-video.assets', path: '/music-video/assets', label: 'Music Video Assets', section: 'Create' },
  { id: 'nav.create.music-video.making-of', path: '/music-video/making-of', label: 'Music Video Making Of', section: 'Create' },
  { id: 'nav.create.music-video-cleanup', path: '/music-video/cleanup', label: 'Music Video Cleanup', section: 'Create' },
  { id: 'nav.create.decks', path: '/decks', label: 'Decks', section: 'Create', parentPath: '/game' },
  { id: 'nav.create.explorer', path: '/explorer', label: 'Explorer', section: 'Create', parentPath: '/catalog' },
  { id: 'nav.create.tabletop', path: '/tabletop', label: 'Board & Card Games', section: 'Create', parentPath: '/game' },
  { id: 'nav.create.mood-boards', path: '/mood-boards', label: 'Mood Boards', section: 'Create', parentPath: '/catalog' },
  { id: 'nav.create.storyboards', path: '/storyboards', label: 'Storyboards', section: 'Create', navGroup: 'Production' },
  // Promoted out of the Media Gen tabs to a top-level Create page (#2930),
  // now grouped under Game alongside other 2D/tabletop game assets.
  // The id stays `nav.media.sprites` — it's opaque and stored in palette
  // history, so renaming it would orphan those entries.
  { id: 'nav.media.sprites', path: '/sprites', label: 'Sprites', section: 'Create', parentPath: '/game', previousPaths: ['/media/sprites', '/media/sprites/:id'] },
  { id: 'nav.create.3d', path: '/3d', label: '3D', section: 'Create', navGroup: 'Media', tabGroup: '3d', tabId: 'meshes', tabLabel: 'Meshes & Blender', previousPaths: ['/media/3d', '/media/3d/:id'] },
  { id: 'nav.media.threejs', path: '/3d/threejs', parentPath: '/3d', label: 'Three.js Models', section: 'Create', tabGroup: '3d', tabId: 'threejs', tabLabel: 'Three.js', previousPaths: ['/media/threejs', '/media/threejs/:id'] },
  { id: 'nav.create.3d.avatars', path: '/3d/avatars', parentPath: '/3d', label: 'Humanoid Avatars', section: 'Create', tabGroup: '3d', tabId: 'avatars', tabLabel: 'Avatars' },
  { id: 'nav.create.world-builder', path: '/world-builder', label: 'World Builder', section: 'Create', parentPath: '/3d' },
  // ⌘K / voice only, no sidebar rows: these tabs belong to one project, so each opens the list to choose it.
  { id: 'nav.create.world-builder.assets', path: '/world-builder/assets', label: 'World Builder Assets', section: 'Create', previousPaths: ['/world-builder/concepts'] },
  { id: 'nav.create.world-builder.scene', path: '/world-builder/scene', label: 'World Builder Scene', section: 'Create' },
  { id: 'nav.create.world-builder.direct', path: '/world-builder/direct', label: 'World Builder Camera and Light', section: 'Create' },
  { id: 'nav.create.world-builder.runs', path: '/world-builder/runs', label: 'World Builder Activity', section: 'Create' },
  { id: 'nav.create.world-builder.settings', path: '/world-builder/settings', label: 'World Builder Settings', section: 'Create', previousPaths: ['/world-builder/overview'] },
  { id: 'nav.create.authors', path: '/authors', label: 'Authors', section: 'Create', parentPath: '/writers-room' },
  { id: 'nav.create.voice-studio', path: '/voices', label: 'Voice Studio', section: 'Create', parentPath: '/catalog' },
  { id: 'nav.create.universe-builder', path: '/universes', label: 'Universes', section: 'Create', navGroup: 'Production', previousPaths: ['/media/universe-builder', '/media/universe-builder/:universeId', '/universe-builder', '/universe-builder/:universeId'] },
  { id: 'nav.create.universe-builder.new', path: '/universes/new', label: 'New Universe', section: 'Create' },
  { id: 'nav.create.importer', path: '/importer', label: 'Importer', section: 'Create', parentPath: '/writers-room' },
  { id: 'nav.create.pipeline', path: '/pipeline', label: 'Series Pipeline', section: 'Create', navGroup: 'Writing', parentPath: '/writers-room' },
  { id: 'nav.create.pipeline.editorial-checks', path: '/pipeline/editorial-checks', label: 'Editorial Checks', section: 'Create', parentPath: '/writers-room' },
  { id: 'nav.create.pipeline-continuity-bible', path: '/pipeline/continuity-bible', label: 'Series Continuity', section: 'Create' },
  { id: 'nav.create.pipeline-voice-fingerprint', path: '/pipeline/voice-fingerprint', label: 'Voice Fingerprint', section: 'Create' },
  { id: 'nav.create.pipeline-export', path: '/pipeline/export', label: 'Prose Series Export', section: 'Create' },
  { id: 'nav.create.sharing', path: '/sharing', label: 'Sharing', section: 'Create', navGroup: 'Production', tabGroup: 'sharing', tabId: 'buckets', tabLabel: 'Buckets' },
  { id: 'nav.create.sharing-duplicates', path: '/sharing/duplicates', parentPath: '/sharing', label: 'Duplicates', section: 'Create', tabGroup: 'sharing', tabId: 'duplicates' },
  { id: 'nav.create.sharing-conflicts', path: '/sharing/conflicts', parentPath: '/sharing', label: 'Conflicts', section: 'Create', tabGroup: 'sharing', tabId: 'conflicts' },
  { id: 'nav.create.start-story', path: '/start-story', label: 'Start a Story', section: 'Create', navGroup: 'Writing' },
  { id: 'nav.create.story-builder', path: '/story-builder', label: 'Story Builder', section: 'Create', parentPath: '/writers-room' },
  { id: 'nav.create.rounds', path: '/rounds', label: 'Rounds', section: 'Create', parentPath: '/music' },
  { id: 'nav.create.rounds-guide', path: '/rounds/guide', label: 'Rounds Guide', section: 'Create' },
  { id: 'nav.create.music', path: '/music', label: 'Music', section: 'Create', navGroup: 'Media' },
  { id: 'nav.create.music-daw', path: '/music/daw', parentPath: '/music', label: 'Music DAW', section: 'Create', tabGroup: 'music', tabId: 'daw', tabLabel: 'DAW', previousPaths: ['/music/tracks', '/music/daw/library'] },
  { id: 'nav.create.music-generate', path: '/music/generate', parentPath: '/music', label: 'Music Designer', section: 'Create', tabGroup: 'music', tabId: 'generate', tabLabel: 'Generate' },
  // DAW code commands and compatibility redirects for saved takes.
  { id: 'nav.create.music-code', path: '/music/daw/code', label: 'New Coded Track in DAW', section: 'Create', navGroup: 'Media', previousPaths: ['/music/code', '/music/code/:language', '/music/code/:language/:trackId/:renderId'] },
  { id: 'nav.create.music-code-synth', path: '/music/daw/code/synth', label: 'PortOS Synth Music Code', section: 'Create', previousPaths: ['/music/daw/code/walzer'] },
  { id: 'nav.create.music-synth-demo', path: '/music/daw/code/synth?demo=1', label: 'Synth Demo Song', section: 'Create' },
  { id: 'nav.create.music-code-strudel', path: '/music/daw/code/strudel', label: 'Strudel Music Code', section: 'Create' },
  { id: 'nav.create.music-code-tonejs', path: '/music/daw/code/tonejs', label: 'Tone.js Music Code', section: 'Create' },
  { id: 'nav.create.music-code-supercollider', path: '/music/daw/code/supercollider', label: 'SuperCollider Music Code', section: 'Create' },
  { id: 'nav.create.music-artists', path: '/music/artists', parentPath: '/music', label: 'Music Artists', section: 'Create', tabGroup: 'music', tabId: 'artists', tabLabel: 'Artists' },
  { id: 'nav.create.music-albums', path: '/music/albums', parentPath: '/music', label: 'Music Albums', section: 'Create', tabGroup: 'music', tabId: 'albums', tabLabel: 'Albums' },
  // Moved from Brain to Create alongside Music; ids stay stable for palette history and pins.
  // No 'songs'/'song' aliases — those already resolve to nav.create.rounds (first-declared wins).
  { id: 'nav.brain.songbook', path: '/songbook', label: 'SongBook', section: 'Create', parentPath: '/music', previousPaths: ['/brain/songbook'] },
  { id: 'nav.brain.songbook.import', path: '/songbook/import', label: 'Import SongBook', section: 'Create', previousPaths: ['/brain/songbook/import'] },
  { id: 'nav.media.settings', path: '/media/image?settings=1', label: 'Media Gen Settings', section: 'Create' },
  { id: 'nav.writers-room', path: '/writers-room', label: 'Writers Room', section: 'Create', navGroup: 'Writing', previousPaths: ['/create/story'] },
  { id: 'nav.writers-room.guide', path: '/writers-room/guide', label: 'Writers Room Guide', section: 'Create' },
  // /prompts lands on its Stages tab; each editor is its own `/prompts/:tab`
  // route, and a pre-route `/prompts?tab=` link redirects onto it in the page.
  { id: 'nav.settings.prompts', path: '/prompts', label: 'Prompts', section: 'Settings', tabId: 'prompts', navGroup: 'Agents' },
  { id: 'nav.settings.prompts.variables', path: '/prompts/variables', label: 'Prompt Variables', section: 'Settings' },
  // The AI Providers page is three views over the composed model (#7567, epic
  // #7561): Presets (the stored records, the page's index), Harnesses (the
  // programs and their enablement, plus credential-bootstrap apps) and Services
  // (instances of a service definition: plan, credential, catalog). Each is its
  // own URL so a card can be linked and reached from ⌘K and voice; the retired
  // Backend Connections drawer (#6369) redirects onto Services.
  { id: 'nav.settings.providers', path: PROVIDERS_PAGE_PATH, label: 'Providers', section: 'Models', tabId: 'providers', navGroup: 'Connect', previousPaths: ['/ai'] },
  { id: 'nav.settings.providers.new', path: '/ai/presets/new', label: 'New Provider Preset', section: 'Models' },
  { id: 'nav.ai.harnesses', path: '/ai/harnesses', label: 'Harnesses', section: 'Models', tabId: 'harnesses', navGroup: 'Connect', previousPaths: ['/models/harnesses'] },
  { id: 'nav.ai.services', path: '/ai/services', label: 'AI Services', section: 'Models', tabId: 'services', navGroup: 'Connect', previousPaths: ['/ai/connections', '/ai/connections/:connectionId'] },
  { id: 'nav.ai.services.new', path: '/ai/services/new', label: 'New AI Service', section: 'Models' },
  { id: 'nav.settings.fleet-llm', path: '/ai/fleet', label: 'Fleet LLM Setup', section: 'Settings' },

  { id: 'nav.brain.inbox', path: '/brain/inbox', label: 'Inbox', section: 'Brain', tabGroup: 'brain', tabId: 'inbox', navGroup: 'Capture' },
  { id: 'nav.brain.threads', path: '/brain/threads', label: 'Threads', section: 'Brain', tabGroup: 'brain', tabId: 'threads', navGroup: 'Capture' },
  { id: 'nav.brain.ideas', path: '/brain/ideas', label: 'Ideas', section: 'Brain', tabGroup: 'brain', tabId: 'ideas', navGroup: 'Capture' },
  { id: 'nav.brain.question', path: '/brain/question', label: 'Question', section: 'Brain', tabGroup: 'brain', tabId: 'question', navGroup: 'Capture', previousPaths: ['/brain/digest'] },
  { id: 'nav.brain.daily-log', path: '/brain/daily-log', label: 'Daily Log', section: 'Brain', tabGroup: 'brain', tabId: 'daily-log', navGroup: 'Capture' },
  { id: 'nav.brain.links', path: '/brain/links', label: 'Links', section: 'Brain', tabGroup: 'brain', tabId: 'links', navGroup: 'Knowledge' },
  { id: 'nav.brain.meditation', path: '/brain/meditation', label: 'Meditation', section: 'Brain', tabGroup: 'brain', tabId: 'meditation', navGroup: 'Knowledge' },
  { id: 'nav.brain.memory', path: '/brain/memory', label: 'Memory', section: 'Brain', tabGroup: 'brain', tabId: 'memory', navGroup: 'Knowledge' },
  { id: 'nav.brain.notes', path: '/brain/notes', label: 'Notes', section: 'Brain', tabGroup: 'brain', tabId: 'notes', navGroup: 'Knowledge' },
  { id: 'nav.brain.graph', path: '/brain/graph', label: 'Memory Graph', tabLabel: 'Graph', section: 'Brain', tabGroup: 'brain', tabId: 'graph', navGroup: 'Knowledge' },
  { id: 'nav.brain.research', path: '/brain/research', label: 'Research', section: 'Brain', tabGroup: 'brain', tabId: 'research', navGroup: 'Knowledge', feature: 'brain-research' },
  { id: 'nav.brain.feeds', path: '/brain/feeds', label: 'Feeds', section: 'Brain', tabGroup: 'brain', tabId: 'feeds', navGroup: 'Sources' },
  { id: 'nav.brain.trust', path: '/brain/trust', label: 'Trust', section: 'Brain', tabGroup: 'brain', tabId: 'trust', navGroup: 'System' },
  { id: 'nav.brain.import', path: '/brain/import', label: 'Import', section: 'Brain', tabGroup: 'brain', tabId: 'import', navGroup: 'System' },
  // Spotify and YouTube moved out of Settings into Brain (alongside Timeline,
  // which these feed) — ids kept stable since they're opaque, persisted
  // palette-history values; only the path and section move.
  { id: 'nav.settings.spotify', path: '/brain/spotify', label: 'Spotify', section: 'Brain', tabGroup: 'brain', tabId: 'spotify', navGroup: 'Sources', previousPaths: ['/settings/spotify'] },
  { id: 'nav.settings.youtube', path: '/brain/youtube', label: 'YouTube', section: 'Brain', tabGroup: 'brain', tabId: 'youtube', navGroup: 'Sources', previousPaths: ['/settings/youtube'] },
  { id: 'nav.brain.config', path: '/brain/config', label: 'Brain Config', tabLabel: 'Config', section: 'Brain', tabGroup: 'brain', tabId: 'config', navGroup: 'System' },
  { id: 'nav.brain.idealoom', path: '/brain/ideas?view=lists', label: 'IdeaLoom Lists', section: 'Brain' },
  { id: 'nav.rapid-reader', path: '/rapid-reader', label: 'Rapid Reader', section: 'Brain' },

  { id: 'nav.calendar.agenda', path: '/calendar/agenda', label: 'Agenda', section: 'Calendar', tabGroup: 'calendar', tabId: 'agenda', navGroup: 'Calendar' },
  { id: 'nav.calendar.day', path: '/calendar/day', label: 'Day', section: 'Calendar', tabGroup: 'calendar', tabId: 'day', navGroup: 'Calendar' },
  { id: 'nav.calendar.week', path: '/calendar/week', label: 'Week', section: 'Calendar', tabGroup: 'calendar', tabId: 'week', navGroup: 'Calendar' },
  { id: 'nav.calendar.month', path: '/calendar/month', label: 'Month', section: 'Calendar', tabGroup: 'calendar', tabId: 'month', navGroup: 'Calendar' },
  { id: 'nav.calendar.lifetime', path: '/calendar/lifetime', label: 'Lifetime', section: 'Calendar', tabGroup: 'calendar', tabId: 'lifetime', navGroup: 'Review', previousPaths: ['/meatspace/calendar'] },
  { id: 'nav.calendar.review', path: '/calendar/review', label: 'Review', section: 'Calendar', tabGroup: 'calendar', tabId: 'review', navGroup: 'Review' },
  { id: 'nav.calendar.sync', path: '/calendar/sync', label: 'Sync', section: 'Calendar', tabGroup: 'calendar', tabId: 'sync', navGroup: 'Manage' },
  { id: 'nav.calendar.config', path: '/calendar/config', label: 'Calendar Config', tabLabel: 'Config', section: 'Calendar', tabGroup: 'calendar', tabId: 'config', navGroup: 'Manage' },

  { id: 'nav.cos.dashboard', path: '/cos/dashboard', label: 'Dashboard', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'dashboard', navGroup: 'Operations', previousPaths: ['/cos/gsd'], preservePreviousPathSuffix: false },
  { id: 'nav.cos.tasks', path: '/cos/tasks', label: 'Tasks', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'tasks', navGroup: 'Operations' },
  { id: 'nav.cos.agents', path: '/cos/agents', label: 'Agents', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'agents', navGroup: 'Operations' },
  { id: 'nav.cos.jobs', path: '/cos/jobs', label: 'System Tasks', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'jobs', navGroup: 'Operations' },
  { id: 'nav.cos.runs', path: '/cos/runs', label: 'Runs', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'runs', navGroup: 'Diagnostics', previousPaths: ['/devtools/runs'] },
  { id: 'nav.cos.run-events', path: '/cos/runs/events', label: 'Run Events', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'run-events', navGroup: 'Diagnostics', previousPaths: ['/cos/run-events'] },
  { id: 'nav.cos.schedule', path: '/cos/schedule', label: 'Schedule', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'schedule', navGroup: 'Planning', previousPaths: ['/devtools/quota-burn', '/devtools/quota-burn/*'], preservePreviousPathSuffix: false },
  // Keep the workflow aliases for the Schedule Timeline. Bare timeline belongs to Media Gen.
  { id: 'nav.cos.workflow', path: '/cos/schedule/timeline', label: 'Schedule Timeline', tabLabel: 'Timeline', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'workflow', navGroup: 'Planning', previousPaths: ['/cos/workflow'] },
  { id: 'nav.cos.learning', path: '/cos/learning', label: 'Learning', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'learning', navGroup: 'Intelligence' },
  { id: 'nav.cos.memory', path: '/cos/memory', label: 'Memory', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'memory', navGroup: 'Intelligence' },
  { id: 'nav.cos.mind', path: '/cos/mind', label: 'Mind', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'mind', navGroup: 'Intelligence' },
  { id: 'nav.cos.config', path: '/cos/config', label: 'Chief of Staff Config', tabLabel: 'Config', section: 'Chief of Staff', tabGroup: 'cos', tabId: 'config', navGroup: 'Diagnostics' },
  { id: 'nav.feature-agents', path: '/feature-agents', label: 'Feature Agents', section: 'Chief of Staff' },
  { id: 'nav.feature-agents.create', path: '/feature-agents/create', label: 'Create Feature Agent', section: 'Chief of Staff' },
  { id: 'nav.cos.mind-tools', path: '/cos/mind?panel=tools', label: 'Mind Tools', section: 'Chief of Staff', previousPaths: ['/cos/tools', '/cos/mind/tools'] },

  { id: 'nav.messages.inbox', path: '/messages/inbox', label: 'Inbox', section: 'Comms', tabGroup: 'messages', tabId: 'inbox', navGroup: 'Messages' },
  { id: 'nav.messages.drafts', path: '/messages/drafts', label: 'Drafts', section: 'Comms', tabGroup: 'messages', tabId: 'drafts', navGroup: 'Messages' },
  { id: 'nav.messages.newsletters', path: '/messages/newsletters', label: 'Newsletters', section: 'Comms', tabGroup: 'messages', tabId: 'newsletters', navGroup: 'Messages' },
  // Comms feature group (#40): iMessage and Signal join the existing FaceTime
  // Audio toggle under the `comms` group in instanceFeatureRegistry.js. The
  // `<Route>` itself keeps resolving with the feature off, so bookmarks, direct
  // links, and voice `ui_navigate` still land — only ⌘K/sidebar visibility gates.
  // `feature` rides through `getPageNavTabs` onto the Messages tab strip, so the
  // pill is gated by the same field the sidebar reads.
  { id: 'nav.messages.imessage', path: '/messages/imessage', label: 'iMessage', section: 'Comms', tabGroup: 'messages', tabId: 'imessage', navGroup: 'Messages', feature: 'imessage', previousPaths: ['/imessage', '/imessage/:chatKey'] },
  { id: 'nav.messages.signal', path: '/messages/signal', label: 'Signal', section: 'Comms', tabGroup: 'messages', tabId: 'signal', navGroup: 'Messages', feature: 'signal', previousPaths: ['/settings/signal'] },
  { id: 'nav.messages.contacts', path: '/messages/contacts', label: 'Contacts', section: 'Comms', tabGroup: 'messages', tabId: 'contacts', navGroup: 'Manage', previousPaths: ['/settings/contacts'] },
  // Ingestion config is a drawer over the iMessage manager (?settings=1), not a
  // Settings page — the settings-* aliases stay so "open iMessage settings" still lands.
  { id: 'nav.messages.imessage-settings', path: '/messages/imessage?settings=1', label: 'iMessage Settings', section: 'Comms', feature: 'imessage' },
  { id: 'nav.messages.sync', path: '/messages/sync', label: 'Sync', section: 'Comms', tabGroup: 'messages', tabId: 'sync', navGroup: 'Manage' },
  { id: 'nav.messages.config', path: '/messages/config', label: 'Comms Config', tabLabel: 'Config', section: 'Comms', tabGroup: 'messages', tabId: 'config', navGroup: 'Manage' },
  // X and Stacker News join the Comms feature group alongside iMessage and
  // Signal — default ON, so an existing install sees no change;
  // only ⌘K/sidebar visibility gates on the flag, the `<Route>` itself keeps
  // resolving with the feature off.
  { id: 'nav.stacker-news', path: '/stacker-news', label: 'Stacker News', section: 'Comms', feature: 'stacker-news' },
  { id: 'nav.x', path: '/x', label: 'X', section: 'Comms', feature: 'x' },
  { id: 'nav.timeline', path: '/timeline', label: 'Life Timeline', section: 'Brain' },
  { id: 'nav.tribe', path: '/tribe', label: 'Tribe', section: 'Brain' },

  { id: 'nav.browser', path: '/browser', label: 'Browser', section: 'Dev Tools', navGroup: 'Developer' },
  { id: 'nav.devtools.runner', path: '/devtools/runner', label: 'Code', section: 'Dev Tools', navGroup: 'Developer' },
  { id: 'nav.devtools.dashboard', path: '/devtools/dashboard', label: 'Dashboard', section: 'Dev Tools', navGroup: 'Developer', previousPaths: ['/devtools'] },
  { id: 'nav.devtools.datadog', path: '/devtools/datadog', label: 'DataDog', section: 'Dev Tools', navGroup: 'Developer', feature: 'datadog', previousPaths: ['/datadog'] },
  { id: 'nav.devtools.github', path: '/devtools/github', label: 'GitHub', section: 'Dev Tools', navGroup: 'Developer' },
  // GitHub page tabs also appear under the GitHub sidebar destination.
  { id: 'nav.devtools.github-inbox', path: '/devtools/github/inbox', parentPath: '/devtools/github', label: 'GitHub Inbox', section: 'Dev Tools', tabGroup: 'github', tabId: 'inbox', tabLabel: 'Inbox' },
  { id: 'nav.devtools.github-automations', path: '/devtools/github/automations', parentPath: '/devtools/github', label: 'GitHub Automations', section: 'Dev Tools', tabGroup: 'github', tabId: 'automations', tabLabel: 'Automations' },
  { id: 'nav.devtools.github-audit', path: '/devtools/github/audit', parentPath: '/devtools/github', label: 'GitHub Notification Audit', section: 'Dev Tools', tabGroup: 'github', tabId: 'audit', tabLabel: 'Audit' },
  { id: 'nav.devtools.github-repos', path: '/devtools/github/repos', parentPath: '/devtools/github', label: 'GitHub Repos', section: 'Dev Tools', tabGroup: 'github', tabId: 'repos', tabLabel: 'Repos' },
  { id: 'nav.devtools.github-accounts', path: '/devtools/github/accounts', parentPath: '/devtools/github', label: 'GitHub Accounts', section: 'Dev Tools', tabGroup: 'github', tabId: 'accounts', tabLabel: 'Accounts' },
  { id: 'nav.devtools.history', path: '/devtools/history', label: 'History', section: 'Dev Tools', navGroup: 'Developer' },
  // History page tabs also appear under the History sidebar destination.
  { id: 'nav.devtools.history-operator-ledger', path: '/devtools/history/operator-ledger', parentPath: '/devtools/history', label: 'Operator Ledger', section: 'Dev Tools', tabGroup: 'devtools-history', tabId: 'operator-ledger' },
  { id: 'nav.devtools.history-process-history', path: '/devtools/history/process-history', parentPath: '/devtools/history', label: 'Process History', section: 'Dev Tools', tabGroup: 'devtools-history', tabId: 'process-history' },
  { id: 'nav.devtools.image-clean', path: '/devtools/image-clean', label: 'Image Cleaner', section: 'Dev Tools', navGroup: 'Utilities' },
  { id: 'nav.devtools.jira', path: '/devtools/jira', label: 'JIRA', section: 'Dev Tools', navGroup: 'Developer', feature: 'jira', previousPaths: ['/jira'] },
  { id: 'nav.devtools.jira-reports', path: '/devtools/jira/reports', label: 'JIRA Reports', section: 'Dev Tools', navGroup: 'Developer', feature: 'jira' },
  { id: 'nav.shell', path: '/shell', label: 'Shell', section: 'Dev Tools', navGroup: 'Developer' },
  // ⌘K / voice only — no sidebar row: the view is reached from the Shell page's
  // PortOS | iTerm2 switch (#8114).
  { id: 'nav.shell-iterm', path: '/shell/iterm', label: 'iTerm2 Sessions', section: 'Dev Tools', feature: 'iterm' },
  { id: 'nav.devtools.usage', path: '/devtools/usage', label: 'Usage', section: 'Models', tabId: 'usage', navGroup: 'Operate' },
  { id: 'nav.devtools.video-download', path: '/devtools/video-download', label: 'Video Downloader', section: 'Dev Tools', navGroup: 'Utilities' },
  { id: 'nav.workspace-contexts', path: '/workspace-contexts', label: 'Workspaces', section: 'Dev Tools', navGroup: 'Developer' },

  // Digital Twin's 16 sections render as five groups in-page — Profile,
  // Sources, Assessment, Presence, Legacy — driven directly by `navGroup`.
  // Secondary tabs nest under `/digital-twin/overview` in the Identity sidebar
  // (`parentPath`) while every active section keeps its own entry so ⌘K and
  // voice still address it directly; the grouping shows up here as a `keywords`
  // group tag on every section plus a `twin-<group>` alias on one member of each
  // group, so "twin sources" lands somewhere sensible without adding a
  // group-only path that no route serves.
  // Declaration order below is the page's tab order, which runs group by group
  // (Profile → Sources → Assessment → Presence → Legacy).
  { id: 'nav.twin.overview', path: '/digital-twin/overview', label: 'Overview', section: 'Identity', tabGroup: 'digital-twin', tabId: 'overview', navGroup: 'Profile' },
  { id: 'nav.twin.identity', path: '/digital-twin/identity', parentPath: '/digital-twin/overview', label: 'Identity', section: 'Identity', tabGroup: 'digital-twin', tabId: 'identity', navGroup: 'Profile' },
  { id: 'nav.twin.personas', path: '/digital-twin/personas', parentPath: '/digital-twin/overview', label: 'Personas', section: 'Identity', tabGroup: 'digital-twin', tabId: 'personas', navGroup: 'Profile' },
  { id: 'nav.twin.taste', path: '/digital-twin/taste', parentPath: '/digital-twin/overview', label: 'Taste', section: 'Identity', tabGroup: 'digital-twin', tabId: 'taste', navGroup: 'Profile', previousPaths: ['/insights/taste-identity'] },
  { id: 'nav.twin.documents', path: '/digital-twin/documents', parentPath: '/digital-twin/overview', label: 'Documents', section: 'Identity', tabGroup: 'digital-twin', tabId: 'documents', navGroup: 'Sources' },
  { id: 'nav.twin.import', path: '/digital-twin/import', parentPath: '/digital-twin/overview', label: 'Import', section: 'Identity', tabGroup: 'digital-twin', tabId: 'import', navGroup: 'Sources' },
  { id: 'nav.twin.accounts', path: '/digital-twin/accounts', parentPath: '/digital-twin/overview', label: 'Accounts', section: 'Identity', tabGroup: 'digital-twin', tabId: 'accounts', navGroup: 'Sources' },
  { id: 'nav.twin.interview', path: '/digital-twin/interview', parentPath: '/digital-twin/overview', label: 'Interview', section: 'Identity', tabGroup: 'digital-twin', tabId: 'interview', navGroup: 'Sources' },
  { id: 'nav.twin.autobiography', path: '/digital-twin/autobiography', parentPath: '/digital-twin/overview', label: 'Autobiography', section: 'Identity', feature: 'autobiography', tabGroup: 'digital-twin', tabId: 'autobiography', navGroup: 'Sources' },
  { id: 'nav.twin.enrich', path: '/digital-twin/enrich', parentPath: '/digital-twin/overview', label: 'Enrich', section: 'Identity', tabGroup: 'digital-twin', tabId: 'enrich', navGroup: 'Sources' },
  { id: 'nav.twin.test', path: '/digital-twin/test', parentPath: '/digital-twin/overview', label: 'Test', section: 'Identity', tabGroup: 'digital-twin', tabId: 'test', navGroup: 'Assessment' },
  { id: 'nav.twin.personality', path: '/digital-twin/personality', parentPath: '/digital-twin/overview', label: 'Personality', section: 'Identity', tabGroup: 'digital-twin', tabId: 'personality', navGroup: 'Assessment' },
  { id: 'nav.twin.voice', path: '/digital-twin/voice', parentPath: '/digital-twin/overview', label: 'Communication Style', section: 'Identity', tabGroup: 'digital-twin', tabId: 'voice', navGroup: 'Presence' },
  { id: 'nav.twin.appearance', path: '/digital-twin/appearance', parentPath: '/digital-twin/overview', label: 'Appearance', section: 'Identity', tabGroup: 'digital-twin', tabId: 'appearance', navGroup: 'Presence' },
  { id: 'nav.twin.avatar-bio', path: '/digital-twin/avatar-bio', parentPath: '/digital-twin/overview', label: 'Avatar Bio', section: 'Identity', tabGroup: 'digital-twin', tabId: 'avatar-bio', navGroup: 'Presence' },
  { id: 'nav.twin.export', path: '/digital-twin/export', parentPath: '/digital-twin/overview', label: 'Export & Archive', section: 'Identity', tabGroup: 'digital-twin', tabId: 'export', navGroup: 'Legacy' },
  // Consolidated into Export & Archive (/digital-twin/export) via its inline mode switcher.
  // Opaque ids stay stable for saved palette history and voice/⌘K search.
  { id: 'nav.twin.legacy', path: '/digital-twin/export?mode=legacy', label: 'Legacy Bundle', section: 'Identity', previousPaths: ['/digital-twin/legacy'] },
  { id: 'nav.twin.time-capsule', path: '/digital-twin/export?mode=time-capsule', label: 'Time Capsule', section: 'Identity', previousPaths: ['/digital-twin/time-capsule'] },
  { id: 'nav.ask', path: '/ask', label: 'Ask Yourself', section: 'Identity' },
  { id: 'nav.character', path: '/character', label: 'Character', section: 'Identity' },
  { id: 'nav.goals', path: '/goals/list', label: 'Goals', section: 'Goals', tabGroup: 'goals', tabId: 'list', tabLabel: 'List' },
  { id: 'nav.goals.tree', path: '/goals/tree', label: 'Goals Tree', section: 'Goals', tabGroup: 'goals', tabId: 'tree', tabLabel: 'Tree' },
  // Moved from Digital Twin into Goals; id stays `nav.twin.goals` so saved palette history stays intact.
  { id: 'nav.twin.goals', path: '/goals/longevity', label: 'Longevity', section: 'Goals', tabGroup: 'goals', tabId: 'longevity', tabLabel: 'Longevity', previousPaths: ['/digital-twin/goals'] },
  { id: 'nav.insights', path: '/insights/overview', label: 'Insights', section: 'Identity', tabGroup: 'insights', tabId: 'overview', tabLabel: 'Overview' },
  { id: 'nav.insights.genome-health', path: '/insights/genome-health', parentPath: '/insights/overview', label: 'Genome-Health', section: 'Identity', feature: 'health', tabGroup: 'insights', tabId: 'genome-health' },
  { id: 'nav.insights.cross-domain', path: '/insights/cross-domain', parentPath: '/insights/overview', label: 'Cross-Domain Patterns', section: 'Identity', tabGroup: 'insights', tabId: 'cross-domain' },
  { id: 'nav.insights.goal-scorecard', path: '/insights/goal-scorecard', parentPath: '/insights/overview', label: 'Goal Scorecard', section: 'Identity', tabGroup: 'insights', tabId: 'goal-scorecard' },
  { id: 'nav.insights.portos-metrics', path: '/insights/portos-metrics', parentPath: '/insights/overview', label: 'PortOS Metrics', section: 'Identity', tabGroup: 'insights', tabId: 'portos-metrics' },
  { id: 'nav.identity.privacy-overview', path: '/privacy/overview', label: 'Privacy', section: 'Identity', tabGroup: 'privacy', tabId: 'overview', tabLabel: 'Overview' },
  { id: 'nav.identity.privacy-vault', path: '/privacy/vault', parentPath: '/privacy/overview', label: 'Vault', section: 'Identity', tabGroup: 'privacy', tabId: 'vault' },
  { id: 'nav.identity.privacy-organizations', path: '/privacy/organizations', parentPath: '/privacy/overview', label: 'Organizations', section: 'Identity', tabGroup: 'privacy', tabId: 'organizations' },
  { id: 'nav.identity.privacy-changes', path: '/privacy/changes', parentPath: '/privacy/overview', label: 'Changes', section: 'Identity', tabGroup: 'privacy', tabId: 'changes' },
  { id: 'nav.identity.privacy-brokers', path: '/privacy/brokers', parentPath: '/privacy/overview', label: 'Brokers', section: 'Identity', tabGroup: 'privacy', tabId: 'brokers' },

  { id: 'nav.meatspace.overview', path: '/meatspace/overview', label: 'Overview', section: 'Health', tabGroup: 'meatspace', tabId: 'overview', navGroup: 'Vitals' },
  { id: 'nav.meatspace.age', path: '/meatspace/age', label: 'Age', section: 'Health', tabGroup: 'meatspace', tabId: 'age', navGroup: 'Vitals' },
  { id: 'nav.meatspace.alcohol', path: '/meatspace/alcohol', label: 'Alcohol', section: 'Health', tabGroup: 'meatspace', tabId: 'alcohol', navGroup: 'Habits' },
  { id: 'nav.meatspace.blood', path: '/meatspace/blood', label: 'Blood', section: 'Health', tabGroup: 'meatspace', tabId: 'blood', navGroup: 'Biomarkers' },
  { id: 'nav.meatspace.body', path: '/meatspace/body', label: 'Body', section: 'Health', tabGroup: 'meatspace', tabId: 'body', navGroup: 'Vitals' },
  { id: 'nav.meatspace.export', path: '/meatspace/export', label: 'Export', section: 'Health', tabGroup: 'meatspace', tabId: 'export', navGroup: 'Data' },
  { id: 'nav.meatspace.genome', path: '/meatspace/genome', label: 'Genome', section: 'Health', tabGroup: 'meatspace', tabId: 'genome', navGroup: 'Biomarkers' },
  { id: 'nav.meatspace.health', path: '/meatspace/health', label: 'Body Health', section: 'Health', tabGroup: 'meatspace', tabId: 'health', tabLabel: 'Health', navGroup: 'Vitals' },
  { id: 'nav.meatspace.settings', path: '/meatspace/settings', label: 'Settings', section: 'Health', tabGroup: 'meatspace', tabId: 'settings', navGroup: 'Data' },
  { id: 'nav.meatspace.lifestyle', path: '/meatspace/lifestyle', label: 'Lifestyle', section: 'Health', tabGroup: 'meatspace', tabId: 'lifestyle', navGroup: 'Habits' },
  { id: 'nav.meatspace.nicotine', path: '/meatspace/nicotine', label: 'Nicotine', section: 'Health', tabGroup: 'meatspace', tabId: 'nicotine', navGroup: 'Habits' },

  { id: 'nav.post.launcher', path: '/post/launcher', label: 'Launcher', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'launcher', navGroup: 'Practice' },
  { id: 'nav.post.config', path: '/post/config', label: 'Training Config', tabLabel: 'Config', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'config', navGroup: 'Tracking' },
  { id: 'nav.post.config.ai-drills', path: '/post/config?tab=ai-drills', label: 'AI Drills Config', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.explore', path: '/post/explore', label: 'Explore', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'explore', navGroup: 'Practice' },
  { id: 'nav.post.history', path: '/post/history', label: 'History', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'history', navGroup: 'Tracking' },
  { id: 'nav.post.learn', path: '/post/learn', label: 'Learn', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'learn', navGroup: 'Trainers' },
  { id: 'nav.post.memory', path: '/post/memory', label: 'Memory', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'memory', navGroup: 'Trainers' },
  { id: 'nav.post.memory.elements', path: '/post/memory/elements', label: 'Elements', section: WORKSPACES.brainTraining.label },
  // Elements practice modes are individually navigable, the way each Morse mode
  // is — so ⌘K and voice can start a drill instead of only opening the page
  // (issue #3249). Per-item memory routes (`/post/memory/:itemId`) stay dynamic
  // and unregistered, like other `:id` detail routes.
  { id: 'nav.post.memory.elements.study', path: '/post/memory/elements/element-study', label: 'Elements Flash Cards', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.memory.elements.flash', path: '/post/memory/elements/element-flash', label: 'Element Flash', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.memory.elements.lyrics', path: '/post/memory/elements/fill-blank', label: 'Elements Fill the Lyrics', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.memory.elements.learn', path: '/post/memory/elements/learn', label: 'Elements Learn Lyrics', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse', path: '/post/morse', label: 'Morse', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'morse', navGroup: 'Trainers' },
  { id: 'nav.post.plan', path: '/post/plan', label: 'Practice Plan', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'plan', navGroup: 'Practice' },
  { id: 'nav.post.morse.copy', path: '/post/morse/copy', label: 'Morse Copy', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse.head-copy', path: '/post/morse/head-copy', label: 'Morse Head Copy', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse.send', path: '/post/morse/send', label: 'Morse Send', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse.tree', path: '/post/morse?ref=tree', label: 'Morse Tree', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse.length', path: '/post/morse?ref=length', label: 'Morse Length', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.morse.list', path: '/post/morse?ref=list', label: 'Morse List', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.progress', path: '/post/progress', label: 'Progress', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'progress', navGroup: 'Tracking' },
  { id: 'nav.post.progress.sessions', path: '/post/progress/sessions', label: 'Progress Sessions', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.rhetoric', path: '/post/rhetoric', label: 'Rhetoric', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'rhetoric', navGroup: 'Trainers' },
  { id: 'nav.post.rhetoric.meter', path: '/post/rhetoric/meter', label: 'Rhetoric Iambic Pentameter', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.rhetoric.diacope', path: '/post/rhetoric/diacope', label: 'Rhetoric Diacope', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.rhetoric.chiasmus', path: '/post/rhetoric/chiasmus', label: 'Rhetoric Chiasmus', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.rhetoric.progressia', path: '/post/rhetoric/progressia', label: 'Rhetoric Progressia', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.rhetoric.brainstorm', path: '/post/rhetoric/brainstorm', label: 'Rhetorical Brainstorm', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.wordplay', path: '/post/wordplay', label: 'Wordplay', section: WORKSPACES.brainTraining.label, tabGroup: 'post', tabId: 'wordplay', navGroup: 'Trainers' },
  { id: 'nav.post.wordplay.compound-chain', path: '/post/wordplay/compound-chain', label: 'Compound Chain', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.wordplay.bridge-word', path: '/post/wordplay/bridge-word', label: 'Bridge Word', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.wordplay.double-meaning', path: '/post/wordplay/double-meaning', label: 'Double Meaning', section: WORKSPACES.brainTraining.label },
  { id: 'nav.post.wordplay.idiom-twist', path: '/post/wordplay/idiom-twist', label: 'Idiom Twist', section: WORKSPACES.brainTraining.label },

  { id: 'nav.settings.ai-assignments', path: '/settings/ai-assignments', label: 'AI Assignments', section: 'Settings', tabId: 'ai-assignments', navGroup: 'Agents' },
  { id: 'nav.settings.api-access', path: '/settings/api-access', label: 'API Access', section: 'Settings', tabId: 'api-access', navGroup: 'Access' },
  { id: 'nav.devtools.api-explorer', path: '/api-reference/catalog', label: 'API Explorer', section: 'Dev Tools', navGroup: 'Developer', tabGroup: 'api-explorer', tabId: 'catalog', tabLabel: 'API Catalog' },
  { id: 'nav.devtools.api-explorer.rest', path: '/api-reference/rest', label: 'REST Reference', section: 'Dev Tools', parentPath: '/api-reference/catalog', tabGroup: 'api-explorer', tabId: 'rest' },
  { id: 'nav.devtools.api-explorer.events', path: '/api-reference/events', label: 'Event API', section: 'Dev Tools', parentPath: '/api-reference/catalog', tabGroup: 'api-explorer', tabId: 'events' },
  { id: 'nav.devtools.api-explorer.tools', path: '/api-reference/tools', label: 'Agent Tools', section: 'Dev Tools', parentPath: '/api-reference/catalog', tabGroup: 'api-explorer', tabId: 'tools' },
  { id: 'nav.settings.autofixer', path: '/settings/autofixer', label: 'Autofixer', section: 'Settings', tabId: 'autofixer', navGroup: 'Agents' },
  { id: 'nav.settings.backup', path: '/settings/backup', label: 'Backup', section: 'Settings', tabId: 'backup', navGroup: 'System' },
  { id: 'nav.settings.credentials', path: '/settings/credentials', label: 'Credentials', section: 'Settings', tabId: 'credentials', navGroup: 'Access' },
  { id: 'nav.settings.database', path: '/settings/database', label: 'Database', section: 'Settings', tabId: 'database', navGroup: 'System' },
  { id: 'nav.settings.features', path: '/settings/features', label: 'Features', section: 'Settings', tabId: 'features', navGroup: 'System' },
  { id: 'nav.settings.general', path: '/settings/general', label: 'General', section: 'Settings', tabId: 'general', navGroup: 'System', navPriority: 0 },
  { id: 'nav.settings.house-rules', path: '/settings/house-rules', label: 'House Rules', section: 'Settings', tabId: 'house-rules', navGroup: 'Media' },
  // Local-model management is its own top-level section (#4736), which grew to
  // cover every KIND of model this install manages (#4728) — image/video
  // checkpoints, LoRAs and their training datasets, embeddings, and the
  // image-to-3D runtimes. Several ids keep a `nav.settings.*` / `nav.media.*`
  // prefix: they are opaque and stored in palette history, so renaming them
  // would orphan those entries — only the path, label and section move.
  { id: 'nav.models.comparison', path: '/models/comparison', label: 'Comparison', section: 'Models', tabId: 'comparison', navGroup: 'Evaluate' },
  { id: 'nav.models.comparison.coding', path: '/models/comparison/coding', label: 'Coding Benchmarks', section: 'Models' },
  { id: 'nav.models.fallbacks', path: '/models/fallbacks', label: 'Fallbacks', section: 'Models', tabId: 'fallbacks', navGroup: 'Connect' },
  { id: 'nav.models.3d', path: '/models/3d', label: '3D', section: 'Models', tabId: '3d', navGroup: 'Library' },
  { id: 'nav.models.decision-classifiers', path: '/models/decision-classifiers', label: 'Decision Classifiers', section: 'Models', tabId: 'decision-classifiers', navGroup: 'Policies' },
  { id: 'nav.models.code-reviewers', path: '/models/code-reviewers', label: 'Code Reviewers', section: 'Models', tabId: 'code-reviewers', navGroup: 'Policies', previousPaths: ['/settings/code-reviewers', '/models/code-reviewers/follow-up'] },
  { id: 'nav.settings.embeddings', path: '/models/embeddings', label: 'Embeddings', section: 'Models', tabId: 'embeddings', navGroup: 'Library', previousPaths: ['/settings/embeddings'] },
  { id: 'nav.settings.local-llm', path: '/models/llms', label: 'Model Library', section: 'Models', tabId: 'llms', navGroup: 'Library', previousPaths: ['/settings/local-llm'] },
  { id: 'nav.models.llms.abuse', path: ABUSE_GUARD_PAGE_PATH, label: 'Abuse Guard', section: 'Models', tabId: 'abuse', navGroup: 'Policies' },
  { id: 'nav.models.llms.jev', path: '/models/decision-classifiers/jev', label: LOCAL_MODEL_ENGINES.jev.name, section: 'Models', parentPath: '/models/decision-classifiers', previousPaths: ['/models/llms/jev'] },
  { id: 'nav.models.laya-mlx', path: '/models/decision-classifiers/laya-mlx', label: LOCAL_MODEL_ENGINES['laya-mlx'].name, section: 'Models', parentPath: '/models/decision-classifiers' },
  { id: 'nav.models.embedding-head', path: '/models/decision-classifiers/embedding-head', label: LOCAL_MODEL_ENGINES['embedding-head'].name, section: 'Models', parentPath: '/models/decision-classifiers' },
  { id: 'nav.models.jev.try', path: '/models/decision-classifiers/jev/try', label: `${LOCAL_MODEL_ENGINES.jev.name} Try a decision`, section: 'Models' },
  { id: 'nav.models.jev.integrations', path: '/models/decision-classifiers/jev/integrations', label: `${LOCAL_MODEL_ENGINES.jev.name} Integrations`, section: 'Models' },
  { id: 'nav.models.jev.results', path: '/models/decision-classifiers/jev/results', label: `${LOCAL_MODEL_ENGINES.jev.name} Results`, section: 'Models' },
  { id: 'nav.models.jev.training', path: '/models/decision-classifiers/jev/training', label: `${LOCAL_MODEL_ENGINES.jev.name} Training`, section: 'Models' },
  { id: 'nav.models.jev.setup', path: '/models/decision-classifiers/jev/setup', label: `${LOCAL_MODEL_ENGINES.jev.name} Setup`, section: 'Models' },
  // Split out of the LLMs page (#7414): managing the SERVERS that run models is
  // a different job from browsing the weights they serve, and it was the LLMs
  // default view, not a drill-down — so it gets a sibling tab rather than a
  // pill. Declared AFTER `nav.settings.local-llm` on purpose: alias collisions
  // resolve first-declared-wins, so "ollama"/"llms" keep landing on the
  // catalog page even though this page starts those servers too.
  { id: 'nav.models.llms-runtimes', path: '/models/llms-runtimes', label: 'Runtimes', section: 'Models', tabId: 'llms-runtimes', navGroup: 'Connect', previousPaths: ['/models/llms/runtimes'] },
  { id: 'nav.media.loras', path: '/models/loras', label: 'LoRAs', section: 'Models', tabId: 'loras', navGroup: 'Library', previousPaths: ['/media/loras', '/settings/data-maintenance', '/media/training', '/media/training/:datasetId', '/models/training', '/models/training/:recordId'], preservePreviousPathSuffix: false },
  { id: 'nav.media.models', path: '/models/media', label: 'Media', section: 'Models', tabId: 'media', navGroup: 'Library', previousPaths: ['/media/models', '/media-models'] },
  { id: 'nav.models.performance', path: '/models/performance', label: 'Performance', section: 'Models', tabId: 'performance', navGroup: 'Evaluate' },
  { id: 'nav.models.performance.results', path: '/models/performance/results', label: 'Performance Results', section: 'Models' },
  { id: 'nav.models.performance.portos-benchmark', path: '/models/performance/portos-benchmark', label: 'PortOS Task Benchmark', section: 'Models' },
  { id: 'nav.models.performance.capabilities', path: '/models/performance/capabilities', label: 'Performance Capabilities', section: 'Models' },
  { id: 'nav.models.performance.agent-checks', path: '/models/performance/agent-checks', label: 'Performance Agent Checks', section: 'Models' },
  { id: 'nav.models.performance.coding-trials', path: '/models/performance/coding-trials', label: 'Coding Trials', section: 'Models' },
  { id: 'nav.models.performance.tuning', path: '/models/performance/tuning', label: 'Performance Tuning', section: 'Models' },
  // Absorbed the Dev Tools 'Model Resources' page (#4728), so its aliases and
  // keywords live here — 'model resources' and 'downloaded models' must keep
  // resolving after the fold.
  { id: 'nav.models.status', path: '/models/status', label: 'Status', section: 'Models', tabId: 'status', navGroup: 'Operate', previousPaths: ['/system-resources/models'] },
  { id: 'nav.models.subscriptions', path: '/models/subscriptions', label: 'Subscriptions', section: 'Models', tabId: 'subscriptions', navGroup: 'Operate' },
  { id: 'nav.settings.local-llm-playground', path: '/local-llm/playground', label: 'Playground', section: 'Models', tabId: 'playground', navGroup: 'Evaluate' },
  { id: 'nav.settings.mortalloom', path: '/settings/mortalloom', label: 'MortalLoom', section: 'Settings', tabId: 'mortalloom', navGroup: 'Integrations', feature: 'health' },
  { id: 'nav.settings.orchestration', path: '/settings/orchestration', label: 'Orchestration Profiles', section: 'Settings', tabId: 'orchestration', navGroup: 'Agents' },
  { id: 'nav.settings.security', path: '/settings/security', label: 'Security', section: 'Settings', tabId: 'security', navGroup: 'Access' },
  { id: 'nav.capabilities', path: '/capabilities', label: 'Setup', section: 'Settings' },
  { id: 'nav.settings.sharing', path: '/settings/sharing', label: 'Sharing', section: 'Settings', tabId: 'sharing', navGroup: 'Access' },
  { id: 'nav.settings.software', path: '/settings/software', label: 'Software', section: 'Settings', tabId: 'software', navGroup: 'System' },
  { id: 'nav.settings.telegram', path: '/settings/telegram', label: 'Telegram', section: 'Settings', tabId: 'telegram', navGroup: 'Integrations' },
  { id: 'nav.settings.voice', path: '/settings/voice', label: 'Voice', section: 'Settings', tabId: 'voice', navGroup: 'Integrations' },
  { id: 'nav.settings.facetime', path: '/settings/voice', label: 'FaceTime Audio', section: 'Settings', feature: 'facetime' },
  { id: 'nav.settings.voice-call', path: '/voice/call', label: 'Voice Call', section: 'Settings' },
  { id: 'nav.settings.call-host', path: '/voice/call-host', label: 'Call Host', section: 'Settings', feature: 'facetime' },

  { id: 'nav.ambient', path: '/ambient', label: 'Ambient', section: 'Dev Tools', navGroup: 'Utilities' },
  { id: 'nav.data', path: '/data', label: 'Data', section: 'Dev Tools', navGroup: 'Developer' },
  { id: 'nav.instances', path: '/instances', label: 'Instances', section: 'Dev Tools', navGroup: 'Developer' },
  { id: 'nav.loops', path: '/loops', label: 'Loops', section: 'Dev Tools', navGroup: 'Developer' },
  { id: 'nav.devtools.processes', path: '/devtools/processes', label: 'Processes', section: 'Dev Tools', navGroup: 'Developer', tabGroup: 'processes', tabId: 'pm2', tabLabel: TABS.processesPm2 },
  { id: 'nav.devtools.agents', path: '/devtools/processes/agents', parentPath: '/devtools/processes', label: 'AI Agents', section: 'Dev Tools', tabGroup: 'processes', tabId: 'agents', previousPaths: ['/devtools/agents'] },
  { id: 'nav.security', path: '/security', label: 'Security Camera', section: 'Dev Tools', navGroup: 'Utilities' },
  { id: 'nav.system-health', path: '/system-resources/overview', label: 'System Resources', section: 'Dev Tools', navGroup: 'Developer', tabGroup: 'system-resources', tabId: 'overview', tabLabel: 'Overview', previousPaths: ['/system-health', '/system-resources', '/cos/health'] },
  { id: 'nav.system-resources.storage', path: '/system-resources/storage', parentPath: '/system-resources/overview', label: 'Storage Report', section: 'Dev Tools', tabGroup: 'system-resources', tabId: 'storage', tabLabel: 'Storage' },
  { id: 'nav.system-resources.queues', path: '/system-resources/queues', parentPath: '/system-resources/overview', label: 'Active Queues', section: 'Dev Tools', tabGroup: 'system-resources', tabId: 'queues', tabLabel: 'Queues' },
  { id: 'nav.uploads', path: '/uploads', label: 'Uploads', section: 'Dev Tools', navGroup: 'Utilities' },

  { id: 'nav.wiki.overview', path: '/wiki/overview', label: 'Wiki', section: 'Brain', tabGroup: 'wiki', tabId: 'overview', tabLabel: 'Overview' },
  { id: 'nav.wiki.browse', path: '/wiki/browse', parentPath: '/wiki/overview', label: 'Browse', section: 'Brain', tabGroup: 'wiki', tabId: 'browse' },
  { id: 'nav.wiki.search', path: '/wiki/search', parentPath: '/wiki/overview', label: 'Search', section: 'Brain', tabGroup: 'wiki', tabId: 'search' },
  { id: 'nav.wiki.graph', path: '/wiki/graph', parentPath: '/wiki/overview', label: 'Wiki Graph', tabLabel: 'Graph', section: 'Brain', tabGroup: 'wiki', tabId: 'graph' },
  { id: 'nav.wiki.log', path: '/wiki/log', parentPath: '/wiki/overview', label: 'Log', section: 'Brain', tabGroup: 'wiki', tabId: 'log' },
];

// A gated entry carries `feature`: the id of the optional instance feature it
// belongs to (server/lib/instanceFeatureRegistry.js). The manifest ships the tag
// rather than dropping the entry, and the GATE IS APPLIED CLIENT-SIDE — by the
// sidebar and the ⌘K palette, which both hold the user's live feature state and
// so react to a toggle without a reload. Filtering here instead would defeat the
// manifest's HTTP caching and still leave ⌘K stale, because it caches the
// manifest for the session.
//
// Gating hides a page from those two BROWSE surfaces only. The route keeps
// working, and so does navigating to it by name — a bookmark, a direct URL, or
// voice `ui_navigate` all still resolve, the same way a disabled feature's page
// stays reachable when opened directly.
export const NAV_COMMANDS = RAW_NAV_COMMANDS.map((cmd) => {
  const feature = cmd.feature || SECTION_FEATURE.get(cmd.section);
  const domain = SECTION_DOMAIN.get(cmd.section);
  if (!feature && !domain) return cmd;
  return {
    ...cmd,
    ...(feature ? { feature } : {}),
    ...(domain ? { domain } : {}),
  };
});

export const {
  getSectionNavTabs,
  getSectionNavGroups,
  getSectionNavTabForPath,
  getNavCommandForPath,
  getNavSectionForPath,
  getNavPageForPath,
} = createNavRouteLookups(NAV_COMMANDS);

// `tabGroup` marks the destinations that make up ONE page's own local tab bar
// (Brain, Calendar, CoS, Digital Twin, Goals, Insights, Media Gen, MeatSpace,
// Messages, Music, Privacy, Sharing, System Resources, Wiki) — a different axis
// from `tabId`'s section-level child nav above. A page can sit in any sidebar
// section (Insights and Privacy both live under "Identity") without its tab
// ids colliding with a sibling page's, because uniqueness below is scoped to
// the group, not the section. Order is DECLARATION order, not alphabetical —
// pages order their own tabs deliberately (e.g. Overview first, Settings
// last), unlike the alphabetical section headers `getSectionNavTabs` builds.
// The page pairs this with a local presentation map (icon, component, …)
// keyed by `id` via `buildPageNavTabs` (client/src/lib/pageNavTabs.js), which
// throws at module load if a returned tab has no matching presentation entry.
export const getPageNavTabs = (group) => NAV_COMMANDS
  .filter((command) => command.tabGroup === group)
  .map(({ tabId, label, tabLabel, path, feature, navGroup }) => ({
    id: tabId,
    label: tabLabel || label,
    to: path,
    ...(feature ? { feature } : {}),
    ...(navGroup ? { navGroup } : {}),
  }));

export const PROVIDERS_PAGE_BREADCRUMB = getNavPageForPath(PROVIDERS_PAGE_PATH)?.breadcrumb ?? 'the Providers page';
export const ABUSE_GUARD_PAGE_BREADCRUMB = getNavPageForPath(ABUSE_GUARD_PAGE_PATH)?.breadcrumb ?? 'the Abuse Guard page';
export const CODE_REVIEWERS_PAGE_BREADCRUMB = getNavPageForPath(CODE_REVIEWERS_PAGE_PATH)?.breadcrumb ?? 'the Code Reviewers page';
export const EMBEDDINGS_PAGE_BREADCRUMB = getNavPageForPath(EMBEDDINGS_PAGE_PATH)?.breadcrumb ?? 'the Embeddings page';
export const RUNTIMES_PAGE_BREADCRUMB = getNavPageForPath('/models/llms-runtimes')?.breadcrumb ?? 'the Runtimes page';
export const DECISION_CLASSIFIERS_PAGE_BREADCRUMB = getNavPageForPath(DECISION_CLASSIFIERS_PATH)?.breadcrumb ?? 'the Decision Classifiers page';

// Expand the `{page}` token user-facing copy writes instead of a breadcrumb,
// resolved from `runtime.manageUrl` (or any object carrying that field) via
// `getNavPageForPath` above — same reason as that lookup: the sentence and the
// link it describes must name one page, decided by the route, not typed twice.
// A `manageUrl` with no page (or `null`, for a runtime PortOS has no page for)
// falls back to generic prose rather than shipping a literal `{page}`.
export const expandPageToken = (text, runtime) => (
  typeof text === 'string' && text.includes('{page}')
    ? text.replaceAll('{page}', getNavPageForPath(runtime?.manageUrl)?.breadcrumb || 'its management page')
    : text
);

if (!import.meta.env?.PROD) {
  const seenIds = new Set();
  for (const cmd of NAV_COMMANDS) {
    if (!cmd.id || !cmd.path || !cmd.label || !cmd.section) {
      throw new Error(`navManifest: malformed entry ${JSON.stringify(cmd)}`);
    }
    if (!cmd.path.startsWith('/')) {
      throw new Error(`navManifest: path must start with / — got "${cmd.path}" for ${cmd.id}`);
    }
    if (cmd.tabId !== undefined && (typeof cmd.tabId !== 'string' || !cmd.tabId.trim())) {
      throw new Error(`navManifest: tabId must be a non-empty string — got "${cmd.tabId}" for ${cmd.id}`);
    }
    if (cmd.tabGroup !== undefined && (typeof cmd.tabGroup !== 'string' || !cmd.tabGroup.trim())) {
      throw new Error(`navManifest: tabGroup must be a non-empty string — got "${cmd.tabGroup}" for ${cmd.id}`);
    }
    if (cmd.tabGroup !== undefined && !cmd.tabId) {
      throw new Error(`navManifest: tabGroup requires tabId — ${cmd.id} declares tabGroup "${cmd.tabGroup}" with no tabId`);
    }
    if (cmd.navGroup !== undefined && (typeof cmd.navGroup !== 'string' || !cmd.navGroup.trim())) {
      throw new Error(`navManifest: navGroup must be a non-empty string — got "${cmd.navGroup}" for ${cmd.id}`);
    }
    if (cmd.tabLabel !== undefined && (typeof cmd.tabLabel !== 'string' || !cmd.tabLabel.trim())) {
      throw new Error(`navManifest: tabLabel must be a non-empty string — got "${cmd.tabLabel}" for ${cmd.id}`);
    }
    if (cmd.parentPath !== undefined) {
      if (typeof cmd.parentPath !== 'string' || !cmd.parentPath.startsWith('/')) {
        throw new Error(`navManifest: parentPath must start with / — got "${cmd.parentPath}" for ${cmd.id}`);
      }
      if (!RAW_NAV_COMMANDS.some((c) => c.path === cmd.parentPath)) {
        throw new Error(`navManifest: parentPath "${cmd.parentPath}" not found for ${cmd.id}`);
      }
    }
    if (seenIds.has(cmd.id)) throw new Error(`navManifest: duplicate id ${cmd.id}`);
    seenIds.add(cmd.id);
  }

  // `tabId` uniqueness is scoped to whichever axis owns it: a page's `tabGroup`
  // when it has one (Insights and Privacy can both use id "overview" — they're
  // different groups sharing the "Identity" section), otherwise the legacy
  // per-section scope `getSectionNavTabs` relies on (Settings/Models).
  const tabIdScopes = new Map();
  for (const command of NAV_COMMANDS) {
    if (!command.tabId) continue;
    const scopeKey = command.tabGroup ? `group:${command.tabGroup}` : `section:${command.section}`;
    const scopedIds = tabIdScopes.get(scopeKey) || new Set();
    if (scopedIds.has(command.tabId)) {
      const scopeDesc = command.tabGroup ? `tabGroup "${command.tabGroup}"` : `section ${command.section}`;
      throw new Error(`navManifest: duplicate tabId "${command.tabId}" in ${scopeDesc}`);
    }
    scopedIds.add(command.tabId);
    tabIdScopes.set(scopeKey, scopedIds);
  }
}

export const normalizeLabel = (s) => (s || '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/[.!?:;,"']+$/, '');
