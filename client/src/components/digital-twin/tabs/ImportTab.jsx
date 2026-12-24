import { useEffect, useMemo, useState } from 'react';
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
  Save,
  Trash2
} from '../../icons';
import {
  getDigitalTwinImportSources,
  analyzeDigitalTwinImport,
  openDigitalTwinSpotifyBrowser,
  importDigitalTwinSpotifyBrowser,
  saveDigitalTwinImport,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import TwinProviderPicker from '../TwinProviderPicker.jsx';
import RunAgainAlert from '../RunAgainAlert';
import { startingSelection } from '../../../lib/providers/providerModels.js';
import { formatBytes } from '../../../lib/formatters';
import FilePickerButton from '../../ui/FilePickerButton';
import { pluralize } from '../../../lib/textUtils';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import useProviderList from '../../../hooks/useProviderList';

const SOURCE_ICONS = {
  goodreads: BookOpen,
  spotify: Music,
  letterboxd: Film,
  ical: Calendar
};

const SOURCE_COLORS = {
  goodreads: 'text-amber-400 bg-amber-500/20',
  spotify: 'text-green-400 bg-green-500/20',
  letterboxd: 'text-orange-400 bg-orange-500/20',
  ical: 'text-blue-400 bg-blue-500/20'
};

const fetchSources = () => getDigitalTwinImportSources({ silent: true }).then((data) => data?.sources ?? []);

export default function ImportTab() {
  const { items: sources, state: sourcesState, error: sourcesError, retry: retrySources } = useListResource(fetchSources);
  const { items: allProviders, state: providersState, error: providersError, retry: retryProviders } = useProviderList();
  const providers = useMemo(() => allProviders.filter(p => p.enabled), [allProviders]);
  const [selectedSource, setSelectedSource] = useState(null);
  const [selectedProvider, setSelectedProvider] = useState(null);
  const [fileContent, setFileContent] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  // { message, fromBrowser }: the failed action that "Run again" repeats.
  const [importError, setImportError] = useState(null);
  const [analysisResult, setAnalysisResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [spotifyBrowserState, setSpotifyBrowserState] = useState(null);
  const [openingSpotifyBrowser, setOpeningSpotifyBrowser] = useState(false);
  const [importingSpotifyBrowser, setImportingSpotifyBrowser] = useState(false);

  useEffect(() => {
    setSelectedProvider((prev) => prev ?? startingSelection(providers));
  }, [providers]);

  const handleFileUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      setFileContent(event.target.result);
      setAnalysisResult(null);
      setImportError(null);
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

  const handleImportSpotifyBrowser = async () => {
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

  const handleSaveDocument = async (suggestedDoc) => {
    setSaving(true);

    const result = await saveDigitalTwinImport(
      selectedSource.id,
      suggestedDoc,
      { silent: true }
    ).catch(e => ({ error: e.message }));

    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success(`Document "${suggestedDoc.title}" saved successfully`);
      // Remove saved document from suggestions
      setAnalysisResult(prev => ({
        ...prev,
        suggestedDocuments: prev.suggestedDocuments?.filter(d => d.filename !== suggestedDoc.filename)
      }));
    }

    setSaving(false);
  };

  const handleReset = () => {
    setSelectedSource(null);
    setFileContent('');
    setAnalysisResult(null);
    setSpotifyBrowserState(null);
    setImportError(null);
  };

  return (
    <div className="space-y-6">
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
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {sources.map(source => {
            const Icon = SOURCE_ICONS[source.id] || FileText;
            const colorClass = SOURCE_COLORS[source.id] || 'text-gray-400 bg-gray-500/20';

            return (
              <button
                key={source.id}
                onClick={() => setSelectedSource(source)}
                className="p-6 bg-port-card rounded-lg border border-port-border hover:border-port-accent transition-colors text-left"
              >
                <div className="flex items-start gap-4">
                  <div className={`p-3 rounded-lg ${colorClass}`}>
                    <Icon className="w-6 h-6" />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center justify-between">
                      <h3 className="font-semibold text-white">{source.name}</h3>
                      <span className="text-xs text-gray-500 bg-port-bg px-2 py-1 rounded">
                        {source.format}
                      </span>
                    </div>
                    <p className="text-sm text-gray-400 mt-1">{source.description}</p>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Selected Source - Upload & Analyze */}
      {selectedSource && !analysisResult && (
        <div className="bg-port-card rounded-lg border border-port-border p-6">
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
                <h3 className="font-semibold text-white">{selectedSource.name}</h3>
                <span className="text-xs text-gray-500">
                  {selectedSource.id === 'spotify' ? 'Managed browser or JSON file' : `${selectedSource.format} file`}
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
                    <button
                      type="button"
                      onClick={handleImportSpotifyBrowser}
                      disabled={importingSpotifyBrowser || !selectedProvider || spotifyBrowserState?.status === 'auth-required'}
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
                      {spotifyBrowserState.message}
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
              {selectedSource.id === 'spotify' ? 'Manual fallback — upload a Spotify JSON file' : `Upload ${selectedSource.format} File`}
            </span>
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              <FilePickerButton
                accept={selectedSource.format === 'CSV' ? '.csv,text/csv' : selectedSource.format === 'JSON' ? '.json,application/json' : '.ics,.ical,text/calendar'}
                onChange={handleFileUpload}
                ariaLabel={`Upload ${selectedSource.format} file`}
                className="flex-1 flex items-center justify-center px-4 py-8 border-2 border-dashed border-port-border rounded-lg hover:border-port-accent transition-colors"
              >
                <div className="text-center">
                  <Upload className="w-8 h-8 text-gray-500 mx-auto mb-2" />
                  <span className="text-sm text-gray-400">
                    {fileContent ? 'File loaded - click to change' : `Click to upload ${selectedSource.format} file`}
                  </span>
                </div>
              </FilePickerButton>
            </div>
            {fileContent && (
              <div className="mt-2 flex items-center gap-2 text-sm text-port-success">
                <Check className="w-4 h-4" />
                File loaded ({formatBytes(fileContent.length, 0)})
              </div>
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
        <div className="space-y-6">
          {/* Summary */}
          <div className="bg-port-card rounded-lg border border-port-border p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-white flex items-center gap-2">
                <Check className="w-5 h-5 text-port-success" />
                Analysis Complete
              </h3>
              <button
                onClick={handleReset}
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
              <h3 className="text-lg font-semibold text-white mb-4">Save as Documents</h3>
              <p className="text-sm text-gray-400 mb-4">
                These documents have been generated from your {selectedSource?.name} data.
                Save them to add this information to your digital twin.
              </p>
              <div className="space-y-3">
                {analysisResult.suggestedDocuments.map((doc, i) => (
                  <div
                    key={i}
                    className="p-4 bg-port-bg rounded-lg border border-port-border"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <FileText className="w-4 h-4 text-gray-400" />
                        <span className="font-medium text-white">{doc.title}</span>
                        <span className="text-xs text-gray-500 bg-port-card px-2 py-0.5 rounded">
                          {doc.category}
                        </span>
                      </div>
                      <button
                        onClick={() => handleSaveDocument(doc)}
                        disabled={saving}
                        className="port-btn port-btn-primary flex gap-1"
                      >
                        <Save className="w-4 h-4" />
                        Save
                      </button>
                    </div>
                    <p className="text-xs text-gray-500">{doc.filename}</p>
                    <details className="mt-2">
                      <summary className="text-sm text-port-accent cursor-pointer hover:text-white">
                        Preview content
                      </summary>
                      <pre className="mt-2 p-3 bg-port-card rounded text-xs text-gray-300 overflow-x-auto whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                        {doc.content}
                      </pre>
                    </details>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
