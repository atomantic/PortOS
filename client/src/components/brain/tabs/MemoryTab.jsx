import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { sameJsonShape } from '../../../lib/sameJsonShape.js';
import { useNavigate, useParams, useLocation, useSearchParams } from '../../../lib/router/index.js';
import { getMemoryBackendStatus } from '../../../services/apiMemory.js';
import { Plus, X, Search, AlertTriangle, NotebookPen } from '../../icons';
import toast from '../../ui/Toast';
import Banner from '../../ui/Banner';
import { MEMORY_TABS, DESTINATIONS } from '../constants';
import BrailleSpinner from '../../BrailleSpinner';
import ToggleChip from '../../ui/ToggleChip';
import CollapsibleListItem from '../../ui/CollapsibleListItem';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import { usePagedCollection } from '../../../hooks/usePagedCollection';
import useMounted from '../../../hooks/useMounted';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { listThreads } from '../../../services/apiBrainThreads.js';
import { getIdeaMatches } from '../../../services/apiBrainIdeas.js';
import useCoalescedRead from '../../../hooks/useCoalescedRead';
import useLatestRequest from '../../../hooks/useLatestRequest';
import MemoryRecordForm from './memory/MemoryRecordForm';
import MemoryRecordCard, { MemoryRecordEditPanel } from './memory/MemoryRecordCard';
import MemoryDetailSidebar from './memory/MemoryDetailSidebar';
import { adapterFor, canCreate } from './memory/memoryRecordApi.js';
import { readerSearch } from './memory/readerSearch.js';

export { transcriptTeaser } from './memory/memoryRecordApi.js';

const MemoryEditModal = lazyWithReload(() => import('../../cos/tabs/MemoryEditModal.jsx'));

const THREAD_EVENTS = ['brain:threads:changed'];
const IDEA_MATCH_EVENTS = ['brain:threads:changed', 'brain:changed'];
// Proposed "this idea became that project" matches, one read for every card. A new or answered idea changes them.
const fetchIdeaMatches = () => getIdeaMatches({ silent: true }).then(({ matches }) => new Map(matches.map((match) => [match.ideaId, match])));
const changesIdeaMatches = (payload, event) => event !== 'brain:changed' || payload?.type === 'ideas';
// One read of every idea-referencing thread, indexed by idea id, replaces a per-card request.
const fetchIdeaThreads = () => listThreads({ refKind: 'brain.idea', resolve: 'links' }, { silent: true }).then((res) => {
  const byIdea = new Map();
  for (const thread of Array.isArray(res?.threads) ? res.threads : []) {
    for (const ref of thread.refs || []) {
      if (ref.kind !== 'brain.idea') continue;
      const list = byIdea.get(ref.id) || [];
      if (!list.includes(thread)) list.push(thread);
      byIdea.set(ref.id, list);
    }
  }
  return byIdea;
});

export default function MemoryTab(props) {
  const { recordType, recordId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  // CoS search IDs belong to a different store from Brain memory entries.
  if (!props.fixedType && recordType === 'memories' && recordId && params.get('source') === 'cos') {
    const close = () => navigate('/brain/memory');
    return (
      <Suspense fallback={<BrailleSpinner text="Loading memory" />}>
        <MemoryEditModal key={recordId} memory={{ id: recordId }} onSave={close} onClose={close} />
      </Suspense>
    );
  }
  return <BrainMemoryTab {...props} />;
}

// Ideas is a first-class Brain route, but it deliberately shares this native
// record surface so CRUD, status completion, catalog handoff, embeddings, and
// federation continue to use the same idea model and API.
function BrainMemoryTab({ onRefresh, fixedType = null }) {
  const navigate = useNavigate();
  const { recordType, recordId } = useParams();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const basePath = fixedType ? '/brain/ideas' : '/brain/memory';
  // A search match's place belongs to the entry it opened, not to the list or the next entry.
  const listSearch = readerSearch(location.search);
  const closeReader = () => navigate(basePath + listSearch);
  const [activeType, setActiveType] = useState(fixedType || recordType || 'memories');
  const [removingIds, setRemovingIds] = useState(new Set());
  const [deletedIds, setDeletedIds] = useState(() => new Set());
  const pendingDeletes = useRef(new Set());
  const deletedIdsRef = useRef(new Set());
  const currentType = useRef(activeType);
  currentType.current = activeType;
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({});
  const [editStatus, setEditStatus] = useState('ready');
  const [savingEdit, setSavingEdit] = useState(false);
  const pendingSave = useRef(false);
  const [savingAdd, setSavingAdd] = useState(false);
  const pendingAdd = useRef(false);
  const editSession = useRef(null);
  const selectedRecordId = useRef(recordId);
  selectedRecordId.current = recordId;
  const mounted = useMounted();
  const cancelEdit = useCallback(() => {
    editSession.current = null;
    setEditingId(null);
    setEditForm({});
    setEditStatus('ready');
  }, []);
  useEffect(() => {
    cancelEdit();
    return () => { editSession.current = null; };
  }, [activeType, cancelEdit]);
  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState({});
  const pendingDoneIds = useRef(new Set());
  // Add-form fields are type-specific; never carry them across type tabs.
  useEffect(() => {
    setShowAdd(false);
    setAddForm({});
  }, [activeType]);
  const [statusFilter, setStatusFilter] = useState('');
  const currentStatusFilter = useRef(statusFilter);
  currentStatusFilter.current = statusFilter;
  // Imported conversations that hold a long text of the user's own. In the URL, so a reload or Back keeps it.
  const yourWriting = activeType === 'memories' && params.get('writing') === '1';
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [fullTextUnavailable, setFullTextUnavailable] = useState(false);
  const [backendStatus, setBackendStatus] = useState(null);
  const [detailResult, setDetailResult] = useState(null);
  const selectedType = fixedType || recordType || activeType;
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();

  useEffect(() => {
    if (recordType && MEMORY_TABS.some(tab => tab.id === recordType)) setActiveType(recordType);
  }, [recordType]);

  useEffect(() => {
    if (fixedType) setActiveType(fixedType);
  }, [fixedType]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim());
    }, 250);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const fetchPage = useCallback(async ({ cursor, signal }) => {
    // Request failures propagate to usePagedCollection, which keeps loaded rows
    // and the continuation and surfaces a retry control; swallowing them here
    // would turn an outage into an authoritative empty collection. The footer
    // owns the error UI, so the request helper's toast is suppressed.
    const options = {
      cursor,
      search: debouncedSearch || undefined,
      status: statusFilter || undefined,
      ...(yourWriting ? { yourWriting } : {}),
      limit: 25,
      silent: true,
      signal
    };
    const res = await adapterFor(activeType).list(options);

    setFullTextUnavailable(res.fullTextUnavailable === true);
    const items = Array.isArray(res) ? res : (res.items || []);
    const unarchived = items.filter(r => !r.archived && !deletedIdsRef.current.has(r.id));
    return {
      items: unarchived,
      total: res.total ?? unarchived.length,
      nextCursor: res.nextCursor ?? null
    };
  }, [activeType, debouncedSearch, statusFilter, yourWriting]);

  const paged = usePagedCollection(fetchPage);
  const records = useMemo(() => {
    return paged.items.filter(r => !deletedIds.has(r.id) && !deletedIdsRef.current.has(r.id));
  }, [paged.items, deletedIds]);

  // Resolve the URL independently of the current collection page. Track the
  // requested identity even for a missing record so pending and missing differ.
  const [detailRetry, setDetailRetry] = useState(0);
  const listedRecord = activeType === selectedType
    ? records.find(r => r.id === recordId && !r.contentTruncated)
    : null;
  const hasListedRecord = Boolean(listedRecord);
  const listedRecordRef = useRef(listedRecord);
  listedRecordRef.current = listedRecord;
  const beginDetailRead = useLatestRequest();
  // A ref, so that a new `navigate` or list filter does not read the entry again.
  const followRef = useRef(null);
  followRef.current = (id) => navigate(`${basePath}/${selectedType}/${encodeURIComponent(id)}${listSearch}`, { replace: true });
  const readDetail = useCallback(async (background = false) => {
    if (!recordId || (background && editSession.current)) return;
    const isCurrent = beginDetailRead();
    let full = null;
    let error = null;
    try {
      const options = { silent: true };
      full = await adapterFor(selectedType).get(recordId, options);
    } catch (err) {
      if (err?.status !== 404) error = err;
    }
    if (!isCurrent() || (background ? editSession.current : listedRecordRef.current)) return;
    // This entry was merged into another copy of the same conversation: follow it.
    if (full?.conversationMerge?.ids?.includes(recordId)) {
      followRef.current(full.id);
      return;
    }
    const record = full?.id === recordId && !full.archived && !deletedIdsRef.current.has(full.id)
      ? full : null;
    setDetailResult(previous => background && error && previous?.id === recordId && previous.type === selectedType && previous.record
      ? { ...previous, error }
      : { id: recordId, type: selectedType, record, error });
  }, [recordId, selectedType, beginDetailRead]);
  useEffect(() => {
    setDetailResult(null);
    return () => { beginDetailRead(); };
  }, [recordId, selectedType, beginDetailRead]);
  useEffect(() => {
    if (recordId && !hasListedRecord && !editSession.current) readDetail();
  }, [recordId, hasListedRecord, detailRetry, readDetail]);

  // The paged hook coalesces list invalidations and keeps loaded rows. Coalesce
  // detail reads independently, always using the current URL for a queued read.
  const currentDetailRead = useRef(readDetail);
  currentDetailRead.current = readDetail;
  const refreshDetail = useCoalescedRead(useCallback(() => {
    if (mounted.current) return currentDetailRead.current(true);
  }, [mounted]));
  const refreshFromChange = payload => {
    if (payload?.type && payload.type !== activeType) return;
    paged.refreshFirst();
    if (recordId && !editingId && (!payload?.id || payload.id === recordId)) refreshDetail();
  };
  useSocketEvent('brain:changed', refreshFromChange, { reconcile: () => refreshFromChange() });

  const detailResolved = detailResult?.id === recordId && detailResult?.type === selectedType;
  const viewerRecord = recordId ? ((detailResolved ? detailResult.record : null) || listedRecord) : null;
  const viewerLoading = !!recordId && !listedRecord && !detailResolved;

  const fetchBackendStatus = useCallback(() => {
    getMemoryBackendStatus().then(setBackendStatus).catch(() => null);
  }, []);

  useEffect(() => {
    fetchBackendStatus();
  }, [fetchBackendStatus]);

  const loading = !paged.loaded && paged.loading;

  // Search is query-wide on the server. List every returned row because memory
  // teasers can omit the matching text from their truncated content.
  const filteredRecords = records;


  // Run an adapter call, toasting a failure and returning null so callers can
  // distinguish "failed" from a resolved record.
  const attempt = promise => promise.catch(err => {
    toast.error(err.message);
    return null;
  });

  const handleSave = async () => {
    const session = editSession.current;
    if (!session || pendingSave.current || editStatus !== 'ready' || session.type !== activeType) return;
    pendingSave.current = true;
    setSavingEdit(true);
    setEditStatus('saving');
    const adapter = adapterFor(session.type);
    // Only what the user changed: the other fields show the record as it was opened, which can be old by now.
    const opened = adapter.preparePayload(session.opened, 'update');
    const edits = Object.fromEntries(Object.entries(adapter.preparePayload(editForm, 'update'))
      .filter(([key, value]) => !sameJsonShape(value, opened[key])));
    const result = await attempt(adapter.update(session.id, edits, { silent: true }));

    pendingSave.current = false;
    if (mounted.current) setSavingEdit(false);
    if (editSession.current === session) setEditStatus('ready');
    if (result && mounted.current && currentType.current === session.type) {
      toast.success('Saved');
      if (session.id === selectedRecordId.current) setDetailResult({ id: session.id, type: session.type, record: result });
      if (editSession.current === session) cancelEdit();
      // An idea with no stored status is active, as the server filter reads it.
      const savedStatus = result.status || (session.type === 'ideas' ? 'active' : result.status);
      if (currentStatusFilter.current && savedStatus !== currentStatusFilter.current) paged.removeItem(session.id);
      else paged.setItems(items => items.map(item => item.id === session.id ? result : item));
      onRefresh?.();
    }
  };

  const handleAdd = async () => {
    if (pendingAdd.current || !canCreate(activeType, addForm)) return;
    pendingAdd.current = true;
    setSavingAdd(true);
    const targetType = activeType;
    const adapter = adapterFor(targetType);
    const result = await attempt(adapter.create(adapter.preparePayload(addForm, 'create'), { silent: true }));

    pendingAdd.current = false;
    if (mounted.current) setSavingAdd(false);
    if (result) {
      toast.success('Created');
      if (mounted.current && currentType.current === targetType) {
        setShowAdd(false);
        setAddForm({});
        paged.refreshFirst();
      }
      onRefresh?.();
    }
  };

  const handleDelete = async (id) => {
    const key = `${activeType}:${id}`;
    if (pendingDeletes.current.has(key)) return;
    pendingDeletes.current.add(key);
    const result = await attempt(adapterFor(activeType).remove(id, { silent: true }).then(() => true));

    pendingDeletes.current.delete(key);
    if (result && currentType.current === activeType) {
      toast.success('Deleted');
      if (recordId === id) closeReader();
      setRemovingIds(previous => new Set(previous).add(key));
      onRefresh?.();
    }
  };

  const handleMarkDone = async (record) => {
    const targetType = activeType;
    const adapter = adapterFor(targetType);
    if (!adapter.markDone) return;
    const key = `${targetType}:${record.id}`;
    if (pendingDoneIds.current.has(key)) return;
    pendingDoneIds.current.add(key);
    const result = await attempt(adapter.markDone(record.id, { silent: true }));
    pendingDoneIds.current.delete(key);
    if (result) {
      toast.success('Marked as done');
      if (mounted.current && currentType.current === targetType) paged.refreshFirst();
      onRefresh?.();
    }
  };

  // Send a brain record into the creative catalog. We hand the ids to the
  // catalog ingest page (via router state) so the LLM extraction + live stage
  // checklist run there — the brain note becomes typed catalog ingredients the
  // user reviews and commits. Every MEMORY_TABS type is a supported bridge type.
  const handleSendToCatalog = (record) => {
    // Hand off just the ids — the catalog resolves the record and derives its
    // title/text server-side via the brain-bridge ingest.
    navigate('/catalog/ingest', {
      state: { brainIngest: { brainType: activeType, brainId: record.id } },
    });
  };

  const startEdit = async (record) => {
    // The token distinguishes separate visits to the same record as well as
    // different records. A canceled load/save cannot acquire the next editor.
    const session = { id: record.id, type: activeType };
    beginDetailRead();
    editSession.current = session;
    setEditingId(record.id);
    const open = (full) => {
      session.opened = { ...full, tagInput: (full.tags || []).join(', ') };
      setEditForm(session.opened);
      setEditStatus('ready');
    };
    if (activeType === 'memories' && record.contentTruncated) {
      setEditForm({});
      setEditStatus('loading');
      const full = await adapterFor('memories').get(record.id, { silent: true }).catch(() => null);
      if (editSession.current !== session) return;
      if (full?.id === record.id && !full.contentTruncated) open(full);
      else setEditStatus('error');
    } else open(record);
  };

  const editState = {
    status: editStatus,
    form: editForm,
    setForm: setEditForm,
    saving: savingEdit,
    onSave: handleSave,
    onCancel: cancelEdit,
    onRetry: startEdit,
  };

  const { data: ideaThreads } = useSocketResource(fetchIdeaThreads, { events: THREAD_EVENTS, enabled: activeType === 'ideas' });

  const { data: ideaMatches } = useSocketResource(fetchIdeaMatches, { events: IDEA_MATCH_EVENTS, matchesEvent: changesIdeaMatches, enabled: activeType === 'ideas' });

  const renderRecord = (record) => (
    editingId === record.id && recordId !== record.id
      ? <MemoryRecordEditPanel key={record.id} type={activeType} record={record} edit={editState} />
      : (
        <MemoryRecordCard
          key={record.id}
          type={activeType}
          record={record}
          isSelected={recordId === record.id}
          basePath={basePath}
          search={listSearch}
          confirmingDelete={isConfirming(record.id)}
          onMarkDone={handleMarkDone}
          onSendToCatalog={handleSendToCatalog}
          onEdit={startEdit}
          onRequestDelete={requestDelete}
          onCancelDelete={cancelDelete}
          onDelete={handleDelete}
          developedThreads={ideaThreads?.get(record.id)}
          ideaMatch={ideaMatches?.get(record.id)}
        />
      )
  );

  return (
    <div className={fixedType ? 'space-y-4' : 'h-full min-h-0 flex flex-col gap-4 overflow-hidden p-3 sm:p-4'}>
      {/* Backend status banner */}
      {backendStatus?.backend === 'file' && (
        <Banner
          tone="warning"
          size="lg"
          icon={AlertTriangle}
          title="PostgreSQL unavailable — using file storage"
          actions={(
            <button
              onClick={fetchBackendStatus}
              className="px-3 py-1.5 text-sm bg-port-warning/20 text-port-warning hover:bg-port-warning/30 rounded-lg transition-colors"
            >
              Retry
            </button>
          )}
        >
          {backendStatus.db?.error && (
            <p className="text-sm text-gray-400 mt-1">{backendStatus.db.error}</p>
          )}
          <p className="text-sm text-gray-500 mt-1">Some PostgreSQL-only features like cross-instance sync and DB snapshots are unavailable.</p>
        </Banner>
      )}

      {/* Type tabs */}
      <div className="flex items-center gap-2 flex-wrap shrink-0">
        {!fixedType && MEMORY_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeType === tab.id;
          const destInfo = DESTINATIONS[tab.id];
          return (
            <button
              key={tab.id}
              onClick={() => { navigate(`${basePath}/${tab.id}${listSearch}`); setActiveType(tab.id); setStatusFilter(''); setSearchQuery(''); }}
              className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
                isActive
                  ? `${destInfo.color}`
                  : 'bg-port-card text-gray-400 hover:text-white'
              }`}
            >
              <Icon size={16} />
              {tab.label}
            </button>
          );
        })}

        {/* Add button */}
        <button
          onClick={() => { setShowAdd(true); setAddForm({}); }}
          className="port-btn port-btn-tint flex items-center gap-1 px-3 py-2 rounded-lg text-sm"
        >
          <Plus size={16} />
          Add
        </button>

        {activeType === 'memories' && (
          <ToggleChip
            id="memory-your-writing"
            label="Your writing"
            hint="Only imported conversations with a long text you wrote"
            Icon={NotebookPen}
            checked={yourWriting}
            onToggle={() => setParams((prev) => {
              const next = new URLSearchParams(prev);
              if (yourWriting) next.delete('writing'); else next.set('writing', '1');
              return next;
            }, { replace: true })}
          />
        )}

        {/* Status filter for projects/ideas/admin */}
        {(activeType === 'projects' || activeType === 'ideas' || activeType === 'admin') && (
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="px-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-white"
          >
            <option value="">All statuses</option>
            {activeType === 'projects' ? (
              <>
                <option value="active">Active</option>
                <option value="waiting">Waiting</option>
                <option value="blocked">Blocked</option>
                <option value="someday">Someday</option>
                <option value="done">Done</option>
              </>
            ) : activeType === 'ideas' ? (
              <>
                <option value="active">Active</option>
                <option value="done">Done</option>
              </>
            ) : (
              <>
                <option value="open">Open</option>
                <option value="waiting">Waiting</option>
                <option value="done">Done</option>
              </>
            )}
          </select>
        )}
      </div>

      {/* Main content area: split into list + sidebar preview when an entry is active */}
      <div className={`flex flex-col lg:flex-row gap-4 ${fixedType ? 'items-start' : 'flex-1 min-h-0 overflow-hidden'}`}>
        {/* Left column: search, add form, records list */}
        <div role="region" aria-label="Memory entries" tabIndex={0} className={`flex-1 min-w-0 w-full space-y-4 ${fixedType ? '' : 'min-h-0 overflow-y-auto overscroll-contain'} ${recordId ? 'hidden lg:block' : 'block'}`}>
          {/* Search filter */}
          <div className="relative">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              type="text"
              placeholder={`Search ${DESTINATIONS[activeType]?.label?.toLowerCase() || 'records'}...`}
              aria-label={`Search ${DESTINATIONS[activeType]?.label?.toLowerCase() || 'records'}`}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-3 py-2 bg-port-card border border-port-border rounded-lg text-sm text-white placeholder-gray-500"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {fullTextUnavailable && debouncedSearch && (
            <Banner tone="warning" size="sm">
              The full text of imported conversations could not be searched. These matches use only the beginning of each.
            </Banner>
          )}

          {/* Add form */}
          {showAdd && (
            <div className="p-4 bg-port-card border border-port-accent/50 rounded-lg">
              <h2 className="font-medium text-white mb-3">Add {DESTINATIONS[activeType].label}</h2>
              <MemoryRecordForm type={activeType} form={addForm} setForm={setAddForm} />
              <div className="flex items-center gap-2 mt-3">
                <button
                  onClick={handleAdd}
                  disabled={savingAdd || !canCreate(activeType, addForm)}
                  className="port-btn port-btn-tint flex items-center gap-1 px-3 py-1.5 rounded disabled:opacity-50"
                >
                  <Plus size={14} />
                  Create
                </button>
                <button
                  onClick={() => { setShowAdd(false); setAddForm({}); }}
                  className="px-3 py-1.5 text-gray-400 hover:text-white"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Records list */}
          {loading ? (
            <div className="flex items-center justify-center h-32">
              <BrailleSpinner text="Loading" />
            </div>
          ) : filteredRecords.length === 0 && !paged.error ? (
            <p className="text-gray-500 text-center py-8">
              {searchQuery
                ? `No matches for "${searchQuery}"`
                : yourWriting ? 'No imported conversation with a long text of yours on this machine. The full conversations stay on the machine that imported them.'
                : `No ${DESTINATIONS[activeType]?.label?.toLowerCase() || 'records'} yet. Add one or capture thoughts in the Inbox.`}
            </p>
          ) : (
            <div>
              {filteredRecords.length === 0 && (
                <p className="text-gray-500 text-center pt-8 pb-2">
                  {`${DESTINATIONS[activeType]?.label || 'Records'} could not be loaded.`}
                </p>
              )}
              {filteredRecords.map(record => (
                <CollapsibleListItem key={`${activeType}:${record.id}`}
                  removing={removingIds.has(`${activeType}:${record.id}`)}
                  onExited={() => {
                    deletedIdsRef.current.add(record.id);
                    setDeletedIds(previous => new Set(previous).add(record.id));
                    setRemovingIds(previous => {
                      const next = new Set(previous);
                      next.delete(`${activeType}:${record.id}`);
                      return next;
                    });
                  }}>
                  {renderRecord(record)}
                </CollapsibleListItem>
              ))}
              <InfiniteScrollFooter
                hasMore={paged.hasMore}
                loading={paged.loading}
                error={paged.error}
                onLoadMore={paged.loadMore}
              />
            </div>
          )}
        </div>

        {/* Right column: Sidebar preview for full content */}
        {recordId && (
          <MemoryDetailSidebar
            fixedType={fixedType}
            viewerLoading={viewerLoading}
            viewerRecord={viewerRecord}
            editPanel={viewerRecord && editingId === recordId
              ? <MemoryRecordEditPanel type={activeType} record={viewerRecord} edit={editState} />
              : null}
            detailError={detailResolved ? detailResult.error : null}
            onClose={closeReader}
            onEdit={startEdit}
            onSendToCatalog={handleSendToCatalog}
            onRetry={() => setDetailRetry(n => n + 1)}
          />
        )}
      </div>
    </div>
  );
}
