/**
 * Mood Boards page — board index (issue #911).
 *
 * Lists every mood board (an inspiration/reference canvas that feeds the Create
 * suite) and lets the user create, open, or delete one. The heavy canvas lives
 * at `/mood-boards/:id`; "New Board" creates a blank board and drops into it.
 * Redesigned as cards with a cover image and smaller thumbnails of items within
 * the board.
 */

import { useCallback, useState, useMemo } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { Plus, Palette, Trash2, ImageIcon, FileText, Film, ScanEye, Sparkles } from '../components/icons';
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
import SearchField from '../components/ui/SearchField';
import useSearchQuery from '../hooks/useSearchQuery';
import useUrlParams from '../hooks/useUrlParams';
import { filterBySearchQuery } from '../lib/listSearch';
import MediaImage from '../components/MediaImage';
import { timeAgo } from '../lib/formatters';
import { listMoodBoards, createMoodBoard, deleteMoodBoard } from '../services/apiMoodBoard.js';
import { moodBoardItemSrc, moodBoardPosterSrc } from '../lib/moodBoardItemSrc';

const MOOD_BOARD_SORTS = [['updated', 'Recently updated'], ['name', 'Name A–Z']];

// Board-card rows come from `GET /api/mood-boards?view=summary`: counts, analysis coverage, taste flag and
// the first five thumbnails are computed server-side, so no item bodies reach the page.
function StatusChip({ ok, icon: Icon, label, title }) {
  return (
    <span
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] ${ok
        ? 'border-port-success/40 text-port-success bg-port-success/10'
        : 'border-port-border text-gray-500'}`}
      title={title}
    >
      <Icon className="w-3 h-3" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function BoardStatus({ board }) {
  const { analyzed, media } = board.analysis;
  const taste = board.hasTaste;
  const allAnalyzed = media > 0 && analyzed === media;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="mood-board-status">
      {media > 0 ? (
        <StatusChip
          ok={allAnalyzed}
          icon={ScanEye}
          label={allAnalyzed ? 'All analyzed' : `${analyzed}/${media} analyzed`}
          title={allAnalyzed ? 'Every image and video has been analyzed' : `${media - analyzed} image${media - analyzed === 1 ? '' : 's'} or video${media - analyzed === 1 ? '' : 's'} not yet analyzed`}
        />
      ) : null}
      <StatusChip
        ok={taste}
        icon={Sparkles}
        label={taste ? 'Design reference' : 'No design reference'}
        title={taste ? 'Extract taste has created a design reference' : 'Run Extract taste to create a design reference'}
      />
    </div>
  );
}

const MAX_THUMBNAILS = 4;

function MoodBoardCard({ board, onDelete, isConfirming, onConfirmDelete, onCancelDelete }) {
  const { images, videos, texts, total } = board.itemCounts;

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
    <li className="bg-port-card border border-port-border rounded-xl overflow-hidden flex flex-col hover:border-port-accent/40 transition-colors">
      {isConfirming ? (
        <InlineConfirmRow
          variant="separator"
          question={`Delete "${board.name}"? This can't be undone.`}
          onConfirm={() => onConfirmDelete(board.id)}
          onCancel={onCancelDelete}
        />
      ) : null}

      {/* Cover and Thumbnail Preview Area */}
      <Link
        to={`/mood-boards/${board.id}`}
        aria-label={`Open ${board.name}`}
        className="block bg-port-bg border-b border-port-border/60 group relative"
      >
        <div className="aspect-[16/10] w-full overflow-hidden relative bg-port-bg flex items-center justify-center">
          {coverSrc ? (
            <MediaImage
              thumbnail
              src={coverSrc}
              alt={board.name}
              loading="lazy"
              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
            />
          ) : (
            <div className="flex flex-col items-center justify-center text-gray-600 gap-1 p-4">
              <Palette className="w-10 h-10 stroke-[1.5]" aria-hidden="true" />
              <span className="text-xs text-gray-500 font-medium">Empty Board</span>
            </div>
          )}
        </div>

        {/* Smaller thumbnails row beneath the main cover */}
        {subThumbnails.length > 0 ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1.5 bg-port-card/80 border-t border-port-border/40">
            {subThumbnails.map((thumb, idx) => {
              const isLast = idx === subThumbnails.length - 1;
              const showOverflow = isLast && remainingVisualsCount > 0;
              return (
                <div
                  key={thumb.id}
                  className="relative aspect-square rounded-md overflow-hidden bg-port-bg border border-port-border/50"
                >
                  <MediaImage
                    thumbnail
                    src={thumb.src}
                    alt={thumb.caption || `Item ${idx + 2}`}
                    loading="lazy"
                    className="w-full h-full object-cover"
                  />
                  {showOverflow ? (
                    <div className="absolute inset-0 port-media-overlay flex items-center justify-center text-[11px] font-semibold">
                      +{remainingVisualsCount}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </Link>

      {/* Card Body & Details */}
      <div className="p-3.5 flex-1 flex flex-col justify-between gap-2.5">
        <div>
          <Link
            to={`/mood-boards/${board.id}`}
            className="text-white font-medium text-base hover:text-port-accent line-clamp-1 block transition-colors"
            title={board.name}
          >
            {board.name}
          </Link>
          {board.description ? (
            <p className="text-xs text-gray-400 line-clamp-2 mt-1" title={board.description}>
              {board.description}
            </p>
          ) : null}
        </div>

        <BoardStatus board={board} />

        <div className="flex items-center justify-between pt-2 border-t border-port-border/40 text-xs text-gray-500">
          <div className="flex items-center gap-2.5">
            {images > 0 ? (
              <span className="flex items-center gap-1" title={`${images} image${images === 1 ? '' : 's'}`}>
                <ImageIcon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{images}</span>
              </span>
            ) : null}
            {videos > 0 ? (
              <span className="flex items-center gap-1" title={`${videos} video${videos === 1 ? '' : 's'}`}>
                <Film className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{videos}</span>
              </span>
            ) : null}
            {texts > 0 ? (
              <span className="flex items-center gap-1" title={`${texts} note${texts === 1 ? '' : 's'}`}>
                <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                <span>{texts}</span>
              </span>
            ) : null}
            {total === 0 ? (
              <span>0 items</span>
            ) : (
              <span>{total} item{total === 1 ? '' : 's'}</span>
            )}
            <span>· {timeAgo(board.updatedAt)}</span>
          </div>

          <button
            type="button"
            onClick={() => onDelete(board.id)}
            title="Delete board"
            aria-label={`Delete ${board.name}`}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors rounded"
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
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
  // The server already returns boards most-recently-updated first; `?sort=name` re-sorts alphabetically. Absent means recency.
  const [searchParams, updateParams] = useUrlParams();
  const requestedSort = searchParams.get('sort');
  const sort = MOOD_BOARD_SORTS.some(([value]) => value === requestedSort) ? requestedSort : 'updated';
  const setSort = (value) => updateParams({ sort: value === 'updated' ? null : value }, { replace: true });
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
      <div className="flex-1 min-h-0 overflow-auto p-4">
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
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <SearchField label="Search mood boards" value={query} onChange={setQuery} placeholder="Search boards…" className="sm:max-w-xs" />
            <label className="ml-auto flex items-center gap-2 text-sm text-port-text-muted" htmlFor="mood-board-sort">
              Sort
              <select id="mood-board-sort" value={sort} onChange={(e) => setSort(e.target.value)}
                className="min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text">
                {MOOD_BOARD_SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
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
