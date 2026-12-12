/**
 * Board game studio — `/tabletop` (index + create) and `/tabletop/:id/:tab?` (editor).
 *
 * The editor's tabs are path segments: overview (pitch, table facts, art
 * style, render backend), components (board, cards, pieces, tokens, dice, box
 * faces, other bits with text, art and curation), rulebook (sections, curated
 * draft → approved), rules (the machine-playable rules spec), play (hot-seat
 * and bot matches on the shared engine), simulate (bot-vs-bot balance runs)
 * and print (physical-size print sheet). Every mutation
 * returns the whole game, which replaces local state, so the panels never
 * re-fetch. Component renders settle through each slot's live media-job
 * subscription; the server files the finished image on the component itself.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '../lib/router/index.js';
import { ArrowLeft, BookOpen, Dices, FlaskConical, Gamepad2, Layers, Plus, Printer, ScrollText, Settings2, Trash2 } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import TabPills from '../components/ui/TabPills.jsx';
import toast from '../components/ui/Toast';
import TabletopOverview from '../components/tabletop/TabletopOverview.jsx';
import TabletopComponentsPanel from '../components/tabletop/TabletopComponentsPanel.jsx';
import TabletopRulebookPanel from '../components/tabletop/TabletopRulebookPanel.jsx';
import TabletopPrintSheet from '../components/tabletop/TabletopPrintSheet.jsx';
import TabletopRulesPanel from '../components/tabletop/TabletopRulesPanel.jsx';
import TabletopPlayPanel from '../components/tabletop/TabletopPlayPanel.jsx';
import TabletopSimulatePanel from '../components/tabletop/TabletopSimulatePanel.jsx';
import { tabletopCompletion, TABLETOP_LIMITS } from '../lib/tabletop.js';
import { timeAgo } from '../lib/formatters.js';
import {
  createTabletopGame, deleteTabletopGame, getTabletopGame, listTabletopGames,
} from '../services/apiTabletop.js';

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
const SUBTITLE = 'Design a board game: components, art, rulebook, playable rules, balance tests and print sheets.';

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
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    const rows = await listTabletopGames(silent).catch(() => null);
    // A failed read is not "no games".
    if (!rows) setLoadFailed(true);
    else setGames(rows);
  }, []);
  useEffect(() => { load(); }, [load]);

  const create = async (event) => {
    event.preventDefault();
    if (creating || !name.trim()) return;
    setCreating(true);
    const game = await createTabletopGame({ name: name.trim(), pitch: pitch.trim() }, silent)
      .catch((err) => { toast.error(`Create failed: ${err.message}`); return null; });
    setCreating(false);
    if (game) navigate(`/tabletop/${game.id}/overview`);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader icon={Dices} title="Board Game" subtitle={SUBTITLE} />
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <form onSubmit={create} className="mb-6 rounded-xl border border-port-border bg-port-card p-4">
          <h2 className="mb-3 font-semibold text-white">Start a board game</h2>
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
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className="mt-3 inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {creating ? 'Creating…' : 'Create board game'}
          </button>
        </form>

        {loadFailed ? (
          <LoadFailedState title="Could not load your board games." hint="Nothing was changed." onRetry={load} />
        ) : !games ? (
          <PageSkeleton label="Loading board games" />
        ) : games.length ? (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {games.map((game) => {
              const done = tabletopCompletion(game);
              return (
                <li key={game.id} className="min-w-0">
                  <Link
                    to={`/tabletop/${game.id}/overview`}
                    className="block min-h-[110px] rounded-xl border border-port-border bg-port-card p-4 transition-colors hover:border-port-accent/60"
                  >
                    <div className="font-semibold text-white break-words">{game.name}</div>
                    {game.pitch ? <div className="mt-1 line-clamp-2 text-sm text-gray-400 break-words">{game.pitch}</div> : null}
                    <div className="mt-3 text-xs text-gray-500">
                      {done.components} components · {done.approved} approved · {done.sections} rulebook sections · updated {timeAgo(game.updatedAt)}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
            No board games yet.
          </div>
        )}
      </div>
    </div>
  );
}

function TabletopEditor({ id }) {
  const navigate = useNavigate();
  const { tab: tabParam } = useParams();
  const tab = TAB_IDS.includes(tabParam) ? tabParam : 'overview';
  const [game, setGame] = useState(null);
  const [loading, setLoading] = useState(true);
  // Only a 404 means the game is gone; any other failed read keeps a Retry.
  const [loadError, setLoadError] = useState(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    let error = null;
    const data = await getTabletopGame(id, silent).catch((err) => { error = err; return null; });
    if (seq !== loadSeq.current) return;
    setGame(data);
    setLoadError(error && error.status !== 404 ? error : null);
    setLoading(false);
  }, [id]);
  useEffect(() => { load(); }, [load]);

  // Run a mutation that returns the whole game; the response replaces local state.
  const mutate = useCallback(async (fn, successMessage) => {
    const next = await fn().catch((err) => { toast.error(err.message); return null; });
    if (!next) return null;
    setGame(next);
    if (successMessage) toast.success(successMessage);
    return next;
  }, []);

  const remove = async () => {
    setDeleting(true);
    const ok = await deleteTabletopGame(id, silent).then(() => true, (err) => { toast.error(`Delete failed: ${err.message}`); return false; });
    setDeleting(false);
    if (ok) {
      toast.success('Board game deleted');
      navigate('/tabletop');
    }
  };

  if (loading && !game) return <PageSkeleton label="Loading board game" />;

  if (loadError) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader icon={Dices} title="Board Game" subtitle={SUBTITLE} />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <LoadFailedState title="Could not load this board game." hint="Nothing was changed." onRetry={load} />
        </div>
      </div>
    );
  }

  if (!game) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PageHeader
          icon={Dices}
          title="Board Game"
          subtitle="This board game may have been deleted."
          actions={<Link to="/tabletop" className="inline-flex min-h-[44px] items-center text-port-accent hover:underline">All board games</Link>}
        />
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <p className="text-center text-sm text-gray-400">This board game may have been deleted.</p>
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
        subtitle={`${done.components} components (${done.pieces} pieces) · ${done.withArt} with art · ${done.approved} approved · ${done.sectionsApproved}/${done.sections} rulebook sections approved`}
        actions={(
          <>
            <Link
              to="/tabletop"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-port-card hover:text-white"
              aria-label="All board games"
              title="All board games"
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
        ariaLabel="Board game sections"
        controlsIdPrefix="tabletop-panel"
        mobileCompact
        className="px-4"
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div id={`tabletop-panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
          {tab === 'overview' && <TabletopOverview game={game} mutate={mutate} />}
          {tab === 'components' && <TabletopComponentsPanel game={game} setGame={setGame} mutate={mutate} />}
          {tab === 'rulebook' && <TabletopRulebookPanel game={game} mutate={mutate} />}
          {tab === 'rules' && <TabletopRulesPanel game={game} mutate={mutate} />}
          {tab === 'play' && <TabletopPlayPanel game={game} />}
          {tab === 'simulate' && <TabletopSimulatePanel game={game} />}
          {tab === 'print' && <TabletopPrintSheet game={game} />}
        </div>
      </div>
    </div>
  );
}
