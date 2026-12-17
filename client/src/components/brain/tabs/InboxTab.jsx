import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from '../../../lib/router/index.js';
import {
  getBrainInbox,
  getBrainInboxEntry,
  captureBrainThought,
  resolveBrainReview,
  retryBrainClassification,
  fixBrainClassification,
  updateBrainInboxEntry,
  deleteBrainInboxEntry,
  markBrainInboxDone,
} from '../../../services/apiBrain.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../../hooks/useSocketEvent';
import {
  Send,
  RefreshCw,
  AlertCircle,
  CheckCircle,
  CheckCheck,
  Edit2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Trash2,
  Save,
  X,
  Sparkles,
  Library,
  Brain
} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import toast from '../../ui/Toast';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';
import { useLocalStorageBool } from '../../../hooks/useLocalStorageBool.js';
import { useFailedCaptures } from '../../../hooks/useFailedCaptures';
import FailedCaptureList from '../FailedCaptureList';
import { usePagedCollection } from '../../../hooks/usePagedCollection';

import {
  DESTINATIONS,
  MANUAL_DESTINATIONS,
  destinationInfo
} from '../constants';
import ConfidenceBadge from '../ConfidenceBadge';
import { timeAgo } from '../../../lib/formatters';
import { parseBareUrl } from '../../../lib/bareUrl';
import VoiceCapture from '../VoiceCapture';
import RepoIntakeOptions from '../RepoIntakeOptions';
import { useRepoIntake } from '../../../hooks/useRepoIntake.js';
import { isVoiceSourceId } from '../../../../../server/lib/voice/voiceSourceRoutes.js';

const NOTE_LIMIT = 2000;

// Where a filed entry's "View" button points. A bare-URL capture is filed to the
// links collection (see captureUrlAsLink) and lives in the Links tab; every
// other destination is a Memory record.
const filedRecordHref = (filed) => {
  if (filed.destination === 'links') return '/brain/links';
  const id = encodeURIComponent(filed.destinationId);
  if (filed.destination === 'ideas') return `/brain/ideas/ideas/${id}`;
  return `/brain/memory/${encodeURIComponent(filed.destination)}/${id}`;
};

const filedRecordTitle = (filed) => {
  if (filed.destination === 'links') return 'View in Links';
  if (filed.destination === 'ideas') return 'View in Ideas';
  return 'View in Memory';
};

const destinationLabel = (id) => DESTINATIONS[id]?.label || id;

// Why a classified capture waits for review, from the `brain:classified` payload.
const needsReviewMessage = (data) => {
  if (data.secondOpinion) {
    return `Second opinion differs (${destinationLabel(data.destination)} vs ${destinationLabel(data.secondOpinion)}) — needs review`;
  }
  if (data.dryRun) return `Suggested ${destinationLabel(data.destination)} — confirm to file`;
  return `Low confidence (${Math.round((data.confidence || 0) * 100)}%) — needs review`;
};

const INBOX_STATUSES = new Set(['classifying', 'needs_review', 'filed', 'corrected', 'done', 'error']);
const visibleLinkedEntry = (id, entry) => entry?.id === id && !entry.archived && INBOX_STATUSES.has(entry.status)
  ? entry : null;

export default function InboxTab({ onRefresh, settings }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const linkedId = searchParams.get('item') || '';
  const [linkedRead, setLinkedRead] = useState(null);
  const [linkRetry, setLinkRetry] = useState(0);
  const linkedRowRef = useRef(null);
  const linkedRequestRef = useRef(null);
  const [inputText, setInputText] = useState('');
  const [linkNote, setLinkNote] = useState('');
  // Previews the server's filing decision with the mirrored predicate it uses
  // (client/src/lib/bareUrl.js), so the hint and the Creative lockout can't
  // promise a destination the server won't pick.
  const inputIsUrl = !!parseBareUrl(inputText);
  // Sticky "Creative" capture mode (shared localStorage key with Quick Capture):
  // when on, captured thoughts are flagged so they can later be batch-sent to the
  // creative catalog (vs todos/refs that stay out).
  const [creative, setCreative] = useLocalStorageBool('brain.captureCreative', false);
  // A bare repo URL is cloned on capture, which unlocks the two post-clone
  // agent opt-ins (malware scan / repo study) — shared with Quick Capture.
  const repoIntake = useRepoIntake(inputText, linkNote);
  const [serverCounts, setServerCounts] = useState(null);
  const [optimisticEntries, setOptimisticEntries] = useState([]);
  const deletedIdsRef = useRef(new Set());
  const [showNeedsReview, setShowNeedsReview] = useState(true);
  const [showFiled, setShowFiled] = useState(true);
  const [fixingId, setFixingId] = useState(null);
  const [fixDestination, setFixDestination] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState('');
  const [showDone, setShowDone] = useState(false);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState(null);
  const [retryingId, setRetryingId] = useState(null);
  const failedCaptures = useFailedCaptures();
  const inputRef = useRef(null);
  const tempIdCounter = useRef(0);

  const fetchInboxPage = useCallback(async ({ cursor, signal }) => {
    const data = await getBrainInbox({ cursor, limit: 50, signal, silent: true });
    if (data.counts) {
      setServerCounts(data.counts);
    }
    const items = data.items || data.entries || [];
    return {
      items,
      total: data.total ?? items.length,
      nextCursor: data.nextCursor ?? null
    };
  }, []);

  const paged = usePagedCollection(fetchInboxPage);

  useEffect(() => {
    if (!isVoiceSourceId(linkedId)) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const request = { id: linkedId, controller };
    linkedRequestRef.current = request;
    setLinkedRead(null);
    getBrainInboxEntry(linkedId, { silent: true, signal }).then(entry => {
      if (signal.aborted) return;
      setLinkedRead({ id: linkedId, entry: visibleLinkedEntry(linkedId, entry) });
    }).catch(error => {
      if (signal.aborted) return;
      setLinkedRead({ id: linkedId, entry: null, failed: error.status !== 404 });
    }).finally(() => {
      if (linkedRequestRef.current === request) linkedRequestRef.current = null;
    });
    return () => controller.abort();
  }, [linkedId, linkRetry]);

  const linkState = linkedRead?.id === linkedId ? linkedRead : null;
  const linkedEntry = linkState?.entry;
  const entries = useMemo(() => {
    const deleted = deletedIdsRef.current;
    const map = new Map();
    for (const entry of optimisticEntries) {
      if (!deleted.has(entry.id)) {
        map.set(entry.id, entry);
      }
    }
    for (const item of paged.items) {
      if (!deleted.has(item.id)) {
        // Capture acknowledgements bridge pending history; once a row is
        // fetched, its server state supersedes that initial snapshot.
        map.set(item.id, item);
      }
    }
    if (linkedEntry && !deleted.has(linkedEntry.id)) map.set(linkedEntry.id, linkedEntry);
    return [...map.values()];
  }, [linkedEntry, optimisticEntries, paged.items]);

  const linkedStatus = linkedEntry && entries.find(entry => entry.id === linkedId)?.status;
  useEffect(() => {
    if (linkedStatus === 'needs_review') setShowNeedsReview(true);
    if (linkedStatus === 'filed' || linkedStatus === 'corrected') setShowFiled(true);
    if (linkedStatus === 'done') setShowDone(true);
  }, [linkedId, linkedStatus]);

  const linkedSectionVisible = {
    needs_review: showNeedsReview, done: showDone, filed: showFiled, corrected: showFiled,
  }[linkedStatus] ?? true;
  useEffect(() => {
    if (linkedStatus && linkedSectionVisible) linkedRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [linkedId, linkedStatus, linkedSectionVisible]);

  const linkedRowProps = (entry) => linkedStatus && entry.id === linkedId
    ? { ref: linkedRowRef, 'aria-current': 'true' } : {};
  const linkedHighlight = (entry) => linkedStatus && entry.id === linkedId
    ? 'scroll-m-4 ring-2 ring-inset ring-port-accent' : '';

  const loadedEntriesRef = useRef(entries);
  loadedEntriesRef.current = entries;
  const entryReadsRef = useRef(new Map());

  const applyLinkedEntry = useCallback((id, entry) => {
    const result = { id, entry: visibleLinkedEntry(id, entry) };
    const request = linkedRequestRef.current;
    if (request?.id === id && !request.controller.signal.aborted) {
      request.controller.abort();
      setLinkedRead(result);
    } else {
      setLinkedRead(read => read?.id === id ? result : read);
    }
  }, []);

  const applyEntry = useCallback((entry) => {
    if (!entry?.id || deletedIdsRef.current.has(entry.id)) return;
    // A confirmed mutation supersedes any earlier targeted read for this row.
    entryReadsRef.current.delete(entry.id);
    applyLinkedEntry(entry.id, entry);
    paged.setItems(items => items.map(item => item.id === entry.id ? entry : item));
    setOptimisticEntries(items => items.map(item => item.id === entry.id ? entry : item));
  }, [applyLinkedEntry, paged.setItems]);

  // Listen for reconnect to reconcile missed events
  useEffect(() => {
    const handleConnect = () => {
      paged.refreshFirst();
    };
    const stopReconcile = subscribeSocketReconcile(handleConnect);
    return () => stopReconcile();
  }, [paged.refreshFirst]);

  // Listen for background classification results
  useEffect(() => {
    let active = true;
    const handleClassified = async (data) => {
      const entryId = data.entryId;
      // The socket frame carries no capture title; a loaded row's read supplies it.
      let title = '';
      if (entryId && !deletedIdsRef.current.has(entryId) && loadedEntriesRef.current.some(entry => entry.id === entryId)) {
        const request = {};
        entryReadsRef.current.set(entryId, request);
        try {
          const entry = await getBrainInboxEntry(entryId, { silent: true });
          if (!active || entryReadsRef.current.get(entryId) !== request) return;
          if (entry.id !== entryId) throw new Error('Inbox entry did not match the classification');
          applyEntry(entry);
          title = entry.classification?.title || '';
        } catch (err) {
          if (!active || entryReadsRef.current.get(entryId) !== request) return;
          entryReadsRef.current.delete(entryId);
          toast.error(err.message || 'Failed to refresh classified entry');
          paged.refreshFirst();
          onRefresh?.();
          return;
        }
      }
      if (!active) return;
      if (data.status === 'filed') {
        toast.success(title ? `Classified as ${data.destination}: ${title}` : `Classified as ${data.destination}`);
      } else if (data.error) {
        toast.error(`Classification failed: ${data.error}`);
      } else {
        toast(needsReviewMessage(data), { icon: '🤔' });
      }
      paged.refreshFirst();
      onRefresh?.();
    };

    const stopBrainClassified = subscribeSocketEvent('brain:classified', handleClassified);
    return () => { active = false; stopBrainClassified(); };
  }, [applyEntry, paged.refreshFirst, onRefresh]);

  // Sends one capture. `payload` is the immutable request the submit built
  // (text, note, creative flag, repo-intake options) so a Retry re-sends exactly
  // what the user submitted, not whatever the composer holds now. A rejection
  // keeps the payload in a persistent "Not saved" row (`failedId` refreshes the
  // row a Retry came from instead of stacking a second one).
  const sendCapture = async (payload, { failedId } = {}) => {
    const tempId = `_pending_${++tempIdCounter.current}`;
    setOptimisticEntries(prev => [{
      id: tempId,
      capturedText: payload.text,
      status: 'classifying',
      capturedAt: new Date().toISOString(),
      ...(payload.creative ? { creative: true } : {})
    }, ...prev]);

    const captureOptions = { creative: payload.creative, repoIntake: payload.repoIntake };
    if (payload.note) captureOptions.note = payload.note;
    const result = await captureBrainThought(payload.text, undefined, undefined, captureOptions, { silent: true }).catch(err => {
      const message = err.message || 'Failed to capture thought';
      toast.error(message);
      setOptimisticEntries(prev => prev.filter(e => e.id !== tempId));
      failedCaptures.fail(payload, message, failedId);
      return null;
    });
    if (!result) return;

    if (failedId) failedCaptures.discard(failedId);
    if (result.inboxLog) {
      setOptimisticEntries(prev => prev.map(e => e.id === tempId ? result.inboxLog : e));
    } else {
      setOptimisticEntries(prev => prev.filter(e => e.id !== tempId));
    }
    paged.refreshFirst();
    // A capture that was just a URL is filed to Links synchronously — no
    // brain:classified event follows, so announce the outcome here.
    if (result.link) toast.success(result.message || 'Saved to Links');
    onRefresh?.();
  };

  const studyOverLimit = !!repoIntake.repo && repoIntake.options.learn && repoIntake.studyContextOverLimit;
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (studyOverLimit) return;
    const text = inputText.trim();
    if (!text) return;
    if (inputIsUrl && isTextOverLimit(linkNote, NOTE_LIMIT)) return;
    const note = inputIsUrl ? linkNote.trim() : '';

    // Guard against rapid double-clicks before React flushes the cleared input
    const lastText = inputRef.current?.dataset.lastSubmit;
    if (lastText === text) return;
    if (inputRef.current) inputRef.current.dataset.lastSubmit = text;

    // The server files a URL to Links regardless of the sticky Creative flag;
    // dropping it here keeps the optimistic entry matching what gets stored.
    // `intakeFor` re-derives from the submitted text, so a sticky tick can't ride
    // along on a capture that is no longer a repo URL.
    const payload = Object.freeze({
      text,
      note,
      creative: creative && !inputIsUrl,
      repoIntake: repoIntake.intakeFor(text),
    });
    // The note and study brief now live in the payload, so they clear with the
    // composer rather than on acknowledgement (which could wipe the next draft's).
    setInputText('');
    setLinkNote('');
    repoIntake.setStudyContext('');
    await sendCapture(payload);
    if (inputRef.current) inputRef.current.dataset.lastSubmit = '';
  };

  const handleRetryFailed = (failure, text) => {
    if (!failedCaptures.markRetrying(failure.id)) return;
    return sendCapture({ ...failure.payload, text }, { failedId: failure.id });
  };

  const handleResolve = async (entryId, destination) => {
    const result = await resolveBrainReview(entryId, destination, undefined, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to resolve');
      return null;
    });

    if (result) {
      applyEntry(result.inboxLog || result);
      toast.success(`Filed to ${destination}`);
      paged.refreshFirst();
      onRefresh?.();
    }
  };

  const handleRetry = async (entryId) => {
    if (retryingId) return;
    setRetryingId(entryId);
    const result = await retryBrainClassification(entryId, undefined, undefined, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to retry');
      return null;
    });
    setRetryingId(null);

    if (result) {
      applyEntry(result.inboxLog || result);
      toast.success(result.message || 'Reclassified');
      paged.refreshFirst();
      onRefresh?.();
    }
  };

  const handleFix = async (entryId) => {
    if (!fixDestination) {
      toast.error('Select a destination');
      return;
    }

    const result = await fixBrainClassification(entryId, fixDestination, undefined, undefined, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to fix');
      return null;
    });

    if (result) {
      applyEntry(result.inboxLog || result);
      toast.success(`Moved to ${fixDestination}`);
      setFixingId(null);
      setFixDestination('');
      paged.refreshFirst();
      onRefresh?.();
    }
  };

  const handleEdit = (entry) => {
    setEditingId(entry.id);
    setEditText(entry.capturedText);
  };

  const handleSaveEdit = async (entryId) => {
    if (!editText.trim()) {
      toast.error('Text cannot be empty');
      return;
    }

    const result = await updateBrainInboxEntry(entryId, editText.trim(), { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to update');
      return null;
    });

    if (result) {
      applyEntry(result.inboxLog || result);
      toast.success('Entry updated');
      setEditingId(null);
      setEditText('');
      paged.refreshFirst();
      onRefresh?.();
    }
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditText('');
  };

  const handleDelete = async (entryId) => {
    deletedIdsRef.current.add(entryId);
    entryReadsRef.current.delete(entryId);
    setOptimisticEntries(prev => prev.filter(e => e.id !== entryId));
    let failed = false;
    await deleteBrainInboxEntry(entryId, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to delete');
      failed = true;
    });
    if (failed) {
      deletedIdsRef.current.delete(entryId);
      return;
    }

    applyLinkedEntry(entryId, null);
    toast.success('Entry deleted');
    setConfirmingDeleteId(null);
    paged.refreshFirst();
    onRefresh?.();
  };

  const handleMarkDone = async (entryId) => {
    const result = await markBrainInboxDone(entryId, { silent: true }).catch(err => {
      toast.error(err.message || 'Failed to mark done');
      return null;
    });

    if (result) {
      applyEntry(result.inboxLog || result);
      toast.success('Marked as done');
      paged.refreshFirst();
      onRefresh?.();
    }
  };

  const handleVoiceTranscript = useCallback((text) => {
    setInputText(prev => prev ? `${prev} ${text}` : text);
  }, []);

  const classifyingEntries = entries.filter(e => e.status === 'classifying');
  const needsReviewEntries = entries.filter(e => e.status === 'needs_review');
  const filedEntries = entries.filter(e => e.status === 'filed' || e.status === 'corrected');
  const doneEntries = entries.filter(e => e.status === 'done');
  const errorEntries = entries.filter(e => e.status === 'error');

  // Creative notes the user flagged at capture, not yet marked done and not yet
  // consumed by a committed catalog ingest — the pool the "Send to Catalog" batch
  // action draws from. `sentToCatalogAt` (stamped on commit, not navigation)
  // drops a note out so it can't be accidentally re-sent. Pending (optimistic)
  // entries are excluded so we never ship a thought the server hasn't confirmed.
  const creativeEntries = entries.filter(
    e => e.creative && e.status !== 'done' && !e.sentToCatalogAt && !String(e.id).startsWith('_pending_')
  );
  // Batch-send creative notes into the catalog ingest flow. We hand the combined
  // text plus the source note ids to /catalog/ingest (router state) where the
  // user runs extract→review→commit — turning loose creative thoughts into typed
  // catalog ingredients. On commit the catalog page stamps these ids consumed.
  const handleSendCreativeToCatalog = () => {
    if (!creativeEntries.length) return;
    const rawText = creativeEntries
      .map(e => e.capturedText)
      .filter(Boolean)
      .join('\n\n---\n\n');
    const creativeNoteIds = creativeEntries.map(e => e.id);
    const prefill = {
      title: 'Creative notes from Brain',
      rawText,
      creativeNoteIds,
      ...(settings?.defaultProvider ? { providerOverride: settings.defaultProvider } : {}),
      ...(settings?.defaultModel ? { modelOverride: settings.defaultModel } : {}),
    };
    navigate('/catalog/ingest', { state: { prefill } });
  };

  // Compact per-status overview rendered in the desktop rail so the page reads
  // as a dashboard rather than a centered document.
  const overviewStats = [
    { label: 'Needs review', value: serverCounts?.needs_review ?? needsReviewEntries.length, className: 'text-port-warning' },
    { label: 'Classifying', value: serverCounts?.classifying ?? classifyingEntries.length, className: 'text-port-accent' },
    { label: 'Filed', value: serverCounts ? ((serverCounts.filed || 0) + (serverCounts.corrected || 0)) : filedEntries.length, className: 'text-port-success' },
    { label: 'Done', value: serverCounts?.done ?? doneEntries.length, className: 'text-gray-400' },
    { label: 'Errors', value: serverCounts?.error ?? errorEntries.length, className: 'text-port-error' }
  ];

  return (
    // Full-bleed dashboard grid: capture form spans the top, filed/done entries
    // fill the main column, and a persistent stats + Needs-Review rail sits on
    // the right when the container fits. In narrow containers it collapses to a single column (mobile flow:
    // form → Needs Review → entries).
    <div className="@container/inbox min-w-0">
    <div className="grid grid-cols-1 @5xl/inbox:grid-cols-[minmax(0,1fr)_360px] gap-4 content-start">
      {/* Capture input — spans both columns */}
      <form onSubmit={handleSubmit} className="@5xl/inbox:col-span-2">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={inputRef}
            type="text"
            value={inputText}
            onChange={(e) => {
              const value = e.target.value;
              setInputText(value);
              if (!parseBareUrl(value)) setLinkNote('');
            }}
            placeholder="One thought at a time..."
            aria-label="New inbox thought"
            className="min-w-0 basis-full @lg/inbox:basis-0 flex-1 px-4 py-3 bg-port-card border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
          />
          <div className="min-w-0 max-w-full"><VoiceCapture onTranscript={handleVoiceTranscript} /></div>
          <button
            type="button"
            onClick={() => setCreative(v => !v)}
            aria-pressed={creative}
            aria-label="Toggle creative capture mode"
            disabled={inputIsUrl}
            className={`shrink-0 min-w-11 min-h-11 justify-center px-3 py-3 rounded-lg border transition-colors flex items-center gap-1.5 text-sm disabled:opacity-40 disabled:cursor-not-allowed ${creative
              ? 'bg-port-accent-2/20 text-port-accent-2 border-port-accent-2/40'
              : 'bg-port-card text-gray-400 border-port-border hover:text-gray-200'}`}
            title={inputIsUrl
              ? 'URLs are saved as links, not creative ideas'
              : 'Creative mode: flag captures as creative ideas you can send to the Catalog'}
          >
            <Sparkles className="w-4 h-4" />
            <span className="hidden sm:inline">Creative</span>
          </button>
          <button
            type="submit"
            disabled={studyOverLimit || !inputText.trim() || (inputIsUrl && isTextOverLimit(linkNote, NOTE_LIMIT))}
            className="shrink-0 min-w-11 min-h-11 justify-center px-4 py-3 bg-port-accent hover:bg-port-accent/80 text-white rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            title="Capture thought" aria-label="Capture thought"
          >
            <Send className="w-5 h-5" />
          </button>
        </div>
        {inputIsUrl && (
          <div className="mt-3">
            <label htmlFor="inbox-link-note" className="block text-xs text-gray-400 mb-1">
              Why are you saving this link? <span className="text-gray-600">(optional)</span>
            </label>
            <LimitedTextarea
              id="inbox-link-note"
              rows={2}
              limit={NOTE_LIMIT}
              value={linkNote}
              onChange={(e) => setLinkNote(e.target.value)}
              placeholder="e.g. Read later, share with the team, or turn into a future task"
              className="w-full px-3 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm resize-y placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
            />
          </div>
        )}
        <p className="mt-2 text-xs text-gray-500">
          Capture a thought — type or use the mic. AI will classify and route it automatically.
          {inputIsUrl && (repoIntake.repo
            ? <span className="text-cyan-400"> That&rsquo;s a repository — it will be saved to Links and cloned.</span>
            : <span className="text-cyan-400"> That&rsquo;s a URL — it will be saved to Links.</span>)}
          {!inputIsUrl && creative && <span className="text-port-accent-2"> Creative mode on — captures are flagged for the Catalog.</span>}
          {settings?.confidenceThreshold && (
            <span> Confidence threshold: {Math.round(settings.confidenceThreshold * 100)}%</span>
          )}
        </p>
        <RepoIntakeOptions
          idPrefix="inbox-capture-repo"
          {...repoIntake}
        />
        <FailedCaptureList
          idPrefix="inbox-failed-capture"
          failures={failedCaptures.failures}
          getText={(f) => f.payload.text}
          getNote={(f) => f.payload.note}
          onRetry={handleRetryFailed}
          onDiscard={failedCaptures.discard}
        />
      </form>

      {/* Creative batch action — appears once any captured note is flagged
          creative. Sends them all into the catalog ingest review in one hop. */}
      {creativeEntries.length > 0 && (
        <div className="@5xl/inbox:col-span-2 flex flex-col items-start @sm/inbox:flex-row @sm/inbox:items-center justify-between gap-3 p-3 bg-port-accent-2/10 border border-port-accent-2/30 rounded-lg">
          <span className="text-sm text-port-accent-2 flex items-center gap-2">
            <Sparkles className="w-4 h-4 flex-shrink-0" />
            {creativeEntries.length} creative {creativeEntries.length === 1 ? 'note' : 'notes'} ready to become catalog ingredients
          </span>
          <button
            type="button"
            onClick={handleSendCreativeToCatalog}
            className="px-3 py-1.5 pointer-coarse:min-h-11 pointer-coarse:px-4 bg-port-accent-2/20 hover:bg-port-accent-2/30 text-port-accent-2 border border-port-accent-2/40 rounded-lg text-sm transition-colors flex items-center gap-1.5 flex-shrink-0"
          >
            <Library className="w-4 h-4" /> Send to Catalog
          </button>
        </div>
      )}

      {/* Needs Review rail — right column on xl+, first after the form on mobile.
          Capped to the viewport and given its own scroll on xl+ so a long
          Needs-Review queue stays reachable instead of growing past the fold
          (the very problem #1173 set out to fix). */}
      <div className="flex flex-col gap-4 @5xl/inbox:col-start-2 @5xl/inbox:row-start-2 @5xl/inbox:sticky @5xl/inbox:top-0 @5xl/inbox:self-start @5xl/inbox:max-h-[calc(100dvh-7rem)] @5xl/inbox:overflow-y-auto">
        {/* Overview stats — desktop rail only (counts also live in the page header) */}
        <div className="hidden @5xl/inbox:block p-3 bg-port-card border border-port-border rounded-lg">
          <div className="flex items-center justify-between mb-3">
            <span className="text-sm font-medium text-gray-300">Overview</span>
            <button
              type="button"
              onClick={() => { paged.refreshFirst(); onRefresh?.(); }}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white transition-colors"
              title="Refresh inbox"
              aria-label="Refresh inbox"
            >
              <RefreshCw size={14} />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            {overviewStats.map(stat => (
              <div key={stat.label} className="flex items-baseline justify-between gap-2">
                <span className="text-xs text-gray-500">{stat.label}</span>
                <span className={`text-sm font-semibold ${stat.className}`}>{stat.value}</span>
              </div>
            ))}
          </div>
        </div>

        {!paged.loaded && paged.loading && (
          <div role="status" className="p-3 text-sm text-gray-400">
            <BrailleSpinner text="Loading inbox history" />
          </div>
        )}

        {linkedId && !linkedStatus && (
          <div role="status" className="mb-3 text-sm text-port-text-muted">
            {linkState?.failed ? (
              <>
                Could not load the linked inbox entry.
                <button type="button" className="ml-2 underline" onClick={() => setLinkRetry(value => value + 1)}>
                  Retry
                </button>
              </>
            ) : linkState || !isVoiceSourceId(linkedId) ? (
              'This inbox entry is no longer available.'
            ) : 'Loading linked inbox entry…'}
          </div>
        )}

        {/* Needs Review section */}
        {needsReviewEntries.length > 0 ? (
          <div>
            <button
              type="button"
              onClick={() => setShowNeedsReview(!showNeedsReview)}
              className="flex items-center gap-2 text-port-warning font-medium mb-2 pointer-coarse:min-h-11"
              aria-expanded={showNeedsReview}
              aria-controls="brain-inbox-needs-review"
            >
              {showNeedsReview ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <AlertCircle size={16} />
              Needs Review ({serverCounts?.needs_review ?? needsReviewEntries.length})
            </button>

            <div id="brain-inbox-needs-review" hidden={!showNeedsReview} className="space-y-2">
                {needsReviewEntries.map(entry => (
                  <div
                    key={entry.id}
                    {...linkedRowProps(entry)}
                    className={`p-3 bg-port-card border border-port-warning/30 rounded-lg ${linkedHighlight(entry)}`}
                  >
                    <div className="flex items-start justify-between gap-2 mb-2">
                      {editingId === entry.id ? (
                        <div className="flex-1 min-w-0 flex gap-2">
                          <textarea
                            aria-label="Edit item text"
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                            className="flex-1 px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm resize-none"
                            rows={3}
                            autoFocus
                          />
                          <div className="flex flex-col gap-2">
                            <button
                              onClick={() => handleSaveEdit(entry.id)}
                              className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center text-port-success hover:bg-port-success/20 rounded transition-colors"
                              title="Save changes" aria-label="Save changes"
                            >
                              <Save size={14} />
                            </button>
                            <button
                              onClick={handleCancelEdit}
                              className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-400 hover:bg-port-border/50 rounded transition-colors"
                              title="Cancel editing" aria-label="Cancel editing"
                            >
                              <X size={14} />
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="text-white flex-1 min-w-0 break-words">{entry.capturedText}</p>
                          <div className="flex gap-2">
                            <button
                              onClick={() => handleEdit(entry)}
                              className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-400 hover:text-white transition-colors"
                              title="Edit text" aria-label="Edit text"
                            >
                              <Edit2 size={14} />
                            </button>
                            <button
                              onClick={() => setConfirmingDeleteId(entry.id)}
                              className="p-1 min-h-[44px] min-w-[44px] flex items-center justify-center text-gray-400 hover:text-port-error transition-colors"
                              title="Delete entry" aria-label="Delete entry"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </>
                      )}
                      <span className="text-xs text-gray-500 whitespace-nowrap">
                        {timeAgo(entry.capturedAt)}
                      </span>
                    </div>

                    {entry.classification?.cleanedUp && entry.classification.cleanedUp !== entry.capturedText && (
                      <p className="text-sm text-gray-300 mb-2 pl-3 border-l-2 border-port-accent/30">
                        {entry.classification.cleanedUp}
                      </p>
                    )}

                    {entry.classification?.thoughts && (
                      <p className="text-xs text-port-accent/70 italic mb-2">
                        {entry.classification.thoughts}
                      </p>
                    )}

                    {entry.classification?.reasons && (
                      <p className="text-xs text-gray-500 mb-2">
                        {entry.classification.reasons.join(' • ')}
                      </p>
                    )}

                    {confirmingDeleteId === entry.id ? (
                      <InlineConfirmRow
                        question="Delete this entry? This cannot be undone."
                        confirmTitle="Confirm delete"
                        cancelTitle="Cancel delete"
                        onConfirm={() => handleDelete(entry.id)}
                        onCancel={() => setConfirmingDeleteId(null)}
                      />
                    ) : editingId !== entry.id && (
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs text-gray-500">Route to:</span>
                        {MANUAL_DESTINATIONS.map(dest => {
                          const destInfo = DESTINATIONS[dest];
                          const Icon = destInfo.icon;
                          return (
                            <button
                              key={dest}
                              onClick={() => handleResolve(entry.id, dest)}
                              className={`flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border ${destInfo.color} hover:opacity-80 transition-opacity`}
                              title={`Route to ${destInfo.label}`}
                            >
                              <Icon size={12} />
                              {destInfo.label}
                            </button>
                          );
                        })}
                        <button
                          onClick={() => handleMarkDone(entry.id)}
                          className="flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-400 hover:text-port-success transition-colors"
                          title="Mark as done without filing"
                        >
                          <CheckCheck size={12} />
                          Done
                        </button>
                        <button
                          onClick={() => handleRetry(entry.id)}
                          disabled={retryingId === entry.id}
                          className={`flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border transition-colors ${retryingId === entry.id ? 'text-gray-600 cursor-not-allowed' : 'text-gray-400 hover:text-white'}`}
                          title="Retry AI classification"
                        >
                          <RefreshCw size={12} className={retryingId === entry.id ? 'animate-spin' : ''} />
                          {retryingId === entry.id ? 'Classifying...' : 'Retry AI'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </div>
        ) : (
          <div className="hidden @5xl/inbox:flex items-center gap-2 p-3 bg-port-card border border-port-border rounded-lg text-sm text-gray-500">
            <CheckCircle size={16} className="text-port-success" />
            {paged.loaded ? 'Nothing needs review.' : 'Review counts pending.'}
          </div>
        )}
      </div>

      {/* Main entries column */}
      <div className="flex flex-col min-w-0 @5xl/inbox:col-start-1 @5xl/inbox:row-start-2">
        {/* Classifying section */}
        {classifyingEntries.length > 0 && (
          <div className="mb-4">
            <div className="flex items-center gap-2 text-port-accent font-medium mb-2">
              <Brain size={16} className="animate-pulse" />
              Classifying ({classifyingEntries.length})
            </div>
            <div className="space-y-2">
              {classifyingEntries.map(entry => (
                <div
                  key={entry.id}
                  {...linkedRowProps(entry)}
                  className={`p-3 bg-port-card border border-port-accent/30 rounded-lg ${linkedHighlight(entry)}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-white flex-1 min-w-0 break-words">{entry.capturedText}</p>
                    <div className="flex items-center gap-2">
                      <BrailleSpinner />
                      <span className="text-xs text-gray-500 whitespace-nowrap">
                        {timeAgo(entry.capturedAt)}
                      </span>
                    </div>
                  </div>
                  <p className="text-xs text-port-accent mt-1">AI is classifying this thought...</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Error entries */}
        {errorEntries.length > 0 && (
          <div role="status" className="mb-4">
            <div className="text-port-error font-medium mb-2 flex items-center gap-2">
              <AlertCircle size={16} />
              Errors ({errorEntries.length})
            </div>
            <div className="space-y-2">
              {errorEntries.map(entry => (
                <div
                  key={entry.id}
                  {...linkedRowProps(entry)}
                  className={`p-3 bg-port-card border border-port-error/30 rounded-lg ${linkedHighlight(entry)}`}
                >
                  <div className="flex items-start justify-between gap-2 mb-1">
                    {editingId === entry.id ? (
                      <div className="flex-1 min-w-0 flex gap-2">
                        <textarea
                          aria-label="Edit item text"
                          value={editText}
                          onChange={(e) => setEditText(e.target.value)}
                          className="flex-1 px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm resize-none"
                          rows={3}
                          autoFocus
                        />
                        <div className="flex flex-col gap-2">
                          <button
                            onClick={() => handleSaveEdit(entry.id)}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-success hover:bg-port-success/20 rounded transition-colors"
                            title="Save changes" aria-label="Save changes"
                          >
                            <Save size={14} />
                          </button>
                          <button
                            onClick={handleCancelEdit}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:bg-port-border/50 rounded transition-colors"
                            title="Cancel editing" aria-label="Cancel editing"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-white flex-1 min-w-0 break-words">{entry.capturedText}</p>
                        <div className="flex gap-2">
                          <button
                            onClick={() => handleEdit(entry)}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-white transition-colors"
                            title="Edit text" aria-label="Edit text"
                          >
                            <Edit2 size={14} />
                          </button>
                          <button
                            onClick={() => setConfirmingDeleteId(entry.id)}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-error transition-colors"
                            title="Delete entry" aria-label="Delete entry"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                  <p className="text-xs text-port-error mb-2">{entry.error?.message || 'Unknown error'}</p>
                  {confirmingDeleteId === entry.id ? (
                    <InlineConfirmRow
                      question="Delete this entry? This cannot be undone."
                      confirmTitle="Confirm delete"
                      cancelTitle="Cancel delete"
                      onConfirm={() => handleDelete(entry.id)}
                      onCancel={() => setConfirmingDeleteId(null)}
                    />
                  ) : editingId !== entry.id && (
                    <button
                      onClick={() => handleRetry(entry.id)}
                      disabled={retryingId === entry.id}
                      className={`flex items-center gap-1 px-2 py-1 text-xs rounded border border-port-border transition-colors ${retryingId === entry.id ? 'text-gray-600 cursor-not-allowed' : 'text-gray-400 hover:text-white'}`}
                      title="Retry AI classification"
                    >
                      <RefreshCw size={12} className={retryingId === entry.id ? 'animate-spin' : ''} />
                      {retryingId === entry.id ? 'Classifying...' : 'Retry'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Filed entries */}
        <div>
          <button
            type="button"
            onClick={() => setShowFiled(!showFiled)}
            className="inline-flex items-center gap-2 text-port-success font-medium mb-2 pointer-coarse:min-h-11"
            aria-expanded={showFiled}
            aria-controls="brain-inbox-filed"
          >
            {showFiled ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <CheckCircle size={16} />
            Filed ({filedEntries.length})
          </button>

          <div id="brain-inbox-filed" hidden={!showFiled} className="space-y-2">
              {filedEntries.map(entry => {
                const destInfo = destinationInfo(entry);
                const DestIcon = destInfo.icon;
                const confidence = entry.classification?.confidence;
                const isCorrected = entry.status === 'corrected';

                return (
                  <div
                    key={entry.id}
                    {...linkedRowProps(entry)}
                    className={`p-3 bg-port-card border rounded-lg ${linkedHighlight(entry)} ${
                      isCorrected ? 'border-blue-500/30' : 'border-port-border'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 mb-2">
                      <div className="flex-1 min-w-0 break-words">
                        <p className="text-white">
                          {entry.creative && (
                            <Sparkles className="inline w-3.5 h-3.5 text-port-accent-2 mr-1.5 -mt-0.5" aria-label="Creative note" />
                          )}
                          {entry.capturedText}
                        </p>
                        {entry.classification?.cleanedUp && entry.classification.cleanedUp !== entry.capturedText && (
                          <p className="text-sm text-gray-300 mt-1 pl-3 border-l-2 border-port-accent/30">
                            {entry.classification.cleanedUp}
                          </p>
                        )}
                        {entry.classification?.title && (
                          <p className="text-sm text-gray-400 mt-1">
                            → {entry.classification.title}
                          </p>
                        )}
                        {entry.classification?.thoughts && (
                          <p className="text-xs text-port-accent/70 italic mt-1">
                            {entry.classification.thoughts}
                          </p>
                        )}
                      </div>
                      <div className="flex gap-1">
                        <button
                          onClick={() => setConfirmingDeleteId(entry.id)}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-400 hover:text-port-error transition-colors"
                          title="Delete entry" aria-label="Delete entry"
                        >
                          <Trash2 size={14} />
                        </button>
                        <span className="text-xs text-gray-500 whitespace-nowrap">
                          {timeAgo(entry.capturedAt)}
                        </span>
                      </div>
                    </div>

                    {confirmingDeleteId === entry.id && (
                      <InlineConfirmRow
                        question="Delete this entry? This cannot be undone."
                        className="mb-2"
                        confirmTitle="Confirm delete"
                        cancelTitle="Cancel delete"
                        onConfirm={() => handleDelete(entry.id)}
                        onCancel={() => setConfirmingDeleteId(null)}
                      />
                    )}

                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`flex items-center gap-1 px-2 py-1 text-xs rounded border ${destInfo.color}`}>
                        <DestIcon size={12} />
                        {destInfo.label}
                      </span>

                      <ConfidenceBadge confidence={confidence} />

                      {isCorrected && (
                        <span className="text-xs text-blue-400">
                          (corrected from {entry.correction?.previousDestination})
                        </span>
                      )}

                      {entry.filed?.destinationId && (
                        <button
                          onClick={() => navigate(filedRecordHref(entry.filed))}
                          className="flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                          title={filedRecordTitle(entry.filed)}
                        >
                          <ExternalLink size={12} />
                          View
                        </button>
                      )}

                      {/* Done button */}
                      <button
                        onClick={() => handleMarkDone(entry.id)}
                        className="flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-400 hover:text-port-success transition-colors"
                        title="Mark as done"
                      >
                        <CheckCheck size={12} />
                        Done
                      </button>

                      {/* Fix button */}
                      {fixingId === entry.id ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            aria-label="Fix destination"
                            value={fixDestination}
                            onChange={(e) => setFixDestination(e.target.value)}
                            className="min-h-[44px] min-w-[44px] px-2 py-1 text-xs bg-port-bg border border-port-border rounded text-white"
                            title="Select new destination"
                          >
                            <option value="">Select...</option>
                            {MANUAL_DESTINATIONS
                              .filter(d => d !== entry.filed?.destination)
                              .map(d => (
                                <option key={d} value={d}>{DESTINATIONS[d].label}</option>
                              ))}
                          </select>
                          <button
                            onClick={() => handleFix(entry.id)}
                            className="min-h-[44px] min-w-[44px] px-2 py-1 text-xs rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30"
                            title="Move to selected destination"
                          >
                            Move
                          </button>
                          <button
                            onClick={() => { setFixingId(null); setFixDestination(''); }}
                            className="min-h-[44px] min-w-[44px] px-2 py-1 text-xs text-gray-400 hover:text-white"
                            title="Cancel fix"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setFixingId(entry.id)}
                          className="flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                          title="Fix/move to different destination"
                        >
                          <Edit2 size={12} />
                          Fix
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              {filedEntries.length === 0 && (
                <p className="text-gray-500 text-sm">{paged.loaded ? 'No filed entries yet. Start capturing thoughts above.' : 'Inbox history is not available yet. You can capture thoughts above.'}</p>
              )}
          </div>
        </div>

        {/* Done entries */}
        {doneEntries.length > 0 && (
          <div className="mt-4">
            <button
              type="button"
              onClick={() => setShowDone(!showDone)}
              className="inline-flex items-center gap-2 text-gray-400 font-medium mb-2 pointer-coarse:min-h-11"
              aria-expanded={showDone}
              aria-controls="brain-inbox-done"
            >
              {showDone ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <CheckCheck size={16} />
              Done ({doneEntries.length})
            </button>

            <div id="brain-inbox-done" hidden={!showDone} className="space-y-2">
                {doneEntries.map(entry => {
                  const destInfo = destinationInfo(entry);
                  const DestIcon = destInfo.icon;

                  return (
                    <div
                      key={entry.id}
                      {...linkedRowProps(entry)}
                      className={`p-3 bg-port-card border border-port-border/50 rounded-lg opacity-60 ${linkedHighlight(entry)}`}
                    >
                      <div className="flex items-start justify-between gap-2 mb-2">
                        <div className="flex-1 min-w-0 break-words">
                          <p className="text-gray-400 line-through">{entry.capturedText}</p>
                          {entry.classification?.title && (
                            <p className="text-sm text-gray-500 mt-1">
                              → {entry.classification.title}
                            </p>
                          )}
                        </div>
                        <div className="flex gap-1">
                          <button
                            onClick={() => setConfirmingDeleteId(entry.id)}
                            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors"
                            title="Delete entry" aria-label="Delete entry"
                          >
                            <Trash2 size={14} />
                          </button>
                          <span className="text-xs text-gray-600 whitespace-nowrap">
                            {timeAgo(entry.doneAt || entry.capturedAt)}
                          </span>
                        </div>
                      </div>

                      {confirmingDeleteId === entry.id && (
                        <InlineConfirmRow
                          question="Delete this entry? This cannot be undone."
                          className="mb-2"
                          confirmTitle="Confirm delete"
                          cancelTitle="Cancel delete"
                          onConfirm={() => handleDelete(entry.id)}
                          onCancel={() => setConfirmingDeleteId(null)}
                        />
                      )}

                      <div className="flex items-center gap-2">
                        <span className={`flex items-center gap-1 px-2 py-1 text-xs rounded border ${destInfo.color}`}>
                          <DestIcon size={12} />
                          {destInfo.label}
                        </span>
                        {entry.filed?.destinationId && (
                          <button
                            onClick={() => navigate(filedRecordHref(entry.filed))}
                            className="flex items-center gap-1 px-2 py-1 text-xs rounded border border-port-border text-gray-500 hover:text-white transition-colors"
                            title={filedRecordTitle(entry.filed)}
                          >
                            <ExternalLink size={12} />
                            View
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
            </div>
          </div>
        )}

        {/* Infinite Scroll Footer */}
        <InfiniteScrollFooter
          hasMore={paged.hasMore}
          loading={paged.loading}
          error={paged.error}
          onLoadMore={paged.loadMore}
        />
      </div>
    </div>
    </div>
  );
}
