import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from '../lib/router/index.js';
import { FileInput } from '../components/icons';
import PageHeader from '../components/PageHeader';
import toast from '../components/ui/Toast';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { useImporterProgress } from '../hooks/useImporterProgress';
import useDefaultModel, { defaultModelSelection } from '../hooks/useDefaultModel';
import {
  analyzeImport,
  classifyImport,
  commitImport,
  retryImporterIssues,
  getImporterConfig,
  IMPORTER_CONTENT_TYPES,
  IMPORTER_SOURCE_CHAR_LIMIT_FALLBACK,
  CLASSIFY_SOURCE_HEAD_CHARS,
} from '../services/apiImporter';
import IntakeForm from '../components/importer/IntakeForm';
import ReviewPanel from '../components/importer/ReviewPanel';
import { useImporterAutocomplete } from '../components/importer/useImporterAutocomplete';
import {
  pickArcFields,
  resolveRetryArcSummary,
  collapseToSingleVolume,
  emptyIntake,
  formatRemappedIssuesWarning,
} from '../components/importer/importerHelpers';

export { resolveRetryArcSummary, collapseToSingleVolume } from '../components/importer/importerHelpers';
export { default as IntakeForm } from '../components/importer/IntakeForm';

export default function Importer() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [phase, setPhase] = useState('intake'); // 'intake' | 'review'
  const [intake, setIntake] = useState(emptyIntake);
  const [preview, setPreview] = useState(null);

  const {
    universesResource,
    seriesResource,
    universeMatch,
    seriesMatch,
    universeItems,
    seriesItems,
  } = useImporterAutocomplete({ intake, setIntake, searchParams });

  // Live analyze-phase stage progress, driven by `importer:progress` socket
  // frames. `null` = no run started yet. See `useImporterProgress`.
  const { stages: analyzeStages, reset: resetAnalyzeStages } = useImporterProgress();

  // Server is the source of truth for the enums — a prior client-side copy
  // (`IMPORTER_ARC_ROLES_FALLBACK`) silently drifted, so we wait on the GET
  // rather than shadow it. `arcShapeIds: null` means "config not loaded
  // yet; render all STORY_SHAPES" — distinguishes from "server shipped []".
  const [config, setConfig] = useState({
    sourceCharLimit: IMPORTER_SOURCE_CHAR_LIMIT_FALLBACK,
    arcRoles: [],
    arcShapeIds: null,
  });
  // Analyze aborts the in-flight config GET so its late-resolving setConfig
  // can't clobber analyze's server-fresh values.
  const abortConfigRef = useRef(null);
  useEffect(() => {
    const ac = new AbortController();
    abortConfigRef.current = ac;
    getImporterConfig({ silent: true, signal: ac.signal }).then((cfg) => {
      if (ac.signal.aborted || !cfg) return;
      setConfig({
        sourceCharLimit: Number.isFinite(cfg.sourceCharLimit) ? cfg.sourceCharLimit : IMPORTER_SOURCE_CHAR_LIMIT_FALLBACK,
        arcRoles: Array.isArray(cfg.arcRoles) ? cfg.arcRoles : [],
        arcShapeIds: Array.isArray(cfg.arcShapeIds) && cfg.arcShapeIds.length > 0 ? cfg.arcShapeIds : null,
      });
    }).catch((err) => {
      if (ac.signal.aborted) return;
      console.warn(`⚠️ Importer config fetch failed — using client fallbacks: ${err?.message || err}`);
    });
    return () => ac.abort();
  }, []);

  // AI provider/model override for the extraction LLM calls (classify +
  // analyze). Empty string = "use the stage/active provider default" — sent
  // as `''` and coerced to undefined server-side (see importer*Schema).
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);
  const modelOverrides = {
    ...(selection.providerId ? { providerOverride: selection.providerId } : {}),
    ...(selection.model ? { modelOverride: selection.model } : {}),
    ...(selection.effort ? { effortOverride: selection.effort } : {}),
  };

  const [canonSelections, setCanonSelections] = useState({ characters: [], places: [], objects: [] });
  const [selectedCanon, setSelectedCanon] = useState({ characters: new Set(), places: new Set(), objects: new Set() });
  const [arcDraft, setArcDraft] = useState(null);
  const [seasonsDraft, setSeasonsDraft] = useState([]);
  const [issuesDraft, setIssuesDraft] = useState([]);
  // 'single' = one graphic-novel volume holding every issue as a chapter/act;
  // 'multi' = keep the LLM's multi-season breakdown. Defaults to 'single' for
  // comic scripts (a graphic novel is one book), 'multi' otherwise.
  const [structureMode, setStructureMode] = useState('multi');
  // Server already persisted universe+series+arc but the issue-loop rolled
  // back. The next commit drops arc/seasons/canon so a retry can't overwrite
  // server-side edits made between attempts.
  const [arcAlreadyPersisted, setArcAlreadyPersisted] = useState(false);
  // Destructive opt-in for existing series — wipes issues + overwrites arc.
  const [replaceMode, setReplaceMode] = useState(false);
  // Opt-in AI cleanup of seeded excerpts at commit time (issue #1335). Default
  // off — it's one LLM call per issue, so a large import opts in explicitly.
  const [cleanupFormatting, setCleanupFormatting] = useState(false);
  const [classifyHint, setClassifyHint] = useState(null);
  // Set when analyze succeeded on canon+arc but the issue split failed — the
  // Review panel shows a retry affordance instead of throwing the run away.
  const [issueSplitFailed, setIssueSplitFailed] = useState(false);
  const [issueSplitError, setIssueSplitError] = useState(null);
  // Set once a commit succeeds: the draft is persisted, so the page is clean
  // and the post-import navigation must not prompt. Holds the destination.
  const [importedPath, setImportedPath] = useState(null);
  // A pasted source or a reviewed analysis is unsaved work; an empty intake is not.
  const isDirty = !importedPath && (phase === 'review' || intake.source.trim() !== '');
  const guard = useUnsavedChangesGuard(isDirty);

  // Navigate only after the re-render clears `isDirty`, so the guard sees a clean draft.
  useEffect(() => {
    if (importedPath) navigate(importedPath);
  }, [importedPath, navigate]);

  // Stale hint after the source changes would mislead the user.
  useEffect(() => { setClassifyHint(null); }, [intake.source]);

  const [runClassify, classifying] = useAsyncAction(async () => {
    if (!intake.source.trim()) return null;
    const result = await classifyImport({
      source: intake.source.slice(0, CLASSIFY_SOURCE_HEAD_CHARS),
      ...modelOverrides,
    }, { silent: true });
    if (!result) return null;
    if (result.contentType && IMPORTER_CONTENT_TYPES.includes(result.contentType)) {
      setIntake((prev) => ({ ...prev, contentType: result.contentType }));
    }
    setClassifyHint({
      contentType: result.contentType,
      confidence: result.confidence,
      reasoning: result.reasoning,
    });
    return result;
  }, { errorMessage: 'Auto-detect failed' });

  const [runAnalyze, analyzing] = useAsyncAction(async () => {
    // A late-resolving config GET would clobber the server-fresh values in
    // `result.limits` / `arcRoles` / `arcShapeIds` below.
    abortConfigRef.current?.abort();
    // Clear any prior run's checklist; the server's `start` frame repopulates
    // it once the first AI pass begins (a generic spinner shows until then).
    resetAnalyzeStages();
    const payload = {
      universeName: intake.universeName.trim(),
      seriesName: intake.seriesName.trim(),
      contentType: intake.contentType,
      source: intake.source,
      ...modelOverrides,
    };
    // Round to an integer — the server schema is z.number().int(), so a
    // pasted/typed decimal like 2.5 would otherwise 400 with a confusing error.
    const tic = intake.targetIssueCount === '' ? null : Math.round(Number(intake.targetIssueCount));
    if (Number.isFinite(tic) && tic > 0) payload.targetIssueCount = tic;
    const result = await analyzeImport(payload, { silent: true });
    if (!result) return null;
    setPreview(result);
    const chars = result.canonPreview?.characters || [];
    const places = result.canonPreview?.places || [];
    const objects = result.canonPreview?.objects || [];
    setCanonSelections({ characters: chars, places, objects });
    setSelectedCanon({
      characters: new Set(chars.map((_, i) => i)),
      places: new Set(places.map((_, i) => i)),
      objects: new Set(objects.map((_, i) => i)),
    });
    // Strip non-arc keys (e.g. the LLM's top-level `seasons`) at seed time
    // — guards against the wire schema tightening to `.strict()`.
    const seededArc = pickArcFields(result.arcPreview);
    setArcDraft(seededArc);
    const initialIssues = (result.issueProposals || []).map((i) => ({ ...i }));
    // Comic scripts default to a single graphic-novel volume; everything else
    // keeps the LLM's multi-season proposal. The user can flip this in Review.
    if (intake.contentType === 'comic-script') {
      setStructureMode('single');
      const collapsed = collapseToSingleVolume({
        seasonsPreview: result.seasonsPreview || [],
        issues: initialIssues,
        seriesName: result.series?.name || intake.seriesName,
        arc: seededArc,
      });
      setSeasonsDraft(collapsed.seasons);
      setIssuesDraft(collapsed.issues);
    } else {
      setStructureMode('multi');
      setSeasonsDraft((result.seasonsPreview || []).map((s) => ({ ...s })));
      setIssuesDraft(initialIssues);
    }
    setIssueSplitFailed(Boolean(result.issueSplitFailed));
    setIssueSplitError(result.issueSplitError || null);
    // The server remembers a failed commit's persisted arc across a reload; seed
    // the retry flag from it rather than assuming a fresh start.
    setArcAlreadyPersisted(result.importSession?.status === 'arc-persisted');
    setReplaceMode(false);
    // Re-arm the AI-cleanup opt-in off for each fresh analysis — it's
    // off-by-default (one LLM call per issue), so a prior import's choice must
    // not silently carry into a different source analyzed in the same session.
    setCleanupFormatting(false);
    setConfig((c) => ({
      ...c,
      ...(Number.isFinite(result.limits?.sourceCharLimit) ? { sourceCharLimit: result.limits.sourceCharLimit } : {}),
      ...(Array.isArray(result.arcRoles) && result.arcRoles.length > 0 ? { arcRoles: result.arcRoles } : {}),
      ...(Array.isArray(result.arcShapeIds) && result.arcShapeIds.length > 0 ? { arcShapeIds: result.arcShapeIds } : {}),
    }));
    setPhase('review');
    return result;
  }, { errorMessage: 'Failed to analyze import' });

  // Flip between single-volume (graphic novel) and multi-volume structure. A
  // structural reset re-derives seasons + issues from the original proposal, so
  // it intentionally discards per-issue title/synopsis edits.
  const handleStructureMode = (mode) => {
    setStructureMode(mode);
    const baseIssues = (preview?.issueProposals || []).map((i) => ({ ...i }));
    if (mode === 'single') {
      const collapsed = collapseToSingleVolume({
        seasonsPreview: preview?.seasonsPreview || [],
        issues: baseIssues,
        seriesName: preview?.series?.name || intake.seriesName,
        arc: arcDraft,
      });
      setSeasonsDraft(collapsed.seasons);
      setIssuesDraft(collapsed.issues);
    } else {
      setSeasonsDraft((preview?.seasonsPreview || []).map((s) => ({ ...s })));
      setIssuesDraft(baseIssues);
    }
  };

  const [runCommit, committing] = useAsyncAction(async () => {
    if (!preview) return null;
    // Clear any prior (analyze) checklist so the commit-time reformat run
    // repopulates it cleanly via the same `importer:progress` stream.
    if (cleanupFormatting) resetAnalyzeStages();
    // arcAlreadyPersisted retry: server kept arc/seasons/canon from the
    // failed commit, so resending them would clobber any subsequent edits.
    const base = {
      universeId: preview.universe.id,
      seriesId: preview.series.id,
      // Lets the server replay or resume this import instead of duplicating it
      // after a reload dropped the markers kept above (#9943).
      ...(preview.importId ? { importId: preview.importId } : {}),
      issues: issuesDraft,
      // Routes the verbatim excerpt to the right stage server-side — a
      // script-form import (comic-script → comicScript, screenplay → teleplay)
      // seeds that script stage (ready) so the pipeline renders the user's
      // script as-is instead of regenerating it.
      contentType: intake.contentType,
      // Opt-in: clean up each seeded excerpt with the AI reformat pass at
      // commit time (best-effort server-side; falls back to verbatim).
      cleanupFormatting,
    };
    const payload = arcAlreadyPersisted
      ? { ...base, canonSelections: { characters: [], places: [], objects: [] }, arc: null, seasons: [] }
      : {
          ...base,
          canonSelections: {
            characters: canonSelections.characters.filter((_, i) => selectedCanon.characters.has(i)),
            places: canonSelections.places.filter((_, i) => selectedCanon.places.has(i)),
            objects: canonSelections.objects.filter((_, i) => selectedCanon.objects.has(i)),
          },
          arc: pickArcFields(arcDraft),
          seasons: seasonsDraft,
          ...(replaceMode && preview.isExistingSeries ? { replaceMode: true } : {}),
        };
    const result = await commitImport(payload, { silent: true }).catch((err) => {
      if (err?.code === 'IMPORTER_PARTIAL_COMMIT_ISSUES' && err?.context?.arcAlreadyPersisted) {
        setArcAlreadyPersisted(true);
        toast.warning('Arc + seasons saved; the issues did not finish. Retry to create the remaining issues without duplicating any — the arc won\'t be re-sent.');
      }
      throw err;
    });
    if (!result) return null;
    toast.success(result.replayed
      ? `Already imported into "${result.series.name}" — opening it without creating duplicates`
      : `Imported ${result.createdIssueIds.length} issue${result.createdIssueIds.length === 1 ? '' : 's'} into "${result.series.name}"`);
    if (Array.isArray(result.remappedIssues) && result.remappedIssues.length > 0) {
      toast.warning(formatRemappedIssuesWarning(result.remappedIssues));
    }
    setImportedPath(`/pipeline/series/${result.series.id}`);
    return result;
  }, { errorMessage: 'Failed to commit import' });

  // Recovery for a failed issue split — re-runs ONLY the split against the
  // same source + the arc the user already has in the panel. Canon + arc are
  // untouched; on success we populate the issues and clear the failed banner.
  const [runRetryIssues, retryingIssues] = useAsyncAction(async () => {
    if (!preview) return null;
    const payload = {
      contentType: intake.contentType,
      source: intake.source,
      seriesName: preview.series?.name || intake.seriesName,
      ...modelOverrides,
    };
    // See resolveRetryArcSummary: a cleared summary is honored (send none, let
    // the server synthesize) instead of silently falling back to the logline.
    const arcSummary = resolveRetryArcSummary(arcDraft);
    if (typeof arcSummary === 'string' && arcSummary.trim()) payload.arcSummary = arcSummary;
    // Round to an integer — the server schema is z.number().int(), so a
    // pasted/typed decimal like 2.5 would otherwise 400 with a confusing error.
    const tic = intake.targetIssueCount === '' ? null : Math.round(Number(intake.targetIssueCount));
    if (Number.isFinite(tic) && tic > 0) payload.targetIssueCount = tic;
    const result = await retryImporterIssues(payload, { silent: true });
    if (!result) return null;
    const issues = Array.isArray(result.issueProposals) ? result.issueProposals : [];
    setIssuesDraft(issues.map((i) => ({ ...i })));
    if (issues.length === 0) {
      toast.warning('Retry produced no issues — adjust the target issue count or the source and try again.');
    } else {
      setIssueSplitFailed(false);
      setIssueSplitError(null);
      toast.success(`Issue split succeeded — ${issues.length} issue${issues.length === 1 ? '' : 's'} proposed.`);
    }
    return result;
  }, { errorMessage: 'Failed to retry issue split' });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <UnsavedChangesConfirm
        guard={guard}
        question="Discard your unsaved import? The pasted source and any review edits will be lost."
        label="Discard unsaved import"
        onDiscard={guard.proceed}
      />
      <PageHeader
        icon={FileInput}
        title="Importer"
        subtitle="Reverse-engineer a finished story, novel, screenplay, or comic script into the pipeline. The LLM extracts universe canon, the story arc, and a proposed issue split; you review, edit, and commit."
      />

      {phase === 'intake' && (
        <IntakeForm
          intake={intake}
          setIntake={setIntake}
          universeItems={universeItems}
          universeSelectedId={universeMatch?.id || null}
          universeListState={universesResource.state}
          universeListError={universesResource.error}
          retryUniverses={universesResource.retry}
          seriesItems={seriesItems}
          seriesSelectedId={seriesMatch?.id || null}
          seriesListState={seriesResource.state}
          seriesListError={seriesResource.error}
          retrySeries={seriesResource.retry}
          sourceCharLimit={config.sourceCharLimit}
          analyzing={analyzing}
          analyzeStages={analyzeStages}
          onAnalyze={runAnalyze}
          classifying={classifying}
          onClassify={runClassify}
          classifyHint={classifyHint}
        />
      )}

      {phase === 'review' && preview && (
        <div className="flex-1 min-h-0 overflow-auto p-4">
        <ReviewPanel
          preview={preview}
          contentType={intake.contentType}
          canonSelections={canonSelections}
          selectedCanon={selectedCanon}
          setSelectedCanon={setSelectedCanon}
          arcDraft={arcDraft}
          setArcDraft={setArcDraft}
          seasonsDraft={seasonsDraft}
          setSeasonsDraft={setSeasonsDraft}
          issuesDraft={issuesDraft}
          setIssuesDraft={setIssuesDraft}
          arcRoles={config.arcRoles}
          arcShapeIds={config.arcShapeIds}
          structureMode={structureMode}
          onStructureModeChange={handleStructureMode}
          replaceMode={replaceMode}
          setReplaceMode={setReplaceMode}
          cleanupFormatting={cleanupFormatting}
          setCleanupFormatting={setCleanupFormatting}
          commitProgress={analyzeStages}
          committing={committing}
          onCommit={runCommit}
          onBack={() => setPhase('intake')}
          issueSplitFailed={issueSplitFailed}
          issueSplitError={issueSplitError}
          onRetryIssues={runRetryIssues}
          retryingIssues={retryingIssues}
        />
        </div>
      )}
    </div>
  );
}
