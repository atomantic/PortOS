import { useState } from 'react';
import useUrlParams from '../../../hooks/useUrlParams.js';
import { deleteNote, getNotesVaultTags } from '../../../services/apiNotes.js';
import {FileText, FolderOpen,
  ChevronDown, ChevronRight, ArrowLeft, Tag, Link2, Plus, X} from '../../icons';
import toast from '../../ui/Toast';
import { WIKI_CATEGORIES } from '../constants.jsx';
import OfflineNotesNotice from '../../OfflineNotesNotice.jsx';
import { useNoteSave } from '../../../hooks/useNoteSave.js';
import useMounted from '../../../hooks/useMounted';
import useLatestRequest from '../../../hooks/useLatestRequest.js';
import NoteDetailPane from '../../notes/NoteDetailPane.jsx';
import useVaultNote from '../../../hooks/useVaultNote.js';
import MarkdownOutput from '../../cos/MarkdownOutput.jsx';
import noteLinkify from '../../notes/noteLinkify.js';
import CreateWikiPage from '../CreateWikiPage.jsx';
import useWikiTagFilter from '../useWikiTagFilter.js';
import ListLoadError from '../../ui/ListLoadError';
import { SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard.js';
import { createWikilinkResolver } from '../../../../../server/lib/notes/wikilinkResolver.js';

const WIKI_FOLDERS = WIKI_CATEGORIES.map(c => ({ key: c.folder, label: c.label, icon: c.icon, color: c.textClass }));
const RAW_FOLDER = { key: 'raw', label: 'Raw Sources', icon: FolderOpen, color: 'text-gray-400' };
const CREATE_FOLDERS = [...WIKI_FOLDERS, { key: 'wiki', label: 'Wiki root' }, RAW_FOLDER];
// Params whose change unloads the edited note: the note itself, or the vault
// (Wiki.jsx swaps vaults via ?vault=, which remounts this tab).
const GUARDED_PARAMS = ['note', 'vault'];
const inFolder = (note, folder) => note.folder === folder || note.path.startsWith(`${folder}/`);

export default function BrowseTab({ vaultId, notes, rawNotes, allNotes, onRefresh, onNoteCreated }) {
  const [searchParams, updateParams] = useUrlParams();
  const noteParam = searchParams.get('note');
  const folderParam = searchParams.get('folder');
  const focusedFolder = WIKI_FOLDERS.find(folder => folder.key === folderParam);
  const isRaw = folderParam === 'raw' || (!focusedFolder && noteParam?.startsWith('raw/'));
  const activeTag = searchParams.get('tag');
  const createMode = searchParams.get('create');
  const { result: filtered, retry: retryTagFilter } = useWikiTagFilter(vaultId, activeTag);
  const [noteContent, setNoteContent] = useState('');
  const [editing, setEditing] = useState(false);
  const {
    note: selectedNote, setNote: setSelectedNote, loading: loadingNote,
    error: noteUnavailable, retry: retryNote, reload: reloadNote, prime, sequenceRef: noteSequence,
  } = useVaultNote(vaultId, noteParam, {
    onReset: () => { setNoteContent(''); setEditing(false); setConfirmDelete(null); },
    onLoad: (note, options) => {
      setNoteContent(note.content);
      if (options?.primed) setEditing(true);
    },
  });
  const [expandedFolders, setExpandedFolders] = useState(new Set(['raw', 'wiki/sources', 'wiki/entities', 'wiki/concepts']));
  const [tags, setTags] = useState([]);
  const [tagsStatus, setTagsStatus] = useState('idle');
  // Tag counts under-report when iCloud hasn't downloaded some notes.
  const [skippedTagNotes, setSkippedTagNotes] = useState(0);
  const [showTags, setShowTags] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const mountedRef = useMounted();
  const beginTagsLoad = useLatestRequest();

  // Owns the write, the check for a changed file and the iCloud force-save escape hatch (#3717).
  const { saving, save, noteChanged, forceOffered, dismissForce, bufferChangedSince } = useNoteSave({
    vaultId,
    note: selectedNote,
    content: noteContent
  });

  const isDirty = editing && Boolean(selectedNote) && noteContent !== selectedNote.content;
  // Armed while a save runs too: a refused save still has text to lose, and a good one lets the parked exit go.
  const routeGuard = useUnsavedChangesGuard(isDirty, { searchParam: GUARDED_PARAMS });
  // Cancel or "Load the newer version", held until the user agrees to drop the typed text.
  const [pendingDiscard, setPendingDiscard] = useState(null);
  const discardEdits = () => {
    if (selectedNote) setNoteContent(selectedNote.content);
    setEditing(false);
  };
  const dropEditsFor = run => {
    if (isDirty) setPendingDiscard({ run });
    else run();
  };
  const cancelEdit = () => dropEditsFor(discardEdits);
  // The dirty buffer is gone (saved, switched note) so a parked confirm is stale.
  if (pendingDiscard && !isDirty) setPendingDiscard(null);

  const handleSelectNote = notePath => {
    const inFocusedFolder = focusedFolder && notePath.startsWith(`${focusedFolder.key}/`);
    const folder = notePath.startsWith('raw/') ? 'raw' : inFocusedFolder ? focusedFolder.key : null;
    updateParams({ note: notePath, folder });
  };

  const closeNote = (options) => updateParams({ note: null, folder: isRaw ? 'raw' : folderParam }, options);

  const openWikilink = target => {
    const match = createWikilinkResolver(allNotes)(target);
    if (match) handleSelectNote(match.path);
    else toast.error(`Page “${target}” was not found in this vault.`);
  };

  const toggleTag = (tag, fromPreview = false) => {
    updateParams({
      tag: tag === activeTag ? null : tag,
      ...(fromPreview && { note: null, folder: isRaw ? 'raw' : null }),
    });
  };

  const handleCreated = (note, folder) => {
    prime(note);
    if (note.path === noteParam) retryNote();
    updateParams({ note: note.path, folder: folder === 'wiki' ? null : folder, tag: null, create: null }, { replace: true });
    onNoteCreated(note, folder);
    if (showTags) loadTags();
  };

  // `force` is ONLY ever passed by <ForceSaveNoteRow>'s confirm (#3717) — never
  // by the Save button or ⌘S.
  const handleSaveNote = async (options) => {
    if (!selectedNote) return;
    const sequence = noteSequence.current;
    const submitted = noteContent;
    const data = await save(options);
    if (!data || !mountedRef.current || sequence !== noteSequence.current) return;
    setSelectedNote(data);
    // Text typed while the write was in flight was never submitted: keep it
    // visible and unsaved instead of closing the editor over it.
    if (!bufferChangedSince(submitted)) setEditing(false);
    toast.success('Note saved');
    onRefresh();
    if (showTags) loadTags();
    if (activeTag) retryTagFilter();
  };

  const handleDeleteNote = async (notePath) => {
    if (selectedNote?.path !== notePath) return;
    const sequence = noteSequence.current;
    const deleted = await deleteNote(vaultId, notePath).then(() => true).catch(() => false);
    if (!deleted || !mountedRef.current || sequence !== noteSequence.current) return;
    toast.success('Note deleted');
    setConfirmDelete(null);
    if (selectedNote?.path === notePath) setSelectedNote(null);
    if (noteParam === notePath) closeNote({ replace: true });
    onRefresh();
    if (showTags) loadTags();
    if (activeTag) retryTagFilter();
  };

  const loadTags = async () => {
    const isCurrent = beginTagsLoad();
    setTagsStatus('loading');
    const data = await getNotesVaultTags(vaultId, { silent: true }).catch(() => null);
    if (!mountedRef.current || !isCurrent()) return;
    if (data && !data.error && Array.isArray(data.tags)) {
      setTags(data.tags);
      setSkippedTagNotes(data.skippedUnavailable || 0);
      setTagsStatus('ready');
    } else {
      setTags([]);
      setSkippedTagNotes(0);
      setTagsStatus('error');
    }
  };

  const toggleTags = () => {
    const next = !showTags;
    setShowTags(next);
    if (next) loadTags();
    else beginTagsLoad();
  };

  const toggleFolder = (folder) => {
    setExpandedFolders(prev => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
  };

  const folders = isRaw ? [RAW_FOLDER] : focusedFolder ? [focusedFolder] : WIKI_FOLDERS;
  const matchesTag = note => !activeTag || filtered?.paths?.has(note.path);
  const rootNotes = !isRaw && !focusedFolder
    ? allNotes.filter(note => note.folder === 'wiki' && matchesTag(note))
    : [];
  const folderGroups = folders.map(folder => ({
    ...folder,
    pages: (isRaw ? rawNotes : notes.filter(note => inFolder(note, folder.key))).filter(matchesTag),
  }));
  const hasMatches = rootNotes.length > 0 || folderGroups.some(folder => folder.pages.length > 0);

  const renderNoteRow = note => (
    <button
      key={note.path}
      type="button"
      onClick={() => handleSelectNote(note.path)}
      className={`w-full flex items-center gap-2 px-3 py-1.5 text-sm text-left transition-colors ${
        selectedNote?.path === note.path
          ? 'bg-port-accent/10 text-port-accent'
          : 'text-gray-300 hover:text-white hover:bg-port-card/30'
      }`}
    >
      <FileText size={12} className="shrink-0 text-gray-500" />
      <span className="flex-1 truncate">{note.name}</span>
    </button>
  );

  return (
    // Responsive list/detail: single column on mobile (tree hides once a note is
    // opened; the detail pane's back button restores it), both panes from md+.
    // Fills its flex parent (min-h-0) rather than a fixed calc() so a wrapped
    // header never clips it.
    <div className="w-full grid grid-cols-1 md:grid-cols-[320px_1fr] grid-rows-1 h-full min-h-0 overflow-hidden">
      {/* Left panel — tree/list. Hidden on mobile while a note is open. */}
      <div className={`md:border-r border-port-border flex-col min-h-0 overflow-hidden ${noteParam ? 'hidden md:flex' : 'flex'}`}>
        {/* Section toggle */}
        <div className="p-3 border-b border-port-border flex items-center gap-2">
          <button
            type="button"
            onClick={() => updateParams({ folder: null, note: isRaw ? null : noteParam })}
            className={`flex-1 whitespace-nowrap px-3 py-1.5 rounded border text-sm font-medium transition-colors ${
              !isRaw
                ? 'bg-port-accent border-port-accent text-port-on-accent'
                : 'bg-port-card border-port-border text-gray-400 hover:text-white hover:border-port-accent/50'
            }`}
          >
            Wiki ({notes.length})
          </button>
          <button
            type="button"
            onClick={() => updateParams({ folder: 'raw', note: isRaw ? noteParam : null })}
            className={`flex-1 whitespace-nowrap px-3 py-1.5 rounded border text-sm font-medium transition-colors ${
              isRaw
                ? 'bg-port-accent border-port-accent text-port-on-accent'
                : 'bg-port-card border-port-border text-gray-400 hover:text-white hover:border-port-accent/50'
            }`}
          >
            Raw ({rawNotes.length})
          </button>
          <button
            type="button"
            onClick={toggleTags}
            aria-pressed={showTags}
            className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded border transition-colors ${
              showTags
                ? 'border-port-accent bg-port-accent/15 text-port-accent'
                : 'border-port-border bg-port-bg/50 text-gray-400 hover:text-white hover:border-port-accent/50'
            }`}
            title="Tags" aria-label="Tags"
          >
            <Tag size={14} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-port-border px-3 py-2">
          <button
            type="button"
            onClick={() => updateParams({ create: 'page' })}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-port-border bg-port-card px-2.5 text-sm text-white hover:border-port-accent"
          >
            <Plus size={14} /> New page
          </button>
          {focusedFolder && (
            <button
              type="button"
              onClick={() => updateParams({ folder: null })}
              className="min-h-[44px] rounded border border-port-border px-2.5 text-sm text-port-accent hover:text-white"
            >
              All wiki folders
            </button>
          )}
          {activeTag && (
            <button
              type="button"
              onClick={() => toggleTag(activeTag)}
              aria-label={`Clear tag filter #${activeTag}`}
              className="port-btn port-btn-tint min-h-[44px] min-w-0 max-w-full gap-1.5 rounded px-2.5 text-sm hover:text-white"
            >
              <span className="truncate">#{activeTag}</span> <X size={14} className="shrink-0" />
            </button>
          )}
        </div>

        {/* Tags */}
        {showTags && <OfflineNotesNotice count={skippedTagNotes} className="mx-3 mt-2" />}
        {showTags && (
          <div className="px-3 py-2 border-b border-port-border max-h-24 overflow-auto">
            {tagsStatus === 'loading' ? (
              <SkeletonRegion label="Loading tags" className="py-1">
                <SkeletonLines tone="border" widths={['w-24', 'w-20']} heightClass="h-3" />
              </SkeletonRegion>
            ) : tagsStatus === 'error' ? (
              <div className="flex items-center justify-between gap-2 text-xs text-gray-400">
                <span>Could not load tags</span>
                <button
                  type="button"
                  onClick={loadTags}
                  className="px-2 py-0.5 rounded border border-port-border bg-port-card text-port-accent hover:border-port-accent/50 hover:text-white transition-colors"
                >
                  Retry
                </button>
              </div>
            ) : tags.length === 0 ? (
              <p className="text-xs text-gray-500">No tags found</p>
            ) : (
              <div className="flex flex-wrap gap-1">
                {tags.map(t => (
                  <button
                    key={t.tag}
                    type="button"
                    aria-pressed={activeTag === t.tag}
                    onClick={() => toggleTag(t.tag)}
                    className="min-h-8 max-w-full break-all rounded border border-port-border bg-port-bg/50 px-2 py-1 text-xs text-port-accent hover:border-port-accent hover:text-white aria-pressed:border-port-accent aria-pressed:bg-port-accent/20"
                  >
                    #{t.tag} <span className="text-gray-500">{t.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Folder tree */}
        <div className="flex-1 overflow-auto">
          {activeTag && !filtered && <p role="status" className="px-3 py-2 text-sm text-gray-400">Filtering pages…</p>}
          {filtered?.error && <ListLoadError what="pages with this tag" onRetry={retryTagFilter} className="m-3" />}
          <OfflineNotesNotice count={filtered?.skipped} className="m-3" />
          {filtered?.paths && !hasMatches && <p className="px-3 py-2 text-sm text-gray-400">No pages match this tag.</p>}
          {folderGroups.map(folder => {
            if (activeTag && !folder.pages.length) return null;
            const Icon = folder.icon;
            const expanded = activeTag || focusedFolder?.key === folder.key || expandedFolders.has(folder.key);
            return (
              <div key={folder.key}>
                <button
                  type="button"
                  aria-expanded={Boolean(expanded)}
                  aria-disabled={Boolean(activeTag || focusedFolder)}
                  onClick={() => { if (!activeTag && !focusedFolder) toggleFolder(folder.key); }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-400 hover:text-white hover:bg-port-card/50"
                >
                  {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <Icon size={14} className={folder.color} />
                  <span className="flex-1 text-left">{folder.label}</span>
                  <span className="text-xs text-gray-600">{folder.pages.length}</span>
                </button>
                {expanded && (
                  <div className="ml-4">
                    {folder.pages.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-gray-600 italic">Empty</div>
                    ) : folder.pages.map(renderNoteRow)}
                  </div>
                )}
              </div>
            );
          })}
          {rootNotes.map(renderNoteRow)}
        </div>
      </div>

      {/* Right panel: note viewer. Hidden on mobile until a note is opened. */}
      <div className={`flex-col min-w-0 min-h-0 overflow-hidden ${noteParam ? 'flex' : 'hidden md:flex'}`}>
        <UnsavedChangesConfirm
          guard={routeGuard}
          when={!saving}
          question="Discard your unsaved edits to this page?"
          label="Discard unsaved page edits"
          onDiscard={() => { discardEdits(); routeGuard.proceed(); }}
        />
        {pendingDiscard && (
          <InlineConfirmRow
            className="shrink-0"
            variant="separator"
            tone="warning"
            question="Discard your unsaved edits to this page?"
            confirmText="Discard"
            cancelText="Keep editing"
            onConfirm={() => { pendingDiscard.run(); setPendingDiscard(null); }}
            onCancel={() => setPendingDiscard(null)}
            aria-label="Discard unsaved page edits"
          />
        )}
        <NoteDetailPane
          selectedNote={selectedNote} loading={loadingNote} error={noteUnavailable}
          onRetry={retryNote} onBack={() => closeNote({ replace: true })}
          backLabel="Back to list" cancelLabel="Cancel"
          editing={editing} onSetEditing={setEditing} noteContent={noteContent}
          onSetContent={setNoteContent} onCancelEdit={cancelEdit} saving={saving} onSave={handleSaveNote}
          confirmingDelete={selectedNote ? confirmDelete === selectedNote.path : false}
          onRequestDelete={setConfirmDelete} onDelete={handleDeleteNote}
          onCancelDelete={() => setConfirmDelete(null)}
          noteChanged={noteChanged} onLoadNewer={() => dropEditsFor(reloadNote)}
          forceOffered={forceOffered} dismissForce={dismissForce}
          renderPreview={content => (
            <MarkdownOutput content={content} linkifyText={noteLinkify(openWikilink, tag => toggleTag(tag, true))} />
          )}
          renderLinks={note => (
            <>
              {note.wikilinks?.length > 0 && (
                <div>
                  <h4 className="text-xs font-medium text-gray-400 uppercase mb-1 flex items-center gap-1">
                    <Link2 size={10} /> Links ({note.wikilinks.length})
                  </h4>
                  <div className="space-y-0.5">
                    {note.wikilinks.map(link => (
                      <button type="button" key={link} onClick={() => openWikilink(link)} className="block w-full text-left text-xs text-port-accent hover:text-white truncate">{link}</button>
                    ))}
                  </div>
                </div>
              )}
              {note.backlinks?.length > 0 && (
                <div>
                  <h4 className="text-xs font-medium text-gray-400 uppercase mb-1 flex items-center gap-1">
                    <ArrowLeft size={10} /> Backlinks ({note.backlinks.length})
                  </h4>
                  <div className="space-y-0.5">
                    {note.backlinks.map(bl => (
                      <button key={bl.path} onClick={() => handleSelectNote(bl.path)}
                        className="block w-full text-left text-xs text-port-accent hover:text-white truncate">{bl.name}</button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
          emptyIcon={FileText} emptyLabel="Select a page to view"
        />
      </div>
      {(createMode === 'page' || createMode === 'raw') && (
        <CreateWikiPage
          vaultId={vaultId}
          folders={CREATE_FOLDERS}
          defaultFolder={createMode === 'raw' || isRaw ? 'raw' : focusedFolder?.key ?? 'wiki'}
          onClose={() => updateParams({ create: null }, { replace: true })}
          onCreated={handleCreated}
        />
      )}
    </div>
  );
}
