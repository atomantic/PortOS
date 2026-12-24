import { Fragment, useState, useEffect, useId, useMemo, useRef } from 'react';
import {Play,
  CheckCircle,
  XCircle,
  AlertCircle,
  Clock,
  ChevronDown,
  ChevronRight,
  History,
  Plus,
  Wand2} from '../../icons';
import { Link } from '../../../lib/router/index.js';
import BrailleSpinner from '../../BrailleSpinner';
import {
  getDigitalTwinTests,
  getDigitalTwinTestHistory,
  getDigitalTwinPersonas,
  runDigitalTwinTests,
  runDigitalTwinMultiTests,
  generateDigitalTwinTests,
  addDigitalTwinTests,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { uuidv4 } from '../../../lib/uuid';

import ValuesAlignmentPanel from './ValuesAlignmentPanel';
import AdversarialBoundaryPanel from './AdversarialBoundaryPanel';
import MultiTurnPanel from './MultiTurnPanel';
import PersonaBadge from '../PersonaBadge';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import useProviderList from '../../../hooks/useProviderList';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { TEST_STATUS } from '../constants';
import TwinContextChip from '../TwinContextChip';
import RunScore, { toastRunDone } from '../RunScore';
import { timeAgo } from '../../../lib/formatters';
import { modelOrProviderDefault, providerModelOptions } from '../../../lib/providers/providerModels.js';
import { MAX_MODELS_PER_TEST_RUN } from '../../../../../server/lib/digitalTwin/inputLimits.js';

// No model named (null here, left out of a progress frame) is one choice: the provider's default.
const pairKey = (providerId, model) => `${providerId}:${model || ''}`;

// Silent: each read below renders its own <ListLoadError>, so a toast would double up.
const fetchTests = () => getDigitalTwinTests({ silent: true });
const fetchHistory = () => getDigitalTwinTestHistory(5, { silent: true });
const fetchPersonas = () => getDigitalTwinPersonas({ silent: true });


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

  // A test starts selected when it first appears: the whole suite after the read, then each one added here.
  const seenTestIds = useRef(new Set());
  useEffect(() => {
    const fresh = tests.map(t => t.testId).filter(id => !seenTestIds.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) seenTestIds.current.add(id);
    setSelectedTests(prev => [...prev, ...fresh]);
  }, [tests]);

  // Drop the persona selection if it no longer exists (e.g. deleted elsewhere).
  // A falsy prev ('' = base twin) fails the .some() check and falls back to '',
  // so no extra guard is needed. Only judged against a successful read: a
  // failed or in-flight list must not clear the user's choice.
  useEffect(() => {
    if (personasResource.state !== 'ready') return;
    setSelectedPersonaId(prev => (personasResource.items.some(p => p.id === prev) ? prev : ''));
  }, [personasResource.state, personasResource.items]);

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

  const toggleProvider = (providerId, model) => {
    const key = pairKey(providerId, model);
    setSelectedProviders(prev => {
      const others = prev.filter(p => pairKey(p.providerId, p.model) !== key);
      return others.length < prev.length ? others : [...prev, { providerId, model }];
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
      let runs;
      if (selectedProviders.length === 1) {
        // Single provider test
        const { providerId, model } = selectedProviders[0];
        const result = await runDigitalTwinTests(providerId, model, testIds, personaId);
        setRanTestIds(testIds);
        runs = [{ providerId, model, ...result }];
        setResults(runs);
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
        const multiResults = await runDigitalTwinMultiTests(selectedProviders, testIds, personaId, batch.id);
        // Settle the batch BEFORE installing the final array: a progress frame
        // can still arrive after the HTTP response and must not overwrite it.
        // The final array is authoritative (one entry per selected pair).
        activeBatchRef.current = null;
        setRanTestIds(testIds);
        setResults(multiResults);
        runs = multiResults;
      }

      historyResource.retry();
      toastRunDone(runs, 'Tests completed');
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
      case 'unscored':
        return <AlertCircle className="w-5 h-5 text-port-text-muted" aria-hidden="true" />;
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
    const result = await generateDigitalTwinTests(providerId, model, { silent: true }).catch(e => ({ error: e.message }));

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

  // Save generated tests to the suite, and mark each with the number it got there.
  const [addToSuite, adding] = useAsyncAction(async (chosen) => {
    const added = await addDigitalTwinTests(chosen, { silent: true });
    testsResource.setItems(items => [...items, ...added]);
    setGeneratedTests(prev => prev.map(test => (
      chosen.includes(test) ? { ...test, suiteTestId: added[chosen.indexOf(test)]?.testId } : test
    )));
    setLastAdded(added[0]?.testId);
  }, { errorMessage: 'Could not add to the suite' });
  const [lastAdded, setLastAdded] = useState(null);
  const addedRef = useSwapFocus(lastAdded);
  const unsavedTests = generatedTests.filter(test => !test.suiteTestId);
  const atModelLimit = selectedProviders.length >= MAX_MODELS_PER_TEST_RUN;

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

  return (
    <div className="space-y-6">
      {/* Configuration */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
        {/* Provider Selection */}
        <div className="bg-port-card rounded-lg border border-port-border p-4">
          <h2 className="font-semibold text-white mb-4">Select Providers & Models</h2>
          {atModelLimit && (
            <p role="status" className="mb-3 text-sm text-port-warning">
              Up to {MAX_MODELS_PER_TEST_RUN} models per run. Remove one to pick another.
            </p>
          )}
          <div className="space-y-3 max-h-64 overflow-y-auto">
            {providers.map((provider, providerIndex) => (
              <div key={provider.id} className="space-y-2">
                <div id={`${providerGroupIdPrefix}-${providerIndex}`} className="text-sm font-medium text-gray-400">{provider.name}</div>
                <div role="group" aria-labelledby={`${providerGroupIdPrefix}-${providerIndex}`} className="flex flex-wrap gap-2">
                  {providerModelOptions(provider).map(model => {
                    const isSelected = selectedProviders.some(
                      p => p.providerId === provider.id && p.model === model
                    );
                    return (
                      <button
                        type="button"
                        key={model ?? ''}
                        aria-pressed={isSelected}
                        disabled={atModelLimit && !isSelected}
                        onClick={() => toggleProvider(provider.id, model)}
                        className={`px-3 py-2 min-h-[40px] text-sm rounded-lg border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                          isSelected
                            ? 'bg-port-accent/20 border-port-accent text-port-accent'
                            : 'border-port-border text-gray-400 hover:text-white hover:border-gray-500'
                        }`}
                      >
                        {modelOrProviderDefault(model)}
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
          {tests.length === 0 && (
            <p className="text-sm text-port-text-muted">
              No tests yet. Select a model and press Generate Tests, then add the ones you want. You can also write them
              in BEHAVIORAL_TEST_SUITE.md under <Link to="/digital-twin/documents" className="text-port-accent underline">Documents</Link>.
            </p>
          )}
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
            Applies to behavioral, values-alignment, adversarial and multi-turn runs.
          </span>
        </div>
      )}

      {/* Run Button */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
        <button
          onClick={runTests}
          disabled={running || selectedProviders.length === 0 || selectedTests.length === 0}
          className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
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
      {generatedTests.length > 0 && (
        <div className="bg-port-card rounded-lg border border-port-accent-2/30 overflow-hidden">
          <div className="p-4 border-b border-port-border flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold text-port-text flex flex-wrap items-center gap-2">
              <Wand2 className="w-5 h-5 text-port-accent-2" />
              AI-Generated Tests ({generatedTests.length})
              <TwinContextChip context={generatedContext} />
            </h2>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => addToSuite(unsavedTests)}
                disabled={adding || unsavedTests.length === 0}
                className="port-btn port-btn-tint"
              >
                {adding ? <BrailleSpinner /> : <Plus className="w-4 h-4" aria-hidden="true" />}
                Add all
              </button>
              <button
                type="button"
                onClick={() => setShowGenerated(!showGenerated)}
                aria-expanded={showGenerated}
                aria-controls={showGenerated ? 'generated-tests' : undefined}
                className="port-btn port-btn-secondary"
              >
                {showGenerated ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>
          {showGenerated && (
          <div id="generated-tests" className="p-4 space-y-4">
            {generatedTests.map((test, index) => (
              <div
                key={index}
                className="p-4 bg-port-bg rounded-lg border border-port-border"
              >
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="font-medium text-port-text">{test.testName}</div>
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
                  <div className="mt-3 pt-3 border-t border-port-border text-sm text-port-text-muted">
                    {test.rationale}
                  </div>
                )}
                <div className="mt-3 flex justify-end">
                  {test.suiteTestId ? (
                    <span ref={test.suiteTestId === lastAdded ? addedRef : undefined} className="flex items-center gap-1 text-sm text-port-success">
                      <CheckCircle className="w-4 h-4" aria-hidden="true" /> In the suite as test {test.suiteTestId}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => addToSuite([test])}
                      disabled={adding}
                      aria-label={`Add to suite: ${test.testName}`}
                      className="port-btn port-btn-secondary"
                    >
                      <Plus className="w-4 h-4" aria-hidden="true" /> Add to suite
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
          )}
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
                      {modelOrProviderDefault(r.model)}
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

                            return (
                              <div key={`${r.providerId}-${r.model}-response`}>
                                <h3 className="text-sm font-medium text-gray-400 mb-1 flex items-center gap-2">
                                  {modelOrProviderDefault(r.model)} Response {getResultIcon(testResult.result)}
                                  <span>{getResultLabel(testResult.result)}</span>
                                </h3>
                                <div className="bg-port-card p-3 rounded">
                                  <p className="text-white whitespace-pre-wrap">{testResult.response}</p>
                                  {testResult.reasoning && (
                                    <p className="text-sm text-gray-400 mt-2 pt-2 border-t border-port-border">
                                      Reasoning: {testResult.reasoning}
                                    </p>
                                  )}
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
                        <RunScore run={r} countField="passed" />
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
                      {modelOrProviderDefault(run.model)}
                      <PersonaBadge name={run.personaName} />
                    </div>
                    <div className="text-xs text-gray-500">
                      {run.passed}/{run.total} passed{run.notScored > 0 && ` • ${run.notScored} not scored`} • {timeAgo(run.timestamp)}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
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
