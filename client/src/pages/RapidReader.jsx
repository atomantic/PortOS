import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, BookOpen, ClipboardPaste, Eraser, ExternalLink, Play, Save, Trash2, Zap } from '../components/icons';
import RapidReader from '../components/RapidReader';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import PageSkeleton from '../components/ui/PageSkeleton';
import { readClipboard } from '../lib/clipboard';
import {
  clearRapidReaderProgress,
  rapidReaderDocumentId,
  rapidReaderWords,
  rapidReaderWordIndexAtCursor,
  readRapidReaderProgress,
  writeRapidReaderProgress,
} from '../lib/rapidReaderPosition';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { useNavigate, useParams } from '../lib/router/index.js';
import {
  ACCELERANDO_LICENSE_URL,
  ACCELERANDO_SOURCE_PAGE_URL,
  createRapidReaderLibraryEntry,
  deleteRapidReaderLibraryEntry,
  fetchRapidReaderLibraryEntry,
  getAccelerandoBook,
  getRapidReaderLibraryEntry,
  listRapidReaderLibrary,
} from '../services/apiRapidReader.js';
import { isHostControlRefusal } from '../services/apiCore.js';

// The shelf and Accelerando are operator reads (#27449). Pasted text is read in this tab and never fetched.
const OPERATOR_REFUSED_NOTE = 'The shelf and Accelerando are available on the PortOS computer, or after you sign in. Pasted text still reads here.';
const OPERATOR_OPTIONAL = { silent: true, hostControlOptional: true };

const SAMPLE = `Speed reading is a collection of techniques used to scan text quickly while still understanding what you've read. Most people read in chunks of three or four words at a time, which slows them down. Rapid serial visual presentation flashes one word at a time at a fixed location, removing the need to move your eyes. With practice, comprehension stays intact at three to five hundred words per minute, and many readers can push past six hundred for familiar material.`;

const focalPalette = [
  { value: '#ef4444', label: 'Red' },
  { value: '#f59e0b', label: 'Amber' },
  { value: '#22c55e', label: 'Green' },
  { value: '#3b82f6', label: 'Blue' },
  { value: '#a855f7', label: 'Purple' }
];

export default function RapidReaderPage() {
  const navigate = useNavigate();
  const { id: shelfId } = useParams();
  const [text, setText] = useState('');
  const [active, setActive] = useState(null);
  const [wpm, setWpm] = useState(350);
  const [chunkSize, setChunkSize] = useState(1);
  const [focalColor, setFocalColor] = useState('#ef4444');
  const [bookmark, setBookmark] = useState(null);
  const [bookStatus, setBookStatus] = useState('idle');
  const [bookError, setBookError] = useState('');
  const [shelf, setShelf] = useState([]);
  const [shelfError, setShelfError] = useState('');
  const [shelfListError, setShelfListError] = useState('');
  const [shelfRefused, setShelfRefused] = useState(false);
  const [shelfLoading, setShelfLoading] = useState(true);
  const [saveTitle, setSaveTitle] = useState('');
  const [url, setUrl] = useState('');
  const [pendingDelete, setPendingDelete] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [removedId, setRemovedId] = useState(null);
  const deletingIdRef = useRef(null);
  const currentShelfId = useRef(shelfId);
  currentShelfId.current = shelfId;
  const [bookText, setBookText] = useState('');
  const [bookSections, setBookSections] = useState([]);
  const textareaRef = useRef(null);
  const latestProgressRef = useRef(null);
  const lastAutoSavedWordRef = useRef(-1);
  const activeRef = useRef(active);
  activeRef.current = active;

  const documentText = useMemo(() => text.trim(), [text]);
  const wordCount = useMemo(() => rapidReaderWords(documentText).length, [documentText]);
  const documentIdentity = useMemo(() => ({
    documentId: rapidReaderDocumentId(documentText),
    wordCount,
  }), [documentText, wordCount]);

  useEffect(() => {
    setBookmark(readRapidReaderProgress(documentText, documentIdentity));
  }, [documentText, documentIdentity]);

  const loadShelf = useCallback(async () => {
    setShelfLoading(true); setShelfListError(''); setShelfRefused(false);
    const entries = await listRapidReaderLibrary(OPERATOR_OPTIONAL).catch((error) => {
      if (isHostControlRefusal(error)) setShelfRefused(true);
      else setShelfListError(error?.message || 'Could not load shelf');
      return null;
    });
    if (entries) setShelf(entries);
    setShelfLoading(false);
  }, []);
  useEffect(() => { loadShelf(); }, [loadShelf]);

  const [loadBook, loadingBook] = useAsyncAction(async () => {
    setBookStatus('loading');
    setBookError('');
    const book = await getAccelerandoBook(OPERATOR_OPTIONAL).catch((error) => {
      if (isHostControlRefusal(error)) {
        setBookStatus('refused');
      } else {
        setBookStatus('error');
        setBookError(error?.message || 'Could not load Accelerando');
      }
      return null;
    });
    if (!book) return null;
    if (typeof book?.text !== 'string' || !book.text.trim()) {
      setBookStatus('error');
      setBookError('The Accelerando response was invalid — please retry');
      return null;
    }
    setText(book.text);
    if (book.id === 'accelerando' && book.shelfStored !== false) setShelf((previous) => previous.some((entry) => entry.id === book.id) ? previous : [{ ...book, text: undefined }, ...previous]);
    setBookText(book.text);
    setBookSections(Array.isArray(book.sections) ? book.sections : []);
    setBookStatus(book.cached ? 'cached' : book.cacheStored === false ? 'downloaded-uncached' : 'downloaded');
    return book;
  });

  const persistProgress = useCallback((document, progress, updateBookmark = true) => {
    if (!document?.text || !progress || progress.wordIndex <= 0) return;
    if (progress.wordIndex >= progress.wordCount - 1) {
      clearRapidReaderProgress(document.text, document);
      if (updateBookmark) setBookmark(null);
      return;
    }
    const saved = writeRapidReaderProgress(document.text, progress, document);
    if (saved && updateBookmark) setBookmark(saved);
  }, []);

  // The URL owns which shelf entry is open, so the row click only navigates —
  // the effect below is the single place that loads the record's text. Closing
  // the reader leaves the URL on its entry, so clicking that entry again has
  // nowhere to navigate and re-runs the load instead.
  const [openingShelfId, setOpeningShelfId] = useState(null);
  const [openNonce, setOpenNonce] = useState(0);
  const openShelf = (id) => (id === shelfId ? setOpenNonce((value) => value + 1) : navigate(`/rapid-reader/${id}`));
  // A book's text is large and its request slow, so the user can pick another
  // shelf entry (or leave the route) before this one resolves. The guard drops a
  // superseded response so it can't open the wrong book under the current URL.
  useEffect(() => {
    setOpeningShelfId(shelfId ?? null);
    if (!shelfId) return undefined;
    setShelfError('');
    let current = true;
    getRapidReaderLibraryEntry(shelfId, OPERATOR_OPTIONAL)
      .catch((error) => {
        if (current) setShelfError(isHostControlRefusal(error) ? OPERATOR_REFUSED_NOTE : error?.message || 'Could not open shelf entry');
        return null;
      })
      .then((entry) => {
        const entryText = entry?.text?.trim();
        if (!current) return;
        setOpeningShelfId(null);
        if (!entryText) return;
        // Progress is keyed by the reader's own word count; the record's
        // `wordCount` is a plain whitespace split and differs on punctuation.
        const identity = { documentId: rapidReaderDocumentId(entryText), wordCount: rapidReaderWords(entryText).length };
        const saved = readRapidReaderProgress(entryText, identity);
        if (saved) {
          setWpm(saved.wpm);
          setChunkSize(saved.chunkSize);
        }
        persistProgress(activeRef.current, latestProgressRef.current, false);
        latestProgressRef.current = null;
        lastAutoSavedWordRef.current = -1;
        setText(entryText);
        setActive({ text: entryText, initialWordIndex: saved?.wordIndex ?? 0, ...identity });
      });
    return () => { current = false; };
  }, [shelfId, openNonce, persistProgress]);
  const addToShelf = (entry) => setShelf((previous) => [Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'text')), ...previous]);
  const [saveToShelf, savingShelf] = useAsyncAction(async () => {
    const entry = await createRapidReaderLibraryEntry({ title: saveTitle, text: documentText }, { silent: true }).catch((error) => { setShelfError(error?.message || 'Could not save to shelf'); return null; });
    if (entry) { addToShelf(entry); setSaveTitle(''); }
  });
  const [fetchToShelf, fetchingShelf] = useAsyncAction(async () => {
    const entry = await fetchRapidReaderLibraryEntry({ url }, { silent: true }).catch((error) => { setShelfError(error?.message || 'Could not fetch URL'); return null; });
    if (entry) { addToShelf(entry); setUrl(''); }
  });
  const deleteShelf = async (id) => {
    if (deletingIdRef.current !== null) return;
    deletingIdRef.current = id;
    setDeletingId(id);
    setShelfError('');
    const deleted = await deleteRapidReaderLibraryEntry(id, { silent: true }).then(() => true, (error) => {
      setShelfError(error?.message || 'Could not delete shelf entry');
      return false;
    });
    if (deleted) {
      if (currentShelfId.current === id) navigate('/rapid-reader', { replace: true });
      setRemovedId(id);
    }
    deletingIdRef.current = null;
    setDeletingId(null);
  };

  const finishDelete = useCallback((id) => {
    setShelf((previous) => previous.filter((entry) => entry.id !== id));
    setPendingDelete(null);
    setRemovedId(null);
  }, []);
  useEffect(() => {
    if (active && removedId) finishDelete(removedId);
  }, [active, removedId, finishDelete]);

  const startAt = (wordIndex, saved = null) => {
    if (!documentText) return;
    if (saved) {
      setWpm(saved.wpm);
      setChunkSize(saved.chunkSize);
    }
    latestProgressRef.current = null;
    lastAutoSavedWordRef.current = -1;
    setActive({
      text: documentText,
      initialWordIndex: wordIndex,
      sections: documentText === bookText ? bookSections : [],
      ...documentIdentity,
    });
  };

  const handlePositionChange = useCallback((progress) => {
    latestProgressRef.current = progress;
    if (!active || progress.wordIndex <= 0) return;
    if (lastAutoSavedWordRef.current >= 0 && progress.wordIndex - lastAutoSavedWordRef.current < 10) return;
    lastAutoSavedWordRef.current = progress.wordIndex;
    persistProgress(active, progress);
  }, [active, persistProgress]);

  const saveBookmark = useCallback((wordIndex) => {
    if (!active) return;
    persistProgress(active, { ...latestProgressRef.current, wordIndex });
  }, [active, persistProgress]);

  const reset = () => {
    if (active) persistProgress(active, latestProgressRef.current);
    setActive(null);
  };

  const complete = () => {
    if (!active) return;
    clearRapidReaderProgress(active.text, active);
    setBookmark(null);
  };

  useEffect(() => {
    if (!active) return undefined;
    return () => persistProgress(active, latestProgressRef.current, false);
  }, [active, persistProgress]);

  const pasteFromClipboard = async () => {
    const t = await readClipboard();
    if (t) setText(t);
  };

  const estSec = Math.round((wordCount * 60) / Math.max(60, wpm));

  return (
    <div className="flex flex-col h-full min-h-0">
      <PageHeader
        icon={Zap}
        title="Rapid Reader"
        subtitle="Paste text and read it word-by-word with a highlighted focal letter (Spritz-style RSVP)."
      />

      <div className="flex-1 overflow-auto p-3 sm:p-4 space-y-6">
      {openingShelfId && openingShelfId === shelfId && (
        <p role="status" className="text-sm text-gray-400">Opening shelf entry…</p>
      )}
      {active ? (
        <div className="space-y-4">
          <RapidReader
            key={active.documentId}
            text={active.text}
            wpm={wpm}
            chunkSize={chunkSize}
            focalColor={focalColor}
            initialWordIndex={active.initialWordIndex}
            sections={active.sections}
            autoPlay
            onClose={reset}
            onComplete={complete}
            onPositionChange={handlePositionChange}
            onBookmark={saveBookmark}
            onWpmChange={setWpm}
            onChunkSizeChange={setChunkSize}
          />
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-500">
            <span className="hidden sm:inline">Space = play/pause · ← → step · B bookmark · R restart · +/− WPM · Esc close</span>
            <span>Progress also saves automatically while reading.</span>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="rr-text" className="text-sm font-medium text-gray-300">
                Text to read
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={pasteFromClipboard}
                  className="inline-flex items-center gap-1.5 min-h-10 px-2.5 py-1.5 text-xs rounded-md border border-port-border text-gray-400 hover:text-white hover:border-port-accent/50"
                  title="Paste from clipboard"
                >
                  <ClipboardPaste size={12} /> Paste
                </button>
                <button
                  type="button"
                  onClick={() => setText(SAMPLE)}
                  className="inline-flex items-center gap-1.5 min-h-10 px-2.5 py-1.5 text-xs rounded-md border border-port-border text-gray-400 hover:text-white hover:border-port-accent/50"
                >
                  Sample
                </button>
                {text && (
                  <button
                    type="button"
                    onClick={() => setText('')}
                    className="inline-flex items-center gap-1.5 min-h-10 px-2.5 py-1.5 text-xs rounded-md border border-port-border text-gray-400 hover:text-white hover:border-port-accent/50"
                    title="Clear"
                  >
                    <Eraser size={12} /> Clear
                  </button>
                )}
              </div>
            </div>
            <textarea
              id="rr-text"
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={5}
              placeholder="Paste an article, email, report, or any prose…"
              className="w-full sm:h-36 bg-port-bg border border-port-border rounded-md px-3 py-2 text-sm text-gray-200 placeholder-gray-600 font-mono focus:outline-hidden focus:border-port-accent/60"
            />
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-gray-500">
              <span>
                {wordCount} word{wordCount === 1 ? '' : 's'} · approx {estSec}s at {wpm} WPM
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => startAt(0)}
                disabled={!text.trim()}
                className="port-btn port-btn-primary gap-2 min-h-10"
              >
                <Zap size={16} /> Start reading
              </button>
              <button
                type="button"
                onClick={() => startAt(rapidReaderWordIndexAtCursor(text, textareaRef.current?.selectionStart || 0))}
                disabled={!documentText}
                className="inline-flex items-center gap-2 min-h-10 px-4 py-2 rounded-lg border border-port-accent/50 text-port-accent font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-port-accent/10"
              >
                <Play size={16} /> Start at cursor
              </button>
              {bookmark && (
                <>
                  <button
                    type="button"
                    onClick={() => startAt(bookmark.wordIndex, bookmark)}
                    className="inline-flex items-center gap-2 min-h-10 px-4 py-2 rounded-lg border border-port-border text-gray-200 font-medium hover:border-port-accent/60 hover:bg-port-bg/40"
                  >
                    <Bookmark size={16} className="text-port-accent" /> Resume at word {bookmark.wordIndex + 1}
                  </button>
                  <button
                    type="button"
                    onClick={() => { clearRapidReaderProgress(documentText, documentIdentity); setBookmark(null); }}
                    className="min-h-10 px-3 py-2 text-xs text-gray-500 hover:text-white"
                  >
                    Clear bookmark
                  </button>
                </>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
              <label className="text-xs text-gray-400"><span className="sr-only">Shelf title</span><input value={saveTitle} onChange={(event) => setSaveTitle(event.target.value)} placeholder="Title to save" className="w-full min-h-10 bg-port-bg border border-port-border rounded-md px-3" /></label>
              <button type="button" disabled={savingShelf || !documentText || !saveTitle.trim()} onClick={saveToShelf} className="inline-flex justify-center items-center gap-1 min-h-10 border border-port-accent/50 text-port-accent rounded-md disabled:opacity-40"><Save size={14} /> Save to shelf</button>
              {/* The Fetch button is a sibling of the field, not a child of its
                  <label>: a <button> is a labelable element, so nesting it made the
                  label a candidate name source for the button as well as the input. */}
              <div className="sm:col-span-2 text-xs text-gray-400 flex flex-col sm:flex-row gap-2">
                <label htmlFor="rapid-reader-shelf-url" className="sr-only">URL to add to shelf</label>
                <input id="rapid-reader-shelf-url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/article" className="flex-1 min-h-10 bg-port-bg border border-port-border rounded-md px-3" />
                <button type="button" disabled={fetchingShelf || !url.trim()} onClick={fetchToShelf} className="min-h-10 px-3 border border-port-accent/50 text-port-accent rounded-md disabled:opacity-40">Fetch URL to shelf</button>
              </div>
            </div>
          </div>

          <details className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
            <summary className="cursor-pointer text-sm font-medium text-gray-300">Reading settings · {wpm} WPM</summary>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <label className="flex flex-col gap-1.5 text-xs text-gray-400">
                <span>Words per minute</span>
                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    min={100}
                    max={1000}
                    step={25}
                    value={wpm}
                    onChange={(e) => setWpm(Number(e.target.value))}
                    className="flex-1 accent-port-accent"
                  />
                  <span className="font-mono text-sm text-gray-200 w-12 text-right">{wpm}</span>
                </div>
              </label>

              <div className="flex flex-col gap-1.5 text-xs text-gray-400">
                <span>Chunk size</span>
                <div className="flex border border-port-border rounded-md overflow-hidden">
                  <button
                    type="button"
                    aria-pressed={chunkSize === 1}
                    onClick={() => setChunkSize(1)}
                    className={`flex-1 min-h-10 px-3 text-sm ${chunkSize === 1 ? 'bg-port-accent/20 text-port-accent' : 'text-gray-400 hover:text-white'}`}
                  >
                    1 word
                  </button>
                  <button
                    type="button"
                    aria-pressed={chunkSize === 2}
                    onClick={() => setChunkSize(2)}
                    className={`flex-1 min-h-10 px-3 text-sm border-l border-port-border ${chunkSize === 2 ? 'bg-port-accent/20 text-port-accent' : 'text-gray-400 hover:text-white'}`}
                  >
                    2 words
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-1.5 text-xs text-gray-400">
                <span>Focal color</span>
                <div className="flex gap-2 flex-wrap">
                  {focalPalette.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      onClick={() => setFocalColor(c.value)}
                      title={c.label}
                      aria-label={`Focal ${c.label}`}
                      aria-pressed={focalColor === c.value}
                      className={`w-9 h-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded-md border-2 transition-colors ${focalColor === c.value ? 'border-white' : 'border-port-border hover:border-gray-400'}`}
                      style={{ backgroundColor: c.value }}
                    />
                  ))}
                </div>
              </div>
            </div>
          </details>

          <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
              <div className="flex items-start gap-3">
                <BookOpen size={20} className="mt-0.5 text-port-accent shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="text-sm font-medium text-gray-200">Accelerando</h2>
                  <p className="text-xs text-gray-400">Charles Stross · official HTML edition</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => loadBook()}
                disabled={loadingBook}
                className="port-btn port-btn-primary min-h-10"
              >
                {loadingBook ? 'Loading…' : 'Load Accelerando'}
              </button>
            </div>
            <p className="text-xs leading-5 text-gray-400">
              Downloads the author-hosted book when requested, then keeps the source in this instance's local cache for repeat and offline reads.
            </p>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-500">
              <a
                href={ACCELERANDO_SOURCE_PAGE_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-port-accent hover:underline"
              >
                Author's page <ExternalLink size={11} aria-hidden="true" />
              </a>
              <a
                href={ACCELERANDO_LICENSE_URL}
                target="_blank"
                rel="noreferrer"
                className="text-port-accent hover:underline"
              >
                CC BY-NC-ND 2.5
              </a>
            </div>
            {bookStatus === 'downloaded' && (
              <p role="status" className="text-xs text-green-400">Downloaded from the author's site and cached on this instance.</p>
            )}
            {bookStatus === 'downloaded-uncached' && (
              <p role="status" className="text-xs text-yellow-400">Downloaded from the author's site, but this instance could not save its local cache.</p>
            )}
            {bookStatus === 'cached' && (
              <p role="status" className="text-xs text-green-400">Loaded from this instance's local cache.</p>
            )}
            {bookStatus === 'refused' && (
              <p role="status" className="text-xs text-gray-400">{OPERATOR_REFUSED_NOTE}</p>
            )}
            {bookStatus === 'error' && (
              <p role="alert" className="text-xs text-red-400">{bookError}</p>
            )}
          </div>

          <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-3" aria-label="Shelf">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-medium text-gray-200">Shelf</h2>
                <p className="text-xs text-gray-400">Saved books stay on this machine and in its backups.</p>
              </div>
              {!shelfListError && !shelfRefused && (
                <button type="button" onClick={loadShelf} disabled={shelfLoading || !!deletingId || !!removedId} className="min-h-10 px-3 border border-port-border rounded-md text-xs text-port-accent hover:border-port-accent disabled:opacity-50">Refresh</button>
              )}
            </div>
            {shelfListError && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-xs text-red-400">{shelfListError}</p>
                <button type="button" onClick={loadShelf} disabled={!!deletingId || !!removedId} className="min-h-10 px-3 border border-port-border rounded-md text-xs text-port-accent hover:border-port-accent disabled:opacity-50">Retry</button>
              </div>
            )}
            {shelfError && <p role="alert" className="text-xs text-red-400">{shelfError}</p>}
            {shelfRefused ? (
              <p role="status" className="text-xs text-gray-400">{OPERATOR_REFUSED_NOTE}</p>
            ) : shelfLoading ? (
              <PageSkeleton header="none" label="Loading shelf" cards={2} sidebar={false} />
            ) : shelf.length === 0 ? !shelfListError && (
              <EmptyState
                icon={Bookmark}
                title="No saved books yet."
                headingLevel={3}
                message="Paste text and save it to the shelf, or fetch a URL to add a book."
                actionLabel="Enter text"
                onAction={() => textareaRef.current?.focus()}
              />
            ) : (
              <div role="list" aria-label="Saved books">
                {shelf.map((entry) => (
                  <CollapsibleListItem key={entry.id} role="listitem" removing={removedId === entry.id} onExited={() => finishDelete(entry.id)} spacing="0">
                    <div className="border-b border-port-border py-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openShelf(entry.id)}
                        disabled={openingShelfId === entry.id || deletingId === entry.id}
                        aria-label={`Open ${entry.title}`}
                        className="text-left min-h-10 min-w-0 flex-1 disabled:opacity-50"
                      >
                        <span className="block truncate text-sm text-gray-200">{entry.title}</span>
                        <span className="block truncate text-xs text-gray-500">{entry.author || entry.sourceUrl || entry.sourceType} · {entry.wordCount} words</span>
                      </button>
                      {pendingDelete === entry.id ? (
                        <ConfirmButtonPair
                          onConfirm={() => deleteShelf(entry.id)}
                          onCancel={() => setPendingDelete(null)}
                          busy={deletingId === entry.id || removedId === entry.id}
                          busyText="Deleting"
                        />
                      ) : (
                        <button type="button" onClick={() => setPendingDelete(entry.id)} disabled={!!deletingId || !!removedId} aria-label={`Delete ${entry.title}`} className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 min-h-10 px-2 text-gray-500 hover:text-red-400 disabled:opacity-50"><Trash2 size={15} /></button>
                      )}
                    </div>
                  </CollapsibleListItem>
                ))}
              </div>
            )}
          </section>


        </div>
      )}
      </div>
    </div>
  );
}
