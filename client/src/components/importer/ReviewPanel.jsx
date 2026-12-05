import { FileInput, Loader2, ArrowLeft, CheckCircle2, AlertTriangle, Sparkles } from '../icons';
import { seedStageDisplayFor } from './importerHelpers';
import ImporterProgress from './ImporterProgress';
import StructureChooser from './StructureChooser';
import CanonReviewSection from './CanonReviewSection';
import ArcReviewSection from './ArcReviewSection';
import IssuesReviewSection from './IssuesReviewSection';

export default function ReviewPanel({
  preview, contentType, canonSelections,
  selectedCanon, setSelectedCanon,
  arcDraft, setArcDraft, seasonsDraft, setSeasonsDraft,
  issuesDraft, setIssuesDraft,
  arcRoles, arcShapeIds,
  structureMode, onStructureModeChange,
  replaceMode, setReplaceMode,
  cleanupFormatting, setCleanupFormatting,
  commitProgress,
  committing, onCommit, onBack,
  issueSplitFailed, issueSplitError, onRetryIssues, retryingIssues,
}) {
  const toggleSelected = (kind, idx) => {
    setSelectedCanon((sc) => {
      const next = new Set(sc[kind]);
      if (next.has(idx)) next.delete(idx); else next.add(idx);
      return { ...sc, [kind]: next };
    });
  };

  // A script-form import (comic-script → comicScript, screenplay → teleplay)
  // seeds the verbatim excerpt into its script stage, not stages.prose — keep
  // the Review copy + per-issue label accurate to the actual seed stage.
  const { stagePath: seedStagePath, excerptLabel } = seedStageDisplayFor(contentType);

  return (
    <div className="space-y-6">
      <div className="bg-port-card border border-port-border rounded-lg p-4 flex items-start gap-3 text-sm">
        <CheckCircle2 className="w-5 h-5 text-port-success mt-0.5 flex-shrink-0" />
        <div className="flex-1">
          <div className="font-medium">
            {preview.isExistingUniverse ? 'Adding to' : 'Creating new universe'} <span className="text-port-accent">"{preview.universe.name}"</span>
            {' / '}
            {preview.isExistingSeries
              ? (replaceMode ? 'REPLACING series' : 'extending series')
              : 'new series'} <span className="text-port-accent">"{preview.series.name}"</span>
          </div>
          <p className="text-xs text-port-text-muted mt-1">
            Review the canon below, edit any issue titles or synopses, then click Commit to seed
            the pipeline. The verbatim excerpt for each issue lands in{' '}
            <code>{seedStagePath}</code>.
          </p>
          {preview.importSession?.status === 'committed' && (
            <p className="text-xs mt-2 text-port-warning flex items-center gap-1.5">
              <AlertTriangle className="w-3 h-3 flex-shrink-0" />
              This manuscript was already imported into this series. Commit opens it without creating duplicates.
            </p>
          )}
          {preview.isExistingSeries && (
            <label className={`text-xs mt-2 flex items-center gap-2 cursor-pointer ${replaceMode ? 'text-port-error' : 'text-port-text-muted'}`}>
              <input
                type="checkbox"
                checked={replaceMode}
                onChange={(e) => setReplaceMode(e.target.checked)}
                className="accent-port-error"
              />
              <AlertTriangle className="w-3 h-3" />
              <span>
                <strong>Replace all</strong> — wipe every existing issue on this series and overwrite arc + seasons with this import. <em>Cannot be undone.</em>
              </span>
            </label>
          )}
          <label className="text-xs mt-2 flex items-center gap-2 cursor-pointer text-port-text-muted">
            <input
              type="checkbox"
              checked={cleanupFormatting}
              onChange={(e) => setCleanupFormatting(e.target.checked)}
              className="accent-port-accent"
            />
            <Sparkles className="w-3 h-3" />
            <span>
              <strong>Clean up formatting with AI</strong> — repair paste/PDF artifacts (line wraps, split drop-caps, hyphen splits) in each excerpt before seeding. One AI pass per issue, so a large import adds time; wording is never changed and a failed pass keeps the original text.
            </span>
          </label>
        </div>
        <button onClick={onBack} className="text-xs text-port-text-muted hover:text-port-text flex items-center gap-1">
          <ArrowLeft className="w-3 h-3" /> Back
        </button>
      </div>

      <CanonReviewSection
        title="Characters"
        kind="characters"
        entries={canonSelections.characters}
        selectedIdxs={selectedCanon.characters}
        onToggle={(idx) => toggleSelected('characters', idx)}
      />

      <CanonReviewSection
        title="Places"
        kind="places"
        entries={canonSelections.places}
        selectedIdxs={selectedCanon.places}
        onToggle={(idx) => toggleSelected('places', idx)}
      />

      <CanonReviewSection
        title="Objects"
        kind="objects"
        entries={canonSelections.objects}
        selectedIdxs={selectedCanon.objects}
        onToggle={(idx) => toggleSelected('objects', idx)}
      />

      <StructureChooser
        mode={structureMode}
        onChange={onStructureModeChange}
        issueCount={issuesDraft.length}
        seasonCount={(preview.seasonsPreview || []).length}
      />

      <ArcReviewSection arc={arcDraft} setArc={setArcDraft} seasons={seasonsDraft} setSeasons={setSeasonsDraft} arcShapeIds={arcShapeIds} />

      {issueSplitFailed && (
        <div className="bg-port-warning/10 border border-port-warning/40 rounded-lg p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-port-warning mt-0.5 flex-shrink-0" />
          <div className="flex-1">
            <div className="text-sm font-medium text-port-warning">Issue split didn&apos;t finish</div>
            <p className="text-xs text-port-text-muted mt-1">
              Canon and arc extracted successfully and are ready to review above. Only the issue
              split failed{issueSplitError ? <> — <span className="font-mono">{issueSplitError}</span></> : null}.
              Retry it below — this re-runs <strong>only</strong> the split, so the canon and arc work above is kept.
            </p>
            <button
              type="button"
              onClick={onRetryIssues}
              disabled={retryingIssues}
              className="mt-2 bg-port-accent hover:bg-port-accent/80 disabled:opacity-50 disabled:cursor-not-allowed text-white px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5"
            >
              {retryingIssues ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileInput className="w-3.5 h-3.5" />}
              {retryingIssues ? 'Retrying…' : 'Retry issue split'}
            </button>
          </div>
        </div>
      )}

      <IssuesReviewSection issues={issuesDraft} setIssues={setIssuesDraft} seasons={seasonsDraft} arcRoles={arcRoles} excerptLabel={excerptLabel} />

      {committing && cleanupFormatting && (
        <ImporterProgress stages={commitProgress} message="Cleaning up formatting — one AI pass per issue." />
      )}

      <div className="sticky bottom-4 flex items-center justify-end gap-2 bg-port-card border border-port-border rounded-lg p-3 shadow-lg">
        <button
          onClick={onBack}
          disabled={committing}
          className="text-port-text-muted hover:text-port-text px-3 py-2 text-sm"
        >
          Back to Intake
        </button>
        <button
          onClick={onCommit}
          disabled={committing || issuesDraft.length === 0}
          className={`disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded text-sm font-medium flex items-center gap-2 ${
            replaceMode
              ? 'bg-port-error hover:bg-port-error/80'
              : 'bg-port-success hover:bg-port-success/80'
          }`}
        >
          {committing ? <Loader2 className="w-4 h-4 animate-spin" /> : (replaceMode ? <AlertTriangle className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />)}
          {committing
            ? 'Committing…'
            : (replaceMode
                ? `Replace with ${issuesDraft.length} issue${issuesDraft.length === 1 ? '' : 's'}`
                : `Commit ${issuesDraft.length} issue${issuesDraft.length === 1 ? '' : 's'}`)}
        </button>
      </div>
    </div>
  );
}
