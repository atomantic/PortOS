/**
 * Board and card game studio — `/tabletop` (index + create) and `/tabletop/:id/:tab?` (editor).
 *
 * A game is a board game or a card game (a card game's "board" is its play
 * mat or table layout). A card game can start from a standard 52 + 2 jokers
 * or tarot roster, or from a deck designed in Decks, art and approvals
 * included. The editor's tabs are path segments: overview (format, pitch,
 * table facts, art style, render backend), components (board, cards, pieces,
 * tokens, dice, box faces, other bits with text, art and curation), rulebook
 * (sections, curated draft → approved), rules (the machine-playable rules
 * spec), play (hot-seat and bot matches on the shared engine), simulate
 * (bot-vs-bot balance runs) and print (print-ready PDF). Every mutation
 * returns the whole game, which replaces local state. Component renders settle
 * through each slot's live media-job subscription; the server files the finished
 * image on the component itself and announces every save as `tabletop:changed`,
 * so a change made elsewhere (another tab, an API client) refetches the game.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from '../lib/router/index.js';
import { ArrowLeft, BookOpen, Dices, FlaskConical, Gamepad2, Layers, Plus, Printer, ScrollText, Settings2, Trash2 } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import Banner from '../components/ui/Banner';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import TabPills, { tabButtonId } from '../components/ui/TabPills.jsx';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import toast from '../components/ui/Toast';
import { useSocketEvent } from '../hooks/useSocketEvent';
import useCoalescedRead from '../hooks/useCoalescedRead';
import useMounted from '../hooks/useMounted';
import TabletopOverview from '../components/tabletop/TabletopOverview.jsx';
import TabletopComponentsPanel from '../components/tabletop/TabletopComponentsPanel.jsx';
import TabletopRulebookPanel from '../components/tabletop/TabletopRulebookPanel.jsx';
import TabletopPrintPanel from '../components/tabletop/TabletopPrintPanel.jsx';
import TabletopRulesPanel from '../components/tabletop/TabletopRulesPanel.jsx';
import TabletopPlayPanel, { newTabletopPlay } from '../components/tabletop/TabletopPlayPanel.jsx';
import TabletopSimulatePanel, { newTabletopSimulation } from '../components/tabletop/TabletopSimulatePanel.jsx';
import { TABLETOP_COMPONENT_KIND, TABLETOP_FORMAT, TABLETOP_FORMAT_LABELS, tabletopCompletion, TABLETOP_LIMITS } from '../lib/tabletop.js';
import { plural, timeAgo } from '../lib/formatters.js';
import {
  createTabletopGame, deleteTabletopGame, getTabletopGame, importTabletopDeck, listTabletopGames,
} from '../services/apiTabletop.js';
import useTabletopDeckChoices from '../components/tabletop/useTabletopDeckChoices.js';
import TabletopDeckChoiceStatus from '../components/tabletop/TabletopDeckChoiceStatus.jsx';

const silent = { silent: true };
const TABS = [
  { id: 'overview', label: 'Overview', icon: Settings2 },
  { id: 'components', label: 'Components', icon: Layers, count: (game) => game.components.length },
  { id: 'rulebook', label: 'Rulebook', icon: BookOpen, count: (game) => game.rulebook.length },
  { id: 'rules', label: 'Rules', icon: ScrollText },
  { id: 'play', label: 'Play', icon: Gamepad2 },
  { id: 'simulate', label: 'Simulate', icon: FlaskConical },
  { id: 'print', label: 'Print', icon: Printer },
];
const TAB_IDS = TABS.map((t) => t.id);
const SUBTITLE = 'Design a board or card game: components, art, rulebook, playable rules, balance tests and print-ready files.';
const TITLE = 'Board & Card Games';
const EMPTY_WRITER = { request: '', running: false, preview: null, result: null, kept: new Set(), adding: false };
// What each tab keeps while the game is open. A panel unmounts on a tab change (the component forms on the
// gallery switch too), which must not drop an AI draft, a typed name, a running match or the simulation to compare with.
const newPanelState = () => ({
  componentsWriter: EMPTY_WRITER,
  rulebookWriter: EMPTY_WRITER,
  rulesWriter: EMPTY_WRITER,
  newComponent: { kind: TABLETOP_COMPONENT_KIND.CARD, name: '', adding: false },
  newSection: { title: '', adding: false },
  play: newTabletopPlay(),
  simulation: newTabletopSimulation(),
});
// How a new card game's cards start: empty, a standard roster, or a deck from Decks (`deck:<id>`).
const START_EMPTY = '';
const START_PLAYING = 'roster:playing';
const START_TAROT = 'roster:tarot';

export default function Tabletop() {
  const { id } = useParams();
  // Route changes replace the editor so drafts and in-flight state belong to one game.
  return id ? <TabletopEditor key={id} id={id} /> : <TabletopIndex />;
}

function TabletopIndex() {
  const navigate = useNavigate();
  const [games, setGames] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [name, setName] = useState('');
  const [pitch, setPitch] = useState('');
  const [format, setFormat] = useState(TABLETOP_FORMAT.BOARD);
  const [start, setStart] = useState(START_EMPTY);
  const deckChoices = useTabletopDeckChoices(format === TABLETOP_FORMAT.CARD);
  const [creating, setCreating] = useState(false);
  const mounted = useMounted();

  const load = useCallback(async () => {
    const rows = await listTabletopGames(silent).catch(() => null);
    // A failed read is not "no games".
    setLoadFailed(!rows);
    if (rows) setGames(rows);
  }, []);
  const refresh = useCoalescedRead(load);
  useEffect(() => { refresh(); }, [refresh]);
  useSocketEvent('tabletop:changed', refresh, { reconcile: refresh });

  const create = async (event) => {
    event.preventDefault();
    if (creating || !name.trim()) return;
    setCreating(true);
    const game = await createTabletopGame({ name: name.trim(), pitch: pitch.trim(), format }, silent)
      .catch((err) => { toast.error(`Create failed: ${err.message}`); return null; });
    let seeded = false;
    if (game && format === TABLETOP_FORMAT.CARD && start) {
      const body = start.startsWith('deck:') ? { deckId: start.slice('deck:'.length) } : { roster: start.slice('roster:'.length) };
      const result = await importTabletopDeck(game.id, body, silent)
        .catch((err) => { toast.error(`Game created, but the cards could not be added: ${err.message}`); return null; });
      if (result) {
        seeded = true;
        toast.success(`Added ${plural(result.added, 'card')} from ${result.source}`);
      }
    }
    setCreating(false);
    // Adding a deck takes a moment: do not pull back a user who has moved on.
    if (game && mounted.current) navigate(`/tabletop/${game.id}/${seeded ? 'components' : 'overview'}`);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader icon={Dices} title={TITLE} subtitle={SUBTITLE} />
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <form onSubmit={create} className="mb-6 rounded-xl border border-port-border bg-port-card p-4">
          <h2 className="mb-3 font-semibold text-white">Start a game</h2>
          <fieldset className="mb-3">
            <legend className="mb-1 text-xs text-gray-400">Format</legend>
            <div className="flex flex-wrap gap-2">
              {Object.values(TABLETOP_FORMAT).map((f) => (
                <label
                  key={f}
                  htmlFor={`tabletop-new-format-${f}`}
                  className={`inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm ${format === f ? 'border-port-accent text-white' : 'border-port-border text-gray-300'}`}
                >
                  <input id={`tabletop-new-format-${f}`} type="radio" name="tabletop-new-format" value={f} checked={format === f} onChange={() => setFormat(f)} className="h-4 w-4" />
                  {TABLETOP_FORMAT_LABELS[f]}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <div className="min-w-0">
              <label htmlFor="tabletop-new-name" className="mb-1 block text-xs text-gray-400">Name</label>
              <input
                id="tabletop-new-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={TABLETOP_LIMITS.NAME_MAX}
                placeholder="Harbor Lights"
                className="w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
              />
            </div>
            <div className="min-w-0">
              <label htmlFor="tabletop-new-pitch" className="mb-1 block text-xs text-gray-400">Pitch (optional)</label>
              <input
                id="tabletop-new-pitch"
                value={pitch}
                onChange={(e) => setPitch(e.target.value)}
                maxLength={TABLETOP_LIMITS.PITCH_MAX}
                placeholder="Rival lighthouse keepers guide ships home through a storm"
                className="w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white"
              />
            </div>
          </div>
          {format === TABLETOP_FORMAT.CARD ? (
            <div className="mt-3 min-w-0 sm:max-w-md">
              <label htmlFor="tabletop-new-start" className="mb-1 block text-xs text-gray-400">Cards to start with</label>
              <select id="tabletop-new-start" value={start} onChange={(e) => setStart(e.target.value)} className="w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white">
                <option value={START_EMPTY}>None — design every card</option>
                <option value={START_PLAYING}>Standard deck: 52 cards + 2 jokers + back</option>
                <option value={START_TAROT}>Tarot deck: 78 cards + back</option>
                {deckChoices.decks.map((d) => <option key={d.id} value={`deck:${d.id}`}>{`From Decks: ${d.name}`}</option>)}
              </select>
              <TabletopDeckChoiceStatus {...deckChoices} />
              <p className="mt-1 text-xs text-gray-500">
                Give a deck one coherent look in <Link to="/decks" className="text-port-accent hover:underline">Decks</Link> (style guide, samples, per-card review), then start from it here — its art and back come with it.
              </p>
            </div>
          ) : null}
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className="port-btn port-btn-primary mt-3 min-h-[44px] gap-2"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {creating ? 'Creating…' : `Create ${TABLETOP_FORMAT_LABELS[format].toLowerCase()}`}
          </button>
        </form>

        {games && loadFailed && (
          <Banner tone="error" className="mb-3" actions={<button type="button" className="port-btn port-btn-secondary" onClick={refresh}>Retry</button>}>
            Could not refresh your games. Showing the last loaded games.
          </Banner>
        )}
        {!games && loadFailed ? (
          <LoadFailedState title="Could not load your games." hint="Nothing was changed." onRetry={refresh} />
        ) : !games ? (
          <PageSkeleton label="Loading games" />
        ) : games.length ? (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {games.map((game) => {
              const done = game.completion ?? tabletopCompletion(game);
              return (
                <li key={game.id} className="min-w-0">
                  <Link
                    to={`/tabletop/${game.id}/overview`}
                    className="block min-h-[110px] rounded-xl border border-port-border bg-port-card p-4 transition-colors hover:border-port-accent/60"
                  >
                    <div className="font-semibold text-white break-words">{game.name}</div>
                    <div className="text-xs text-gray-500">{TABLETOP_FORMAT_LABELS[game.format] || TABLETOP_FORMAT_LABELS.board}</div>
                    {game.pitch ? <div className="mt-1 line-clamp-2 text-sm text-gray-400 break-words">{game.pitch}</div> : null}
                    <div className="mt-3 text-xs text-gray-500">
                      {plural(done.components, 'component')} · {done.approved} approved · {plural(done.sections, 'rulebook section')} · updated {timeAgo(game.updatedAt)}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
            No games yet.
          </div>
        )}
      </div>
    </div>
  );
}

function TabletopEditor({ id }) {
  const navigate = useNavigate();
  const { tab: tabParam } = useParams();
  const { pathname } = useLocation();
  const tab = TAB_IDS.includes(tabParam) ? tabParam : 'overview';
  const [game, setGame] = useState(null);
  const [loading, setLoading] = useState(true);
  // Only a 404 means the game is gone; any other failed read keeps a Retry.
  const [loadError, setLoadError] = useState(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dirtyDrafts, setDirtyDrafts] = useState(() => new Set());
  // Set once the game is deleted: disarms the guard so the navigation away is not parked as an unsaved-changes exit.
  const [deleted, setDeleted] = useState(false);
  const [panelState, setPanelState] = useState(newPanelState);
  const panel = (key) => ({
    ...panelState[key],
    update: (change) => setPanelState((all) => ({
      ...all, [key]: { ...all[key], ...(typeof change === 'function' ? change(all[key]) : change) },
    })),
  });
  const onDirtyChange = useCallback((key, dirty) => {
    setDirtyDrafts((previous) => {
      if (previous.has(key) === dirty) return previous;
      const next = new Set(previous);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const routeGuard = useUnsavedChangesGuard(dirtyDrafts.size > 0 && !deleted, { searchParam: tab === 'components' ? 'component' : undefined });
  const discardPrompt = (
    <UnsavedChangesConfirm
      guard={routeGuard}
      question="Discard your unsaved changes to this game?"
      label="Discard unsaved game changes"
      onDiscard={routeGuard.proceed}
    />
  );
  const loadSeq = useRef(0);
  const hasGame = useRef(false);

  const load = useCallback(async (background = false) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    let error = null;
    const data = await getTabletopGame(id, silent).catch((err) => { error = err; return null; });
    if (seq !== loadSeq.current) return;
    if (background && hasGame.current && error && error.status !== 404) {
      setLoading(false);
      return;
    }
    hasGame.current = Boolean(data);
    setGame(data);
    setLoadError(error && error.status !== 404 ? error : null);
    setLoading(false);
  }, [id]);
  useEffect(() => { load(); }, [load]);
  // A save made anywhere else (another tab, an API client, a render the server filed) refetches this game.
  const readInBackground = useCallback(() => load(true), [load]);
  const refresh = useCoalescedRead(readInBackground);
  // A trailing event for a deleted game would refetch a 404 and flash the "may have been deleted" fallback.
  const refreshLive = () => { if (!deleted) refresh(); };
  useSocketEvent('tabletop:changed', (payload) => { if (payload?.id === id) refreshLive(); }, { reconcile: refreshLive });

  // Run a mutation that returns the whole game; the response replaces local state.
  const mutate = useCallback(async (fn, successMessage) => {
    const seq = loadSeq.current;
    const next = await fn().catch((err) => { toast.error(err.message); return null; });
    if (!next) return null;
    // A concurrent read may precede this save or include a later write from another client.
    const raced = loadSeq.current !== seq;
    loadSeq.current += 1;
    hasGame.current = true;
    setLoading(false);
    setLoadError(null);
    setGame(next);
    if (raced) refresh();
    if (successMessage) toast.success(successMessage);
    return next;
  }, [refresh]);

  const remove = async () => {
    setDeleting(true);
    const ok = await deleteTabletopGame(id, silent).then(() => true, (err) => { toast.error(`Delete failed: ${err.message}`); return false; });
    setDeleting(false);
    if (ok) {
      toast.success('Game deleted');
      // Drop the drafts before leaving: the server copy is gone, so there is nothing left to discard.
      setDirtyDrafts(new Set());
      setDeleted(true);
    }
  };
  useEffect(() => {
    if (deleted) navigate('/tabletop', { replace: true });
  }, [deleted, navigate]);

  if (loading && !game) return <PageSkeleton label="Loading game" />;

  if (loadError) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader icon={Dices} title={TITLE} subtitle={SUBTITLE} />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <LoadFailedState title="Could not load this game." hint="Nothing was changed." onRetry={load} />
        </div>
      </div>
    );
  }

  if (!game) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          icon={Dices}
          title={TITLE}
          subtitle="This game may have been deleted."
          actions={<Link to="/tabletop" className="inline-flex min-h-[44px] items-center text-port-accent hover:underline">All games</Link>}
        />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <p className="text-center text-sm text-gray-400">This game may have been deleted.</p>
        </div>
      </div>
    );
  }

  const done = tabletopCompletion(game);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Dices}
        title={game.name}
        subtitle={`${TABLETOP_FORMAT_LABELS[game.format] || TABLETOP_FORMAT_LABELS.board} · ${plural(done.components, 'component')} (${plural(done.pieces, 'piece')}) · ${done.withArt} with art · ${done.approved} approved · ${done.sectionsApproved}/${done.sections} rulebook sections approved`}
        actions={(
          <>
            <Link
              to="/tabletop"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-port-card hover:text-white"
              aria-label="All games"
              title="All games"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </Link>
            {confirmingDelete ? (
              <InlineConfirmRow
                question={`Delete "${game.name}"? Its components and rulebook are removed; rendered art stays in the gallery.`}
                confirmText={deleting ? 'Deleting…' : 'Delete'}
                confirmDisabled={deleting}
                onConfirm={remove}
                onCancel={() => setConfirmingDelete(false)}
              />
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-error hover:text-port-error"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" /> Delete
              </button>
            )}
          </>
        )}
      />

      <TabPills
        tabs={TABS.map((t) => ({ ...t, count: t.count?.(game) }))}
        activeTab={tab}
        onChange={(next) => navigate(`/tabletop/${game.id}/${next}`)}
        ariaLabel="Game sections"
        controlsIdPrefix="tabletop-panel"
        mobileCompact
        className="px-4"
      />

      {tab !== 'components' && discardPrompt}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div key={pathname} id={`tabletop-panel-${tab}`} role="tabpanel" aria-labelledby={tabButtonId('tabletop-panel', tab)}>
          <TabbedSectionOutlet
            label={TABS.find((t) => t.id === tab)?.label || tab}
            resetKey={tab}
          >
            {tab === 'overview' && <TabletopOverview game={game} mutate={mutate} onDirtyChange={onDirtyChange} />}
            {tab === 'components' && <TabletopComponentsPanel game={game} setGame={setGame} mutate={mutate} onDirtyChange={onDirtyChange} discardPrompt={discardPrompt} guardBlocked={routeGuard.blocked} writer={panel('componentsWriter')} newComponent={panel('newComponent')} />}
            {tab === 'rulebook' && <TabletopRulebookPanel game={game} mutate={mutate} onDirtyChange={onDirtyChange} writer={panel('rulebookWriter')} newSection={panel('newSection')} />}
            {tab === 'rules' && <TabletopRulesPanel game={game} mutate={mutate} onDirtyChange={onDirtyChange} writer={panel('rulesWriter')} />}
            {tab === 'play' && <TabletopPlayPanel game={game} play={panel('play')} />}
            {tab === 'simulate' && <TabletopSimulatePanel game={game} simulation={panel('simulation')} />}
            {tab === 'print' && <TabletopPrintPanel game={game} />}
          </TabbedSectionOutlet>
        </div>
      </div>
    </div>
  );
}
