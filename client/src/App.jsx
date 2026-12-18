import { Suspense, useEffect, useMemo, useState } from 'react';
import { isPublicGuestRoute } from './lib/publicGuestRoutes';
import { Routes, Route, Navigate, useLocation, useParams } from './lib/router/index.js';
import Layout from './components/Layout';
import DocumentTitleContext from './components/DocumentTitleContext.js';
import InstanceAppIconContext from './components/InstanceAppIconContext.js';
import { FullWidthMain, PaddedMain } from './components/PageShell';
import { getSettings, updateSettings } from './services/apiAppShell.js';
import { PREVIOUS_PATHS } from './lib/navShell.js';
import PageLoader from './components/PageLoader';
import useFeatureUsageBeacon from './components/featureUsage/useFeatureUsageBeacon';
import { readShellBootstrap } from './services/shellBootstrap.js';
import { lazyWithReload } from './lib/lazyWithReload';
import lazyDomainRoutes from './routes/lazyDomainRoutes';
import useDocumentTitle from './hooks/useDocumentTitle.js';

// Direct links to other pages should not download the dashboard's grid/editor.
const Dashboard = lazyWithReload(() => import('./pages/Dashboard'));

// /ambient is not the landing route, so keep it out of the eager entry chunk —
// lazy-load it like every other non-index page.
const Ambient = lazyWithReload(() => import('./pages/Ambient'));

// Lazy load heavier pages for code splitting
const Eidoverse = lazyWithReload(() => import('./pages/Eidoverse'));
const FeatureAgents = lazyWithReload(() => import('./pages/FeatureAgents'));
const FeatureAgentDetail = lazyWithReload(() => import('./pages/FeatureAgentDetail'));
const CalendarPage = lazyWithReload(() => import('./pages/Calendar'));
const Messages = lazyWithReload(() => import('./pages/Messages'));
const StackerNews = lazyWithReload(() => import('./pages/StackerNews'));
const XPage = lazyWithReload(() => import('./pages/X'));
const Tribe = lazyWithReload(() => import('./pages/Tribe'));
const Timeline = lazyWithReload(() => import('./pages/Timeline'));
const Goals = lazyWithReload(() => import('./pages/Goals'));
const ChiefOfStaff = lazyWithReload(() => import('./pages/ChiefOfStaff'));
const Ask = lazyWithReload(() => import('./pages/Ask'));
const MediaGen = lazyWithReload(() => import('./pages/MediaGen'));
const ImageGen = lazyWithReload(() => import('./pages/ImageGen'));
const RunwayCreative = lazyWithReload(() => import('./pages/RunwayCreative'));
const GifGen = lazyWithReload(() => import('./pages/GifGen'));
const VideoGen = lazyWithReload(() => import('./pages/VideoGen'));
const PromptFromMediaPage = lazyWithReload(() => import('./pages/PromptFromMediaPage'));
const MediaHistory = lazyWithReload(() => import('./pages/MediaHistory'));
const MediaAnnotate = lazyWithReload(() => import('./pages/MediaAnnotate'));
const FootageArchive = lazyWithReload(() => import('./pages/FootageArchive'));
const MediaCollections = lazyWithReload(() => import('./pages/MediaCollections'));
const MediaCollectionDetail = lazyWithReload(() => import('./pages/MediaCollectionDetail'));
const MediaCollectionSyncView = lazyWithReload(() => import('./pages/MediaCollectionSyncView'));
const Media3DWorkspace = lazyWithReload(() => import('./pages/Media3DWorkspace'));
const ThreejsModels = lazyWithReload(() => import('./pages/ThreejsModels'));
const HtmlPages = lazyWithReload(() => import('./pages/HtmlPages'));
const Media3D = lazyWithReload(() => import('./pages/Media3D'));
const BlenderModelDetail = lazyWithReload(() => import('./pages/BlenderModelDetail'));
const Media3DDetail = lazyWithReload(() => import('./pages/Media3DDetail'));
const ThreejsModelDetail = lazyWithReload(() => import('./pages/ThreejsModelDetail'));
const Authors = lazyWithReload(() => import('./pages/Authors'));
const Music = lazyWithReload(() => import('./pages/Music'));
const Rounds = lazyWithReload(() => import('./pages/Rounds'));
const SongBook = lazyWithReload(() => import('./pages/SongBook'));
const SongBookImport = lazyWithReload(() => import('./pages/SongBookImport'));
const SongBookViewer = lazyWithReload(() => import('./pages/SongBookViewer'));
const RoundEditor = lazyWithReload(() => import('./pages/RoundEditor'));
const RoundsGuide = lazyWithReload(() => import('./pages/RoundsGuide'));
const CatalogIngredient = lazyWithReload(() => import('./pages/CatalogIngredient'));
const CreativeCastImport = lazyWithReload(() => import('./pages/CreativeCastImport'));
const VideoTimeline = lazyWithReload(() => import('./pages/VideoTimeline'));
const VideoTimelineEditor = lazyWithReload(() => import('./pages/VideoTimelineEditor'));
const CreativeDirector = lazyWithReload(() => import('./pages/CreativeDirector'));
const CreativeDirectorDetail = lazyWithReload(() => import('./pages/CreativeDirectorDetail'));
const CreativeCommissions = lazyWithReload(() => import('./pages/CreativeCommissions'));
const CreativeCommissionDetail = lazyWithReload(() => import('./pages/CreativeCommissionDetail'));
const Game = lazyWithReload(() => import('./pages/Game'));
const Tabletop = lazyWithReload(() => import('./pages/Tabletop'));
const Film = lazyWithReload(() => import('./pages/Film'));
const Sprites = lazyWithReload(() => import('./pages/Sprites'));
const MoodBoards = lazyWithReload(() => import('./pages/MoodBoards'));
const MoodBoardDetail = lazyWithReload(() => import('./pages/MoodBoardDetail'));
const Storyboards = lazyWithReload(() => import('./pages/Storyboards'));
const StoryboardDetail = lazyWithReload(() => import('./pages/StoryboardDetail'));
const Decks = lazyWithReload(() => import('./pages/Decks'));
const Explorer = lazyWithReload(() => import('./pages/Explorer'));
const DeckDetail = lazyWithReload(() => import('./pages/DeckDetail'));
const Templates = lazyWithReload(() => import('./pages/Templates'));
const PromptManager = lazyWithReload(() => import('./pages/PromptManager'));
// Inbox (the capture form) is Brain's landing tab and its own lazy chunk; start
// it alongside the page chunk instead of after it renders, one round trip
// fewer before the form can take input on a phone.
const Brain = lazyWithReload(() => {
  if (/^\/brain(\/inbox)?\/?$/.test(window.location.pathname)) {
    import('./components/brain/tabs/InboxTab').catch(() => {});
  }
  return import('./pages/Brain');
});
const BrainScanReport = lazyWithReload(() => import('./pages/BrainScanReport'));
const Security = lazyWithReload(() => import('./pages/Security'));
const DigitalTwin = lazyWithReload(() => import('./pages/DigitalTwin'));
const Privacy = lazyWithReload(() => import('./pages/Privacy'));
const Uploads = lazyWithReload(() => import('./pages/Uploads'));
const Settings = lazyWithReload(() => import('./pages/Settings'));
const VoiceStudio = lazyWithReload(() => import('./pages/VoiceStudio'));
const VoiceCall = lazyWithReload(() => import('./pages/VoiceCall'));
const VoiceCallHost = lazyWithReload(() => import('./pages/VoiceCallHost'));
const ApiExplorer = lazyWithReload(() => import('./pages/ApiExplorer'));
const LocalLlmPlayground = lazyWithReload(() => import('./pages/LocalLlmPlayground'));
const Shell = lazyWithReload(() => import('./pages/Shell'));
const BrowserPage = lazyWithReload(() => import('./pages/Browser'));
const DataManager = lazyWithReload(() => import('./pages/DataManager'));
const Insights = lazyWithReload(() => import('./pages/Insights'));
const Instances = lazyWithReload(() => import('./pages/Instances'));
const WorkspaceContexts = lazyWithReload(() => import('./pages/WorkspaceContexts'));
const SystemHealthPage = lazyWithReload(() => import('./pages/SystemHealthPage'));
const CapabilityMap = lazyWithReload(() => import('./pages/CapabilityMap'));
const MeatSpace = lazyWithReload(() => import('./pages/MeatSpace'));
const Post = lazyWithReload(() => import('./pages/Post'));
const Review = lazyWithReload(() => import('./pages/Review'));
const Loops = lazyWithReload(() => import('./pages/Loops'));
const CharacterSheet = lazyWithReload(() => import('./pages/CharacterSheet'));
const Wiki = lazyWithReload(() => import('./pages/Wiki'));
const RapidReaderPage = lazyWithReload(() => import('./pages/RapidReader'));
const WritersRoom = lazyWithReload(() => import('./pages/WritersRoom'));
const WritersRoomGuide = lazyWithReload(() => import('./pages/WritersRoomGuide'));
const Sharing = lazyWithReload(() => import('./pages/Sharing'));
const Importer = lazyWithReload(() => import('./pages/Importer'));
const FableLoomHostedJoin = lazyWithReload(() => import('./pages/FableLoomHostedJoin'));
const StartStory = lazyWithReload(() => import('./pages/StartStory'));
const StoryBuilder = lazyWithReload(() => import('./pages/StoryBuilder'));
const EidoverseGuest = lazyWithReload(() => import('./pages/EidoverseGuest'));
const Login = lazyWithReload(() => import('./pages/Login'));
const PreviousPathRedirect = lazyWithReload(() => import('./components/PreviousPathRedirect.jsx'));
const NotFound = lazyWithReload(() => import('./pages/NotFound'));

// Multi-page domains: each is one lazy chunk holding its page imports and nested routes.
const DevToolsRoutes = lazyDomainRoutes(() => import('./routes/DevToolsRoutes'));
const AiRoutes = lazyDomainRoutes(() => import('./routes/AiRoutes'));
const ModelsRoutes = lazyDomainRoutes(() => import('./routes/ModelsRoutes'));
const AppsRoutes = lazyDomainRoutes(() => import('./routes/AppsRoutes'));
const CatalogRoutes = lazyDomainRoutes(() => import('./routes/CatalogRoutes'));
const CodeAnimationRoutes = lazyDomainRoutes(() => import('./routes/CodeAnimationRoutes'));
const MusicVideoRoutes = lazyDomainRoutes(() => import('./routes/MusicVideoRoutes'));
const FableLoomRoutes = lazyDomainRoutes(() => import('./routes/FableLoomRoutes'));
const UniversesRoutes = lazyDomainRoutes(() => import('./routes/UniversesRoutes'));
const PipelineRoutes = lazyDomainRoutes(() => import('./routes/PipelineRoutes'));

// Preserve query string + hash on a hand-written redirect.
function RedirectWithSearch({ to }) {
  const { search, hash, state } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} state={state} replace />;
}

// Canon page was folded into Universe Builder; redirect the old sub-route to
// the builder so deep-links and bookmarks keep working. Strips the trailing
// `/canon` (with optional trailing slash — the router matches both forms,
// otherwise `/universes/abc/canon/` would self-loop), preserves the
// query string (e.g. `?series=<id>` filter), and adds `#canon` so the
// browser scrolls to the embedded canon section instead of the bible at the
// top of the builder (UniverseCanonSection renders with `id="canon"`).
function CanonRedirect() {
  const { pathname, search } = useLocation();
  return <Navigate to={`${pathname.replace(/\/canon\/?$/, '')}${search}#canon`} replace />;
}

// Redirect a legacy universe canon mount (`/media/universe-builder/:id/canon`,
// `/universe-builder/:id/canon`) to the builder, forcing `#canon` to scroll the
// embedded canon section. The non-canon legacy paths are `previousPaths`.
function UniverseRouteRedirect({ fromPrefix, to }) {
  const { pathname, search } = useLocation();
  const rest = pathname.replace(fromPrefix, '');
  return <Navigate to={`${to}${rest.replace(/\/canon\/?$/, '')}${search}#canon`} replace />;
}

// The retired /ai/harnesses/:harnessId/connections[/:connectionId] drawer
// (#6369 → #7567): a connection id names a service, so a deep link into one
// lands on that service; the bare harness-scoped list lands on the harness.
function HarnessConnectionsRedirect() {
  const { harnessId, connectionId } = useParams();
  const { search, hash } = useLocation();
  const target = connectionId
    ? `/ai/services/${encodeURIComponent(connectionId)}`
    : `/ai/harnesses/${encodeURIComponent(harnessId)}`;
  return <Navigate to={`${target}${search}${hash}`} replace />;
}

// Normalize a tab-less /creative-director/:id URL to its overview tab while
// preserving any query string + hash. A bare `<Navigate to="overview">` would
// drop them; building the relative target from useLocation keeps deep-link
// state intact (the relative pathname still resolves the :id segment).
function CreativeDirectorOverviewRedirect() {
  const { search, hash, state } = useLocation();
  return <Navigate to={`overview${search}${hash}`} state={state} replace />;
}

// Force full reload on HMR — partial hot-replacement of the route tree
// causes stale lazy imports and router errors on nested paths
if (import.meta.hot) {
  import.meta.hot.decline();
}

// Self-heal timezone on first load: the server process runs under TZ=UTC, so
// if settings.timezone was never set the server fallback resolves to UTC and
// date-scoped features (daily log, schedulers) land on the wrong day. Push
// the browser's IANA zone once so remote/VPN clients don't need to visit
// Settings before their first entry is correct.
function useShellSettingsBootstrap(enabled) {
  const [icon, setIcon] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    readShellBootstrap('settings', () => getSettings({ silent: true })).then((s) => {
      if (cancelled) return;
      // An earlier boot response must not replace an icon just saved in Settings.
      if (s?.instanceAppIcon && s.instanceAppIcon !== 'classic') {
        setIcon(current => current ?? s.instanceAppIcon);
      }
      if (s?.timezone) return;
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (!tz || tz === 'UTC') return;
      return updateSettings({ timezone: tz });
    }).catch(() => null);
    return () => { cancelled = true; };
  }, [enabled]);
  return useMemo(() => ({ icon, setIcon }), [icon]);
}

// Share route declarations across location changes and initial lazy-page retries.
const routeContent = (
  <Suspense fallback={<PageLoader />}>
    <Routes>
      <Route path="/eidoverse/guest" element={<EidoverseGuest />} />
      {/* Chromeless world-only surface: same iframe hostUrl as /eidoverse, without
          a Safari top-level navigation to /eidoverse-host/ (stuck splash). */}
      <Route path="/eidoverse/solo" element={<Eidoverse />} />
      <Route path="/login" element={<Login />} />
      <Route path="/ambient" element={<Ambient />} />
      {/* Hosted audience devices need the full dynamic viewport, without the
          app chrome consuming part of the height or clipping the controls. */}
      <Route path="/fableloom/join" element={<FableLoomHostedJoin />} />
      <Route path="/" element={<Layout />}>
        <Route element={<PaddedMain />}>
          <Route index element={<Dashboard />} />
          <Route path="voice/call-host" element={<VoiceCallHost />} />
          <Route path="3d/:id" element={<Media3DDetail />} />
          <Route path="creative-commission/:id" element={<CreativeCommissionDetail />} />
          <Route path="mood-boards/:id" element={<MoodBoardDetail />} />
          <Route path="decks/:id" element={<DeckDetail />} />
          <Route path="*" element={<NotFound />} />
        </Route>
        <Route element={<FullWidthMain />}>
          <Route path="eidoverse" element={<Eidoverse />} />
          {/* /prompts and legacy ?tab= links redirect onto /prompts/:tab inside the page. */}
          <Route path="prompts" element={<PromptManager />} />
          <Route path="prompts/:tab" element={<PromptManager />} />
          <Route path="cos/:tab/:agentId" element={<ChiefOfStaff />} />
          <Route path="cos/:tab" element={<ChiefOfStaff />} />
          <Route path="calendar/:tab" element={<CalendarPage />} />
          <Route path="brain/links/:id/scan-report" element={<BrainScanReport />} />
          <Route path="brain/:tab/:recordType/:recordId" element={<Brain />} />
          <Route path="brain/:tab" element={<Brain />} />
          <Route path="digital-twin/:tab" element={<DigitalTwin />} />
          <Route path="privacy/:tab" element={<Privacy />} />
          <Route path="goals/:tab" element={<Goals />} />
          <Route path="goals/:tab/:goalId" element={<Goals />} />
          <Route path="feature-agents" element={<FeatureAgents />} />
          <Route path="feature-agents/create" element={<FeatureAgentDetail />} />
          <Route path="feature-agents/:id/:tab" element={<FeatureAgentDetail />} />
          <Route path="templates" element={<Templates />} />
          <Route path="security" element={<Security />} />
          <Route path="settings/:tab" element={<Settings />} />
          {/* The FaceTime call host runs in its own tab on the Mac — device
              permissions and setSinkId need a real browser profile, and the
              page holds a Web Lock so a second tab cannot double-answer. */}
          <Route path="voice/call" element={<VoiceCall />} />
          <Route path="voices" element={<VoiceStudio />} />
          <Route path="voices/:profileId" element={<VoiceStudio />} />
          <Route path="api-reference/:tab" element={<ApiExplorer />} />
          <Route path="local-llm/playground" element={<LocalLlmPlayground />} />
          <Route path="uploads" element={<Uploads />} />
          <Route path="shell" element={<Shell />} />
          {/* The iTerm2 view (#8114): the static `iterm` segment outranks :sessionId. */}
          <Route path="shell/iterm" element={<Shell />} />
          <Route path="shell/iterm/:itermSessionId" element={<Shell />} />
          <Route path="shell/:sessionId" element={<Shell />} />
          <Route path="browser" element={<BrowserPage />} />
          <Route path="insights/:tab" element={<Insights />} />
          <Route path="instances" element={<Instances />} />
          <Route path="workspace-contexts" element={<WorkspaceContexts />} />
          <Route path="workspace-contexts/:appId" element={<WorkspaceContexts />} />
          <Route path="system-resources/:tab" element={<SystemHealthPage />} />
          <Route path="capabilities" element={<CapabilityMap />} />
          <Route path="loops" element={<Loops />} />
          <Route path="meatspace/:tab" element={<MeatSpace />} />
          <Route path="post/:tab" element={<Post />} />
          <Route path="post/:tab/:subtab" element={<Post />} />
          {/* Third segment carries the practice mode for the memory tab
              (/post/memory/:itemId/:mode) so a drill is directly linkable — the
              same "selection lives in the URL" contract Morse/Wordplay already
              satisfy with their :mode subtab (issue #3249). */}
          <Route path="post/:tab/:subtab/:mode" element={<Post />} />
          <Route path="review" element={<Review />} />
          <Route path="review/:actionId" element={<Review />} />
          {/* :chatKey is only used by the imessage tab; other tabs strip a stray second segment. */}
          <Route path="messages/:tab/:chatKey" element={<Messages />} />
          <Route path="messages/:tab" element={<Messages />} />
          <Route path="stacker-news" element={<StackerNews />} />
          <Route path="stacker-news/:accountId/:tab" element={<StackerNews />} />
          <Route path="x" element={<XPage />} />
          <Route path="x/:accountId/:tab" element={<XPage />} />
          <Route path="tribe" element={<Tribe />} />
          <Route path="timeline" element={<Timeline />} />
          <Route path="timeline/:date" element={<Timeline />} />
          <Route path="data" element={<DataManager />} />
          <Route path="character" element={<CharacterSheet />} />
          <Route path="ask" element={<Ask />} />
          <Route path="ask/:conversationId" element={<Ask />} />
          <Route path="media" element={<MediaGen />}>
            <Route index element={<RedirectWithSearch to="/media/image" />} />
            <Route path="image" element={<ImageGen />} />
            <Route path="video" element={<VideoGen />} />
            <Route path="runway" element={<RunwayCreative />} />
            <Route path="gif" element={<GifGen />} />
            <Route path="gif/:videoId" element={<GifGen />} />
            <Route path="prompt" element={<PromptFromMediaPage />} />
            <Route path="prompt/:examinationId" element={<PromptFromMediaPage />} />
            <Route path="gallery" element={<MediaHistory key="gallery" galleryRoute />} />
            <Route path="history" element={<MediaHistory key="history" />} />
            <Route path="annotate" element={<MediaAnnotate />} />
            <Route path="annotate/:mediaKey" element={<MediaAnnotate />} />
            <Route path="archive" element={<FootageArchive />} />
            <Route path="collections" element={<MediaCollections />} />
            <Route path="collections/:id" element={<MediaCollectionDetail />} />
            <Route path="collections/:id/sync" element={<MediaCollectionSyncView />} />
            <Route path="timeline" element={<VideoTimeline />} />
            <Route path="timeline/:projectId" element={<VideoTimelineEditor />} />
            <Route path="universe-builder/:universeId/canon" element={<UniverseRouteRedirect fromPrefix={/^\/media\/universe-builder/} to="/universes" />} />
          </Route>
          {/* Sprite Manager — a top-level Create page (moved out of the Media
              Gen tabs). The record id is the URL, per the ID-based deep-linking
              convention. */}
          <Route path="sprites" element={<Sprites />} />
          <Route path="sprites/:id" element={<Sprites />} />
          <Route path="creative-director" element={<CreativeDirector />} />
          <Route path="creative-director/:id/:tab/:sceneId" element={<CreativeDirectorDetail />} />
          <Route path="creative-director/:id/:tab" element={<CreativeDirectorDetail />} />
          {/* Music Video — a top-level Create page (moved out of the Media Gen
              tabs). The project id is the URL, per the ID-based deep-linking
              convention. */}
          <Route path="film" element={<Film />} />
          <Route path="film/:workId" element={<Film />} />
          <Route path="film/:workId/script/:shotId?" element={<Film script />} />
          <Route path="film/:workId/shot/:shotId" element={<Film />} />
          <Route path="3d" element={<Media3DWorkspace />}>
            <Route index element={<Media3D />} />
            <Route path="threejs" element={<ThreejsModels />} />
            <Route path="threejs/:id" element={<ThreejsModelDetail />} />
          </Route>
          <Route path="3d/blender/:id/:tab?" element={<BlenderModelDetail />} />
          {/* Index (list) hosts the create drawer at /new; `:id` is now a routed
              detail page (editable config + render history), not a sidebar edit
              drawer. The router ranks the static `new` segment above `:id`, so
              the index reads `new` off the pathname while every real id lands on
              the detail page. */}
          <Route path="creative-commission" element={<CreativeCommissions />} />
          <Route path="creative-commission/new" element={<CreativeCommissions />} />
          <Route path="html-pages" element={<HtmlPages />} />
          <Route path="html-pages/runs" element={<HtmlPages />} />
          <Route path="html-pages/gallery" element={<HtmlPages />} />
          <Route path="html-pages/gallery/:runId/:page" element={<HtmlPages />} />
          <Route path="game" element={<Game />} />
          <Route path="game/:id" element={<Game />} />
          <Route path="tabletop" element={<Tabletop />} />
          <Route path="tabletop/:id" element={<Tabletop />} />
          <Route path="tabletop/:id/:tab" element={<Tabletop />} />
          <Route path="wiki/:tab" element={<Wiki />} />
          <Route path="rapid-reader" element={<RapidReaderPage />} />
          <Route path="rapid-reader/:id" element={<RapidReaderPage />} />
          <Route path="rounds" element={<Rounds />} />
          <Route path="rounds/guide" element={<RoundsGuide />} />
          <Route path="rounds/:id" element={<RoundEditor />} />
          <Route path="songbook" element={<SongBook />} />
          <Route path="songbook/import" element={<SongBookImport />} />
          <Route path="songbook/:id" element={<SongBookViewer />} />
          <Route path="casting/import" element={<CreativeCastImport />} />
          <Route path="casting/:id/:tab?" element={<CatalogIngredient />} />
          <Route path="environments/:id/:tab?" element={<CatalogIngredient />} />
          <Route path="objects/:id/:tab?" element={<CatalogIngredient />} />
          <Route path="mood-boards" element={<MoodBoards />} />
          <Route path="storyboards" element={<Storyboards />} />
          <Route path="storyboards/:id" element={<StoryboardDetail />} />
          <Route path="storyboards/:id/panel/:panelId" element={<StoryboardDetail />} />
          <Route path="decks" element={<Decks />} />
          <Route path="explorer" element={<Explorer />} />
          <Route path="explorer/:filename" element={<Explorer />} />
          <Route path="writers-room" element={<WritersRoom />} />
          <Route path="writers-room/guide" element={<WritersRoomGuide />} />
          <Route path="sharing" element={<Sharing />} />
          <Route path="sharing/:section" element={<Sharing />} />
          <Route path="sharing/:section/:bucketId" element={<Sharing />} />
          <Route path="importer" element={<Importer />} />
          <Route path="start-story" element={<StartStory />} />
          <Route path="story-builder" element={<StoryBuilder />} />
          <Route path="story-builder/:storyId/:step" element={<StoryBuilder />} />
          {/* Authors is a single master-detail page: the index + editor share one
              component, so selection rides `:authorId` (which also captures the
              `new` create-mode sentinel — author ids are UUIDs, so it can't
              collide). A bare `/authors` is the idle index. */}
          <Route path="authors" element={<Authors />} />
          <Route path="authors/:authorId" element={<Authors />} />
          {/* Music is tabbed (`:tab`); each tab's master-detail selection lives
              at `/music/:tab/:id` (`new` = create sentinel). */}
          <Route path="music" element={<Music />} />
          <Route path="music/:tab" element={<Music />} />
          <Route path="music/:tab/:id" element={<Music />} />
          <Route path="music/code/:id/:trackId/:renderId" element={<Music code />} />
          <Route path="writers-room/works/:workId" element={<WritersRoom />} />
        </Route>
        <Route path="devtools/*" element={<DevToolsRoutes />} />
        <Route path="ai/*" element={<AiRoutes />} />
        <Route path="models/*" element={<ModelsRoutes />} />
        <Route path="apps/*" element={<AppsRoutes />} />
        <Route path="catalog/*" element={<CatalogRoutes />} />
        <Route path="code-animation/*" element={<CodeAnimationRoutes />} />
        <Route path="music-video/*" element={<MusicVideoRoutes />} />
        <Route path="fableloom/*" element={<FableLoomRoutes />} />
        <Route path="universes/*" element={<UniversesRoutes />} />
        <Route path="pipeline/*" element={<PipelineRoutes />} />
        {/* One redirect per NAV_COMMANDS[].previousPaths entry (server/lib/navManifest.js):
            patterns participate in route ranking; destinations load only on a match. Only redirects
            with their own logic are written by hand below. */}
        {PREVIOUS_PATHS.map((from) => (
          <Route key={from} path={from.slice(1)} element={<PreviousPathRedirect from={from} />} />
        ))}
        <Route path="ai/new" element={<RedirectWithSearch to="/ai/presets/new" />} />
        <Route path="ai/harnesses/:harnessId/connections" element={<HarnessConnectionsRedirect />} />
        <Route path="ai/harnesses/:harnessId/connections/:connectionId" element={<HarnessConnectionsRedirect />} />
        <Route path="cos" element={<RedirectWithSearch to="/cos/dashboard" />} />
        <Route path="calendar" element={<RedirectWithSearch to="/calendar/agenda" />} />
        <Route path="brain" element={<RedirectWithSearch to="/brain/inbox" />} />
        <Route path="digital-twin" element={<RedirectWithSearch to="/digital-twin/overview" />} />
        <Route path="privacy" element={<RedirectWithSearch to="/privacy/overview" />} />
        <Route path="goals" element={<RedirectWithSearch to="/goals/list" />} />
        <Route path="feature-agents/:id" element={<Navigate to="overview" replace />} />
        <Route path="settings" element={<RedirectWithSearch to="/settings/general" />} />
        <Route path="api-reference" element={<RedirectWithSearch to="/api-reference/catalog" />} />
        <Route path="models" element={<RedirectWithSearch to="/models/llms" />} />
        <Route path="insights" element={<RedirectWithSearch to="/insights/overview" />} />
        <Route path="meatspace" element={<RedirectWithSearch to="/meatspace/overview" />} />
        <Route path="post" element={<RedirectWithSearch to="/post/launcher" />} />
        <Route path="messages" element={<RedirectWithSearch to="/messages/inbox" />} />
        {/* :id with no tab lands on the overview tab, carrying any query string
            + hash, so /creative-director/abc?x#y → /creative-director/abc/overview?x#y. */}
        <Route path="creative-director/:id" element={<CreativeDirectorOverviewRedirect />} />
        <Route path="wiki" element={<RedirectWithSearch to="/wiki/overview" />} />
        <Route path="universes/:universeId/canon" element={<CanonRedirect />} />
        <Route path="universe-builder/:universeId/canon" element={<UniverseRouteRedirect fromPrefix={/^\/universe-builder/} to="/universes" />} />
        <Route path="story-builder/:storyId" element={<Navigate to="idea" replace />} />
        <Route path="pipeline/issues/:issueId" element={<Navigate to="idea" replace />} />
      </Route>
    </Routes>
  </Suspense>
);

export default function App() {
  const { pathname } = useLocation();
  const isHostedAudienceRoute = isPublicGuestRoute(pathname);
  const appIcon = useShellSettingsBootstrap(!isHostedAudienceRoute);
  const documentTitle = useDocumentTitle(!isHostedAudienceRoute);
  useFeatureUsageBeacon(!isHostedAudienceRoute);

  return (
    <InstanceAppIconContext.Provider value={appIcon}>
      <DocumentTitleContext.Provider value={documentTitle}>{routeContent}</DocumentTitleContext.Provider>
    </InstanceAppIconContext.Provider>
  );
}
