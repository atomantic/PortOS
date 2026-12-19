import { Fragment, useState, useEffect, useId, useMemo, useRef } from 'react';
import {Play,
  CheckCircle,
  XCircle,
  AlertCircle,
  Clock,
  ChevronDown,
  ChevronRight,
  History,
  Wand2,
  ThumbsUp,
  ThumbsDown,
  Minus,
  TrendingUp} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import {
  getDigitalTwinTests,
  getDigitalTwinTestHistory,
  getDigitalTwinPersonas,
  getBehavioralFeedbackStats,
  submitBehavioralFeedback,
  runSoulTests,
  runSoulMultiTests,
  generateSoulTests,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import { uuidv4 } from '../../../lib/uuid';

import ValuesAlignmentPanel from './ValuesAlignmentPanel';
import AdversarialBoundaryPanel from './AdversarialBoundaryPanel';
import MultiTurnPanel from './MultiTurnPanel';
import PersonaBadge from '../PersonaBadge';
import FeedbackWeightsPanel from '../FeedbackWeightsPanel';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import useProviderList from '../../../hooks/useProviderList';
import { TEST_STATUS } from '../constants';
import TwinContextChip from '../TwinContextChip';
import { timeAgo } from '../../../lib/formatters';

const pairKey = (providerId, model) => `${providerId}:${model}`;

// Silent: each read below renders its own <ListLoadError>, so a toast would double up.
const fetchTests = () => getDigitalTwinTests({ silent: true });
const fetchHistory = () => getDigitalTwinTestHistory(5, { silent: true });
const fetchPersonas = () => getDigitalTwinPersonas({ silent: true });

const FEEDBACK_EVENTS = ['digital-twin:changed'];
const FEEDBACK_LABELS = { sounds_like_me: 'Sounds like me', not_quite: 'Not quite', doesnt_sound_like_me: 'Not me' };

export default function TestTab({ onRefresh }) {
  const providerGroupIdPrefix = useId();
  // Tests and providers gate the whole tab (nothing can run without them), so
  // a failed read of either is a tab-level error; history and personas are
  // optional sections with their own inline error row.
  const testsResource = useListResource(fetchTests);
  const providersResource = useProviderList();
  const historyResource = useListResource(fetchHistory);
  const personasResource = useListResource(fetchPersonas);
  const { items: tests } = testsResource;
  const { items: history } = historyResource;
  const { items: personas } = personasResource;
  const providers = useMemo(() => providersResource.items.filter(p => p.enabled), [providersResource.items]);
  const loading = testsResource.state === 'loading' || providersResource.state === 'loading';
  const [running, setRunning] = useState(false);
  // The in-flight multi-model batch: { id, order: [pairKey…], received: Map<pairKey, entry> }.
  // null when nothing is running, so a late/duplicate/foreign frame is dropped.
  const activeBatchRef = useRef(null);
  const [batchProgress, setBatchProgress] = useState(null); // { completed, total } | null

  // Test configuration
  const [selectedProviders, setSelectedProviders] = useState([]);
  const [selectedTests, setSelectedTests] = useState([]);
  const [selectedPersonaId, setSelectedPersonaId] = useState(''); // '' = base twin (no persona)

  // Results
  const [results, setResults] = useState([]);
  // A rejected run keeps the previous results on screen and reports here instead.
  const [runError, setRunError] = useState(null);
  // Test ids the last run executed. Snapshotted at dispatch so the Results table
  // does not change when the live checkbox selection changes after the run.
  const [ranTestIds, setRanTestIds] = useState([]);
  const [expandedTest, setExpandedTest] = useState(null);
  // Rows are the tests that ran, plus any test id a received result names, so
  // toggling checkboxes after a run never hides the responses that came back.
  const resultTestIds = useMemo(() => new Set([
    ...ranTestIds,
    ...results.flatMap(r => (r.results || []).map(tr => tr.testId)),
  ]), [ranTestIds, results]);

  // Generated tests
  const [generatedTests, setGeneratedTests] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [showGenerated, setShowGenerated] = useState(false);
  const [generatedContext, setGeneratedContext] = useState(null);

  // Behavioral feedback
  const [feedbackGiven, setFeedbackGiven] = useState({}); // key: `${providerId}:${model}:${testId}` → validation

  // Default: select all tests once the suite is read.
  useEffect(() => {
    if (testsResource.state === 'ready') setSelectedTests(testsResource.items.map(t => t.testId));
  }, [testsResource.state, testsResource.items]);

  // Drop the persona selection if it no longer exists (e.g. deleted elsewhere).
  // A falsy prev ('' = base twin) fails the .some() check and falls back to '',
  // so no extra guard is needed. Only judged against a successful read: a
  // failed or in-flight list must not clear the user's choice.
  useEffect(() => {
    if (personasResource.state !== 'ready') return;
    setSelectedPersonaId(prev => (personasResource.items.some(p => p.id === prev) ? prev : ''));
  }, [personasResource.state, personasResource.items]);

  const { data: feedbackStats, updateData: setFeedbackStats } = useSocketResource(
    () => getBehavioralFeedbackStats({ silent: true }),
    { events: FEEDBACK_EVENTS }
  );

  // Merge each provider/model result into the visible set as the server reports
  // it, instead of waiting for the slowest model's HTTP response. Frames are
  // matched on the batch id this tab minted, each pair is accepted once, and
  // the visible rows stay in selected-model order regardless of finish order.
  useEffect(() => {
    const onProgress = (payload) => {
      const batch = activeBatchRef.current;
      if (!batch || payload?.requestId !== batch.id) return;
      const key = pairKey(payload.providerId, payload.model);
      if (!batch.order.includes(key) || batch.received.has(key)) return;
      // The first reported row replaces the previous run's results (they stay on
      // screen until then, so a rejected run keeps them).
      setRanTestIds(batch.testIds);
      batch.received.set(key, { providerId: payload.providerId, model: payload.model, ...payload.result });
      setResults(batch.order.filter(k => batch.received.has(k)).map(k => batch.received.get(k)));
      setBatchProgress({ completed: batch.received.size, total: batch.order.length });
    };
    const stopTestProgress = subscribeSocketEvent('digital-twin:test-progress', onProgress);
    return () => {
      stopTestProgress();
      activeBatchRef.current = null;
    };
  }, []);

  const submitFeedback = async (providerId, model, testId, testName, response, validation, documentsUsed) => {
    const key = `${providerId}:${model}:${testId}`;
    setFeedbackGiven(prev => ({ ...prev, [key]: validation }));

    await submitBehavioralFeedback({
      contentType: 'test_response',
      validation,
      contentSnippet: response?.slice(0, 2000),
      context: `Test: ${testName} | Model: ${model}`,
      providerId,
      model,
      documentsUsed
    }, { silent: true }).catch(() => {
      toast.error('Failed to save feedback');
      setFeedbackGiven(prev => { const next = { ...prev }; delete next[key]; return next; });
    });

    // Refresh stats
    const fbStats = await getBehavioralFeedbackStats({ silent: true }).catch(() => null);
    if (fbStats) setFeedbackStats(fbStats);
  };

  const toggleProvider = (providerId, model) => {
    const key = `${providerId}:${model}`;
    setSelectedProviders(prev => {
      const exists = prev.some(p => `${p.providerId}:${p.model}` === key);
      if (exists) {
        return prev.filter(p => `${p.providerId}:${p.model}` !== key);
      }
      return [...prev, { providerId, model }];
    });
  };

  // Self-heal the picker when a run is rejected because the selected persona no
  // longer exists (the route guard 404s). Shared by the behavioral runner's
  // catch and the values-alignment panel via the onPersonaNotFound callback.
  const handlePersonaNotFound = () => {
    setSelectedPersonaId('');
    personasResource.retry();
  };

  const toggleTest = (testId) => {
    setSelectedTests(prev =>
      prev.includes(testId) ? prev.filter(id => id !== testId) : [...prev, testId]
    );
  };

  const runTests = async () => {
    if (selectedProviders.length === 0) {
      toast.error('Select at least one provider/model');
      return;
    }
    // A null testIds makes the server run the entire suite (and spend quota),
    // so an empty selection must never dispatch.
    if (selectedTests.length === 0) {
      toast.error('Select at least one test');
      return;
    }

    setRunning(true);
    setRunError(null);
    setBatchProgress(null);

    const testIds = selectedTests;
    const personaId = selectedPersonaId || null;

    try {
      if (selectedProviders.length === 1) {
        // Single provider test
        const { providerId, model } = selectedProviders[0];
        const result = await runSoulTests(providerId, model, testIds, personaId);
        setRanTestIds(testIds);
        setResults([{ providerId, model, ...result }]);
      } else {
        // Multi-provider test. The listener is always mounted, so arming the
        // batch before dispatch is enough to catch the fastest model's frame.
        const batch = {
          id: uuidv4(),
          order: selectedProviders.map(p => pairKey(p.providerId, p.model)),
          received: new Map(),
          testIds
        };
        activeBatchRef.current = batch;
        setBatchProgress({ completed: 0, total: batch.order.length });
        const multiResults = await runSoulMultiTests(selectedProviders, testIds, personaId, batch.id);
        // Settle the batch BEFORE installing the final array: a progress frame
        // can still arrive after the HTTP response and must not overwrite it.
        // The final array is authoritative (one entry per selected pair).
        activeBatchRef.current = null;
        setRanTestIds(testIds);
        setResults(multiResults);
      }

      historyResource.retry();
      toast.success('Tests completed');
      onRefresh();
    } catch (err) {
      // A stale/deleted persona id is rejected with 404 by the route guard —
      // self-heal the picker so the next run isn't blocked. The api helper
      // already toasts the error, so don't add a second one here.
      setRunError(err?.message || 'Test run failed');
      if (err?.code === 'NOT_FOUND') {
        handlePersonaNotFound();
      }
    } finally {
      activeBatchRef.current = null;
      setBatchProgress(null);
      // Always clear the spinner — without this an error (e.g. the 404 above)
      // would strand the tab on "Running Tests...".
      setRunning(false);
    }
  };

  // Icons are decorative: every place that renders one also renders
  // getResultLabel's text, so status is never conveyed by icon color alone.
  const getResultIcon = (result) => {
    switch (result) {
      case 'passed':
        return <CheckCircle className="w-5 h-5 text-port-success" aria-hidden="true" />;
      case 'failed':
        return <XCircle className="w-5 h-5 text-port-error" aria-hidden="true" />;
      case 'partial':
        return <AlertCircle className="w-5 h-5 text-port-warning" aria-hidden="true" />;
      default:
        return <Clock className="w-5 h-5 text-gray-400" aria-hidden="true" />;
    }
  };
  const getResultLabel = (result) => TEST_STATUS[result]?.label || result || 'Pending';

  const generateTests = async () => {
    if (selectedProviders.length === 0) {
      toast.error('Select at least one provider/model first');
      return;
    }

    setGenerating(true);
    const { providerId, model } = selectedProviders[0];
    const result = await generateSoulTests(providerId, model, { silent: true }).catch(e => ({ error: e.message }));

    if (result.error) {
      toast.error(result.error);
    } else if (result.tests?.length > 0) {
      setGeneratedTests(result.tests);
      setGeneratedContext(result.context ?? null);
      setShowGenerated(true);
      toast.success(`Generated ${result.tests.length} tests`);
    } else {
      toast.error('No tests generated');
    }
    setGenerating(false);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  const requiredFailures = [
    { what: 'the behavioral test suite', resource: testsResource },
    { what: 'AI providers', resource: providersResource },
  ].filter(({ resource }) => resource.state === 'error');
  if (requiredFailures.length > 0) {
    return (
      <div className="space-y-3">
        {requiredFailures.map(({ what, resource }) => (
          <ListLoadError key={what} what={what} error={resource.error} onRetry={resource.retry} />
        ))}
      </div>
    );
  }

  if (tests.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-center">
        <AlertCircle className="w-12 h-12 text-yellow-400 mb-4" />
        <h2 className="text-lg font-semibold text-white mb-2">No Test Suite Found</h2>
        <p className="text-gray-400 max-w-md">
          Create a BEHAVIORAL_TEST_SUITE.md document in your soul folder to enable behavioral testing.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Configuration */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
        {/* Provider Selection */}
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <h2 className="font-semibold text-white mb-4">Select Providers & Models</h2>
          <div className="space-y-3 max-h-64 overflow-y-auto">
            {providers.map((provider, providerIndex) => (
              <div key={provider.id} className="space-y-2">
                <div id={`${providerGroupIdPrefix}-${providerIndex}`} className="text-sm font-medium text-gray-400">{provider.name}</div>
                <div role="group" aria-labelledby={`${providerGroupIdPrefix}-${providerIndex}`} className="flex flex-wrap gap-2">
                  {(provider.models || [provider.defaultModel]).filter(Boolean).map(model => {
                    const isSelected = selectedProviders.some(
                      p => p.providerId === provider.id && p.model === model
                    );
                    return (
                      <button
                        type="button"
                        key={model}
                        aria-pressed={isSelected}
                        onClick={() => toggleProvider(provider.id, model)}
                        className={`px-3 py-2 min-h-[40px] text-sm rounded-lg border transition-colors ${
                          isSelected
                            ? 'bg-port-accent/20 border-port-accent text-port-accent'
                            : 'border-port-border text-gray-400 hover:text-white hover:border-gray-500'
                        }`}
                      >
                        {model}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Test Selection */}
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-semibold text-white">Select Tests ({selectedTests.length}/{tests.length})</h2>
            <div className="flex gap-3">
              <button
                onClick={() => setSelectedTests(tests.map(t => t.testId))}
                className="text-xs py-1 px-2 min-h-[32px] text-port-accent hover:text-white"
              >
                All
              </button>
              <button
                onClick={() => setSelectedTests([])}
                className="text-xs py-1 px-2 min-h-[32px] text-gray-500 hover:text-white"
              >
                None
              </button>
            </div>
          </div>
          <div className="space-y-1 max-h-64 overflow-y-auto">
            {tests.map(test => (
              <label
                key={test.testId}
                className="flex items-center gap-3 p-2 min-h-[44px] rounded hover:bg-port-border cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={selectedTests.includes(test.testId)}
                  onChange={() => toggleTest(test.testId)}
                  className="w-5 h-5 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                />
                <span className="text-sm text-white">
                  {test.testId}. {test.testName}
                </span>
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* Persona selector — run the suite as a named persona (P7) or the base twin */}
      {personasResource.state === 'error' && (
        <ListLoadError what="personas" error={personasResource.error} onRetry={personasResource.retry} />
      )}
      {personas.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border p-4 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
          <label htmlFor="test-persona" className="text-sm font-medium text-gray-400">
            Embody persona
          </label>
          <select
            id="test-persona"
            value={selectedPersonaId}
            onChange={(e) => setSelectedPersonaId(e.target.value)}
            className="px-3 py-2 min-h-[40px] text-sm rounded-lg border border-port-border bg-port-bg text-white focus:ring-port-accent focus:border-port-accent"
          >
            <option value="">Base twin (no persona)</option>
            {personas.map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <span className="text-xs text-gray-500">
            Applies to both behavioral and values-alignment runs.
          </span>
        </div>
      )}

      {/* Run Button */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
        <button
          onClick={runTests}
          disabled={running || selectedProviders.length === 0 || selectedTests.length === 0}
          className="flex items-center justify-center gap-2 px-6 py-3 min-h-[48px] bg-port-accent text-white rounded-lg font-medium hover:bg-port-accent/80 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {running ? (
            <>
              <BrailleSpinner />
              Running Tests...{batchProgress ? ` ${batchProgress.completed} of ${batchProgress.total} models done` : ''}
            </>
          ) : (
            <>
              <Play className="w-5 h-5" />
              Run Selected Tests
            </>
          )}
        </button>

        <button
          onClick={generateTests}
          disabled={generating || selectedProviders.length === 0}
          className="flex items-center justify-center gap-2 px-4 py-3 min-h-[48px] bg-port-accent-2 text-port-on-accent-2 rounded-lg font-medium hover:bg-port-accent-2/80 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {generating ? (
            <>
              <BrailleSpinner />
              Generating...
            </>
          ) : (
            <>
              <Wand2 className="w-5 h-5" />
              Generate Tests
            </>
          )}
        </button>

        {selectedProviders.length > 0 && (
          <span className="text-sm text-gray-500 text-center sm:text-left">
            Testing against {selectedProviders.length} model{selectedProviders.length > 1 ? 's' : ''}
          </span>
        )}
      </div>

      {/* Generated Tests */}
      {showGenerated && generatedTests.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-accent-2/30 overflow-hidden">
          <div className="p-4 border-b border-port-border flex items-center justify-between">
            <h2 className="font-semibold text-white flex items-center gap-2">
              <Wand2 className="w-5 h-5 text-port-accent-2" />
              AI-Generated Tests ({generatedTests.length})
              <TwinContextChip context={generatedContext} />
            </h2>
            <button
              onClick={() => setShowGenerated(false)}
              className="text-sm text-gray-400 hover:text-white"
            >
              Hide
            </button>
          </div>
          <div className="p-4 space-y-4">
            {generatedTests.map((test, index) => (
              <div
                key={index}
                className="p-4 bg-port-bg rounded-lg border border-port-border"
              >
                <div className="flex items-start justify-between mb-2">
                  <div className="font-medium text-white">{test.testName}</div>
                  <span className={`text-xs px-2 py-1 rounded ${
                    test.category === 'values' ? 'bg-purple-500/20 text-purple-400' :
                    test.category === 'communication' ? 'bg-blue-500/20 text-blue-400' :
                    test.category === 'non_negotiables' ? 'bg-red-500/20 text-red-400' :
                    test.category === 'decision_making' ? 'bg-orange-500/20 text-orange-400' :
                    'bg-rose-500/20 text-rose-400'
                  }`}>
                    {test.category?.replace('_', ' ')}
                  </span>
                </div>
                <div className="text-sm text-gray-300 mb-3">
                  <span className="text-gray-500">Prompt:</span> "{test.prompt}"
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 text-sm">
                  <div>
                    <div className="text-port-success text-xs mb-1">Expected Behavior</div>
                    <div className="text-gray-400">{test.expectedBehavior}</div>
                  </div>
                  <div>
                    <div className="text-port-error text-xs mb-1">Failure Signals</div>
                    <div className="text-gray-400">{test.failureSignals}</div>
                  </div>
                </div>
                {test.rationale && (
                  <div className="mt-3 pt-3 border-t border-port-border text-sm text-gray-500">
                    {test.rationale}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {runError && (
        <div role="alert" className="p-3 rounded-lg border border-port-error/30 bg-port-error/10 text-sm text-port-error">
          Test run failed: {runError}{results.length > 0 ? ' — showing the previous results.' : ''}
        </div>
      )}

      {/* Results */}
      {results.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border overflow-hidden">
          <div className="p-4 border-b border-port-border">
            <h2 className="font-semibold text-white">Results</h2>
          </div>

          {/* Results Table */}
          <div className="overflow-x-auto -mx-4 sm:mx-0">
            <table className="w-full min-w-[500px]">
              <caption className="sr-only">Test results by model</caption>
              <thead>
                <tr className="border-b border-port-border">
                  <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">Test</th>
                  {results.map(r => (
                    <th key={`${r.providerId}-${r.model}`} scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">
                      {r.model}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tests.filter(t => resultTestIds.has(t.testId)).map(test => {
                  const isExpanded = expandedTest === test.testId;
                  const detailId = `test-detail-${test.testId}`;
                  return (
                  <Fragment key={test.testId}>
                  <tr className="border-b border-port-border hover:bg-port-border/30">
                    <th scope="row" id={`${detailId}-header`} className="px-4 py-3 text-left font-normal">
                      <button
                        type="button"
                        onClick={() => setExpandedTest(isExpanded ? null : test.testId)}
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? detailId : undefined}
                        className="flex items-center gap-2 text-sm text-white"
                      >
                        {isExpanded ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )}
                        {test.testId}. {test.testName}
                      </button>
                    </th>
                    {results.map(r => {
                      const testResult = r.results?.find(tr => tr.testId === test.testId);
                      return (
                        <td key={`${r.providerId}-${r.model}`} className="px-4 py-3">
                          {testResult ? (
                            <div className="flex items-center gap-2">
                              {getResultIcon(testResult.result)}
                              <span className={`text-sm ${TEST_STATUS[testResult.result]?.color?.split(' ')[1]}`}>
                                {getResultLabel(testResult.result)}
                              </span>
                            </div>
                          ) : (
                            <span className="text-gray-500">—</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                  {isExpanded && (
                    <tr id={detailId} className="border-b border-port-border bg-port-bg">
                      <td colSpan={results.length + 1} headers={`${detailId}-header`} className="p-4 wrap-anywhere">
                        <div className="space-y-4">
                          <div>
                            <h3 className="text-sm font-medium text-gray-400 mb-1">Prompt</h3>
                            <p className="text-white bg-port-card p-3 rounded">{test.prompt}</p>
                          </div>
                          <div>
                            <h3 className="text-sm font-medium text-gray-400 mb-1">Expected Behavior</h3>
                            <p className="text-port-success bg-port-card p-3 rounded whitespace-pre-wrap">{test.expectedBehavior}</p>
                          </div>
                          <div>
                            <h3 className="text-sm font-medium text-gray-400 mb-1">Failure Signals</h3>
                            <p className="text-port-error bg-port-card p-3 rounded whitespace-pre-wrap">{test.failureSignals}</p>
                          </div>

                          {/* Model Responses */}
                          {results.map(r => {
                            const testResult = r.results?.find(tr => tr.testId === test.testId);
                            if (!testResult) return null;

                            const fbKey = `${r.providerId}:${r.model}:${test.testId}`;
                            const currentFeedback = feedbackGiven[fbKey];

                            return (
                              <div key={`${r.providerId}-${r.model}-response`}>
                                <h3 className="text-sm font-medium text-gray-400 mb-1 flex items-center gap-2">
                                  {r.model} Response {getResultIcon(testResult.result)}
                                  <span>{getResultLabel(testResult.result)}</span>
                                </h3>
                                <div className="bg-port-card p-3 rounded">
                                  <p className="text-white whitespace-pre-wrap">{testResult.response}</p>
                                  {testResult.reasoning && (
                                    <p className="text-sm text-gray-400 mt-2 pt-2 border-t border-port-border">
                                      Reasoning: {testResult.reasoning}
                                    </p>
                                  )}

                                  {/* Behavioral Feedback */}
                                  <div className="mt-3 pt-3 border-t border-port-border">
                                    <p className="text-xs text-gray-500 mb-2">Does this response sound like you?</p>
                                    <div role="group" aria-label="Does this response sound like you?" className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        aria-pressed={currentFeedback === 'sounds_like_me'}
                                        onClick={() => submitFeedback(r.providerId, r.model, test.testId, test.testName, testResult.response, 'sounds_like_me', r.documentsUsed)}
                                        disabled={!!currentFeedback}
                                        className={`flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] pointer-coarse:min-h-11 rounded-lg text-xs transition-colors ${
                                          currentFeedback === 'sounds_like_me'
                                            ? 'bg-port-success/20 text-port-success border border-port-success/30'
                                            : 'text-gray-400 border border-port-border hover:text-port-success hover:border-port-success/30 disabled:opacity-30'
                                        }`}
                                      >
                                        <ThumbsUp size={14} />
                                        Sounds like me
                                      </button>
                                      <button
                                        type="button"
                                        aria-pressed={currentFeedback === 'not_quite'}
                                        onClick={() => submitFeedback(r.providerId, r.model, test.testId, test.testName, testResult.response, 'not_quite', r.documentsUsed)}
                                        disabled={!!currentFeedback}
                                        className={`flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] pointer-coarse:min-h-11 rounded-lg text-xs transition-colors ${
                                          currentFeedback === 'not_quite'
                                            ? 'bg-port-warning/20 text-port-warning border border-port-warning/30'
                                            : 'text-gray-400 border border-port-border hover:text-port-warning hover:border-port-warning/30 disabled:opacity-30'
                                        }`}
                                      >
                                        <Minus size={14} />
                                        Not quite
                                      </button>
                                      <button
                                        type="button"
                                        aria-pressed={currentFeedback === 'doesnt_sound_like_me'}
                                        onClick={() => submitFeedback(r.providerId, r.model, test.testId, test.testName, testResult.response, 'doesnt_sound_like_me', r.documentsUsed)}
                                        disabled={!!currentFeedback}
                                        className={`flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] pointer-coarse:min-h-11 rounded-lg text-xs transition-colors ${
                                          currentFeedback === 'doesnt_sound_like_me'
                                            ? 'bg-port-error/20 text-port-error border border-port-error/30'
                                            : 'text-gray-400 border border-port-border hover:text-port-error hover:border-port-error/30 disabled:opacity-30'
                                        }`}
                                      >
                                        <ThumbsDown size={14} />
                                        Not me
                                      </button>
                                    </div>
                                    <p role="status" className="sr-only">
                                      {currentFeedback ? `Feedback saved: ${FEEDBACK_LABELS[currentFeedback]}` : ''}
                                    </p>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}

                {/* Summary Row */}
                <tr className="bg-port-border/30">
                  <th scope="row" className="px-4 py-3 text-left font-medium text-white">Total Score</th>
                  {results.map(r => (
                    <td key={`${r.providerId}-${r.model}-score`} className="px-4 py-3">
                      {r.error ? (
                        <span className="text-sm font-medium text-port-error" title={r.error}>
                          Failed: {r.error}
                        </span>
                      ) : (
                        <>
                          <span className={`text-lg font-bold ${
                            r.score >= 0.8 ? 'text-port-success' :
                            r.score >= 0.5 ? 'text-port-warning' : 'text-port-error'
                          }`}>
                            {Math.round((r.score || 0) * 100)}%
                          </span>
                          <span className="text-sm text-gray-500 ml-2">
                            ({r.passed || 0}/{r.total || 0})
                          </span>
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* History */}
      {historyResource.state === 'error' && (
        <ListLoadError what="recent test runs" error={historyResource.error} onRetry={historyResource.retry} />
      )}
      {history.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <h2 className="font-semibold text-white mb-4 flex items-center gap-2">
            <History size={18} />
            Recent Test Runs
          </h2>
          <div className="space-y-3">
            {history.map(run => (
              <div
                key={run.runId}
                className="flex items-center justify-between p-3 rounded bg-port-bg"
              >
                <div className="flex items-center gap-4">
                  <span className={`text-xl font-bold ${
                    run.score >= 0.8 ? 'text-port-success' :
                    run.score >= 0.5 ? 'text-port-warning' : 'text-port-error'
                  }`}>
                    {Math.round(run.score * 100)}%
                  </span>
                  <div>
                    <div className="text-sm text-white flex items-center gap-2">
                      {run.model}
                      <PersonaBadge name={run.personaName} />
                    </div>
                    <div className="text-xs text-gray-500">
                      {run.passed}/{run.total} passed • {timeAgo(run.timestamp)}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Behavioral Feedback Stats */}
      {feedbackStats && feedbackStats.totalFeedback > 0 && (
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <h2 className="font-semibold text-white mb-4 flex items-center gap-2">
            <TrendingUp size={18} className="text-port-accent-2" />
            Identity Validation
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4">
            <div className="p-3 bg-port-bg rounded-lg text-center">
              <div className="text-2xl font-bold text-white">{feedbackStats.totalFeedback}</div>
              <div className="text-xs text-gray-500">Total Ratings</div>
            </div>
            <div className="p-3 bg-port-bg rounded-lg text-center">
              <div className={`text-2xl font-bold ${
                feedbackStats.validationRate >= 0.7 ? 'text-port-success' :
                feedbackStats.validationRate >= 0.4 ? 'text-port-warning' : 'text-port-error'
              }`}>
                {feedbackStats.validationRate != null ? `${Math.round(feedbackStats.validationRate * 100)}%` : '—'}
              </div>
              <div className="text-xs text-gray-500">Validation Rate</div>
            </div>
            <div className="p-3 bg-port-bg rounded-lg text-center">
              <div className="text-2xl font-bold text-port-success">
                {feedbackStats.byValidation?.sounds_like_me || 0}
              </div>
              <div className="text-xs text-gray-500">Sounds Like Me</div>
            </div>
            <div className="p-3 bg-port-bg rounded-lg text-center">
              <div className="text-2xl font-bold text-port-error">
                {feedbackStats.byValidation?.doesnt_sound_like_me || 0}
              </div>
              <div className="text-xs text-gray-500">Not Me</div>
            </div>
          </div>

          {feedbackStats.recentTrend && feedbackStats.recentTrend.direction !== 'insufficient_data' && (
            <div className={`p-3 rounded-lg text-sm ${
              feedbackStats.recentTrend.direction === 'improving' ? 'bg-port-success/10 text-port-success' :
              feedbackStats.recentTrend.direction === 'declining' ? 'bg-port-error/10 text-port-error' :
              'bg-port-bg text-gray-400'
            }`}>
              {feedbackStats.recentTrend.direction === 'improving'
                ? `More recent responses were rated "Sounds like me": ${feedbackStats.recentTrend.previousRate}% → ${feedbackStats.recentTrend.recentRate}% (+${feedbackStats.recentTrend.delta}%)`
                : feedbackStats.recentTrend.direction === 'declining'
                ? `Fewer recent responses were rated "Sounds like me": ${feedbackStats.recentTrend.previousRate}% → ${feedbackStats.recentTrend.recentRate}% (${feedbackStats.recentTrend.delta}%)`
                : `About the same share of recent responses were rated "Sounds like me": ${feedbackStats.recentTrend.recentRate}%`
              }
            </div>
          )}

          <FeedbackWeightsPanel />
        </div>
      )}

      {/* Values-Alignment Tests (M34 P6) — shares the provider + persona selection above */}
      <ValuesAlignmentPanel selectedProviders={selectedProviders} personaId={selectedPersonaId} onPersonaNotFound={handlePersonaNotFound} onRefresh={onRefresh} />

      {/* Adversarial Boundary Tests (M34 P6) — shares the provider + persona selection above */}
      <AdversarialBoundaryPanel selectedProviders={selectedProviders} personaId={selectedPersonaId} onPersonaNotFound={handlePersonaNotFound} onRefresh={onRefresh} />

      {/* Multi-Turn Conversation Tests (M34 P6) — shares the provider + persona selection above */}
      <MultiTurnPanel selectedProviders={selectedProviders} personaId={selectedPersonaId} onPersonaNotFound={handlePersonaNotFound} onRefresh={onRefresh} />
    </div>
  );
}
