import { FileInput, Loader2, AlertTriangle, Wand2 } from '../icons';
import EntityCombobox from '../EntityCombobox';
import ProviderModelSelector from '../ProviderModelSelector';
import ListLoadError from '../ui/ListLoadError';
import { IMPORTER_CONTENT_TYPES } from '../../services/apiImporter';
import { formatCount } from '../../utils/formatters';
import { CONTENT_TYPE_LABELS } from './importerHelpers';
import ImporterProgress from './ImporterProgress';

export default function IntakeForm({
  intake, setIntake,
  universeItems, universeSelectedId, seriesItems, seriesSelectedId,
  universeListState = 'ready', universeListError = null, retryUniverses,
  seriesListState = 'ready', seriesListError = null, retrySeries,
  sourceCharLimit, analyzing, analyzeStages, onAnalyze, classifying, onClassify, classifyHint,
  providers, llmProvider, llmModel, llmModels, onProviderChange, onModelChange,
}) {
  const sourceLen = intake.source.length;
  const sourceOver = sourceLen > sourceCharLimit;
  const intakeValid = intake.universeName.trim() && intake.seriesName.trim() && intake.source.trim() && !sourceOver;
  const canClassify = intake.source.trim().length > 0 && !sourceOver && !classifying && !analyzing;
  // Unlike the Universe creator (which creates a record via its onCreate), the
  // importer never eagerly creates — typing a non-matching name IS the create,
  // and the server mints the universe/series on commit. Passing onCreate just
  // surfaces the confirming "New … 'X'" row; committing it only needs to close
  // the dropdown (EntityCombobox already does), so the handler is a no-op.
  const confirmNewName = () => {};
  return (
    <form
      className="flex flex-1 min-h-0 flex-col"
      // Swallow default form submission so an accidental Enter in any input
      // doesn't trigger Analyze — Analyze fires three heavy-tier LLM calls
      // and accidental triggering costs real money. Tab to the button + Space
      // is the keyboard path; the round-4 Enter-submits flow was reverted in
      // round 6 after this cost trade-off was surfaced.
      onSubmit={(e) => e.preventDefault()}
    >
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
      <div className="space-y-4 bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="importer-universe-name" className="block text-sm font-medium mb-1">
            Universe Name
          </label>
          <EntityCombobox
            items={universeItems}
            selectedId={universeSelectedId}
            value={intake.universeName}
            onChange={(name) => setIntake({ ...intake, universeName: name })}
            onPick={(item) => setIntake({ ...intake, universeName: item.name })}
            onCreate={confirmNewName}
            inputId="importer-universe-name"
            noun="universe"
            placeholder="Search universes or type a new name… e.g. Cyberpunk 2099"
            createPrefix="New universe"
            className="w-full"
          />
          {universeListState === 'error' ? (
            <ListLoadError what="universes" error={universeListError} onRetry={retryUniverses} className="mt-2" />
          ) : null}
          <p className="text-xs text-port-text-muted mt-1">
            {universeSelectedId
              ? 'Matched an existing universe — the import is added to it.'
              : 'Existing universe is matched by name (case-insensitive); otherwise created fresh on import.'}
          </p>
        </div>
        <div>
          <label htmlFor="importer-series-name" className="block text-sm font-medium mb-1">
            Series Name
          </label>
          <EntityCombobox
            items={seriesItems}
            selectedId={seriesSelectedId}
            value={intake.seriesName}
            onChange={(name) => setIntake({ ...intake, seriesName: name })}
            onPick={(item) => setIntake({ ...intake, seriesName: item.name })}
            onCreate={confirmNewName}
            inputId="importer-series-name"
            noun="series"
            placeholder="Search this universe's series or type a new name… e.g. The Choir Awakens"
            createPrefix="New series"
            emptyNoItems={seriesListState === 'error'
              ? 'Series could not be loaded — use Retry below or type a new name.'
              : seriesListState === 'loading'
                ? 'Loading series…'
                : intake.universeName.trim()
                  ? 'No series in this universe yet — type a name.'
                  : 'Pick a universe above to list its series, or type a new name.'}
            className="w-full"
          />
          {seriesListState === 'error' ? (
            <ListLoadError what="series" error={seriesListError} onRetry={retrySeries} className="mt-2" />
          ) : null}
          <p className="text-xs text-port-text-muted mt-1">
            {seriesSelectedId
              ? 'Matched an existing series — the import extends it.'
              : 'Series match is scoped to the universe — same name in a different universe creates a fresh series.'}
          </p>
        </div>
      </div>

      <fieldset>
        <div className="flex items-center justify-between mb-2">
          <legend className="block text-sm font-medium">Content Type</legend>
          <button
            type="button"
            onClick={onClassify}
            disabled={!canClassify}
            title={canClassify
              ? 'Auto-detect the content type from the source head with a light-tier model, or with the local decision classifier when it is set to Prefer local. The radio stays editable.'
              : 'Paste source text first to enable auto-detect.'}
            className="text-xs text-port-text-muted hover:text-port-text disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
          >
            {classifying ? <Loader2 className="w-3 h-3 animate-spin" /> : <Wand2 className="w-3 h-3" />}
            {classifying ? 'Detecting…' : 'Auto-detect'}
          </button>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {IMPORTER_CONTENT_TYPES.map((ct) => (
            <label
              key={ct}
              className={`flex items-center gap-2 border rounded px-3 py-2 cursor-pointer text-sm ${
                intake.contentType === ct
                  ? 'border-port-accent bg-port-accent/10'
                  : 'border-port-border hover:border-port-text-muted'
              }`}
            >
              <input
                type="radio"
                name="contentType"
                value={ct}
                checked={intake.contentType === ct}
                onChange={() => setIntake({ ...intake, contentType: ct })}
                className="accent-port-accent"
              />
              {CONTENT_TYPE_LABELS[ct]}
            </label>
          ))}
        </div>
        {classifyHint && classifyHint.contentType && (
          <p className="text-xs text-port-text-muted mt-2 flex items-start gap-1">
            <Wand2 className="w-3 h-3 mt-0.5 flex-shrink-0" />
            <span>
              Auto-detected <strong>{CONTENT_TYPE_LABELS[classifyHint.contentType] || classifyHint.contentType}</strong>
              {classifyHint.confidence && <> ({classifyHint.confidence} confidence)</>}
              {classifyHint.reasoning && <> — {classifyHint.reasoning}</>}
            </span>
          </p>
        )}
      </fieldset>

      <div>
        <div className="flex items-center justify-between mb-1">
          <label htmlFor="importer-source" className="block text-sm font-medium">
            Source Text
          </label>
          <span className={`text-xs ${sourceOver ? 'text-port-error' : 'text-port-text-muted'}`}>
            {formatCount(sourceLen)} / {formatCount(sourceCharLimit)} chars
          </span>
        </div>
        <textarea
          id="importer-source"
          value={intake.source}
          onChange={(e) => setIntake({ ...intake, source: e.target.value })}
          placeholder="Paste the full text here…"
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-port-accent min-h-[280px]"
        />
        {sourceOver && (
          <p className="text-xs text-port-error mt-1 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3" />
            Source exceeds the {formatCount(sourceCharLimit)}-char ceiling. Trim it or wait for chunked-extraction support.
          </p>
        )}
      </div>

      <details>
        <summary className="cursor-pointer text-sm font-medium">Import options</summary>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-3">
        <div>
          <label htmlFor="importer-target-issue-count" className="block text-sm font-medium mb-1">
            Target Issue Count (optional)
          </label>
          <input
            id="importer-target-issue-count"
            type="number"
            min="1"
            max="50"
            value={intake.targetIssueCount}
            onChange={(e) => setIntake({ ...intake, targetIssueCount: e.target.value })}
            placeholder="LLM decides"
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm focus:outline-none focus:border-port-accent"
          />
          <p className="text-xs text-port-text-muted mt-1">Leave blank to let the LLM split based on natural chapter/issue/act boundaries.</p>
        </div>
        <div>
          <p className="block text-sm font-medium mb-1">AI Provider &amp; Model (optional)</p>
          <ProviderModelSelector
            providers={providers}
            selectedProviderId={llmProvider}
            selectedModel={llmModel}
            availableModels={llmModels}
            onProviderChange={onProviderChange}
            onModelChange={onModelChange}
            compact
            label="AI Provider"
            emptyProviderOption="Default (stage provider)"
            emptyModelOption="Default model"
          />
          <p className="text-xs text-port-text-muted mt-1">Model used to extract canon, arc, and the issue split. Defaults to each stage&apos;s configured provider.</p>
        </div>
      </div>

      </details>

      {analyzing && <ImporterProgress stages={analyzeStages} />}
      </div>
      </div>

      <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-t border-port-border bg-port-card px-4 py-3">
        <p className="min-w-0 flex-1 basis-32 text-xs text-port-text-muted break-words">
          {llmProvider
            ? <>{providers.find((provider) => provider.id === llmProvider)?.name || llmProvider} · {llmModel || 'Default model'}</>
            : 'AI: configured stage providers'}
        </p>
        <button
          type="button"
          onClick={onAnalyze}
          disabled={!intakeValid || analyzing}
          className="bg-port-accent hover:bg-port-accent/80 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded text-sm font-medium flex shrink-0 items-center gap-2"
        >
          {analyzing ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileInput className="w-4 h-4" />}
          {analyzing ? 'Analyzing…' : 'Analyze'}
        </button>
      </div>
    </form>
  );
}
