/**
 * Mood Boards page — board index (issue #911).
 *
 * Lists every mood board (an inspiration/reference canvas that feeds the Create
 * suite) and lets the user create, open, or delete one. The heavy canvas lives
 * at `/mood-boards/:id`; "New Board" creates a blank board and drops into it.
 * Each card shows a cover image and smaller thumbnails of items within the board.
 */

import { useCallback, useState, useMemo } from 'react';
import { useNavigate } from '../lib/router/index.js';
import { Plus, Palette, Trash2 } from '../components/icons';
import CombineMoodBoards from '../components/moodBoard/CombineMoodBoards';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import useCoalescedRead from '../hooks/useCoalescedRead';
import { useSocketEvent } from '../hooks/useSocketEvent';
import toast from '../components/ui/Toast';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import EmptyState from '../components/EmptyState';
import LibraryToolbar from '../components/ui/LibraryToolbar';
import ProjectCard from '../components/ui/ProjectCard';
import useSearchQuery from '../hooks/useSearchQuery';
import useSortParam from '../hooks/useSortParam';
import { filterBySearchQuery } from '../lib/listSearch';
import MediaImage from '../components/MediaImage';
import { plural, timeAgo } from '../lib/formatters';
import { listMoodBoards, createMoodBoard, deleteMoodBoard } from '../services/apiMoodBoard.js';
import { moodBoardItemSrc, moodBoardPosterSrc } from '../lib/moodBoardItemSrc';

const MOOD_BOARD_SORTS = [['updated', 'Last updated'], ['name', 'Name A–Z']];

// Board-card rows come from `GET /api/mood-boards?view=summary`: counts and
// the first five thumbnails are computed server-side, so no item bodies reach the page.
const MAX_THUMBNAILS = 4;

function MoodBoardCard({ board, onDelete, isConfirming, onConfirmDelete, onCancelDelete }) {
  // The server sends only the first five items that resolve to a thumbnail/poster.
  const visualItems = useMemo(() => board.previewItems
    .map((it) => ({
      id: it.id,
      src: moodBoardItemSrc(it),
      type: it.type,
      caption: it.caption || '',
    }))
    .filter((it) => Boolean(it.src)), [board]);

  const posterSrc = moodBoardPosterSrc(board);
  const coverSrc = posterSrc || visualItems[0]?.src || null;
  // A rendered poster is the cover, so the pinned stills all stay in the strip.
  // Without one, the first still is the cover and drops out of the strip.
  const stripItems = posterSrc ? visualItems : visualItems.slice(1);
  const subThumbnails = stripItems.slice(0, MAX_THUMBNAILS);
  // `visualCount` covers every pinned visual, not just the five previews.
  const remainingVisualsCount = Math.max(0, board.visualCount - (posterSrc ? 0 : 1) - subThumbnails.length);

  return (
    <li className="min-w-0">
      <ProjectCard
        to={`/mood-boards/${board.id}`}
        title={board.name}
        cover={coverSrc
          ? <MediaImage thumbnail src={coverSrc} alt={board.name} loading="lazy" />
          : (
            <span className="flex flex-col items-center gap-1 text-gray-400">
              <Palette className="h-10 w-10 stroke-[1.5]" aria-hidden="true" />
              <span className="text-xs font-medium">Empty Board</span>
            </span>
          )}
        strip={subThumbnails.length > 0 ? (
          <div className="grid grid-cols-2 gap-1 border-t border-port-border/40 p-1.5 sm:grid-cols-4">
            {subThumbnails.map((thumb, idx) => (
              <div key={thumb.id} className="relative aspect-square overflow-hidden rounded-md border border-port-border/50 bg-port-bg">
                <MediaImage thumbnail src={thumb.src} alt={thumb.caption || `Item ${idx + 2}`} loading="lazy" className="h-full w-full object-cover" />
                {idx === subThumbnails.length - 1 && remainingVisualsCount > 0 ? (
                  <div className="port-media-overlay absolute inset-0 flex items-center justify-center text-[11px] font-semibold">
                    +{remainingVisualsCount}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        meta={`${plural(board.itemCounts.total, 'item')} · ${timeAgo(board.updatedAt)}`}
        menu={[{ id: 'delete', label: 'Delete', icon: Trash2, tone: 'danger', onSelect: () => onDelete(board.id) }]}
        confirm={isConfirming ? (
          <InlineConfirmRow
            variant="separator"
            question={`Delete "${board.name}"? This can't be undone.`}
            onConfirm={() => onConfirmDelete(board.id)}
            onCancel={onCancelDelete}
            autoFocus
          />
        ) : null}
      />
    </li>
  );
}

const fetchBoards = () => listMoodBoards({ view: 'summary', silent: true });

export default function MoodBoards() {
  const navigate = useNavigate();
  const { items: boards, setItems: setBoards, state, error, retry } = useListResource(fetchBoards);
  const loading = state === 'loading';
  // A board changed elsewhere (another tab, an agent run, a peer sync): re-read the list in place.
  const rereadBoards = useCallback(async () => {
    const rows = await fetchBoards().catch(() => null);
    if (Array.isArray(rows)) setBoards(rows);
  }, [setBoards]);
  const refreshBoards = useCoalescedRead(rereadBoards);
  useSocketEvent('mood-board:changed', refreshBoards, { reconcile: refreshBoards });
  // The server already returns boards most-recently-updated first; `?sort=name` re-sorts alphabetically.
  const [sort, setSort] = useSortParam(MOOD_BOARD_SORTS);
  const orderedBoards = useMemo(() => (
    sort === 'name' ? [...boards].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })) : boards
  ), [boards, sort]);
  const [query, setQuery] = useSearchQuery();
  const matchingBoards = useMemo(() => filterBySearchQuery(orderedBoards, query, (b) => [b.name, b.description]), [orderedBoards, query]);
  const [combining, setCombining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmingId, setConfirmingId] = useState(null);

  const handleCreate = async () => {
    // The header button is disabled while a create is in flight, but the empty
    // state's call to action has no disabled state — guard here so a double
    // click can't mint two boards.
    if (creating) return;
    setCreating(true);
    const board = await createMoodBoard({ name: 'Untitled board' }).catch(() => null);
    setCreating(false);
    if (!board) return;
    navigate(`/mood-boards/${board.id}`);
  };

  const handleDelete = async (id) => {
    setConfirmingId(null);
    const ok = await deleteMoodBoard(id).then(() => true).catch(() => false);
    if (!ok) return;
    setBoards((prev) => prev.filter((b) => b.id !== id));
    toast.success('Board deleted');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Palette}
        title="Mood Boards"
        subtitle="Collect visual and textual references for your universes, scenes, and treatments."
        actions={(
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setCombining(true)} disabled={state !== 'ready' || boards.length < 2} className="port-btn port-btn-secondary">
              Combine boards
            </button>
            <button
              type="button"
              onClick={handleCreate}
              disabled={creating}
              className="port-btn port-btn-primary"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              New Board
            </button>
          </div>
        )}
      />
      {combining ? <CombineMoodBoards boards={boards} onClose={() => setCombining(false)} onCreated={board => navigate(`/mood-boards/${board.id}`)} /> : null}
      <div className="flex-1 min-h-0 overflow-auto p-3 sm:p-4">
        {loading ? (
          <PageSkeleton header="none" label="Loading mood boards" cards={4} sidebar={false} />
        ) : state === 'error' ? (
          <ListLoadError what="mood boards" error={error} onRetry={retry} />
        ) : boards.length === 0 ? (
          <EmptyState
            icon={Palette}
            title="No mood boards yet"
            message="A board is a canvas of image and text references that feeds the Create suite. Make one to start pinning."
            actionLabel="Create your first board"
            onAction={handleCreate}
          />
        ) : (
          <>
          <div className="mb-3">
            <LibraryToolbar searchLabel="Search mood boards" placeholder="Search boards…" query={query} onQueryChange={setQuery} sorts={MOOD_BOARD_SORTS} sort={sort} onSortChange={setSort} />
          </div>
          {matchingBoards.length === 0 ? (
            <EmptyState icon={Palette} title="No matches" message={`No mood boards match "${query}".`} actionLabel="Clear search" onAction={() => setQuery('')} />
          ) : (
          <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {matchingBoards.map((board) => (
              <MoodBoardCard
                key={board.id}
                board={board}
                onDelete={(id) => setConfirmingId(id)}
                isConfirming={confirmingId === board.id}
                onConfirmDelete={handleDelete}
                onCancelDelete={() => setConfirmingId(null)}
              />
            ))}
          </ul>
          )}
          </>
        )}
      </div>
    </div>
  );
}
