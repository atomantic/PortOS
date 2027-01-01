import { useEffect, useId, useMemo, useState } from 'react';
import {
  Upload,
  BookOpen,
  Music,
  Film,
  Calendar,
  Globe2,
  Loader2,
  RefreshCw,
  Check,
  FileText,
  ChevronRight,
  Trash2
} from '../../icons';
import {
  getDigitalTwinImportSources,
  analyzeDigitalTwinImport,
  openDigitalTwinSpotifyBrowser,
  importDigitalTwinSpotifyBrowser,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import OpenTabLink from '../../browser/OpenTabLink';
import TwinProviderPicker from '../TwinProviderPicker.jsx';
import RunAgainAlert from '../RunAgainAlert';
import SuggestedDocuments, { SuggestedDocumentsExit } from '../SuggestedDocuments';
import { startingSelection } from '../../../lib/providers/providerModels.js';
import { formatBytes } from '../../../lib/formatters';
import FilePickerButton from '../../ui/FilePickerButton';
import { pluralize } from '../../../lib/textUtils';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import useProviderList from '../../../hooks/useProviderList';
import { MAX_IMPORT_DATA_CHARS } from '../../../../../server/lib/digitalTwin/inputLimits.js';
import useDraftExit from '../../../hooks/useDraftExit.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const SOURCE_ICONS = {
  goodreads: BookOpen,
  spotify: Music,
  letterboxd: Film,
  ical: Calendar
};

const SPOTIFY_FILES_RULE = `Each needs listening history, and together they can have at most ${formatBytes(MAX_IMPORT_DATA_CHARS)}.`;

const SOURCE_COLORS = {
  goodreads: 'text-amber-400 bg-amber-500/20',
  spotify: 'text-green-400 bg-green-500/20',
  letterboxd: 'text-orange-400 bg-orange-500/20',
  ical: 'text-blue-400 bg-blue-500/20'
};

/** The plays of several Spotify history files as one; null for a file without any. */
const readPlays = (text) => {
  try {
    const parsed = JSON.parse(text);
    return [parsed, parsed?.streams].find(Array.isArray) ?? null;
  } catch {
    return null;
  }
};

/** Join as many of the files as fit in the size limit, the newest first: their names end in the years they cover. */
async function joinSpotifyFiles(files) {
  const plays = [];
  const read = [];
  let size = 0;
  for (const file of files.toSorted((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))) {
    const filePlays = size + file.size <= MAX_IMPORT_DATA_CHARS ? readPlays(await file.text()) : null;
    if (!filePlays) continue;
    size += file.size;
    read.push(file.name);
    plays.push(filePlays);
  }
  return { content: JSON.stringify(plays.flat()), read, skipped: files.map(({ name }) => name).filter(name => !read.includes(name)) };
}

const fetchSources = () => getDigitalTwinImportSources({ silent: true }).then((data) => data?.sources ?? []);

export default function ImportTab() {
  const { items: sources, state: sourcesState, error: sourcesError, retry: retrySources } = useListResource(fetchSources);
  const { items: allProviders, state: providersState, error: providersError, retry: retryProviders } = useProviderList();
  const providers = useMemo(() => allProviders.filter(p => p.enabled), [allProviders]);
  const [selectedSource, setSelectedSource] = useState(null);
  const [selectedProvider, setSelectedProvider] = useState(null);
  const [fileContent, setFileContent] = useState('');
  const [fileName, setFileName] = useState('');
  const [skippedFiles, setSkippedFiles] = useState([]);
  const [analyzing, setAnalyzing] = useState(false);
  // { message, fromBrowser }: the failed action that "Run again" repeats.
  const [importError, setImportError] = useState(null);
  const actionRef = useSwapFocus(Boolean(importError));
  const [analysisResult, setAnalysisResult] = useState(null);
  const suggestionsDraft = useDraftExit(analysisResult?.suggestedDocuments?.length > 0);
  // Change Source goes back to this source's button, Start Over to the whole list.
  const [lastSourceId, setLastSourceId] = useState(null);
  let step = 'sources';
  if (selectedSource) step = analysisResult ? `result ${analysisResult.suggestedDocuments?.length}` : 'upload';
  const stepRef = useSwapFocus(step);
  const headingId = useId();
  const [spotifyBrowserState, setSpotifyBrowserState] = useState(null);
  const [openingSpotifyBrowser, setOpeningSpotifyBrowser] = useState(false);
  const [importingSpotifyBrowser, setImportingSpotifyBrowser] = useState(false);

  useEffect(() => {
    setSelectedProvider((prev) => prev ?? startingSelection(providers));
  }, [providers]);

  const loadContent = (content, name, skipped = []) => {
    setFileContent(content);
    setFileName(name);
    setSkippedFiles(skipped);
    setAnalysisResult(null);
    setImportError(null);
  };

  const handleFileUpload = async (e) => {
    const files = [...(e.target.files ?? [])];
    if (files.length === 0) return;
    if (files.length > 1) {
      const { content, read, skipped } = await joinSpotifyFiles(files);
      if (read.length === 0) toast.error(`None of the files could be read. ${SPOTIFY_FILES_RULE}`);
      else loadContent(content, `${read.length} of ${files.length} files`, skipped);
      return;
    }
    const [file] = files;
    // A text never has more characters than its file has bytes.
    if (file.size > MAX_IMPORT_DATA_CHARS) {
      toast.error(`${file.name} has ${formatBytes(file.size)}. A file can have at most ${formatBytes(MAX_IMPORT_DATA_CHARS)}.`);
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      loadContent(event.target.result, file.name);
    };
    reader.readAsText(file);
  };

  const handleAnalyze = async () => {
    if (!selectedSource || !fileContent || !selectedProvider) {
      toast.error('Please select a source, upload a file, and choose a provider');
      return;
    }

    setAnalyzing(true);
    setAnalysisResult(null);
    setImportError(null);

    const result = await analyzeDigitalTwinImport(
      selectedSource.id,
      fileContent,
      selectedProvider.providerId,
      selectedProvider.model,
      { silent: true }
    ).catch(e => ({ error: e.message }));

    if (result.error) {
      setImportError({ message: result.error });
    } else {
      setAnalysisResult(result);
      toast.success(`Analyzed ${pluralize(result.itemCount, 'item')} from ${selectedSource.name}`);
    }

    setAnalyzing(false);
  };

  const handleOpenSpotifyBrowser = async () => {
    setOpeningSpotifyBrowser(true);
    const result = await openDigitalTwinSpotifyBrowser({ silent: true })
      .catch(e => ({ status: 'error', error: e.message }));
    setSpotifyBrowserState(result);
    if (result.status === 'error' || result.status === 'unavailable') {
      toast.error(result.error || result.message || 'Could not open Spotify in the managed browser');
    } else if (result.status === 'auth-required') {
      toast.warning(result.message);
    } else if (result.status === 'ready') {
      toast.success('Spotify privacy page is ready in the PortOS browser');
    }
    setOpeningSpotifyBrowser(false);
  };

  const needsSignIn = spotifyBrowserState?.status === 'auth-required';

  const handleImportSpotifyBrowser = async () => {
    if (needsSignIn) return;
    if (!selectedProvider) {
      toast.error('Choose an analysis provider first');
      return;
    }

    setImportingSpotifyBrowser(true);
    setImportError(null);
    const result = await importDigitalTwinSpotifyBrowser(
      selectedProvider.providerId,
      selectedProvider.model,
      { silent: true },
    ).catch(e => ({ status: 'error', error: e.message }));
    setSpotifyBrowserState(result);
    if (result.status === 'complete') {
      setAnalysisResult(result);
      toast.success('Spotify history imported and analyzed');
    } else if (result.status === 'pending') {
      toast.warning(result.message);
    } else if (result.status === 'auth-required') {
      toast.warning(result.message);
    } else {
      setImportError({ message: result.error || result.message || 'Spotify import failed', fromBrowser: true });
    }
    setImportingSpotifyBrowser(false);
  };

  const updateSuggestions = (update) => {
    setAnalysisResult(prev => prev && ({ ...prev, suggestedDocuments: update(prev.suggestedDocuments) }));
  };

  const handleReset = () => {
    setSelectedSource(null);
    setFileContent('');
    setFileName('');
    setSkippedFiles([]);
    setAnalysisResult(null);
    setSpotifyBrowserState(null);
    setImportError(null);
  };

  return (
    <div className="space-y-6">
      <SuggestedDocumentsExit draft={suggestionsDraft} />
      {/* Header */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-center gap-3 mb-4">
          <Upload className="w-6 h-6 text-port-accent-2" />
          <h2 className="text-xl font-semibold text-white">Import External Data</h2>
        </div>
        <p className="text-port-text-muted">
          Import data from external services to extract personality insights. PortOS reads the file itself and sends
          a summary of it to the AI provider you choose. With a model on this machine the summary stays here. The
          file is not stored. The run history keeps the summary that was sent.
        </p>
      </div>

      {/* Source Selection */}
      {!selectedSource && sourcesState === 'error' && (
        <ListLoadError what="import sources" error={sourcesError} onRetry={retrySources} />
      )}
      {!selectedSource && sourcesState !== 'error' && (
        <div ref={lastSourceId ? undefined : stepRef} role="group" aria-label="Import sources" className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {sources.map(source => {
            const Icon = SOURCE_ICONS[source.id] || FileText;
            const colorClass = SOURCE_COLORS[source.id] || 'text-gray-400 bg-gray-500/20';

            return (
              // The card is a div so its heading keeps its role; the button's ::after stretches over the card.
              <div
                key={source.id}
                className="relative p-6 bg-port-card rounded-lg border border-port-border hover:border-port-accent transition-colors has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-port-accent"
              >
                <div className="flex items-start gap-4">
                  <div className={`p-3 rounded-lg ${colorClass}`}>
                    <Icon className="w-6 h-6" />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <h3 className="font-semibold text-white">
                        <button
                          ref={source.id === lastSourceId ? stepRef : undefined}
                          type="button"
                          onClick={() => { setSelectedSource(source); setLastSourceId(source.id); }}
                          className="text-left focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-lg"
                        >
                          {source.name}
                        </button>
                      </h3>
                      <span className="text-xs text-gray-500 bg-port-bg px-2 py-1 rounded">
                        {source.format}
                      </span>
                    </div>
                    <p className="text-sm text-gray-400 mt-1">{source.description}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Source - Upload & Analyze */}
      {selectedSource && !analysisResult && (
        <div ref={stepRef} role="group" aria-labelledby={headingId} className="bg-port-card rounded-lg border border-port-border p-6">
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-3">
              {(() => {
                const Icon = SOURCE_ICONS[selectedSource.id] || FileText;
                const colorClass = SOURCE_COLORS[selectedSource.id] || 'text-gray-400 bg-gray-500/20';
                return (
                  <div className={`p-2 rounded-lg ${colorClass}`}>
                    <Icon className="w-5 h-5" />
                  </div>
                );
              })()}
              <div>
                <h3 id={headingId} className="font-semibold text-white">{selectedSource.name}</h3>
                <span className="text-xs text-gray-500">
                  {selectedSource.id === 'spotify' ? 'Managed browser or JSON files' : `${selectedSource.format} file`}
                </span>
              </div>
            </div>
            <button
              onClick={handleReset}
              className="text-sm text-gray-400 hover:text-white transition-colors"
            >
              Change Source
            </button>
          </div>

          {/* Spotify's privacy export can be linked through the persistent CDP browser. */}
          {selectedSource.id === 'spotify' && (
            <div className="mb-6 p-4 bg-port-bg rounded-lg border border-port-border">
              <div className="flex items-start gap-3">
                <Globe2 className="w-5 h-5 text-port-accent shrink-0 mt-0.5" />
                <div className="flex-1">
                  <h4 className="text-sm font-medium text-white mb-2">Import from the PortOS browser</h4>
                  <p className="text-sm text-port-text-muted mb-4">
                    PortOS opens Spotify&apos;s privacy page in its managed browser, where you can sign in once.
                    It never receives your Spotify password or API credentials. PortOS reads the downloaded archive
                    itself and sends a summary of it to the AI provider you choose below. The archive is removed after
                    analysis.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleOpenSpotifyBrowser}
                      disabled={openingSpotifyBrowser}
                      className="port-btn port-btn-tint gap-2 min-h-[40px] px-4 py-2 rounded-lg text-sm disabled:opacity-40"
                    >
                      {openingSpotifyBrowser ? <Loader2 className="w-4 h-4 animate-spin" /> : <Globe2 className="w-4 h-4" />}
                      {openingSpotifyBrowser ? 'Opening Spotify...' : 'Open Spotify in PortOS'}
                    </button>
                    {/* aria-disabled: a press can end in "sign in first", and `disabled` would drop the keyboard focus. */}
                    <button
                      ref={importingSpotifyBrowser ? actionRef : undefined}
                      type="button"
                      onClick={handleImportSpotifyBrowser}
                      disabled={importingSpotifyBrowser || !selectedProvider}
                      aria-disabled={needsSignIn || undefined}
                      className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
                      title={!selectedProvider ? 'Choose an analysis provider first' : undefined}
                    >
                      {importingSpotifyBrowser ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                      {importingSpotifyBrowser ? 'Checking Spotify...' : 'Request and import history'}
                    </button>
                  </div>
                  {spotifyBrowserState && (
                    <div className="mt-4 text-sm text-gray-400" role="status">
                      <span className={spotifyBrowserState.status === 'ready' ? 'text-port-success' : 'text-port-warning'}>
                        {spotifyBrowserState.status === 'ready' ? '● Ready' : `● ${spotifyBrowserState.status}`}
                      </span>{' '}
                      {spotifyBrowserState.message}{' '}
                      {needsSignIn && <OpenTabLink path={spotifyBrowserState.livePath} />}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Instructions for the manual sources, plus Spotify's explicit fallback. */}
          {selectedSource.id !== 'spotify' && (
            <div className="mb-6 p-4 bg-port-bg rounded-lg border border-port-border">
              <h4 className="text-sm font-medium text-white mb-2">How to export your data</h4>
              <p className="text-sm text-gray-400">{selectedSource.instructions}</p>
            </div>
          )}

          {/* File Upload */}
          <div className={`mb-6 ${selectedSource.id === 'spotify' ? 'p-4 bg-port-bg rounded-lg border border-port-border' : ''}`}>
            <span className="block text-sm font-medium text-gray-400 mb-2">
              {selectedSource.id === 'spotify' ? 'Manual fallback — upload the Spotify JSON files' : `Upload ${selectedSource.format} File`}
            </span>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              <FilePickerButton
                accept={selectedSource.format === 'CSV' ? '.csv,text/csv' : selectedSource.format === 'JSON' ? '.json,application/json' : '.ics,.ical,text/calendar'}
                multiple={selectedSource.id === 'spotify'}
                onChange={handleFileUpload}
                className="flex-1 min-w-0 flex items-center justify-center px-4 py-8 border-2 border-dashed border-port-border rounded-lg hover:border-port-accent transition-colors"
              >
                <div className="text-center min-w-0">
                  <Upload className="w-8 h-8 text-gray-500 mx-auto mb-2" />
                  <span className="text-sm text-gray-400 wrap-anywhere">
                    {fileContent ? `${fileName} loaded - click to change` : `Click to upload ${selectedSource.format} ${selectedSource.id === 'spotify' ? 'files' : 'file'}`}
                  </span>
                </div>
              </FilePickerButton>
            </div>
            {/* Always mounted: a screen reader announces a change in a status region, not a new region. */}
            <p role="status" className="mt-2 empty:mt-0 flex items-center gap-2 text-sm text-port-success wrap-anywhere">
              {fileContent && (
                <>
                  <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
                  {`File loaded: ${fileName} (${formatBytes(fileContent.length, 0)})`}
                </>
              )}
            </p>
            {skippedFiles.length > 0 && (
              <p className="mt-1 text-sm text-port-warning wrap-anywhere">
                Not read: {skippedFiles.join(', ')}. {SPOTIFY_FILES_RULE}
              </p>
            )}
          </div>

          {/* Provider Selection */}
          {providersState === 'error' ? (
            <ListLoadError className="mb-6" what="AI providers" error={providersError} onRetry={retryProviders} />
          ) : (
            <TwinProviderPicker
              className="mb-6"
              label="Analysis Provider"
              providers={providers}
              selected={selectedProvider}
              onChange={setSelectedProvider}
            />
          )}

          <p className="mb-6 text-sm text-port-text-muted">The summary of your {selectedSource.name} data holds {selectedSource.sends}.</p>

          {/* Analyze Button */}
          <button
            ref={importingSpotifyBrowser ? undefined : actionRef}
            onClick={handleAnalyze}
            disabled={!fileContent || analyzing}
            className="port-btn port-btn-primary w-full flex gap-2 px-6 py-3"
          >
            {analyzing ? (
              <>
                <RefreshCw className="w-5 h-5 animate-spin" />
                Analyzing...
              </>
            ) : (
              <>
                <Upload className="w-5 h-5" />
                Analyze Data
              </>
            )}
          </button>

          {importError && (
            <RunAgainAlert
              onRun={importError.fromBrowser ? handleImportSpotifyBrowser : handleAnalyze}
              disabled={analyzing || importingSpotifyBrowser}
            >
              {importError.message}
            </RunAgainAlert>
          )}
        </div>
      )}

      {/* Analysis Results */}
      {analysisResult && (
        <div ref={stepRef} role="group" aria-labelledby={headingId} className="space-y-6">
          {/* Summary */}
          <div className="bg-port-card rounded-lg border border-port-border p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 id={headingId} className="text-lg font-semibold text-white flex items-center gap-2">
                <Check className="w-5 h-5 text-port-success" />
                Analysis Complete
              </h3>
              <button
                onClick={() => suggestionsDraft.leave(() => { handleReset(); setLastSourceId(null); })}
                className="text-sm text-gray-400 hover:text-white flex items-center gap-1"
              >
                <Trash2 className="w-4 h-4" />
                Start Over
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-4">
              <div className="text-center p-3 bg-port-bg rounded-lg">
                <div className="text-2xl font-bold text-white">{analysisResult.itemCount}</div>
                <div className="text-xs text-gray-500">Items Analyzed</div>
              </div>
              <div className="text-center p-3 bg-port-bg rounded-lg">
                <div className="text-2xl font-bold text-white">
                  {analysisResult.insights?.patterns?.length || 0}
                </div>
                <div className="text-xs text-gray-500">Patterns Found</div>
              </div>
              <div className="text-center p-3 bg-port-bg rounded-lg">
                <div className="text-2xl font-bold text-white">
                  {analysisResult.insights?.personalityInferences?.values?.length || 0}
                </div>
                <div className="text-xs text-gray-500">Values Identified</div>
              </div>
              <div className="text-center p-3 bg-port-bg rounded-lg">
                <div className="text-2xl font-bold text-white">
                  {analysisResult.suggestedDocuments?.length || 0}
                </div>
                <div className="text-xs text-gray-500">Documents Suggested</div>
              </div>
            </div>

            {analysisResult.rawSummary && (
              <p className="text-gray-400 border-t border-port-border pt-4">
                {analysisResult.rawSummary}
              </p>
            )}
          </div>

          {/* Personality Inferences */}
          {analysisResult.insights?.personalityInferences && (
            <div className="bg-port-card rounded-lg border border-port-border p-6">
              <h3 className="text-lg font-semibold text-white mb-4">Personality Inferences</h3>

              {/* Big Five */}
              {analysisResult.insights.personalityInferences.bigFive && (
                <div className="mb-6">
                  <h4 className="text-sm font-medium text-gray-400 mb-3">Big Five Traits</h4>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-1 sm:gap-2">
                    {Object.entries(analysisResult.insights.personalityInferences.bigFive).map(([trait, score]) => {
                      const labels = { O: 'Open', C: 'Consc', E: 'Extra', A: 'Agree', N: 'Neuro' };
                      return (
                        <div key={trait} className="text-center">
                          <div className="text-[10px] sm:text-xs text-gray-500 mb-1">{labels[trait] || trait}</div>
                          <div className="h-16 bg-port-bg rounded-lg relative overflow-hidden">
                            <div
                              className="absolute bottom-0 left-0 right-0 bg-port-accent/50"
                              style={{ height: `${score * 100}%` }}
                            />
                            <div className="absolute inset-0 flex items-center justify-center">
                              <span className="text-sm font-medium text-white">
                                {Math.round(score * 100)}%
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Values & Interests */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {analysisResult.insights.personalityInferences.values?.length > 0 && (
                  <div>
                    <h4 className="text-sm font-medium text-gray-400 mb-2">Values</h4>
                    <div className="flex flex-wrap gap-2">
                      {analysisResult.insights.personalityInferences.values.map((value, i) => (
                        <span
                          key={i}
                          className="px-2 py-1 bg-port-accent-2/20 text-port-accent-2 rounded-lg text-sm"
                        >
                          {value}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {analysisResult.insights.personalityInferences.interests?.length > 0 && (
                  <div>
                    <h4 className="text-sm font-medium text-gray-400 mb-2">Interests</h4>
                    <div className="flex flex-wrap gap-2">
                      {analysisResult.insights.personalityInferences.interests.map((interest, i) => (
                        <span
                          key={i}
                          className="px-2 py-1 bg-port-accent/20 text-port-accent rounded-lg text-sm"
                        >
                          {interest}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Patterns & Preferences */}
          {(analysisResult.insights?.patterns?.length > 0 || analysisResult.insights?.preferences?.length > 0) && (
            <div className="bg-port-card rounded-lg border border-port-border p-6">
              <h3 className="text-lg font-semibold text-white mb-4">Patterns & Preferences</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                {analysisResult.insights.patterns?.length > 0 && (
                  <div>
                    <h4 className="text-sm font-medium text-gray-400 mb-2">Patterns</h4>
                    <ul className="space-y-2">
                      {analysisResult.insights.patterns.map((pattern, i) => (
                        <li key={i} className="text-sm text-gray-300 flex items-start gap-2">
                          <ChevronRight className="w-4 h-4 text-port-accent shrink-0 mt-0.5" />
                          {pattern}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {analysisResult.insights.preferences?.length > 0 && (
                  <div>
                    <h4 className="text-sm font-medium text-gray-400 mb-2">Preferences</h4>
                    <ul className="space-y-2">
                      {analysisResult.insights.preferences.map((pref, i) => (
                        <li key={i} className="text-sm text-gray-300 flex items-start gap-2">
                          <ChevronRight className="w-4 h-4 text-port-success shrink-0 mt-0.5" />
                          {pref}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Suggested Documents */}
          {analysisResult.suggestedDocuments?.length > 0 && (
            <div className="bg-port-card rounded-lg border border-port-border p-6">
              <h3 className="text-lg font-semibold text-white mb-4">Suggested Documents</h3>
              <p className="text-sm text-gray-400 mb-4">
                These documents have been generated from your {selectedSource?.name} data.
                Save them to add this information to your digital twin. Replace overwrites a document you already have.
              </p>
              <SuggestedDocuments
                source={selectedSource.id}
                documents={analysisResult.suggestedDocuments}
                onChange={updateSuggestions}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
