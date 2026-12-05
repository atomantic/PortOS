/**
 * Pipeline — Manuscript Editor.
 *
 * Full-bleed two-pane workspace (`/pipeline/series/:seriesId/manuscript`) that
 * makes the "Finish the draft" pass actionable, with editorial feedback shown
 * IN CONTEXT inside the manuscript instead of read out of a disconnected list:
 *   - Left  : the whole series manuscript, one section per issue in story order.
 *             The series "manuscript" is virtual — one chosen stage per issue
 *             (comicScript ▸ teleplay ▸ prose). Two viewing modes (toggle in the
 *             header, persisted): "Live" keeps each section editable with
 *             Grammarly-style underlines under anchored notes (click → popover);
 *             "Review" shows read-only annotated prose with click-to-expand
 *             cards and an Edit toggle per section.
 *   - Right : a navigable/filterable INDEX of editorial comments — click a row
 *             to reveal + open that note in the manuscript.
 *   The open note's card carries a ‹ N of M › stepper over every open note (in
 *   story/anchor order), and resolving a note (Accept/Dismiss) auto-advances to
 *   the next one — triaging a long review pass is one action per note, with no
 *   scrolling back to the sidebar in between.
 *   An "Impact preview" button shows a hunked before/after diff (unchanged
 *   context collapsed, word-level highlights) of how the selected fixes change
 *   the whole manuscript, with an "Accept all" that applies them in bulk.
 *
 * Data: GET /pipeline/series/:id/manuscript (sections) + .../manuscript/review
 * (comments). Section saves reuse PATCH /pipeline/issues/:id; fixes go through
 * the manuscript-review fix/accept routes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import {
  ArrowLeft, Loader2, Sparkles, FileText, Star, ClipboardCheck, Layers, PencilLine, BookOpen, GitCompare, Volume2, X,
} from '../components/icons';
import { formatManuscript } from '../lib/manuscriptFormat';
import toast from '../components/ui/Toast';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { usePipelineProgress } from '../hooks/usePipelineProgress';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import { filterGenerationModels } from '../lib/localModelHeuristics';
import { mergeModelLists } from '../lib/providers/providerModels';
import { localBackendForProvider } from '../lib/providers/providerEndpoints';
import { modelOptionLabel } from '../lib/providers/providerContextWindows';
import ProviderModelSelector from '../components/ProviderModelSelector';
import useLocalModels from '../hooks/useLocalModels';
import useMounted from '../hooks/useMounted';
import { locateAnchors } from '../lib/manuscriptAnchors';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import { pluralize } from '../lib/textUtils';
import ManuscriptLiveSection from '../components/pipeline/manuscript/ManuscriptLiveSection';
import AnnotatedManuscriptSection from '../components/pipeline/manuscript/AnnotatedManuscriptSection';
import ManuscriptCommentIndex from '../components/pipeline/manuscript/ManuscriptCommentIndex';
import ManuscriptIssueTabs from '../components/pipeline/manuscript/ManuscriptIssueTabs';
import ManuscriptImpactPreview from '../components/pipeline/manuscript/ManuscriptImpactPreview';
import ManuscriptReadAloud from '../components/pipeline/manuscript/ManuscriptReadAloud';
import { MANUSCRIPT_TYPES, STAGE_LABEL } from '../components/pipeline/manuscript/constants';
import { acceptedSectionsOf } from '../components/pipeline/manuscript/ManuscriptCommentCard';
import {
  getPipelineSeries,
  updatePipelineSeries,
  getPipelineManuscript,
  getPipelineManuscriptReview,
  savePipelineManuscriptSection,
  reformatPipelineManuscriptText,
  restorePipelineStageVersion,
  analyzePipelineManuscriptCompleteness,
  startPipelineManuscriptCompleteness,
  cancelPipelineManuscriptCompleteness,
  getPipelineManuscriptCompletenessStatus,
  pipelineManuscriptCompletenessSseUrl,
} from '../services/apiPipeline.js';
import { getProviders } from '../services/apiProviders.js';

// Stable empty array so sections that gain no comments/spans don't get a fresh
// `[]` identity every render.
const EMPTY = [];

const VIEW_MODE_KEY = 'portos.manuscript.viewMode';
const initialViewMode = () => (safeReadStorage(VIEW_MODE_KEY) === 'review' ? 'review' : 'live');

// A section's saved-content key. Includes the stage so switching formats can't
// compare a teleplay draft against the prose baseline.
const baselineKey = (section) => `${section.issueId}:${section.stageId}`;

// Has this section drifted from what the server last confirmed? `has` first:
// an un-seeded key means "we don't know the saved text yet", NOT "unsaved" —
// without that gate every section reads dirty in the frame before the load
// resolves, flashing the tab badges on.
const isSectionDirty = (baselines, section) => {
  const key = baselineKey(section);
  return baselines.has(key) && baselines.get(key) !== section.content;
};

export default function PipelineManuscriptEditor() {
  const { seriesId } = useParams();
  // Series changes dispose every draft and callback; issue tabs keep this owner.
  return <SeriesManuscriptEditor key={seriesId} />;
}

function SeriesManuscriptEditor() {
  const params = useParams();
  const { seriesId } = params;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // The issue (by number) the editor is focused on — one issue per view,
  // deep-linkable at /pipeline/series/:id/manuscript/:issueNumber. Read from the
  // route splat (a single splat route, not two :param routes, so issue→issue
  // navigation reuses this component instead of remounting). null on the bare
  // /manuscript URL; a reconcile effect canonicalizes it to the first issue.
  const issueParam = params['*'];
  const activeNumber = issueParam ? Number(issueParam) : null;
  const [series, setSeries] = useState(null);
  const [sections, setSections] = useState([]);
  const [viewType, setViewType] = useState(null);          // format currently shown
  const mountedRef = useMounted();
  // Each format activation owns its callbacks, even if we later return to the
  // same format. An old card/Undo toast must not apply into a replacement view.
  const viewOwnerRef = useRef({ stageId: viewType });
  if (viewOwnerRef.current.stageId !== viewType) viewOwnerRef.current = { stageId: viewType };
  const viewOwner = viewOwnerRef.current;
  const ownsView = () => mountedRef.current && viewOwnerRef.current === viewOwner;
  const [pinnedPrimary, setPinnedPrimary] = useState(null);
  const [availableTypes, setAvailableTypes] = useState([]);
  const [comments, setComments] = useState([]);
  // Set when the editorial-review read failed, so the empty comment index is
  // not mistaken for "no findings"; cleared by any successful review read.
  const [reviewError, setReviewError] = useState(null);
  const [reviewMeta, setReviewMeta] = useState(null);
  const [freshReview, setFreshReview] = useState(false);
  // "Generate edits for every finding" — pre-builds each comment's fix during the
  // review so the diff + Accept show with no per-comment "Generate fix" call.
  // Runs through the streamed runner (per-chunk SSE progress) rather than the
  // synchronous findings-only path.
  const [generateEdits, setGenerateEdits] = useState(false);
  // SSE-gated streaming state for the generate-edits run.
  const [reviewActive, setReviewActive] = useState(false);
  const [reviewStarting, setReviewStarting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [pinning, setPinning] = useState(false);
  const [providers, setProviders] = useState([]);
  const [overrideProviderId, setOverrideProviderId] = useState('');
  const [overrideModel, setOverrideModel] = useState('');
  const [saveState, setSaveState] = useState({});
  // 'live' (Grammarly editable + underlines) | 'review' (annotated read-then-edit).
  const [viewMode, setViewMode] = useState(initialViewMode);
  // The comment whose card is open in-context (popover in Live, inline in Review).
  const [openCommentId, setOpenCommentId] = useState(null);
  // Which section (issueId) is in textarea edit mode in Review.
  const [editingIssueId, setEditingIssueId] = useState(null);
  const [showImpact, setShowImpact] = useState(false);
  const [showReadAloud, setShowReadAloud] = useState(false);
  // Per-comment fix-edit drafts, keyed by comment id and shared across every
  // place the card renders (sidebar reveal, in-context card, impact preview).
  const [fixDrafts, setFixDrafts] = useState({});
  const setCommentDraft = (commentId, entry) => {
    if (ownsView()) setFixDrafts((prev) => ({ ...prev, [commentId]: entry }));
  };
  // textarea elements keyed by issue number, for reveal-to-section scroll/focus.
  const sectionRefs = useRef(new Map());
  // Last server-confirmed content per section, as STATE so the issue tabs can
  // subscribe to unsaved-edit state (sections only persist onBlur, so a tab
  // switch away from a pending edit needs a visible cue). `baselineRef` mirrors
  // it for the handlers that read it outside the render cycle (the unload guard,
  // and the save path's synchronous no-op check) — every write goes through
  // `commitBaselines` so the ref never trails the state.
  const [baselines, setBaselines] = useState(() => new Map());
  const baselineRef = useRef(baselines);
  const commitBaselines = (next) => {
    baselineRef.current = next;
    setBaselines(next);
  };
  const seedBaselines = (list) =>
    commitBaselines(new Map((list || []).map((s) => [baselineKey(s), s.content])));
  const setBaseline = (key, content) => {
    const next = new Map(baselineRef.current);
    next.set(key, content);
    commitBaselines(next);
  };

  const patchSection = (section, fields) => {
    if (!ownsView()) return;
    setSections((prev) => prev.map((s) => (
      s.issueId === section.issueId && s.stageId === section.stageId ? { ...s, ...fields } : s
    )));
  };

  // Live mirror of `sections` so async handlers (e.g. the slow AI reformat) can
  // read the CURRENT content at resolution time and detect a mid-call edit
  // instead of clobbering it via a stale closure.
  const liveSectionsRef = useRef([]);
  liveSectionsRef.current = sections;
  const liveContentFor = (section) => liveSectionsRef.current.find((s) => s.issueId === section.issueId && s.stageId === section.stageId)?.content ?? '';

  // Issue numbers holding an unsaved edit, for the tab dirty dots. Sections save
  // onBlur, so tabbing away from a pending edit leaves it unsaved with no cue
  // unless the tab itself carries one (#3399). Also the route guard's reactive
  // dirty signal (#3995) — `baselineRef` is for handlers that read outside the
  // render cycle, and can't drive a re-evaluation on its own.
  const dirtySections = useMemo(
    () => sections.filter((s) => isSectionDirty(baselines, s)),
    [sections, baselines]
  );
  const dirtyNumbers = useMemo(
    () => new Set(dirtySections.map((s) => s.number)),
    [dirtySections]
  );

  // Guards BOTH exit doors (#3958/#3995): tab close/reload, and any in-app
  // navigation — a sidebar link, ⌘K, voice `ui_navigate`, the browser Back
  // button. This is a splat route, so switching issue tabs changes the pathname
  // WITHOUT leaving the editor; `scopePath` lets those through unguarded.
  // Suppress the discard confirm ONLY when the dirty section(s) are actively saving (#4004).
  const savingDirty =
    dirtySections.length > 0 && dirtySections.every((s) => saveState[s.issueId] === 'saving');
  const routeGuard = useUnsavedChangesGuard(dirtyNumbers.size > 0, {
    scopePath: `/pipeline/series/${seriesId}/manuscript`,
  });
  const discardAndExit = useCallback(() => {
    setSections((prev) => prev.map((s) => {
      const key = baselineKey(s);
      return baselines.has(key) ? { ...s, content: baselines.get(key) } : s;
    }));
    routeGuard.proceed();
  }, [baselines, routeGuard]);

  useEffect(() => {
    safeWriteStorage(VIEW_MODE_KEY, viewMode);
  }, [viewMode]);

  useEffect(() => {
    let canceled = false;
    Promise.all([
      getPipelineSeries(seriesId, { silent: true }),
      getPipelineManuscript(seriesId, undefined, { silent: true }),
      getPipelineManuscriptReview(seriesId, { silent: true }).catch((err) => ({ loadFailed: err })),
    ])
      .then(([s, manuscript, review]) => {
        if (canceled) return;
        setSeries(s);
        const initialSections = Array.isArray(manuscript?.sections) ? manuscript.sections : [];
        setSections(initialSections);
        seedBaselines(initialSections);
        setViewType(manuscript?.viewType || null);
        setPinnedPrimary(manuscript?.pinnedPrimary || null);
        setAvailableTypes(Array.isArray(manuscript?.availableTypes) ? manuscript.availableTypes : []);
        setComments(Array.isArray(review?.comments) ? review.comments : []);
        setReviewError(review?.loadFailed || null);
      })
      .catch((err) => {
        if (canceled) return;
        toast.error(err.message || 'Failed to load manuscript');
        navigate(`/pipeline/series/${seriesId}`);
      })
      .finally(() => { if (!canceled) setLoading(false); });
    return () => { canceled = true; };
    // Keyed on seriesId only — `navigate`'s identity changes when the issue-tab
    // URL changes, and including it would re-run this initial load (clobbering a
    // format switch with a stale default-format refetch).
  }, [seriesId]);

  useEffect(() => {
    let canceled = false;
    getProviders({ silent: true })
      .then((data) => { if (!canceled) setProviders((data?.providers || []).filter((p) => p.enabled)); })
      .catch(() => {});
    return () => { canceled = true; };
  }, []);

  // Deep-link from the Editorial Checks triage view: `?comment=<id>` opens that
  // finding's card. Wait until comments have loaded, match the id, reveal it in
  // review mode (where the card renders inline), then strip the param so a
  // refresh/back doesn't re-trigger it. No-op when the comment isn't present
  // (e.g. it was already dismissed-and-pruned, or belongs to another series).
  useEffect(() => {
    const wanted = searchParams.get('comment');
    if (!wanted || loading) return;
    if (comments.some((c) => c.id === wanted)) {
      setViewMode('review');
      setOpenCommentId(wanted);
    }
    const next = new URLSearchParams(searchParams);
    next.delete('comment');
    setSearchParams(next, { replace: true });
  }, [loading, comments, searchParams]);

  const overrideProvider = providers.find((p) => p.id === overrideProviderId) || null;
  const localModels = useLocalModels();
  const overrideBackend = localBackendForProvider(overrideProvider);
  const overrideModels = useMemo(
    () => filterGenerationModels(
      mergeModelLists(
        overrideProvider?.models || [overrideProvider?.defaultModel],
        overrideBackend ? localModels[overrideBackend] : [],
      ),
    ),
    [overrideProvider, overrideBackend, localModels],
  );
  const editorialPick = overrideBackend ? localModels.recommendations?.[overrideBackend] : null;
  const showEditorialPick = Boolean(
    editorialPick?.id && overrideModels.includes(editorialPick.id) && overrideModel !== editorialPick.id,
  );

  useEffect(() => {
    if (!overrideProviderId || overrideModels.length === 0) return;
    if (overrideModel && overrideModels.includes(overrideModel)) return;
    const pick = (editorialPick?.id && overrideModels.includes(editorialPick.id))
      ? editorialPick.id
      : overrideModels[0];
    setOverrideModel(pick);
  }, [overrideProviderId, overrideModels, editorialPick, overrideModel]);

  const providerOverride = overrideProviderId || undefined;
  const modelOverride = overrideModel || undefined;

  const changeOverrideProvider = (id) => {
    setOverrideProviderId(id);
    const p = providers.find((pr) => pr.id === id);
    setOverrideModel(p?.defaultModel || '');
  };

  const [runEditorialReview, reviewing] = useAsyncAction(
    async (mode = 'merge') => {
      const result = await analyzePipelineManuscriptCompleteness(seriesId, { providerOverride, modelOverride, mode }, { silent: true });
      if (!ownsView()) return;
      const next = Array.isArray(result?.review?.comments) ? result.review.comments : [];
      setComments(next);
      setReviewMeta({ chunked: !!result?.chunked, chunkCount: result?.chunkCount || 1 });
      const openCount = next.filter((c) => c.status === 'open').length;
      toast.success(result?.chunked
        ? `Editorial review complete — ${pluralize(openCount, 'open note')} (reviewed in ${pluralize(result.chunkCount, 'chunk')})`
        : `Editorial review complete — ${pluralize(openCount, 'open note')}`);
    },
    { errorMessage: 'Failed to run editorial review' },
  );

  // Streamed generate-edits review — `reviewActive` gates the SSE subscription;
  // the latest frame drives the per-chunk button label. The terminal frame
  // re-fetches the review (comments now carry pre-built fixes). `closed` flips
  // true when the stream ends for ANY reason, including a non-terminal death
  // (attach 404, dropped connection) where no terminal frame ever arrives.
  const { latest: reviewLatest, closed: reviewClosed } = usePipelineProgress(pipelineManuscriptCompletenessSseUrl, [seriesId], { enabled: reviewActive });

  // On mount, re-attach to an in-flight streamed run (e.g. after a reload mid-run).
  useEffect(() => {
    let canceled = false;
    getPipelineManuscriptCompletenessStatus(seriesId, { silent: true })
      .then((s) => { if (!canceled && s?.active) setReviewActive(true); })
      .catch(() => {});
    return () => { canceled = true; };
  }, [seriesId]);

  // Re-fetch the persisted review after a streamed run lands (the runner seeds
  // it server-side; comments now carry pre-built fixes). `meta` populates the
  // chunk badge from the terminal `complete` frame. On the recovery path
  // (`recovered: true`) the stream died WITHOUT a terminal frame, so we can't
  // claim success — show a neutral "stream ended, notes refreshed" message
  // instead of a green "complete", since the run may have failed server-side.
  const reloadReviewAfterRun = (meta = null, { recovered = false } = {}) =>
    getPipelineManuscriptReview(seriesId, { silent: true })
      .then((review) => {
        if (!ownsView()) return;
        const next = Array.isArray(review?.comments) ? review.comments : [];
        setComments(next);
        setReviewError(null);
        if (meta) setReviewMeta({ chunked: !!meta.chunked, chunkCount: meta.chunkCount || 1 });
        if (recovered) {
          toast('Editorial review stream ended — refreshed notes from the server');
          return;
        }
        const openCount = next.filter((c) => c.status === 'open').length;
        toast.success(meta?.chunked
          ? `Editorial review complete — ${pluralize(openCount, 'open note')} with drafted edits (reviewed in ${pluralize(meta.chunkCount, 'chunk')})`
          : `Editorial review complete — ${pluralize(openCount, 'open note')} with drafted edits`);
      })
      .catch((err) => { if (ownsView()) toast.error(err.message || 'Failed to load review'); });

  const retryReview = () => {
    setReviewError(null);
    getPipelineManuscriptReview(seriesId, { silent: true })
      .then((review) => {
        if (!ownsView()) return;
        setComments(Array.isArray(review?.comments) ? review.comments : []);
      })
      .catch((err) => { if (ownsView()) setReviewError(err instanceof Error ? err : new Error('Request failed')); });
  };

  // Terminal-frame handler for the streamed run: refresh comments + toast, then
  // tear the subscription down. Per-chunk frames only drive the button label.
  // Gate on `reviewClosed` (not just the frame type): `useSseProgress` resets
  // `latest` only on (re)subscribe, but resets `closed` on disable too — so
  // between runs `reviewLatest` still holds the prior run's terminal frame while
  // `reviewClosed` is already back to false. Without the `reviewClosed` gate,
  // starting a SECOND review in the same editor session sees the stale frame and
  // tears the new run's subscription down before its EventSource reports.
  useEffect(() => {
    if (!reviewActive || !reviewClosed || !reviewLatest) return;
    const type = reviewLatest.type;
    if (type !== 'complete' && type !== 'canceled' && type !== 'error') return;
    setReviewActive(false);
    if (type === 'complete') reloadReviewAfterRun(reviewLatest);
    else if (type === 'canceled') toast.success('Editorial review canceled');
    else toast.error(reviewLatest.error || 'Editorial review failed');
  }, [reviewActive, reviewClosed, reviewLatest, seriesId]);

  // Recovery: the stream died WITHOUT a terminal frame (attach 404, dropped
  // connection, server restart). Don't strand the UI with the Run button stuck
  // disabled — drop the active flag and re-fetch the review, since the runner
  // may have completed + seeded server-side even though we lost the stream.
  useEffect(() => {
    if (!reviewActive || !reviewClosed) return;
    const t = reviewLatest?.type;
    if (t === 'complete' || t === 'canceled' || t === 'error') return; // handled above
    setReviewActive(false);
    reloadReviewAfterRun(null, { recovered: true });
  }, [reviewActive, reviewClosed, reviewLatest, seriesId]);

  const startGenerateEditsReview = async (mode) => {
    setReviewStarting(true);
    const result = await startPipelineManuscriptCompleteness(seriesId, {
      providerOverride, modelOverride, mode,
    }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to start editorial review');
      return null;
    });
    if (!mountedRef.current) return;
    setReviewStarting(false);
    if (!ownsView()) return;
    if (!result) return;
    setReviewActive(true);
  };

  const cancelGenerateEditsReview = async () => {
    await cancelPipelineManuscriptCompleteness(seriesId, { silent: true }).catch((err) => {
      toast.error(err.message || 'Cancel failed');
    });
  };

  // Unified trigger: the streamed generate-edits path when the box is checked,
  // else today's synchronous findings-only path. Disabled state below covers both.
  const onRunReview = () => {
    const mode = freshReview ? 'fresh' : 'merge';
    if (generateEdits) return startGenerateEditsReview(mode);
    return runEditorialReview(mode);
  };

  const busy = reviewing || reviewActive || reviewStarting;

  // The full review-button label: per-chunk progress for the streamed
  // generate-edits run, the sync-pass spinner text, or the idle prompt.
  const reviewButtonLabel = useMemo(() => {
    if (reviewActive) {
      const f = reviewLatest;
      if (!f || f.type === 'start') return 'Starting editorial review…';
      // Chunk number: chunk:start hasn't finished `done` yet, so show done+1.
      const n = Math.min((f.done || 0) + (f.type === 'chunk:start' ? 1 : 0), f.total || 1);
      if (f.total > 1) return `Drafting edits — chunk ${n} of ${f.total}…`;
      return 'Drafting edits…';
    }
    return reviewing ? 'Running editorial review…' : 'Run editorial review';
  }, [reviewActive, reviewLatest, reviewing]);

  // Switching formats replaces `sections` (and their baselines) wholesale, so an
  // unsaved edit in the outgoing format would be dropped on the floor — the
  // refetch on switching back returns the server's older text. Flush first and
  // bail out if that save failed, leaving the text (and its tab dot) on screen.
  // `flushPendingSectionSaves` is declared below; this only runs on click, long
  // after the component body has evaluated.
  const changeView = async (type) => {
    if (type === viewType || switching) return;
    setSwitching(true);
    const flushed = await flushPendingSectionSaves();
    if (!ownsView()) return;
    if (!flushed) {
      setSwitching(false);
      toast('Kept this format open — your unsaved edit could not be saved');
      return;
    }
    const manuscript = await getPipelineManuscript(seriesId, type, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to load that format');
      return null;
    });
    if (!ownsView()) return;
    setSwitching(false);
    if (!manuscript) return;
    // Editing remains available during the GET. Recheck the live owners before
    // replacing them: a new save can be pending even if the draft looks clean.
    if (pendingSaves.current.size > 0 || liveSectionsRef.current.some((s) => isSectionDirty(baselineRef.current, s))) {
      toast('Kept this format open — save your latest edits, then retry switching formats');
      return;
    }
    const nextSections = Array.isArray(manuscript.sections) ? manuscript.sections : [];
    setSections(nextSections);
    seedBaselines(nextSections);
    setViewType(manuscript.viewType || type);
    setAvailableTypes(Array.isArray(manuscript.availableTypes) ? manuscript.availableTypes : availableTypes);
    setSaveState({});
    setOpenCommentId(null);
    setEditingIssueId(null);
  };

  const pinPrimary = async () => {
    if (!viewType || pinning) return;
    setPinning(true);
    const updated = await updatePipelineSeries(seriesId, { primaryManuscriptType: viewType }, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to set primary format'); return null; });
    if (!mountedRef.current) return;
    setPinning(false);
    if (!ownsView()) return;
    if (!updated) return;
    setPinnedPrimary(updated.primaryManuscriptType || viewType);
    toast.success(`${STAGE_LABEL[viewType] || viewType} set as the primary manuscript`);
  };

  const setSectionContent = (section, content) => patchSection(section, { content });

  // Tail of each section's save chain, keyed by section. Two paths can target
  // the same section at once — the onBlur save and the flush below (clicking the
  // format switcher blurs the textarea, then immediately asks to swap formats) —
  // and firing both PATCHes would snapshot a redundant version.
  const pendingSaves = useRef(new Map());

  const persistSection = async (section, key, content) => {
    // Re-checked HERE, not before queueing: by the time this link runs, the save
    // ahead of it may have already persisted this exact text.
    if (!ownsView() || baselineRef.current.get(key) === content) return;
    setSaveState((prev) => ({ ...prev, [section.issueId]: 'saving' }));
    const result = await savePipelineManuscriptSection(
      seriesId,
      section.issueId,
      { stageId: section.stageId, output: content },
      { silent: true },
    ).catch((err) => {
      toast.error(err.message || 'Failed to save manuscript edit');
      return null;
    });
    if (!ownsView()) return result;
    if (result?.section) {
      setBaseline(key, result.section.content);
      patchSection(section, { versions: result.section.versions });
    }
    setSaveState((prev) => ({ ...prev, [section.issueId]: result ? 'saved' : undefined }));
    return result;
  };

  // Chain onto the section's tail rather than awaiting the in-flight save: two
  // callers that both wait on the SAME in-flight save would each wake up seeing
  // a stale baseline and fire their own PATCH for identical text. Each call
  // extends the chain, so every link re-checks against what the link before it
  // persisted. `link` swallows rejections so one failure can't poison the tail.
  const saveSectionContent = (section, content) => {
    const key = baselineKey(section);
    const prior = pendingSaves.current.get(key) || Promise.resolve();
    const run = prior.then(() => persistSection(section, key, content));
    const link = run.catch(() => null);
    pendingSaves.current.set(key, link);
    link.then(() => {
      if (pendingSaves.current.get(key) === link) pendingSaves.current.delete(key);
    });
    return run;
  };

  // Persist every pending onBlur edit before an action that swaps `sections`
  // out from under them. Returns false when a save FAILED, so the caller aborts
  // rather than discarding the user's text — `undefined` means the save was a
  // no-op (an in-flight save already persisted it), which is not a failure.
  // `keys` (baselineKey values) scopes the flush to the sections a mutation is
  // about to touch; omitted means every section.
  const flushPendingSectionSaves = async (keys = null) => {
    // Drain what's already queued first: a section can be mid-save while its
    // live text happens to match the baseline (typed, blurred, then typed back),
    // which reads as "clean" — switching formats under that in-flight save would
    // swap `sections` out from under it and land its result on the new format's
    // badge. Re-derive dirty afterwards, so a queued save that FAILED shows up
    // here and gets retried rather than silently passing the gate.
    const wanted = keys ? new Set(keys) : null;
    const queued = [...pendingSaves.current].filter(([key]) => !wanted || wanted.has(key)).map(([, tail]) => tail);
    if (queued.length) await Promise.all(queued);
    const dirty = liveSectionsRef.current.filter((s) => (!wanted || wanted.has(baselineKey(s))) && isSectionDirty(baselineRef.current, s));
    if (dirty.length === 0) return true;
    const results = await Promise.all(dirty.map((s) => saveSectionContent(s, s.content)));
    return results.every((r) => r !== null);
  };

  const saveSection = (section) => saveSectionContent(section, section.content);

  // Clean up paste artifacts (PDF drop-caps, hyphen splits, hard-wrapped lines)
  // and persist. Prose reflows into paragraphs; comic/teleplay keep their
  // structural line breaks. The prior text is snapshotted server-side, so the
  // History ▸ Revert affordance undoes it — no confirm needed.
  const formatSection = async (section) => {
    const current = section.content || '';
    const formatted = formatManuscript(current, section.stageId);
    if (formatted === current) {
      toast('Already well-formatted — nothing to clean up');
      return;
    }
    setSectionContent(section, formatted);
    // Only claim success once the save lands — saveSectionContent swallows its
    // own error (toasts "Failed to save…") and resolves null, so an
    // unconditional success toast would stack a green toast on the red one.
    const saved = await saveSectionContent(section, formatted);
    if (saved) toast.success('Formatting cleaned up');
  };

  // AI reformat: send the section's CURRENT (possibly unsaved) text to the LLM
  // (selected provider override) to repair paste artifacts the deterministic
  // Format can't. The endpoint only computes — it returns the cleaned text and
  // never persists, so we own the save: if the user edited the section during
  // the (slow) call we discard the result rather than clobber the edit;
  // otherwise we apply it and save through the normal path (snapshotted →
  // revertible). The server guard rejects (400) any result that changed wording.
  const reformatSection = async (section) => {
    const sent = section.content || '';
    if (!sent.trim()) {
      toast('There is no drafted text to reformat');
      return;
    }
    const result = await reformatPipelineManuscriptText(
      seriesId,
      { stageId: section.stageId, content: sent, providerOverride, modelOverride },
      { silent: true },
    ).catch((err) => {
      toast.error(err.message || 'AI reformat failed');
      return null;
    });
    if (!ownsView() || !result || typeof result.text !== 'string') return;
    if (liveContentFor(section) !== sent) {
      toast('Section changed while reformatting — discarded the AI result');
      return;
    }
    if (!result.changed) {
      toast('Already well-formatted — nothing to clean up');
      return;
    }
    setSectionContent(section, result.text);
    const saved = await saveSectionContent(section, result.text);
    if (saved) toast.success('Reformatted with AI');
  };

  // Server-side mutations (revert, accept, undo) rewrite persisted section text
  // while the textareas stay editable. Two halves keep a keystroke typed after
  // the action started from being erased by its response (#9954):
  //   beginSectionMutation — settle the touched sections' unsaved drafts so the
  //     server mutates the text the writer sees (null = a save failed; abort),
  //     then snapshot every section's current text.
  //   adoptSectionResult  — the server's text becomes the saved baseline; it
  //     replaces the editable buffer only if that buffer is still exactly what
  //     the mutation started from. A newer draft is kept (dirty against the new
  //     baseline) and is NOT auto-saved over the server change — so a kept draft
  //     also blocks the next mutation on its section until the writer has dealt
  //     with it, because settling it first would save it over that change.
  const retainedDrafts = useRef(new Set());
  const beginSectionMutation = async (keys = null) => {
    if (!ownsView()) return null;
    for (const key of [...retainedDrafts.current]) {
      const live = liveSectionsRef.current.find((s) => baselineKey(s) === key);
      if (!live || !isSectionDirty(baselineRef.current, live)) retainedDrafts.current.delete(key);
      else if (!keys || keys.includes(key)) {
        toast('Not applied — review and save your kept draft first; this action would otherwise save it over the earlier server change');
        return null;
      }
    }
    const flushed = await flushPendingSectionSaves(keys);
    if (!ownsView()) return null;
    if (!flushed) {
      toast('Not applied — your unsaved edit could not be saved first');
      return null;
    }
    return new Map(liveSectionsRef.current.map((s) => [baselineKey(s), s.content]));
  };

  // Returns true when a newer local draft was retained instead of replaced.
  const adoptSectionResult = ({ issueId, stageId, content, versions }, snapshot) => {
    if (!ownsView()) return false;
    const key = `${issueId}:${stageId}`;
    const live = liveSectionsRef.current.find((s) => baselineKey(s) === key);
    const retain = !!live && (isSectionDirty(baselineRef.current, live)
      || (snapshot?.has(key) && snapshot.get(key) !== live.content));
    setBaseline(key, content);
    if (retain) {
      retainedDrafts.current.add(key);
      patchSection({ issueId, stageId }, { versions });
      return true;
    }
    retainedDrafts.current.delete(key);
    patchSection({ issueId, stageId }, { content, versions });
    setSaveState((prev) => ({ ...prev, [issueId]: 'saved' }));
    return false;
  };

  const RETAINED_MESSAGE = 'Server change applied — your newer draft was kept; review it before saving';

  const revertSection = async (section, runId) => {
    const snapshot = await beginSectionMutation([baselineKey(section)]);
    if (!snapshot) return null;
    const result = await restorePipelineStageVersion(section.issueId, section.stageId, runId, { silent: true })
      .catch((err) => { toast.error(err.message || 'Failed to revert'); return null; });
    if (!ownsView() || !result?.stage) return null;
    const versions = (result.stage.runHistory || []).map((h) => ({ runId: h.runId, createdAt: h.createdAt }));
    const retained = adoptSectionResult(
      { issueId: section.issueId, stageId: section.stageId, content: result.stage.output || '', versions },
      snapshot,
    );
    if (retained) toast(RETAINED_MESSAGE);
    else toast.success('Reverted to the selected version');
    return result;
  };

  // Step to a note without disturbing the current view mode — shared by the
  // card's ‹ › stepper, the auto-advance after a resolve, and revealComment.
  // The section's card-scroll effect brings the card into view — on arrival for
  // a cross-issue jump, or immediately when it's the active issue. A story-level
  // note with no issueNumber has no tab, so it expands inline in the sidebar.
  const advanceTo = (comment) => {
    if (!ownsView()) return;
    setOpenCommentId(comment.id);
    setEditingIssueId(null); // make sure it's the card showing, not the editor
    if (comment.issueNumber == null) return; // unanchored — expands in the sidebar
    if (comment.issueNumber !== activeNumber) {
      navigate(`/pipeline/series/${seriesId}/manuscript/${comment.issueNumber}`);
    }
  };

  // Reveal a comment in context from the sidebar: drop into Review mode (where
  // the note expands as an in-context card) and open it.
  const revealComment = (comment) => {
    setViewMode('review');
    advanceTo(comment);
    if (comment.issueNumber == null) return;
    if (comment.stageId && viewType && comment.stageId !== viewType) {
      toast(`This note is on the ${STAGE_LABEL[comment.stageId] || comment.stageId} — switch formats to edit it in context`);
    }
  };

  // Local comment swap + triage auto-advance: resolving the open note (accept
  // or dismiss) steps straight to the next open one, so a long editorial pass
  // is one action per note with no scroll-back in between. `openOrder` is
  // declared below; by the time these handlers run it's populated.
  const updateCommentLocal = (next) => {
    if (!ownsView()) return;
    setComments((prev) => prev.map((c) => (c.id === next.id ? next : c)));
    if (next.id !== openCommentId || next.status === 'open') return;
    const idx = openOrder.findIndex((c) => c.id === next.id);
    const following = idx === -1 ? [] : [...openOrder.slice(idx + 1), ...openOrder.slice(0, idx)];
    if (following.length) advanceTo(following[0]);
    else setOpenCommentId(null);
  };

  const applyAccepted = (result, snapshot) => {
    if (!ownsView()) return false;
    let retained = false;
    acceptedSectionsOf(result).forEach((changed) => {
      if (changed?.issueId && changed.stageId === viewOwnerRef.current.stageId) {
        retained = adoptSectionResult(changed, snapshot) || retained;
      }
    });
    if (retained) toast(RETAINED_MESSAGE);
    if (result.comment) updateCommentLocal(result.comment);
    return true;
  };

  // Open editorial comments anchorable to the on-screen format, grouped by issue
  // number. Comments targeting a different stage stay index-only (no highlight).
  const openCommentsByNumber = useMemo(() => {
    const map = new Map();
    comments.forEach((c) => {
      if (c.status !== 'open') return;
      if (c.stageId && viewType && c.stageId !== viewType) return;
      if (c.issueNumber == null) return;
      if (!map.has(c.issueNumber)) map.set(c.issueNumber, []);
      map.get(c.issueNumber).push(c);
    });
    return map;
  }, [comments, viewType]);

  // Locate every open comment's anchor span per section once, here — the
  // sections render from these rather than recomputing locateAnchors each.
  const sectionSpans = useMemo(() => {
    const map = new Map();
    sections.forEach((s) => {
      map.set(s.issueId, locateAnchors(s.content || '', openCommentsByNumber.get(s.number) || []));
    });
    return map;
  }, [sections, openCommentsByNumber]);

  // Which comments actually located their anchor in the current draft.
  const locatedCommentIds = useMemo(() => {
    const set = new Set();
    sectionSpans.forEach((spans) => spans.forEach((span) => set.add(span.commentId)));
    return set;
  }, [sectionSpans]);

  // Open-note count per issue, for the tab badges.
  const openCountByNumber = useMemo(() => {
    const map = new Map();
    openCommentsByNumber.forEach((list, number) => map.set(number, list.length));
    return map;
  }, [openCommentsByNumber]);

  // Triage order over the open notes that can actually display in the current
  // format: story order across issues, anchor position within an issue
  // (unlocated notes after located ones), story-level notes last. Drives the
  // card's ‹ N of M › stepper and the auto-advance after Accept/Dismiss.
  const openOrder = useMemo(() => {
    const startBy = new Map();
    sectionSpans.forEach((spans) => spans.forEach((s) => {
      const cur = startBy.get(s.commentId);
      if (cur == null || s.start < cur) startBy.set(s.commentId, s.start);
    }));
    const ordered = [];
    sections.forEach((s) => {
      const list = (openCommentsByNumber.get(s.number) || [])
        .slice()
        .sort((a, b) => (startBy.get(a.id) ?? Infinity) - (startBy.get(b.id) ?? Infinity));
      ordered.push(...list);
    });
    comments.forEach((c) => {
      if (c.status === 'open' && c.issueNumber == null) ordered.push(c);
    });
    return ordered;
  }, [sections, sectionSpans, openCommentsByNumber, comments]);
  const openOrderIds = useMemo(() => openOrder.map((c) => c.id), [openOrder]);

  // The one issue the editor is focused on. On the bare /manuscript URL (or an
  // unknown issue) fall back to the first issue so there's no blank frame, and
  // canonicalize the URL to it so the tab highlights and deep links/back work.
  const matchedSection = sections.find((s) => s.number === activeNumber) || null;
  const activeSection = matchedSection || sections[0] || null;
  useEffect(() => {
    if (!activeSection) return;
    if (activeNumber === activeSection.number) return;
    navigate(`/pipeline/series/${seriesId}/manuscript/${activeSection.number}`, { replace: true });
  }, [activeSection, activeNumber, seriesId, navigate]);

  // Plain object (not memoized): its handlers close over viewType/sections, so a
  // stale memo would apply accepts against the wrong format. Children read
  // individual fields rather than the object identity, so there's nothing to gain.
  const commentCardProps = {
    seriesId,
    providerOverride,
    modelOverride,
    onCommentChange: updateCommentLocal,
    onAccepted: applyAccepted,
    onBeginMutation: beginSectionMutation,
    fixDrafts,
    setCommentDraft,
    openNav: {
      order: openOrderIds,
      goto: (id) => {
        const target = comments.find((c) => c.id === id);
        if (target) advanceTo(target);
      },
    },
  };

  const registerSectionRef = (number) => (el) => {
    if (el) sectionRefs.current.set(number, el);
    else sectionRefs.current.delete(number);
  };

  if (loading) {
    return (
      <PageSkeleton
        label="Loading manuscript"
        fullHeight
        padded
        headerRowClass="flex items-center gap-3 flex-wrap"
        titleWidthClass="w-56"
        showAction={false}
        cards={3}
      />
    );
  }

  return (
    // The full-bleed route removes Layout's default scroll container. The
    // manuscript and review controls stack on mobile, so the page needs one
    // shared scroll region until the desktop panes take over at lg.
    <div className="flex flex-col h-full overflow-y-auto lg:overflow-hidden">
      {/* Parked navigation away from unsaved section edits (#3995). Sections
          persist onBlur, so "unsaved" here means the user typed and left
          without the field blurring — and clicking a sidebar link blurs the
          textarea, firing that save. While one is in flight the confirm stays
          down: the save is about to settle these very edits clean, and the
          guard then releases the parked navigation on its own. */}
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={!savingDirty}
        question="Discard your unsaved manuscript edits?"
        label={`Discard unsaved manuscript edits to ${series?.name || 'this series'}`}
        onDiscard={discardAndExit}
      />
      <div className="flex-1 flex flex-col lg:grid min-h-0" style={{ gridTemplateColumns: 'minmax(0, 1fr) 380px' }}>
        {/* Manuscript pane */}
        <section className="flex flex-col min-h-0 lg:overflow-y-auto p-4 md:p-6 space-y-5">
          <header className="flex items-center gap-3 flex-wrap">
            <Link to={`/pipeline/series/${seriesId}`} className="inline-flex items-center gap-1 text-sm text-gray-400 hover:text-white">
              <ArrowLeft size={14} /> Series
            </Link>
            <FileText className="w-5 h-5 shrink-0 text-port-accent ml-2" />
            <h1
              className="min-w-0 line-clamp-2 break-words text-xl font-bold text-white"
              title={series?.name || 'Manuscript'}
            >
              {series?.name || 'Manuscript'}
            </h1>

            <div className="ml-auto flex items-center gap-2 flex-wrap">
              {/* View-mode toggle: Live (Grammarly) vs Review (annotated). */}
              <div className="inline-flex rounded-lg border border-port-border overflow-hidden">
                <button
                  type="button"
                  onClick={() => setViewMode('live')}
                  title="Live editing with inline underlines (Grammarly-style)"
                  className={`px-2.5 py-1.5 text-sm font-medium inline-flex items-center gap-1 ${viewMode === 'live' ? 'bg-port-accent text-white' : 'bg-port-bg text-gray-400 hover:text-white'}`}
                >
                  <PencilLine size={13} /> Live
                </button>
                <button
                  type="button"
                  onClick={() => { setViewMode('review'); setEditingIssueId(null); }}
                  title="Annotated read-through with click-to-expand notes"
                  className={`px-2.5 py-1.5 text-sm font-medium inline-flex items-center gap-1 ${viewMode === 'review' ? 'bg-port-accent text-white' : 'bg-port-bg text-gray-400 hover:text-white'}`}
                >
                  <BookOpen size={13} /> Review
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowReadAloud(true)}
                disabled={!activeSection}
                title="Read this section aloud (TTS) with synced highlighting to catch clunky rhythm by ear"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium border bg-port-bg text-gray-300 border-port-border hover:border-port-accent/40 disabled:opacity-40"
              >
                <Volume2 size={13} /> Read aloud
              </button>

              <button
                type="button"
                onClick={() => setShowImpact(true)}
                title="Preview how the selected fixes change the whole manuscript"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium border bg-port-bg text-gray-300 border-port-border hover:border-port-accent/40"
              >
                <GitCompare size={13} /> Impact preview
              </button>

              {/* Format switcher — span the full story in any of the three formats. */}
              <div className="inline-flex rounded-lg border border-port-border overflow-hidden">
                {MANUSCRIPT_TYPES.map((t) => {
                  const active = t.id === viewType;
                  const has = availableTypes.includes(t.id);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => changeView(t.id)}
                      disabled={switching}
                      title={has ? `View the ${t.label.toLowerCase()} manuscript` : `No ${t.label.toLowerCase()} drafted yet — open to start one`}
                      className={`px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${
                        active ? 'bg-port-accent text-white' : 'bg-port-bg text-gray-400 hover:text-white'
                      }`}
                    >
                      {t.label}
                      {t.id === pinnedPrimary ? <span className="ml-1 text-[10px]" title="Primary source format">★</span> : null}
                      {!has ? <span className="ml-1 text-[10px] opacity-60">·</span> : null}
                    </button>
                  );
                })}
              </div>
              {switching ? <Loader2 size={14} className="animate-spin text-gray-500" /> : null}
              {viewType && viewType !== pinnedPrimary ? (
                <button
                  type="button"
                  onClick={pinPrimary}
                  disabled={pinning}
                  title="Mark this format as the series' primary manuscript — the source the other formats are generated from"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-medium border bg-port-bg text-gray-300 border-port-border hover:border-port-accent/40 disabled:opacity-50"
                >
                  {pinning ? <Loader2 size={12} className="animate-spin" /> : <Star size={12} />}
                  Set as primary
                </button>
              ) : (
                <span className="text-[11px] uppercase tracking-wider text-gray-500 inline-flex items-center gap-1">
                  <Star size={11} className="text-port-warning" /> primary
                </span>
              )}
            </div>
          </header>

          {reviewError && (
            <ListLoadError what="editorial notes" error={reviewError} onRetry={retryReview} />
          )}

          {sections.length === 0 ? (
            <p className="text-sm text-gray-500 italic">
              No drafted manuscript yet — write a comic script, prose, or teleplay on at least one issue, then run “Finish the draft” from the series arc.
            </p>
          ) : (
            <>
              <ManuscriptIssueTabs
                seriesId={seriesId}
                sections={sections}
                activeNumber={activeNumber}
                openCountByNumber={openCountByNumber}
                dirtyNumbers={dirtyNumbers}
              />
              {activeSection ? (() => {
                const section = activeSection;
                const common = {
                  section,
                  comments: openCommentsByNumber.get(section.number) || EMPTY,
                  spans: sectionSpans.get(section.issueId) || EMPTY,
                  saveState: saveState[section.issueId],
                  openCommentId,
                  onOpenComment: setOpenCommentId,
                  onCloseComment: () => setOpenCommentId(null),
                  onContentChange: (content) => setSectionContent(section, content),
                  onBlurSave: () => saveSection(section),
                  onFormat: () => formatSection(section),
                  onReformat: () => reformatSection(section),
                  onRevert: (runId) => revertSection(section, runId),
                  registerRef: registerSectionRef(section.number),
                  commentCardProps,
                };
                // Key on issue + stage so a replacement section owns its controls —
                // the card-scroll-into-view effect then fires on arrival.
                return viewMode === 'live' ? (
                  <ManuscriptLiveSection key={baselineKey(section)} {...common} />
                ) : (
                  <AnnotatedManuscriptSection
                    key={baselineKey(section)}
                    {...common}
                    editing={editingIssueId === section.issueId}
                    onToggleEdit={() => setEditingIssueId((cur) => (cur === section.issueId ? null : section.issueId))}
                  />
                );
              })() : null}
            </>
          )}
        </section>

        {/* Comments sidebar — provider override, review trigger, and the index. */}
        <aside className="border-t lg:border-t-0 lg:border-l border-port-border bg-port-card/40 lg:overflow-y-auto p-3 space-y-3">
          <div className="border border-port-border rounded-lg bg-port-bg/40 p-2.5 space-y-2">
            <div className="flex items-end gap-2">
              <div className="flex-1 min-w-0">
                <ProviderModelSelector
                  label="AI provider — Generate fix & Editorial review"
                  providers={providers}
                  selectedProviderId={overrideProviderId}
                  onProviderChange={changeOverrideProvider}
                  emptyProviderOption="System default"
                />
              </div>
              {overrideProviderId && overrideModels.length > 0 ? (
                <select
                  id="ms-model-override"
                  aria-label="Model"
                  value={overrideModel}
                  onChange={(e) => setOverrideModel(e.target.value)}
                  className="flex-1 min-w-0 px-2 py-1.5 bg-port-bg border border-port-border rounded text-sm text-white"
                >
                  {overrideModels.map((m) => <option key={m} value={m}>{modelOptionLabel(m, localModels.ctxById, overrideProvider)}</option>)}
                </select>
              ) : null}
            </div>
            {showEditorialPick ? (
              <button
                type="button"
                onClick={() => setOverrideModel(editorialPick.id)}
                title={editorialPick.reason}
                className="inline-flex items-center gap-1 text-[11px] text-port-accent hover:underline"
              >
                <Sparkles size={11} /> Recommended for editing: {editorialPick.id}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onRunReview}
              disabled={busy || sections.length === 0}
              title={sections.length === 0
                ? 'Draft at least one issue before running an editorial review'
                : 'Re-run the editorial feedback pass over the manuscript with the selected provider'}
              className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded text-[12px] font-medium border bg-port-bg text-port-accent border-port-border hover:border-port-accent/40 disabled:opacity-40"
            >
              {busy ? <Loader2 size={12} className="animate-spin" /> : <ClipboardCheck size={12} />}
              {reviewButtonLabel}
            </button>
            {reviewActive ? (
              <button
                type="button"
                onClick={cancelGenerateEditsReview}
                className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1 rounded text-[11px] font-medium border bg-port-bg text-gray-400 border-port-border hover:text-white hover:border-port-error/40"
              >
                <X size={11} /> Cancel
              </button>
            ) : null}
            <label htmlFor="ms-fresh-review" className="flex items-start gap-1.5 text-[11px] text-gray-400 cursor-pointer">
              <input
                id="ms-fresh-review"
                type="checkbox"
                checked={freshReview}
                onChange={(e) => setFreshReview(e.target.checked)}
                disabled={busy}
                className="mt-0.5 accent-port-accent"
              />
              <span>
                Start fresh
                <span className="text-gray-600">
                  {' '}— auto-dismiss open notes this pass no longer finds; still-valid,
                  accepted &amp; dismissed notes are kept.
                </span>
              </span>
            </label>
            <label htmlFor="ms-generate-edits" className="flex items-start gap-1.5 text-[11px] text-gray-400 cursor-pointer">
              <input
                id="ms-generate-edits"
                type="checkbox"
                checked={generateEdits}
                onChange={(e) => setGenerateEdits(e.target.checked)}
                disabled={busy}
                className="mt-0.5 accent-port-accent"
              />
              <span>
                Generate edits for every finding
                <span className="text-gray-600">
                  {' '}— pre-build a fix per note so you can review the full diff &amp;
                  accept edits one-by-one without a separate “Generate fix” step.
                </span>
              </span>
            </label>
          </div>

          {reviewMeta?.chunked ? (
            <p
              className="flex items-center gap-1.5 text-[11px] text-port-warning"
              title="The manuscript exceeded this model's context window, so it was reviewed in chunks. A larger-context model reviews the whole manuscript in one pass for better cross-chapter continuity."
            >
              <Layers size={11} />
              Reviewed in {reviewMeta.chunkCount} chunks
            </p>
          ) : null}

          <ManuscriptCommentIndex
            comments={comments}
            locatedCommentIds={locatedCommentIds}
            openCommentId={openCommentId}
            onReveal={revealComment}
            commentCardProps={commentCardProps}
          />
        </aside>
      </div>

      <ManuscriptImpactPreview
        open={showImpact}
        onClose={() => setShowImpact(false)}
        seriesId={seriesId}
        sections={sections}
        comments={comments.filter((c) => c.status === 'open' && c.fix)}
        fixDrafts={fixDrafts}
        onAccepted={applyAccepted}
        onBeginMutation={beginSectionMutation}
        isCurrentOwner={ownsView}
      />

      <ManuscriptReadAloud
        key={activeSection ? baselineKey(activeSection) : 'empty'}
        open={showReadAloud}
        onClose={() => setShowReadAloud(false)}
        section={activeSection}
      />
    </div>
  );
}
