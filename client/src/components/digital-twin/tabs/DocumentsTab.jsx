import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import {
  FileText,
  Plus,
  Trash2,
  Pencil,
  Save,
  X,
  ToggleLeft,
  ToggleRight,
  Scale,
  ArrowLeft
} from '../../icons';
import {
  getDigitalTwinDocuments,
  getDigitalTwinDocument,
  updateDigitalTwinDocument,
  createDigitalTwinDocument,
  deleteDigitalTwinDocument,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import Modal from '../../ui/Modal';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import CollapsibleListItem from '../../ui/CollapsibleListItem';
import { FormField } from '../../ui/FormField';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonBlock, SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import { SplitPaneSkeleton } from '../../ui/TabSkeleton';
import useListResource from '../../../hooks/useListResource';
import useMediaQuery from '../../../hooks/useMediaQuery';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';

import { DOCUMENT_CATEGORIES } from '../constants';
import { onRovingListKeyDown } from '../../../lib/a11yKeyboard.js';
import { timeAgo } from '../../../lib/formatters';

// Behavioral tests are written elsewhere.
const CATEGORY_OPTIONS = Object.entries(DOCUMENT_CATEGORIES).filter(([key]) => key !== 'behavioral')
  .map(([key, { label }]) => <option key={key} value={key}>{label}</option>);

const EMPTY_DOC = { filename: '', title: '', category: 'core', content: '' };
const fetchDocuments = () => getDigitalTwinDocuments({ silent: true });

// Older imports stored whatever category a model named; show those under Enrichment.
const categoryOf = (doc) => (Object.hasOwn(DOCUMENT_CATEGORIES, doc.category) ? doc.category : 'enrichment');

export default function DocumentsTab({ onRefresh }) {
  const { items: documents, state: documentsState, error: documentsError, retry: loadDocuments, setItems: setDocuments } = useListResource(fetchDocuments, { retainOnRetry: true });
  const [searchParams, setSearchParams] = useSearchParams();
  const docId = searchParams.get('doc');
  const [selectedDoc, setSelectedDoc] = useState(null);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newDoc, setNewDoc] = useState(EMPTY_DOC);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // The title being typed, or null while it is not edited.
  const [titleDraft, setTitleDraft] = useState(null);
  const titleRef = useSwapFocus(titleDraft !== null);
  const [removingId, setRemovingId] = useState(null);
  // Selection target parked behind the discard confirm: { id } (id null = back to the list).
  const [pendingSelect, setPendingSelect] = useState(null);
  const [mutating, setMutating] = useState(false);
  // The weight being dragged or saved, tagged with its document: { id, weight }.
  const [weightEdit, setWeightEdit] = useState(null);
  const dirty = !!selectedDoc && editContent !== selectedDoc.content;
  const titleDirty = !!selectedDoc && titleDraft !== null && titleDraft.trim() !== selectedDoc.title;
  const unsaved = dirty || titleDirty;
  // The open document's server copy moved (another device, a sync) while edits are unsaved.
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const textRef = useSwapFocus(dirty);
  // Side by side from 1024px (Tailwind `lg`), else one pane at a time.
  const wide = useMediaQuery('(min-width: 1024px)');
  // The document last opened or focused.
  const [lastDocId, setLastDocId] = useState(null);
  const [inList, setInList] = useState(false);
  let view = 'list';
  if (docId) view = selectedDoc?.id === docId ? docId : 'loading';
  // Side by side, the list stays on screen and keeps this ref, so the editor must not take it over.
  const viewRef = useSwapFocus(view);
  const newDocDirty = showCreate && !saving && [newDoc.filename, newDoc.title, newDoc.content].some((text) => text.trim() !== '');
  const leaveGuard = useUnsavedChangesGuard(unsaved || newDocDirty);
  const closeCreate = () => {
    setShowCreate(false);
    setNewDoc(EMPTY_DOC);
  };
  const discardAndLeave = () => {
    if (dirty) setEditContent(selectedDoc.content);
    setTitleDraft(null);
    closeCreate();
    leaveGuard.proceed();
  };
  // In the order of the page: category by category.
  const shown = Object.keys(DOCUMENT_CATEGORIES).flatMap((category) => documents.filter((doc) => categoryOf(doc) === category));
  const latest = useRef({});
  latest.current = { docId, selectedDoc, dirty };

  // A sync or background change re-reads the list. An open editor is never
  // replaced under the user: a clean one follows the server copy, a dirty one
  // keeps its draft and flags that the document moved.
  const handleChanged = () => {
    loadDocuments();
    const openId = latest.current.docId;
    if (!openId) return;
    getDigitalTwinDocument(openId, { silent: true }).then((doc) => {
      const { docId: currentId, selectedDoc: current, dirty: isDirty } = latest.current;
      if (currentId !== openId || !current || doc.content === current.content) return;
      if (isDirty) {
        setChangedElsewhere(true);
      } else {
        setSelectedDoc(doc);
        setEditContent(doc.content);
      }
    }).catch(() => null);
  };
  useSocketEvent('digital-twin:changed', handleChanged, { reconcile: handleChanged });

  const selectDoc = (id) => setSearchParams(id ? { doc: id } : {}, { replace: !id });

  // Unsaved edits are never dropped silently: park the navigation behind an inline confirm.
  const requestSelect = (id) => {
    if (unsaved && id !== docId) setPendingSelect({ id });
    else selectDoc(id);
  };
  const confirmDiscard = () => {
    const target = pendingSelect?.id ?? null;
    setPendingSelect(null);
    selectDoc(target);
  };

  // Saving or reverting the edits settles the parked navigation: nothing is left to discard.
  useEffect(() => { if (!unsaved) setPendingSelect(null); }, [unsaved]);
  useEffect(() => { if (!dirty) setChangedElsewhere(false); }, [dirty]);

  // Behavioral tests never reach a prompt, so the switch and weight have nothing to change.
  const inPrompts = selectedDoc?.category !== 'behavioral';
  const selectedWeight = selectedDoc?.weight ?? 5;
  const editingWeight = !!weightEdit && weightEdit.id === selectedDoc?.id;
  const shownWeight = editingWeight ? weightEdit.weight : selectedWeight;
  // The save that runs for each document: { next } is the weight to end on.
  const weightSaves = useRef({});

  // ?doc=<id> is the source of truth for the selection; the body is fetched once per id.
  useEffect(() => {
    setConfirmingDelete(false);
    setTitleDraft(null);
    setPendingSelect(null);
    setChangedElsewhere(false);
    if (!docId) { setSelectedDoc(null); return undefined; }
    setLastDocId(docId);
    let active = true;
    getDigitalTwinDocument(docId, { silent: true })
      .then((doc) => {
        if (!active) return;
        setSelectedDoc(doc);
        setEditContent(doc.content);
      })
      .catch(() => {
        if (!active) return;
        toast.error('Could not load document');
        setSearchParams({}, { replace: true });
      });
    return () => { active = false; };
  }, [docId, setSearchParams]);

  // Apply a PUT response in place: the sidebar row keeps its metadata, the open body is replaced.
  const applyUpdated = (doc, saved) => {
    const { content: _content, ...meta } = saved || {};
    setDocuments((items) => items.map((item) => (item.id === doc.id ? { ...item, ...meta } : item)));
    setSelectedDoc((current) => (current?.id === doc.id ? { ...current, ...meta } : current));
  };

  const handleSave = async () => {
    if (!selectedDoc || !dirty) return;
    setSaving(true);
    // request() already toasted a failure; release Save either way so the unsaved
    // edit can be retried instead of stranding the editor behind a disabled button.
    const saved = await updateDigitalTwinDocument(selectedDoc.id, { content: editContent }).then((doc) => doc || {}, () => null);
    setSaving(false);
    if (!saved) return;
    toast.success('Document saved');
    setChangedElsewhere(false);
    applyUpdated(selectedDoc, saved);
    setSelectedDoc((current) => (current?.id === selectedDoc.id ? { ...current, content: saved.content ?? editContent } : current));
    // What was typed while the save was on its way stays, as an unsaved edit.
    setEditContent((now) => (now === editContent ? saved.content ?? editContent : now));
    onRefresh();
  };

  // request() owns the failure toast; swallow the rejection and always release the busy flag.
  const runMutation = async (fn) => {
    if (mutating) return;
    setMutating(true);
    await fn().catch(() => null);
    setMutating(false);
  };

  const handleToggleEnabled = (doc, enabled) => runMutation(async () => {
    const saved = await updateDigitalTwinDocument(doc.id, { enabled });
    toast.success(enabled ? 'Document enabled' : 'Document disabled');
    applyUpdated(doc, saved?.id ? saved : { enabled });
    onRefresh();
  });

  const handleRename = (event) => {
    event.preventDefault();
    const title = titleDraft.trim();
    if (!title) return;
    if (title === selectedDoc.title) {
      setTitleDraft(null);
      return;
    }
    runMutation(async () => {
      const saved = await updateDigitalTwinDocument(selectedDoc.id, { title });
      applyUpdated(selectedDoc, saved?.id ? saved : { title });
      setTitleDraft(null);
      toast.success('Title saved');
      onRefresh();
    });
  };

  const handleCategory = (category) => runMutation(async () => {
    const saved = await updateDigitalTwinDocument(selectedDoc.id, { category });
    applyUpdated(selectedDoc, saved?.id ? saved : { category });
    toast.success('Category saved');
    onRefresh();
  });

  const saveWeight = async (doc, weight) => {
    const save = { next: weight };
    weightSaves.current[doc.id] = save;
    // request() owns the failure toast.
    const saved = await updateDigitalTwinDocument(doc.id, { weight }).then((reply) => (reply?.id ? reply : { weight }), () => null);
    delete weightSaves.current[doc.id];
    if (saved) applyUpdated(doc, saved);
    // Set meanwhile: it replaces this one, saved or not.
    if (save.next !== weight) {
      saveWeight(doc, save.next);
      return;
    }
    setWeightEdit((edit) => (edit?.id === doc.id && edit.weight === weight ? null : edit));
    if (!saved) return;
    toast.success(`Weight set to ${weight}`);
    onRefresh();
  };

  // The slider only updates the local draft while dragging; one PUT fires on release/blur/key-up. It stays enabled
  // while that runs, or quick arrow presses would go to the page.
  const commitWeight = () => {
    if (!editingWeight) return;
    const running = weightSaves.current[selectedDoc.id];
    if (running) running.next = weightEdit.weight;
    else if (weightEdit.weight === selectedWeight) setWeightEdit(null);
    else saveWeight(selectedDoc, weightEdit.weight);
  };
  const weightInputProps = {
    type: 'range',
    min: '1',
    max: '10',
    value: shownWeight,
    onChange: (e) => setWeightEdit({ id: selectedDoc.id, weight: parseInt(e.target.value, 10) }),
    onPointerUp: commitWeight,
    onKeyUp: commitWeight,
    onBlur: commitWeight,
  };

  const handleCreate = async () => {
    if (!newDoc.filename || !newDoc.title || !newDoc.content) {
      toast.error('All fields are required');
      return;
    }

    const filename = newDoc.filename.endsWith('.md') ? newDoc.filename : `${newDoc.filename}.md`;

    setSaving(true);
    const created = await createDigitalTwinDocument({
      ...newDoc,
      filename
    }).then(() => true, () => false);
    setSaving(false);
    if (!created) return;
    toast.success('Document created');
    loadDocuments();
    closeCreate();
    onRefresh();
  };

  const handleDelete = (id) => runMutation(async () => {
    try {
      await deleteDigitalTwinDocument(id);
    } catch (err) {
      setConfirmingDelete(false);
      throw err;
    }
    toast.success('Document deleted');
    setConfirmingDelete(false);
    // The keyboard goes on from the document that takes the deleted one's place, else from the one above it.
    const index = shown.findIndex((doc) => doc.id === id);
    setLastDocId((shown[index + 1] ?? shown[index - 1])?.id ?? null);
    setRemovingId(id);
    if (selectedDoc?.id === id) selectDoc(null);
    onRefresh();
  });

  // Side by side, the list is one Tab stop: the document the arrow keys are on, else the open one.
  const listed = (id) => shown.some((doc) => doc.id === id && id !== removingId);
  const tabStop = [inList ? lastDocId : docId, lastDocId].find(listed) ?? shown.find((doc) => doc.id !== removingId)?.id;
  const rovingListProps = {
    role: 'group',
    'aria-label': 'Documents: the up and down arrow keys move between them',
    onKeyDown: onRovingListKeyDown,
    onFocus: () => setInList(true),
    onBlur: (event) => { if (!event.currentTarget.contains(event.relatedTarget)) setInList(false); },
  };

  if (documentsState === 'loading' && documents.length === 0) {
    return <SplitPaneSkeleton label="Loading documents" className="h-full" />;
  }

  return (
    <div className="flex flex-col h-full gap-4">
      <UnsavedChangesConfirm
        guard={leaveGuard}
        question={newDocDirty ? 'Discard the new document you started?' : 'You have unsaved changes to this document. Discard edits?'}
        label="Discard unsaved document edits"
        onDiscard={discardAndLeave}
      />
      <p role="status" className="sr-only">{wide && docId && view === docId ? `Opened ${selectedDoc.title}` : ''}</p>
      <div className="flex flex-col lg:flex-row flex-1 min-h-0 gap-4">
      {/* Document List Sidebar */}
      {(wide || !docId) && (
      <div className="flex w-full lg:w-72 shrink-0 bg-port-card rounded-lg border border-port-border overflow-hidden flex-col">
        <div className="p-3 border-b border-port-border flex items-center justify-between">
          <h2 className="font-medium text-white">Documents</h2>
          <button
            ref={documents.every((doc) => doc.id === removingId) ? viewRef : undefined}
            onClick={() => setShowCreate(true)}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-white transition-colors"
            title="Create document" aria-label="Create document"
          >
            <Plus size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto max-h-[50vh] lg:max-h-none">
          {documentsState === 'error' ? (
            <div className="p-3">
              <ListLoadError what="documents" error={documentsError} onRetry={loadDocuments} />
            </div>
          ) : documents.length === 0 ? (
            <div className="p-4 text-center text-gray-500">
              No documents yet
            </div>
          ) : (
            <div {...(wide ? rovingListProps : {})}>
            {Object.entries(DOCUMENT_CATEGORIES).map(([category, config]) => {
              const categoryDocs = shown.filter(d => categoryOf(d) === category);
              if (categoryDocs.length === 0) return null;

              return (
                <div key={category} className="border-b border-port-border last:border-b-0">
                  <div className={`px-3 py-2 text-xs font-medium ${config.color} border-l-2`}>
                    {config.label}
                  </div>
                  {categoryDocs.map(doc => (
                    <CollapsibleListItem
                      key={doc.id}
                      removing={removingId === doc.id}
                      spacing="0"
                      onExited={() => { setDocuments((items) => items.filter((item) => item.id !== doc.id)); setRemovingId(null); }}
                    >
                    <button
                      ref={doc.id === lastDocId ? viewRef : undefined}
                      onClick={() => requestSelect(doc.id)}
                      onFocus={() => setLastDocId(doc.id)}
                      tabIndex={wide && doc.id !== tabStop ? -1 : 0}
                      aria-current={selectedDoc?.id === doc.id ? 'true' : undefined}
                      className={`w-full px-3 py-3 min-h-[44px] text-left hover:bg-port-border transition-colors ${
                        selectedDoc?.id === doc.id ? 'bg-port-accent/10 border-l-2 border-port-accent' : ''
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <FileText size={14} className={doc.enabled ? 'text-white' : 'text-gray-500'} />
                        <span className={`text-sm truncate ${doc.enabled ? 'text-white' : 'text-gray-500'}`}>
                          {doc.title}
                        </span>
                      </div>
                      <div className="text-xs text-gray-500 mt-1">
                        {timeAgo(doc.lastModified)}
                      </div>
                    </button>
                    </CollapsibleListItem>
                  ))}
                </div>
              );
            })}
            </div>
          )}
        </div>
      </div>
      )}

      {/* Document Editor */}
      {(wide || docId) && (
      <div className="flex flex-1 bg-port-card rounded-lg border border-port-border overflow-hidden flex-col">
        {docId && !selectedDoc ? (
          <div key="loading" ref={wide ? undefined : viewRef} role="group" aria-label="Document" className="flex-1 flex flex-col">
          <SkeletonRegion label="Loading document" className="flex-1 flex flex-col">
            <div className="p-3 border-b border-port-border flex items-center justify-between gap-3">
              <SkeletonBlock tone="border" className="h-5 w-48" />
              <SkeletonBlock tone="border" className="h-7 w-20" />
            </div>
            <div className="p-4 flex-1">
              <SkeletonLines tone="border" widths={['w-full', 'w-5/6', 'w-4/6', 'w-full', 'w-3/4']} gapClass="space-y-3" />
            </div>
          </SkeletonRegion>
          </div>
        ) : docId ? (
          <>
            {/* Editor Header */}
            <div className="p-3 border-b border-port-border">
              {/* Top row with back button and actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2 lg:mb-0">
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-[140px] flex-1">
                  {/* Back button for mobile */}
                  <button
                    ref={wide ? undefined : viewRef}
                    onClick={() => requestSelect(null)}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 lg:hidden p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-white transition-colors"
                    title="Back to list" aria-label="Back to list"
                  >
                    <ArrowLeft size={18} />
                  </button>
                  {titleDraft === null ? (
                    <div key="title" className="flex min-w-0 grow basis-40 sm:grow-0 sm:basis-auto items-center">
                      <h2 className="font-medium text-port-text truncate">{selectedDoc.title}</h2>
                      <button
                        ref={titleRef}
                        type="button"
                        onClick={() => setTitleDraft(selectedDoc.title)}
                        className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-h-[40px] min-w-[40px] shrink-0 flex items-center justify-center text-port-text-muted hover:text-port-text transition-colors"
                        title="Change title" aria-label="Change title"
                      >
                        <Pencil size={14} />
                      </button>
                    </div>
                  ) : (
                    <form key="edit" onSubmit={handleRename} className="flex flex-1 min-w-0 flex-wrap items-center gap-2">
                      <input
                        ref={titleRef}
                        type="text"
                        aria-label="Document title"
                        maxLength={200}
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setTitleDraft(null); } }}
                        className="min-h-[40px] min-w-40 flex-1 px-2 bg-port-bg border border-port-border rounded text-port-text"
                      />
                      <button type="submit" disabled={mutating || !titleDraft.trim()} className="port-btn port-btn-tint min-h-[40px]">Save title</button>
                      <button type="button" onClick={() => setTitleDraft(null)} disabled={mutating} className="port-btn port-btn-secondary min-h-[40px]">Cancel</button>
                    </form>
                  )}
                  {inPrompts ? (
                    <select
                      aria-label="Document category"
                      value={categoryOf(selectedDoc)}
                      disabled={mutating}
                      onChange={(e) => handleCategory(e.target.value)}
                      className="min-h-[40px] pointer-coarse:min-h-11 max-w-40 px-2 text-xs bg-port-bg border border-port-border rounded text-port-text disabled:opacity-50"
                    >
                      {CATEGORY_OPTIONS}
                    </select>
                  ) : (
                    <span className={`hidden sm:inline text-xs px-2 py-0.5 rounded shrink-0 ${DOCUMENT_CATEGORIES.behavioral.color}`}>
                      {DOCUMENT_CATEGORIES.behavioral.label}
                    </span>
                  )}
                  {selectedDoc.version && (
                    <span className="hidden sm:inline text-xs text-gray-500 shrink-0">v{selectedDoc.version}</span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1 sm:gap-2 min-w-0">
                  {inPrompts && (
                    <>
                      {/* Weight Control - hidden on mobile */}
                      <div className="hidden md:flex items-center gap-2 px-2 py-1 bg-port-bg rounded border border-port-border" title="Document weight (1-10): Higher weight = included first when truncating">
                        <Scale size={14} className="text-gray-500" />
                        <input
                          {...weightInputProps}
                          aria-label="Document weight"
                          className="w-16 h-1 accent-port-accent"
                        />
                        <span className="text-xs text-gray-400 w-4">{shownWeight}</span>
                      </div>
                      <button
                        onClick={() => handleToggleEnabled(selectedDoc, !selectedDoc.enabled)}
                        disabled={mutating}
                        className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center transition-colors disabled:opacity-50 ${
                          selectedDoc.enabled ? 'text-port-success' : 'text-gray-500'
                        }`}
                        title={selectedDoc.enabled ? 'Disable in Twin prompts' : 'Enable in Twin prompts'} aria-label={selectedDoc.enabled ? 'Disable in Twin prompts' : 'Enable in Twin prompts'}
                      >
                        {selectedDoc.enabled ? <ToggleRight size={20} /> : <ToggleLeft size={20} />}
                      </button>
                    </>
                  )}
                  {dirty && (
                    <>
                      <button
                        onClick={handleSave}
                        disabled={saving}
                        className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-port-success hover:text-port-success/80 transition-colors disabled:opacity-50"
                        title="Save" aria-label="Save"
                      >
                        <Save size={18} />
                      </button>
                      <button
                        onClick={() => setEditContent(selectedDoc.content)}
                        disabled={saving}
                        className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-white transition-colors"
                        title="Discard changes" aria-label="Discard changes"
                      >
                        <X size={18} />
                      </button>
                    </>
                  )}
                  {confirmingDelete ? (
                    <ConfirmButtonPair
                      prompt={selectedDoc.enrichCategory ? 'Delete? Its Enrich questions can be answered again.' : 'Delete?'}
                      onConfirm={() => handleDelete(selectedDoc.id)}
                      onCancel={() => setConfirmingDelete(false)}
                    />
                  ) : (
                    <button
                      onClick={() => setConfirmingDelete(true)}
                      className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-red-400 transition-colors"
                      title="Delete" aria-label="Delete"
                    >
                      <Trash2 size={18} />
                    </button>
                  )}
                </div>
              </div>
              {/* Mobile weight control row */}
              {inPrompts && (
                <div className="flex md:hidden items-center gap-2 mt-2 pt-2 border-t border-port-border">
                  <Scale size={14} className="text-gray-500" />
                  <label htmlFor="document-weight-mobile" className="text-xs text-gray-400">Weight:</label>
                  <input
                    id="document-weight-mobile"
                    {...weightInputProps}
                    className="flex-1 h-1 accent-port-accent"
                  />
                  <span className="text-xs text-gray-400 w-4">{shownWeight}</span>
                </div>
              )}
            </div>

            {unsaved && pendingSelect && (
              <InlineConfirmRow
                variant="separator"
                tone="warning"
                question="You have unsaved changes. Discard edits?"
                confirmText="Discard & switch"
                cancelText="Keep editing"
                onConfirm={confirmDiscard}
                onCancel={() => setPendingSelect(null)}
                autoFocus
                aria-label="Discard unsaved document edits"
              />
            )}

            {dirty && changedElsewhere && (
              <div role="status" className="px-3 py-2 text-sm text-port-warning border-b border-port-border">
                This document changed on another device. Saving will overwrite that version.
              </div>
            )}

            {/* Editor Content */}
            <div className="flex-1 overflow-auto">
              <textarea
                ref={textRef}
                aria-label="Soul document"
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                className="w-full h-full p-4 bg-port-bg text-white font-mono text-sm resize-none focus:outline-hidden"
                placeholder="Write your soul document here..."
              />
            </div>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center text-gray-500">
            <div className="text-center">
              <FileText className="w-12 h-12 mx-auto mb-4 opacity-50" />
              <p>Select a document to view or edit</p>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Create Document Modal — closeOnBackdrop/closeOnEsc disabled so an
          accidental outside click or Escape can't silently discard a typed
          draft; matches the pre-Modal markup, which had no backdrop-click or
          Escape dismissal at all (only the explicit Cancel/Create buttons). */}
      <Modal
        open={showCreate}
        onClose={closeCreate}
        closeOnBackdrop={false}
        closeOnEsc={false}
        ariaLabel="Create Soul Document"
        panelClassName="bg-port-card rounded-lg border border-port-border p-4 sm:p-6"
      >
        <h2 className="text-lg font-semibold text-white mb-4">Create Soul Document</h2>

        <div className="space-y-4">
          <FormField label="Filename">
            <input
              type="text"
              value={newDoc.filename}
              onChange={(e) => setNewDoc({ ...newDoc, filename: e.target.value })}
              placeholder="DOCUMENT_NAME.md"
              className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white"
            />
          </FormField>

          <FormField label="Title">
            <input
              type="text"
              value={newDoc.title}
              onChange={(e) => setNewDoc({ ...newDoc, title: e.target.value })}
              placeholder="Document title"
              className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white"
            />
          </FormField>

          <FormField label="Category">
            <select
              value={newDoc.category}
              onChange={(e) => setNewDoc({ ...newDoc, category: e.target.value })}
              className="w-full px-3 py-3 min-h-[44px] bg-port-bg border border-port-border rounded-lg text-white"
            >
              {CATEGORY_OPTIONS}
            </select>
          </FormField>

          <FormField label="Content">
            <textarea
              value={newDoc.content}
              onChange={(e) => setNewDoc({ ...newDoc, content: e.target.value })}
              placeholder="# Document Title&#10;&#10;Content here..."
              rows={8}
              className="w-full px-3 py-3 bg-port-bg border border-port-border rounded-lg text-white font-mono text-sm"
            />
          </FormField>
        </div>

        <div className="flex flex-col-reverse sm:flex-row justify-end gap-3 mt-6">
          <button
            onClick={closeCreate}
            className="px-4 py-3 min-h-[44px] text-gray-400 hover:text-white transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={handleCreate}
            disabled={saving}
            className="port-btn port-btn-primary min-h-[44px] py-3"
          >
            {saving ? 'Creating...' : 'Create'}
          </button>
        </div>
      </Modal>
      </div>
    </div>
  );
}
