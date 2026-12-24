import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, useSearchParams, useLocation, Link } from '../lib/router/index.js';
import { ArrowLeft, Download, ImageIcon, LayoutGrid, Palette, Plus, Save, Sparkles, X } from '../components/icons';
import Drawer from '../components/Drawer';
import MediaImage from '../components/MediaImage';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import { PromptFromMediaModal } from '../components/media/PromptFromMedia';
import MediaLightbox from '../components/media/MediaLightbox';
import MoodBoardAddPanel from '../components/moodBoard/MoodBoardAddPanel';
import MoodBoardImportPanel from '../components/moodBoard/MoodBoardImportPanel';
import MoodBoardPinWall, { someUnanalyzed } from '../components/moodBoard/MoodBoardPinWall';
import SavedAnalysisCard from '../components/moodBoard/SavedAnalysisCard';
import MoodBoardGeneratePanel from '../components/moodBoard/MoodBoardGeneratePanel';
import MoodBoardUsedBy from '../components/moodBoard/MoodBoardUsedBy';
import MoodBoardStylePanel from '../components/moodBoard/MoodBoardStylePanel';
import { MoodBoardDesignDemo } from '../components/moodBoard/MoodBoardTaste';
import MoodBoardCollagePanel from '../components/moodBoard/MoodBoardCollagePanel';
import VideoFramePicker from '../components/moodBoard/VideoFramePicker';
import useMoodBoardData from '../components/moodBoard/useMoodBoardData';
import usePreviewRoute from '../hooks/usePreviewRoute';
import useContainerWidth from '../hooks/useContainerWidth';
import { moodBoardItemSrc, moodBoardItemVideoSrc, moodBoardItemAnalysisSource, moodBoardPosterSrc } from '../lib/moodBoardItemSrc';
import { moodBoardItemPrompt, isMoodBoardItemAnalyzed } from '../lib/moodBoardAnalysis';
import { formatCount } from '../lib/formatters';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';

const DESCRIPTION_LIMIT = 5000;

const NO_ITEMS = [];
// Board tools stay closed until asked for: a side rail on wide boards, a sheet on phones.
// The open tool is `?tool=`, so it is linkable.
const BOARD_TOOLS = [
  { id: 'add', label: 'Add', icon: Plus },
  { id: 'import', label: 'Import', icon: Download },
  { id: 'style', label: 'Style', icon: Palette },
  { id: 'generate', label: 'Generate', icon: Sparkles },
  { id: 'collage', label: 'Collage', icon: LayoutGrid },
];
const BOARD_TOOL_IDS = BOARD_TOOLS.map((t) => t.id);
// Wide enough for the tools in the header and the rail beside the pins.
const WIDE_BOARD_PX = 896;

export default function MoodBoardDetail() {
  const { id } = useParams();
  // Route changes replace the editor so every draft, modal and pending-action
  // flag belongs to one board, including when the next board fails to load.
  return <MoodBoardEditor key={id} id={id} />;
}


// One labelled row of tools, in the header on wide boards and pinned above the pins on phones.
// Both bars reach into `<main>`'s padding, which sticky positions are measured from.
function BoardToolRow({ wide, openTool, onSelect, navRef }) {
  return (
    <nav ref={navRef} aria-label="Board tools" className={wide ? 'flex shrink-0 items-center gap-1' : 'sticky -top-4 z-20 -mx-4 flex border-y border-port-border bg-port-card/95 px-2 md:-top-6 md:-mx-6'}>
      {BOARD_TOOLS.map(({ id, label, icon: Icon }) => {
        const open = openTool === id;
        return (
          <button
            key={id}
            type="button"
            data-tool={id}
            aria-expanded={open}
            onClick={() => onSelect(id)}
            className={wide
              ? `inline-flex min-h-[40px] pointer-coarse:min-h-11 items-center gap-1.5 rounded px-2.5 text-sm ${open ? 'bg-port-accent/15 text-port-accent' : 'text-port-text-muted hover:bg-port-card hover:text-port-text'}`
              : 'flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 text-[11px] text-port-text-muted hover:text-port-text'}
          >
            <Icon className={wide ? 'h-4 w-4' : 'h-5 w-5'} aria-hidden="true" />
            {label}
          </button>
        );
      })}
    </nav>
  );
}

function BoardToolSurface({ title, railOpen, sheetOpen, onCloseRail, onCloseSheet, children }) {
  const railRef = useRef(null);
  const drawerRef = useRef(null);
  // The portal target stays stable so drafts, uploads and generations survive
  // closing the tools or moving them between the drawer and the rail.
  const [host] = useState(() => typeof document === 'undefined' ? null : document.createElement('div'));

  useLayoutEffect(() => {
    const outlet = sheetOpen ? drawerRef.current : railRef.current;
    if (host && outlet) outlet.appendChild(host);
  }, [host, sheetOpen]);

  return (
    <>
      <aside
        aria-label="Board tools"
        hidden={!railOpen}
        className="sticky top-12 max-h-[calc(100dvh-6rem)] min-w-0 overflow-y-auto"
      >
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-port-text">{title}</h2>
          <button type="button" onClick={onCloseRail} aria-label="Close board tools" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted hover:text-port-text">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div ref={railRef}>{host ? null : children}</div>
      </aside>
      <Drawer open={sheetOpen} onClose={onCloseSheet} title="Board tools" closeLabel="Close board tools" placement="bottom">
        <div ref={drawerRef} />
      </Drawer>
      {host ? createPortal(children, host) : null}
    </>
  );
}

function MoodBoardEditor({ id }) {
  const navigate = useNavigate();
  const {
    board, setBoard, loading, loadError, load,
    name, setName, description, setDescription, nameDirty, descriptionDirty, metaDirty, savingMeta,
    extractingItemId, renderingItemId,
    handleSaveMeta, handleUpdateItemText, persistAnalysis, handleClearAnalysis,
    handleExtractFrames, handleAddPickedFrames, handleRenderItem, handleRemoveItem,
  } = useMoodBoardData(id);
  useRecordTitle(board?.name);
  const [styleDirty, setStyleDirty] = useState(false);
  const [pinDrafts, setPinDrafts] = useState(0);
  const countPinDrafts = (change) => setPinDrafts((count) => count + change);
  const guard = useUnsavedChangesGuard(metaDirty || styleDirty || pinDrafts > 0);

  const [replacePrompt, setReplacePrompt] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const nameFieldRef = useRef(null);
  useEffect(() => { if (editingName) nameFieldRef.current?.select(); }, [editingName]);
  const [playingItemId, setPlayingItemId] = useState(null);

  // Per-item prompt-from-media analysis (#4188 Phase 3). Track the item by id
  // (not a snapshot) so the modal's stored-analysis view stays fresh after the
  // persist PATCH updates the board state.
  const [analyzeItemId, setAnalyzeItemId] = useState(null);

  // The frame picker's video is in the URL (?frames=<itemId>), so it is reload-safe and linkable.
  const [searchParams, setSearchParams] = useSearchParams();
  const pickingFramesItemId = searchParams.get('frames');
  const setPickingFramesItemId = useCallback((itemId) => setSearchParams((prev) => {
    const next = new URLSearchParams(prev);
    if (itemId) next.set('frames', itemId); else next.delete('frames');
    return next;
  }, { replace: !itemId }), [setSearchParams]);

  // Before the first measurement, guess from the viewport so a phone never
  // flashes the rail.
  const [rootRef, rootWidth] = useContainerWidth();
  const wide = rootWidth ? rootWidth >= WIDE_BOARD_PX : (typeof window === 'undefined' || window.innerWidth >= 1024);
  const toolParam = searchParams.get('tool');
  const urlTool = BOARD_TOOL_IDS.includes(toolParam) ? toolParam : null;
  const activeTool = urlTool || 'add';
  // The sheet is open only on the history entry the phone tool row pushed, so
  // a `?tool=` written by the desktop rail (or a shared link) never pops it
  // open, and closing it is always one step back.
  const location = useLocation();
  const sheetEntry = Boolean(location.state?.boardToolSheet);
  const sheetOpen = !wide && Boolean(urlTool) && sheetEntry;
  const railOpen = wide && Boolean(urlTool);
  const toolsVisible = railOpen || sheetOpen;
  // Mount each tool panel only when first revealed (on desktop rail or opened
  // phone sheet), then keep it mounted so drafts and uploads survive switching.
  const [visitedTools, setVisitedTools] = useState(() => new Set());
  useEffect(() => {
    if (!toolsVisible || visitedTools.has(activeTool)) return;
    setVisitedTools((prev) => new Set(prev).add(activeTool));
  }, [toolsVisible, activeTool, visitedTools]);
  const selectTool = useCallback((tool) => {
    const opening = !wide && !sheetOpen;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tool) next.set('tool', tool); else next.delete('tool');
      return next;
    }, opening
      // Always its own entry: closing goes one step back, which would leave the page if this one were reused.
      ? { replace: false, state: { boardToolSheet: true } }
      : { replace: true, state: sheetOpen ? { boardToolSheet: true } : undefined });
  }, [setSearchParams, wide, sheetOpen]);
  const closeSheet = useCallback(() => navigate(-1), [navigate]);
  const toolRowRef = useRef(null);
  const closeRail = () => {
    toolRowRef.current?.querySelector(`[data-tool="${activeTool}"]`)?.focus();
    selectTool(null);
  };
  // A board with nothing on it opens ready to add the first picture. On a phone
  // the empty message offers the same tool, so no sheet covers the page unasked.
  // In a layout effect, so it cannot land after an early click on another tool.
  const offeredAddRef = useRef(false);
  useLayoutEffect(() => {
    if (!board || offeredAddRef.current) return;
    offeredAddRef.current = true;
    if (wide && !urlTool && !board.items?.length) selectTool('add');
  }, [board, wide, urlTool, selectTool]);

  const [demoOpen, setDemoOpen] = useState(false);
  const openDemo = useCallback(() => setDemoOpen(true), []);

  const items = Array.isArray(board?.items) ? board.items : NO_ITEMS;

  // The item under analysis (#4188 Phase 3), re-derived from board state so the
  // modal's stored-analysis view stays fresh after the persist PATCH. The
  // source is memoized on the item's identity: PromptFromMedia resets its panel
  // when its `initialSource` identity changes, so a fresh object every render
  // would wipe an in-flight run on unrelated re-renders. (Lives above the
  // loading/not-found early returns — hooks must run unconditionally.)
  const pickingFramesItem = pickingFramesItemId
    ? items.find((it) => it.id === pickingFramesItemId && moodBoardItemVideoSrc(it)) || null
    : null;
  const analyzeItem = analyzeItemId
    ? items.find((it) => it.id === analyzeItemId) || null
    : null;
  const analyzeSource = useMemo(() => moodBoardItemAnalysisSource(analyzeItem), [analyzeItem]);

  // Still images only (videos play inline); prev/next walks this subset.
  // Lives above early returns so hooks run unconditionally.
  const previewables = useMemo(() => {
    return items
      .filter((it) => it.type === 'image' && moodBoardItemSrc(it))
      .map((it) => {
        const url = moodBoardItemSrc(it);
        return {
          kind: 'image',
          key: `moodboard:${it.id}`,
          id: it.id,
          filename: decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || ''),
          previewUrl: url,
          downloadUrl: url,
          prompt: moodBoardItemPrompt(it) || it.caption || '',
        };
      });
  }, [items]);
  const resolvePreview = useCallback(async () => null, []);
  const [preview, setPreview] = usePreviewRoute(previewables, { resolveItem: resolvePreview });
  const previewIndex = preview ? previewables.findIndex((it) => it.id === preview.id || it.key === preview.key || it.filename === preview.filename) : -1;


  const openPreview = (itemId) => {
    const target = previewables.find((item) => item.id === itemId);
    if (target) setPreview(target);
  };
  const addItem = (item) => {
    setBoard((prev) => prev ? {
      ...prev,
      items: [...(prev.items || []).filter((existing) => existing.id !== item.id), item],
    } : prev);
  };

  if (loading) {
    return (
      <div className="min-w-0">
        <PageSkeleton
          label="Loading mood board"
          titleWidthClass="w-56"
          layout="grid"
          cards={8}
          gridColsClass="grid-cols-2 md:grid-cols-3 lg:grid-cols-4"
        />
      </div>
    );
  }
  if (!board && loadError) {
    return (
      <div className="max-w-4xl mx-auto">
        <LoadFailedState title="Couldn’t load this mood board" hint={loadError.message} onRetry={load} />
        <div className="text-center">
          <Link to="/mood-boards" className="text-port-accent hover:underline">Back to boards</Link>
        </div>
      </div>
    );
  }
  if (!board) {
    return (
      <div className="max-w-4xl mx-auto text-center py-12">
        <p className="text-gray-400 mb-4">This mood board doesn’t exist.</p>
        <Link to="/mood-boards" className="text-port-accent hover:underline">Back to boards</Link>
      </div>
    );
  }

  const analyzedCount = items.filter(isMoodBoardItemAnalyzed).length;
  const analyzedNote = !analyzedCount ? '' : someUnanalyzed(items) ? ` · ${formatCount(analyzedCount)} analyzed` : ' · all analyzed';
  const posterSrc = moodBoardPosterSrc(board);

  const renderToolPanel = (toolId) => {
    switch (toolId) {
      case 'add': return <MoodBoardAddPanel id={id} items={items} onItemAdded={addItem} />;
      case 'import': return <MoodBoardImportPanel board={board} onBoardChange={setBoard} />;
      case 'style': return <MoodBoardStylePanel board={board} onBoardChange={setBoard} onStyleDirtyChange={setStyleDirty} />;
      case 'generate': return <MoodBoardGeneratePanel key={id} board={board} disabled={Boolean(metaDirty || savingMeta)} embedded />;
      case 'collage': return <MoodBoardCollagePanel board={board} onBoardChange={setBoard} />;
      default: return null;
    }
  };

  return (
    <div ref={rootRef} className="min-w-0 space-y-3">
      {/* One compact header: the pins start right below it. On wide boards it stays in reach while they scroll. */}
      <header className={`flex flex-wrap items-center gap-x-3 gap-y-2 ${wide ? 'sticky -top-4 z-20 -mx-4 -mt-4 border-b border-port-border bg-port-card/95 px-4 py-1.5 md:-top-6 md:-mx-6 md:-mt-6 md:px-6' : ''}`}>
        <button
          type="button"
          onClick={() => navigate('/mood-boards')}
          aria-label="Back to boards"
          className="-ml-2 flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-text-muted transition-colors hover:text-port-text"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => selectTool('style')}
          aria-label="Board style and poster"
          className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded border border-port-border bg-port-bg text-port-text-muted"
        >
          {posterSrc
            ? <MediaImage thumbnail src={posterSrc} alt="" className="h-full w-full object-cover" />
            : <ImageIcon className="h-5 w-5" aria-hidden="true" />}
        </button>
        <div className="min-w-0 flex-[1_1_14rem]">
          <h1 className="sr-only">{board.name || 'Mood board'}</h1>
          {editingName || nameDirty ? (
            <input
              ref={nameFieldRef}
              type="text"
              aria-label="Name"
              value={name}
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setEditingName(false)}
              className="-my-px -ml-1.5 block w-full rounded border border-port-border px-1.5 text-lg font-semibold text-port-text outline-none focus:border-port-accent focus-visible:-outline-offset-2!"
            />
          ) : (
            <button
              type="button"
              title="Rename board"
              aria-label={`Rename ${board.name || 'Mood board'}`}
              onClick={() => setEditingName(true)}
              className="block max-w-full truncate rounded text-left text-lg font-semibold text-port-text hover:text-port-accent"
            >
              {board.name || 'Mood board'}
            </button>
          )}
          <div className="flex flex-wrap items-center gap-x-3 text-xs text-port-text-muted">
            <p>
              {formatCount(items.length)} item{items.length === 1 ? '' : 's'}
              {analyzedNote}
            </p>
            {board.taste?.demoHtml ? (
              <button type="button" aria-expanded={demoOpen} aria-controls="board-design-demo" onClick={() => setDemoOpen(!demoOpen)} className="text-port-accent hover:underline pointer-coarse:-my-3.5 pointer-coarse:min-h-11">
                {demoOpen ? 'Hide design demo' : 'Design demo'}
              </button>
            ) : null}
            <MoodBoardUsedBy boardId={id} />
          </div>
        </div>
        {wide ? <BoardToolRow wide navRef={toolRowRef} openTool={railOpen ? activeTool : null} onSelect={(tool) => selectTool(railOpen && tool === activeTool ? null : tool)} /> : null}
        {/* The Board prompt has its own Save beside it; with the tools closed, this one covers it. */}
        {nameDirty || (descriptionDirty && !toolsVisible) || (savingMeta && !descriptionDirty) ? (
          <button
            type="button"
            onClick={handleSaveMeta}
            disabled={savingMeta || isTextOverLimit(description, DESCRIPTION_LIMIT)}
            className="port-btn port-btn-primary flex min-h-[40px] gap-1.5"
          >
            <Save className="h-4 w-4" aria-hidden="true" /> Save
          </button>
        ) : null}
      </header>

      <UnsavedChangesConfirm
        guard={guard}
        question="Discard your unsaved board changes?"
        onDiscard={guard.proceed}
      />

      {!wide ? <BoardToolRow openTool={sheetOpen ? activeTool : null} onSelect={selectTool} /> : null}

      <MoodBoardDesignDemo board={board} open={demoOpen} onOpen={openDemo} onBoardChange={setBoard} />

      <div className={`grid items-start gap-5 ${railOpen ? 'grid-cols-[minmax(0,1fr)_24rem]' : 'grid-cols-1'}`}>
        <section aria-label="Mood board items" tabIndex={-1} className="min-w-0">
          {items.length === 0 ? (
            <div className="flex min-h-64 flex-col items-center justify-center gap-4 rounded-md border border-dashed border-port-border p-6 text-center text-sm text-port-text-muted">
              <p>No items yet. Pin an image, a video or a note to get started.</p>
              {toolsVisible ? null : (
                <button type="button" onClick={() => selectTool('add')} className="port-btn port-btn-primary min-h-[44px] flex gap-1.5">
                  <Plus className="h-4 w-4" aria-hidden="true" /> Add to board
                </button>
              )}
            </div>
          ) : (
            <MoodBoardPinWall
              items={items}
              playingItemId={playingItemId}
              extractingItemId={extractingItemId}
              renderingItemId={renderingItemId}
              leaveGuard={guard}
              onDraftChange={countPinDrafts}
              onPlay={setPlayingItemId}
              onPreview={openPreview}
              onUpdateText={handleUpdateItemText}
              onRemove={handleRemoveItem}
              onExtractFrames={handleExtractFrames}
              onPickFrames={setPickingFramesItemId}
              onRender={handleRenderItem}
              onAnalyze={setAnalyzeItemId}
            />
          )}
        </section>

        <BoardToolSurface title={BOARD_TOOLS.find((tool) => tool.id === activeTool).label} railOpen={railOpen} sheetOpen={sheetOpen} onCloseRail={closeRail} onCloseSheet={closeSheet}>
          <div className="space-y-3">
            {/* The board-wide prompt is long prose, so it gets a real multi-line
                field beside the tools rather than a line in the header. */}
            <details className="bg-port-card border border-port-border rounded-md p-3 space-y-2">
              <summary className="cursor-pointer rounded border border-port-border px-3 py-2 text-sm text-gray-300 hover:bg-port-bg focus-visible:outline focus-visible:outline-port-accent">
                Board prompt
                {descriptionDirty ? <span className="ml-2 text-xs text-port-warning">Unsaved</span> : null}
              </summary>
              <label htmlFor="board-description" className="block text-xs text-gray-400">Board prompt</label>
              <LimitedTextarea
                id="board-description"
                value={description}
                limit={DESCRIPTION_LIMIT}
                rows={5}
                placeholder="Describe the board’s story, mood and look…"
                onChange={(e) => setDescription(e.target.value)}
                className="block w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white focus:border-port-accent outline-none resize-y"
              />
              <p className="text-xs text-gray-400">Your creative direction. Composing a style updates the separate Style prompt.</p>
              {board.style?.prompt && board.style.prompt !== description ? (
                replacePrompt ? (
                  <InlineConfirmRow
                    question="Replace your current Board prompt with the composed style?"
                    confirmText="Replace prompt"
                    onConfirm={() => { setDescription(board.style.prompt); setReplacePrompt(false); }}
                    onCancel={() => setReplacePrompt(false)}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={board.style.prompt.length > 5000}
                    onClick={() => description.trim() ? setReplacePrompt(true) : setDescription(board.style.prompt)}
                    className="min-h-[40px] px-3 py-1.5 text-xs rounded border border-port-border text-port-accent hover:bg-port-bg disabled:opacity-50"
                  >Use style as Board prompt</button>
                )
              ) : null}
              {board.style?.prompt?.length > 5000 ? (
                <p className="text-xs text-gray-400">Shorten the Style prompt to 5,000 characters or fewer before using it as the Board prompt.</p>
              ) : null}
              {descriptionDirty || (savingMeta && !nameDirty) ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleSaveMeta}
                    disabled={savingMeta || isTextOverLimit(description, DESCRIPTION_LIMIT)}
                    className="port-btn port-btn-primary min-h-[40px] flex gap-1.5"
                  >
                    <Save className="w-4 h-4" aria-hidden="true" /> Save prompt
                  </button>
                </div>
              ) : null}
            </details>
            {/* The sheet covers the phone tool row, so it carries its own. */}
            {wide ? null : (
              <TabPills
                variant="pills"
                size="xs"
                stretch
                mobileCompact
                showActiveMobileLabel={false}
                tabs={BOARD_TOOLS}
                activeTab={activeTool}
                onChange={selectTool}
                ariaLabel="Board tool"
                controlsIdPrefix="board-tool"
              />
            )}
            {BOARD_TOOLS.map(({ id: toolId, label }) => {
              const isCurrent = activeTool === toolId;
              const mounted = (toolsVisible && isCurrent) || visitedTools.has(toolId);
              return (
                <div key={toolId} id={`board-tool-${toolId}`} {...(wide ? {} : { role: 'tabpanel', 'aria-labelledby': tabButtonId('board-tool', toolId) })} hidden={!isCurrent}>
                  {mounted ? (
                    <TabbedSectionOutlet label={label} resetKey={toolId}>
                      {renderToolPanel(toolId)}
                    </TabbedSectionOutlet>
                  ) : null}
                </div>
              );
            })}
          </div>
        </BoardToolSurface>
      </div>

      {previewIndex >= 0 ? (
        <MediaLightbox
          item={previewables[previewIndex]}
          onClose={() => setPreview(null)}
          hasPrevious={previewIndex > 0}
          hasNext={previewIndex < previewables.length - 1}
          onPrevious={() => setPreview(previewables[previewIndex - 1])}
          onNext={() => setPreview(previewables[previewIndex + 1])}
        />
      ) : null}

      {/* Per-item prompt-from-media analysis (#4188 Phase 3). A successful run
          auto-persists onto the item; the stored analysis renders above the
          analyzer with copy/remove. */}
      {analyzeItem ? (
        <PromptFromMediaModal
          item={analyzeSource}
          open
          onClose={() => setAnalyzeItemId(null)}
          kindDefault={analyzeItem.type === 'video' ? 'video' : 'image'}
          preferLocal
          onResult={(result) => persistAnalysis(analyzeItem, result)}
        >
          {analyzeItem.analysis ? (
            <SavedAnalysisCard
              key={analyzeItem.id}
              analysis={analyzeItem.analysis}
              onClear={() => handleClearAnalysis(analyzeItem.id)}
            />
          ) : null}
        </PromptFromMediaModal>
      ) : null}
      {pickingFramesItem ? (
        <VideoFramePicker
          src={moodBoardItemVideoSrc(pickingFramesItem)}
          poster={moodBoardItemSrc(pickingFramesItem)}
          busy={extractingItemId === pickingFramesItem.id}
          onAdd={async (times) => {
            if (await handleAddPickedFrames(pickingFramesItem.id, times)) setPickingFramesItemId(null);
          }}
          onExtract={async (count) => {
            if (await handleExtractFrames(pickingFramesItem.id, count)) setPickingFramesItemId(null);
          }}
          onClose={() => setPickingFramesItemId(null)}
        />
      ) : null}
    </div>
  );
}
