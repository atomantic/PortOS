import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Boxes, Gamepad2, Images, MessageSquare, Plus, Trash2 } from '../components/icons';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import toast from '../components/ui/Toast';
import AppContextPicker from '../components/AppContextPicker.jsx';
import GameBindings from '../components/games/GameBindings.jsx';
import GameCompilePanel from '../components/games/GameCompilePanel.jsx';
import GameFeedback from '../components/games/GameFeedback.jsx';
import InlineConfirmRow from '../components/ui/InlineConfirmRow.jsx';
import TabPills, { TabPanel } from '../components/ui/TabPills.jsx';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import useDrawerTab from '../hooks/useDrawerTab.js';
import useFieldDraft, { REFUSED } from '../hooks/useFieldDraft.js';
import useListResource from '../hooks/useListResource.js';
import { useSocketEvent } from '../hooks/useSocketEvent';
import {
  bindGameArtwork,
  bindGameMusic,
  bindGameSprite,
  compileGameAssets,
  createGame,
  deleteGame,
  getGame,
  getGameIntegrity,
  listGames,
  publishGameArtwork,
  publishGameMusic,
  requestGameFeedback,
  unbindGameArtwork,
  unbindGameMusic,
  unbindGameSprite,
  updateGame,
  updateGameArtwork,
  updateGameMusic,
} from '../services/apiGames.js';
import { getApps, launchNativeApp, startApp } from '../services/apiApps.js';
import { getGalleryImages } from '../services/apiImageVideo.js';
import { listSpriteRecords } from '../services/apiSprites.js';
import { listTrackSummaries } from '../services/apiTracks.js';
import { timeAgo } from '../lib/formatters.js';
import { commitOnEnter } from '../lib/a11yKeyboard.js';

const silent = { silent: true };
const GAMES_CHANGED = 'games:changed';
const DETAIL_TABS = [
  { id: 'bundle', label: 'Bundle', icon: Boxes },
  {
    id: 'assets',
    label: 'Assets',
    icon: Images,
    count: (game) => game.spriteBindings.length
      + game.musicBindings.length
      + (game.artworkBindings?.length || 0),
  },
  { id: 'feedback', label: 'Feedback', icon: MessageSquare, count: (game) => game.feedbackHistory.length },
];
const DETAIL_TAB_IDS = DETAIL_TABS.map((tab) => tab.id);

export default function Game() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useDrawerTab('gameTab', 'bundle', DETAIL_TAB_IDS);
  const [games, setGames] = useState([]);
  const [activeGame, setActiveGame] = useState(null);
  const [apps, setApps] = useState([]);
  const [sprites, setSprites] = useState([]);
  const [tracks, setTracks] = useState([]);
  // Integrity is keyed by the game it describes, never stored bare. `/game/A` →
  // `/game/B` reuses the same route, so the component does NOT remount: unkeyed
  // state would render B's panel with A's verdict — enabling "Start game" for a
  // game with no verified bundle. The key alone does not stop an older read
  // (it hashes every bound asset, so it can be slow) from landing last and
  // replacing the newer one, which left B stuck on "Checking…"; only the newest
  // request may write, via `integrityRequest`.
  const [integrityFor, setIntegrityFor] = useState(null);
  const [integrityFetching, setIntegrityFetching] = useState(false);
  const integrityRequest = useRef(0);
  // Keyed by game for the same reason: a failed build on A is not B's error.
  const [compileErrorFor, setCompileErrorFor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [name, setName] = useState('');
  const [appId, setAppId] = useState('');
  // Music binding id whose publish hit a 409 PUBLISH_DEST_OCCUPIED — the row
  // shows an inline overwrite consent instead of a dead-end error toast.
  const [musicOverwrite, setMusicOverwrite] = useState(null);
  // Id of the Game whose delete is awaiting inline confirmation.
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  // Only the newest read may write route state: a slow event-driven re-read
  // must not replace a newer read or an own mutation's response.
  const listGeneration = useRef(0);
  const activeGameRef = useRef(activeGame);
  activeGameRef.current = activeGame;
  // An event arriving while the initial read is in flight re-reads once it lands.
  const loadingRef = useRef(true);
  const refreshAfterLoad = useRef(false);
  // The Game this page is deleting itself, so the `deleted` event that races
  // ahead of the DELETE response does not also announce an outside deletion.
  const deletingId = useRef(null);
  const refreshCurrentRef = useRef(null);
  // Mirror of `busy`: while this page runs a write it re-checks integrity itself,
  // so the write's own echo event must not start a second hash of every asset.
  const busyRef = useRef('');

  const load = useCallback(async () => {
    setLoading(true);
    loadingRef.current = true;
    const request = ++listGeneration.current;
    if (!id) {
      const result = await Promise.all([
        listGames({ ...silent, view: 'summary' }),
        getApps({ ...silent, view: 'picker' }),
      ]).catch(() => null);
      if (request !== listGeneration.current) return;
      // A failed read is not "no games" and not "this game was deleted".
      setLoadFailed(!result);
      if (result) {
        const [gameRows, appRows] = result;
        setGames(Array.isArray(gameRows) ? gameRows : []);
        setApps((Array.isArray(appRows) ? appRows : []).filter((app) => !app.archived));
        setActiveGame(null);
      }
    } else {
      const result = await Promise.all([
        getGame(id, silent).catch((err) => {
          if (err?.status === 404) return null;
          throw err;
        }),
        getApps({ ...silent, view: 'picker' }),
        listSpriteRecords({ ...silent, view: 'summary' }),
        listTrackSummaries(silent),
      ]).catch(() => null);
      if (request !== listGeneration.current) return;
      // A failed read is not "no games" and not "this game was deleted".
      setLoadFailed(!result);
      if (result) {
        const [gameRow, appRows, spriteRows, trackRows] = result;
        setActiveGame(gameRow && typeof gameRow === 'object' ? gameRow : null);
        setApps((Array.isArray(appRows) ? appRows : []).filter((app) => !app.archived));
        setSprites(Array.isArray(spriteRows) ? spriteRows : []);
        setTracks(Array.isArray(trackRows) ? trackRows : []);
      }
    }
    loadingRef.current = false;
    setLoading(false);
    if (refreshAfterLoad.current) {
      refreshAfterLoad.current = false;
      refreshCurrentRef.current?.();
    }
  }, [id]);

  // A compile, bind, delete or publish started on another game can finish after
  // the route moved on; its completion or refresh must not take the generation
  // from this game's read. Declared before the load and integrity effects so
  // the id is current when it runs.
  const routeGameId = useRef(id);
  useEffect(() => { routeGameId.current = id; }, [id]);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => { load(); }, [load]);

  const refreshIntegrity = useCallback(async () => {
    if (id !== routeGameId.current) return;
    const request = ++integrityRequest.current;
    if (!id) {
      setIntegrityFor(null);
      setIntegrityFetching(false);
      return;
    }
    setIntegrityFetching(true);
    const data = await getGameIntegrity(id, silent).catch(() => null);
    if (request !== integrityRequest.current) return;
    setIntegrityFor({ gameId: id, data });
    setIntegrityFetching(false);
  }, [id]);

  useEffect(() => {
    refreshIntegrity();
  }, [refreshIntegrity]);

  busyRef.current = busy;

  const leaveDeletedGame = useCallback((gameId) => {
    if (routeGameId.current !== gameId || deletingId.current === gameId) return;
    routeGameId.current = undefined;
    setActiveGame((current) => (current?.id === gameId ? null : current));
    setGames((current) => current.filter((entry) => entry.id !== gameId));
    toast.info('This Game was deleted elsewhere.');
    navigate('/game');
  }, [navigate]);

  // Quiet re-read for a pushed change on `/game`: refreshes summary rows only.
  const refreshIndex = useCallback(async () => {
    if (loadingRef.current) {
      refreshAfterLoad.current = true;
      return;
    }
    const request = ++listGeneration.current;
    const rows = await listGames({ ...silent, view: 'summary' }).catch(() => null);
    if (request !== listGeneration.current || routeGameId.current || !Array.isArray(rows)) return;
    setGames(rows);
  }, []);

  // Quiet re-read for a pushed change on `/game/:id`: fetches only this game,
  // and re-checks integrity only when the open Game's record actually moved, so
  // the event echoing this page's own write changes nothing visible.
  const refreshActiveGame = useCallback(async (targetId) => {
    if (!targetId) return;
    if (loadingRef.current) {
      refreshAfterLoad.current = true;
      return;
    }
    const request = ++listGeneration.current;
    let failed = false;
    let notFound = false;
    const after = await getGame(targetId, silent).catch((err) => {
      if (err?.status === 404) notFound = true;
      else failed = true;
      return null;
    });
    if (request !== listGeneration.current || routeGameId.current !== targetId) return;
    if (failed) return;
    if (notFound || !after) {
      leaveDeletedGame(targetId);
      return;
    }
    const before = activeGameRef.current?.id === targetId ? activeGameRef.current : null;
    setActiveGame(after);
    if (!busyRef.current && before?.updatedAt !== after.updatedAt) refreshIntegrity();
  }, [leaveDeletedGame, refreshIntegrity]);

  const reconcile = useCallback(() => {
    const open = routeGameId.current;
    if (open) return refreshActiveGame(open);
    return refreshIndex();
  }, [refreshActiveGame, refreshIndex]);
  refreshCurrentRef.current = reconcile;

  useSocketEvent(GAMES_CHANGED, (payload) => {
    const open = routeGameId.current;
    if (open) {
      if (payload?.id && payload.id !== open) return;
      if (payload?.change === 'deleted') {
        leaveDeletedGame(open);
        return;
      }
      refreshActiveGame(open);
      return;
    }
    refreshIndex();
  }, { reconcile });

  // Only a result carrying THIS game's id counts. Anything else — another
  // game's verdict, or nothing fetched yet — reads as "still loading", which
  // keeps every gate closed rather than open on a stale `canLaunch`.
  //
  // `integrityFor && id &&` is load-bearing, not defensive padding: on the index
  // route `id` is undefined AND there is no result, so a bare
  // `integrityFor?.gameId === id` compares undefined to undefined, matches, and
  // dereferences null.
  const matchesGame = Boolean(integrityFor && id && integrityFor.gameId === id);
  const integrity = matchesGame ? integrityFor.data : null;
  const integrityLoading = integrityFetching || !matchesGame;

  const game = id && activeGame?.id === id ? activeGame : null;
  // Stamped with the game this render's handlers act on, so a build that
  // finishes after the route moved on files its error under its own game.
  const setCompileError = (message) => setCompileErrorFor(message ? { gameId: game?.id, message } : null);
  const compileError = compileErrorFor && compileErrorFor.gameId === id ? compileErrorFor.message : '';

  // A request still in flight for a Game the page already left (deleted elsewhere)
  // fails with a 404 that the "deleted elsewhere" notice has already explained.
  const reportFailure = (target, text) => {
    if (routeGameId.current === target) toast.error(text);
  };

  const renameGame = async (value) => {
    const next = value.trim();
    if (!game || !next || next === game.name) return;
    const target = game.id;
    setBusy('rename');
    let message = '';
    const updated = await updateGame(target, { name: next }, silent)
      .catch((error) => { message = error?.message || 'Rename failed'; return null; });
    setBusy((current) => (current === 'rename' ? '' : current));
    if (updated) { replaceGame(updated); return; }
    reportFailure(target, `Could not rename the Game: ${message}`);
    return REFUSED;
  };
  const nameDraft = useFieldDraft(game?.name, renameGame);
  const resetNameDraft = nameDraft.reset;
  // /game/A -> /game/B reuses this component; an unsaved edit must not carry over.
  useEffect(() => { resetNameDraft(); }, [id]);

  const removeGame = async () => {
    const target = game.id;
    setBusy('delete');
    deletingId.current = target;
    let message = '';
    const result = await deleteGame(target, silent)
      .catch((error) => { message = error?.message || 'Delete failed'; return null; });
    setBusy((current) => (current === 'delete' ? '' : current));
    setConfirmDeleteId((current) => (current === target ? null : current));
    if (deletingId.current === target) deletingId.current = null;
    if (!result) {
      reportFailure(target, `Could not delete the Game: ${message}`);
      return;
    }
    setActiveGame((current) => (current?.id === target ? null : current));
    setGames((current) => current.filter((entry) => entry.id !== target));
    if (routeGameId.current !== target) return;
    listGeneration.current += 1;
    toast.success('Game deleted');
    navigate('/game');
  };

  const artworkFilenamesKey = useMemo(() => (
    (game?.artworkBindings || []).map((binding) => binding.imageFilename).join(',')
  ), [game?.artworkBindings]);

  const loadArtworkGallery = useCallback(async () => {
    const filenames = artworkFilenamesKey ? artworkFilenamesKey.split(',') : [];
    if (!filenames.length) return [];
    const rows = await getGalleryImages(filenames, silent);
    return (Array.isArray(rows) ? rows : []).filter((image) => !image.hidden);
  }, [artworkFilenamesKey]);

  const {
    items: gallery,
    error: galleryError,
    retry: retryGallery,
  } = useListResource(loadArtworkGallery);

  const app = apps.find((entry) => entry.id === game?.appId);
  const replaceGame = (updated) => {
    if (routeGameId.current === updated.id) {
      listGeneration.current += 1;
      setActiveGame(updated);
      if (loadingRef.current) loadRef.current?.();
    }
    setGames((current) =>
      current.some((entry) => entry.id === updated.id)
        ? current.map((entry) => (entry.id === updated.id ? updated : entry))
        : [updated, ...current]);
  };

  const create = async (event) => {
    event.preventDefault();
    if (!name.trim() || !appId) return;
    setBusy('create');
    // request() toasts the server's reason for a failed write.
    const created = await createGame({ appId, name: name.trim() }).catch(() => null);
    setBusy('');
    if (!created) return;
    replaceGame(created);
    navigate(`/game/${created.id}`);
  };

  const mutate = async (key, action, successMessage) => {
    const target = game?.id;
    let message = '';
    setBusy(key);
    const updated = await action().catch((error) => { message = error?.message || 'The change failed'; return null; });
    setBusy('');
    if (!updated) reportFailure(target, message);
    if (!updated) return false;
    replaceGame(updated);
    setCompileError('');
    await refreshIntegrity();
    if (successMessage) toast.success(successMessage);
    return true;
  };

  const compile = async () => {
    setBusy('compile');
    setCompileError('');
    let message = '';
    const result = await compileGameAssets(game.id, silent)
      .catch((error) => { message = error?.message || 'Bundle compilation failed'; return null; });
    const refreshed = result ? await getGame(game.id, silent).catch(() => null) : null;
    await refreshIntegrity();
    setBusy('');
    if (!result) {
      setCompileError(message || 'Bundle compilation failed');
      return;
    }
    const built = result.created
      ? `Built and verified bundle v${result.version}`
      : `Bundle v${result.version} is already verified`;
    // The build landed — say so. A failed re-read is a separate, lesser problem
    // (this view is out of date), not evidence the build failed; reporting it as
    // "Bundle compilation failed" would contradict the Verified badge that the
    // independent integrity refresh just set.
    toast.success(built);
    if (!refreshed) {
      setCompileError('The bundle was built, but this page could not reload it. Refresh to see the new version.');
      return;
    }
    replaceGame(refreshed);
  };

  const launch = async () => {
    if (!app || !integrity?.canLaunch) return;
    setBusy('launch');
    const result = await (app.nativeLaunch
      ? launchNativeApp(app.id)
      : startApp(app.id)).catch(() => null);
    setBusy('');
    if (!result?.success) return;
    toast.success(app.nativeLaunch?.label || 'Game started');
  };

  const feedback = async (payload) => {
    setBusy('feedback');
    const target = game.id;
    let message = '';
    const result = await requestGameFeedback(target, payload, silent)
      .catch((error) => { message = error?.message || 'Feedback request failed'; return null; });
    setBusy('');
    if (!result?.game) {
      if (!result) reportFailure(target, message);
      return false;
    }
    replaceGame(result.game);
    toast.success('Feedback added');
    return true;
  };

  const publishArtwork = async (bindingId) => {
    setBusy(`artwork-publish-${bindingId}`);
    const target = game.id;
    let message = '';
    const result = await publishGameArtwork(target, bindingId, {}, silent)
      .catch((error) => { message = error?.message || 'Artwork publish failed'; return null; });
    setBusy('');
    if (!result?.game) {
      if (!result) reportFailure(target, message);
      return false;
    }
    replaceGame(result.game);
    setCompileError('');
    await refreshIntegrity();
    toast.success(result.publication?.wrote ? 'Artwork published to the game' : 'Artwork is already current');
    return true;
  };

  const publishMusic = async (bindingId, acknowledgeOverwrite = false) => {
    setBusy(`music-publish-${bindingId}`);
    let occupied = false;
    const result = await publishGameMusic(
      game.id,
      bindingId,
      acknowledgeOverwrite ? { acknowledgeOverwrite: true } : {},
      silent,
    ).catch((error) => {
      occupied = error?.code === 'PUBLISH_DEST_OCCUPIED';
      // The occupied-destination conflict has its own confirmation below; anything else says why.
      if (!occupied) toast.error(`Music publish failed: ${error?.message || 'unknown error'}`);
      return null;
    });
    setBusy('');
    if (!result?.game) {
      if (occupied) {
        // Key the consent to the destination it was granted FOR, not just the
        // binding. The path is editable inline, and the server applies
        // `acknowledgeOverwrite` to whatever the binding points at when the
        // request lands — so a bare id would let consent for A authorize an
        // unguarded overwrite of B. Same invariant the sprite publish lane
        // states in PublishWorkflow.jsx.
        const target = (game.musicBindings || []).find((entry) => entry.id === bindingId);
        setMusicOverwrite({ bindingId, destinationPath: target?.destinationPath || '' });
        return false;
      }
      return false;
    }
    setMusicOverwrite(null);
    replaceGame(result.game);
    setCompileError('');
    await refreshIntegrity();
    toast.success(result.publication?.wrote ? 'Music published to the game' : 'Music is already current');
    return true;
  };

  if (loading) {
    // Detail and index are both full-bleed PageHeader shells. `id` is known
    // before the fetch settles, so each reserves the chrome its loaded state
    // renders. The index passes fullHeight so it is not clipped in the
    // overflow-hidden main.
    return id ? (
      <PageSkeleton
        header="bar"
        label="Loading Game workspace"
        fullHeight
        padded
        barClassName="px-4 py-3"
        bodyClassName="p-4"
        headerRowClass="flex flex-col justify-between gap-2 sm:flex-row sm:items-center"
        titleWidthClass="w-48"
        cards={3}
        sidebar={false}
      />
    ) : (
      <PageSkeleton
        label="Loading Game studio"
        fullHeight
        padded
        titleWidthClass="w-32"
        showSubtitle
        showAction={false}
        cards={3}
        sidebar={false}
      />
    );
  }

  if (loadFailed) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          icon={Gamepad2}
          title="Game"
          subtitle="Bind reusable art and music to a managed app."
        />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <LoadFailedState
            title="Could not load the Game studio."
            hint="Your Game workspaces were not changed."
            onRetry={load}
          />
        </div>
      </div>
    );
  }

  if (id && !game) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          icon={Gamepad2}
          title="Game"
          subtitle="This Game record may have been deleted."
          actions={(
            <Link to="/game" className="inline-flex min-h-[44px] items-center text-port-accent hover:underline">
              Back to Games
            </Link>
          )}
        />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <p className="text-center text-sm text-gray-400">This Game record may have been deleted.</p>
        </div>
      </div>
    );
  }

  if (!game) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          icon={Gamepad2}
          title="Game"
          subtitle="Bind reusable art and music to a managed app."
        />
        <div className="flex-1 min-h-0 overflow-auto p-4">
        <form onSubmit={create} className="mb-6 rounded-xl border border-port-border bg-port-card p-4">
          <h2 className="mb-3 font-semibold text-white">Create a Game workspace</h2>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <label htmlFor="game-name" className="mb-1 block text-xs text-gray-400">Game name</label>
              <input
                id="game-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
                placeholder="Example Adventure"
                className="w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
              />
            </div>
            <AppContextPicker
              apps={apps}
              value={appId}
              onChange={setAppId}
              label="Managed app"
              placeholder="Select an app…"
              includeDefaultOption
              showRepoPath={false}
            />
          </div>
          <button
            type="submit"
            disabled={busy === 'create' || !name.trim() || !appId}
            className="port-btn port-btn-primary mt-3 min-h-[44px] gap-2"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {busy === 'create' ? 'Creating…' : 'Create Game'}
          </button>
        </form>

        {games.length ? (
          <ul className="grid gap-3 sm:grid-cols-2">
            {games.map((entry) => {
              const linkedApp = apps.find((candidate) => candidate.id === entry.appId);
              const spriteCount = entry.spriteCount ?? entry.spriteBindings?.length ?? 0;
              const musicCount = entry.musicCount ?? entry.musicBindings?.length ?? 0;
              const artworkCount = entry.artworkCount ?? entry.artworkBindings?.length ?? 0;
              return (
                <li key={entry.id}>
                  <Link
                    to={`/game/${entry.id}`}
                    className="block min-h-[110px] rounded-xl border border-port-border bg-port-card p-4 transition-colors hover:border-port-accent/60"
                  >
                    <div className="font-semibold text-white">{entry.name}</div>
                    <div className="mt-1 text-sm text-gray-400">{linkedApp?.name || 'Managed app unavailable'}</div>
                    <div className="mt-3 text-xs text-gray-500">
                      {spriteCount} sprites · {musicCount} tracks · {artworkCount} artwork · updated {timeAgo(entry.updatedAt)}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
            No Game workspaces yet.
          </div>
        )}
        </div>
      </div>
    );
  }

  // Binding actions are namespaced so a new non-binding action (compile,
  // feedback, launch, …) doesn't have to be remembered in an exclusion list.
  const bindingBusy = /^(un)?bind-|^artwork-|^music-/.test(busy);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Gamepad2}
        title={game.name}
        subtitle={app?.name || 'Managed app unavailable'}
        actions={(
          <>
            <Link
              to="/game"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-port-card hover:text-white"
              aria-label="All Games"
              title="All Games"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Link>
            <span className="text-xs text-gray-400">{game.spriteBindings.length} sprites</span>
            <span aria-hidden="true" className="text-xs text-gray-400">·</span>
            <span className="text-xs text-gray-400">{game.musicBindings.length} {game.musicBindings.length === 1 ? 'music track' : 'music tracks'}</span>
            <span aria-hidden="true" className="text-xs text-gray-400">·</span>
            <span className="text-xs text-gray-400">{game.artworkBindings?.length || 0} artwork</span>
          </>
        )}
      />

      <div className="border-b border-port-border px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="game-rename" className="sr-only">Game name</label>
          <input
            id="game-rename"
            value={nameDraft.value}
            onChange={nameDraft.onChange}
            onBlur={nameDraft.onBlur}
            onKeyDown={commitOnEnter}
            maxLength={120}
            disabled={busy === 'rename'}
            className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
          />
          {confirmDeleteId !== game.id && (
            <button
              type="button"
              onClick={() => setConfirmDeleteId(game.id)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-error/60 hover:text-port-error"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              Delete Game
            </button>
          )}
        </div>
        {confirmDeleteId === game.id && (
          <InlineConfirmRow
            className="mt-2"
            autoFocus
            aria-label={`Delete ${game.name}`}
            question={`Delete "${game.name}" and its compiled bundles? Bound sprites, music and artwork are not deleted.`}
            confirmText={busy === 'delete' ? 'Deleting…' : 'Delete'}
            confirmDisabled={busy === 'delete'}
            onConfirm={removeGame}
            onCancel={() => setConfirmDeleteId(null)}
          />
        )}
      </div>

      <TabPills
        tabs={DETAIL_TABS.map((tab) => ({ ...tab, count: tab.count?.(game) }))}
        activeTab={activeTab}
        onChange={setActiveTab}
        ariaLabel="Game workspace sections"
        controlsIdPrefix="game-panel"
        className="px-4"
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <TabbedSectionOutlet
          label={DETAIL_TABS.find((tab) => tab.id === activeTab)?.label || activeTab}
          resetKey={`${id ?? ''}:${activeTab}`}
        >
          {activeTab === 'bundle' && (
            <TabPanel prefix="game-panel" tabId="bundle" isolate={false}>
              <GameCompilePanel
                game={game}
                sprites={sprites}
                tracks={tracks}
                integrity={integrity}
                loadingIntegrity={integrityLoading}
                compiling={busy === 'compile'}
                launching={busy === 'launch'}
                compileError={compileError}
                onCompile={compile}
                onLaunch={launch}
                onRetryIntegrity={refreshIntegrity}
              />
            </TabPanel>
          )}
          {activeTab === 'assets' && (
            <TabPanel prefix="game-panel" tabId="assets" isolate={false}>
              <GameBindings
                game={game}
                sprites={sprites}
                tracks={tracks}
                gallery={gallery}
                galleryError={galleryError}
                onRetryGallery={retryGallery}
                integrity={integrity}
                busy={bindingBusy}
                onBindSprite={(spriteId) => mutate('bind-sprite', () => bindGameSprite(game.id, spriteId, silent), 'Sprite bound')}
                onUnbindSprite={(spriteId) => mutate('unbind-sprite', () => unbindGameSprite(game.id, spriteId, silent), 'Sprite unbound')}
                onBindMusic={(trackId) => mutate('bind-music', () => bindGameMusic(game.id, trackId, silent), 'Music bound')}
                onUpdateMusic={(bindingId, patch) => mutate(
                  `music-update-${bindingId}`,
                  () => updateGameMusic(game.id, bindingId, patch, silent),
                  'Music destination saved',
                )}
                onPublishMusic={publishMusic}
                musicOverwriteFor={musicOverwrite}
                onDismissMusicOverwrite={() => setMusicOverwrite(null)}
                onUnbindMusic={(bindingId) => mutate('unbind-music', () => unbindGameMusic(game.id, bindingId, silent), 'Music unbound')}
                onBindArtwork={(binding) => mutate(
                  'bind-artwork',
                  () => bindGameArtwork(game.id, binding, silent),
                  'Artwork bound',
                )}
                onUpdateArtwork={(bindingId, patch) => mutate(
                  `artwork-update-${bindingId}`,
                  () => updateGameArtwork(game.id, bindingId, patch, silent),
                  'Artwork details saved',
                )}
                onPublishArtwork={publishArtwork}
                onUnbindArtwork={(bindingId) => mutate(
                  'unbind-artwork',
                  () => unbindGameArtwork(game.id, bindingId, silent),
                  'Artwork unbound',
                )}
              />
            </TabPanel>
          )}
          {activeTab === 'feedback' && (
            <TabPanel prefix="game-panel" tabId="feedback" isolate={false}>
              <GameFeedback history={game.feedbackHistory} submitting={busy === 'feedback'} onSubmit={feedback} />
            </TabPanel>
          )}
        </TabbedSectionOutlet>
      </div>
    </div>
  );
}
