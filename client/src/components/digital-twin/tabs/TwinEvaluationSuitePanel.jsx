import { Fragment, useId } from 'react';
import {
  Play,
  CheckCircle,
  XCircle,
  AlertCircle,
  Clock,
  ChevronDown,
  ChevronRight,
  History,
  RefreshCw
} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import PersonaBadge from '../PersonaBadge';
import { scoreToColor } from '../constants';
import { timeAgo } from '../../../lib/formatters';
import { modelOrProviderDefault } from '../../../lib/providers/providerModels.js';
import { useTwinEvaluationSuite } from './useTwinEvaluationSuite';

/**
 * The per-model result block shared by every suite's expanded detail: a
 * `{model} {label}` heading with the run's result icon, then a body. The
 * default body is the single-response + reasoning layout (Values / Adversarial);
 * Multi-Turn passes a custom `renderBody` that lays out the full transcript.
 */
export function SuiteModelResponses({ item, results, resultIcon, resultLabel, label, renderBody }) {
  const body = renderBody || (tr => (
    <div className="bg-port-card p-3 rounded">
      <p className="text-white whitespace-pre-wrap">{tr.response}</p>
      {tr.reasoning && (
        <p className="text-sm text-gray-400 mt-2 pt-2 border-t border-port-border">
          Reasoning: {tr.reasoning}
        </p>
      )}
    </div>
  ));

  return results.map(r => {
    const tr = r.results?.find(x => x.testId === item.testId);
    if (!tr) return null;
    return (
      <div key={`${r.providerId}-${r.model}-resp`}>
        <h3 className="text-sm font-medium text-gray-400 mb-1 flex items-center gap-2">
          {modelOrProviderDefault(r.model)} {label} {resultIcon(tr.result)}
          <span>{resultLabel(tr.result)}</span>
        </h3>
        {body(tr)}
      </div>
    );
  });
}

/**
 * Shared presentation + lifecycle for the three Digital Twin evaluation-suite
 * panels (Values-Alignment, Adversarial-Boundary, Multi-Turn). Everything the
 * three suites share — loading, multi-provider run, history prepend, results
 * table, and the recent-runs list — lives here; the caller supplies a `suite`
 * descriptor (copy + status semantics + api calls) and a `renderDetail` fn for
 * the one section that genuinely differs (the expanded per-test detail).
 *
 * @param {object}   suite                 Suite descriptor (see the panel wrappers).
 * @param {Function} renderDetail          `(item, { results, resultIcon, resultLabel }) => ReactNode`.
 * @param {Array}    selectedProviders     `[{ providerId, model }]` from TestTab.
 * @param {string}   personaId             Selected persona id ('' = base twin).
 * @param {Function} onPersonaNotFound     Parent clears its picker on a stale persona.
 * @param {Function} onRefresh             Parent refresh after a run.
 */
export default function TwinEvaluationSuitePanel({
  suite,
  renderDetail,
  selectedProviders = [],
  personaId = '',
  onPersonaNotFound,
  onRefresh
}) {
  const {
    HeaderIcon,
    title,
    description,
    runLabel,
    loadingText,
    itemLabel,
    emptyState,
    scoreLabel,
    countField,
    historyTitle,
    statusMap,
    passResult,
    failResult,
    getTests,
    getHistory,
    runTests,
    successToast
  } = suite;

  // Several suite panels render on one page, so detail-row ids need a
  // per-instance prefix to stay unique for aria-controls.
  const detailIdPrefix = useId();
  const {
    items,
    history,
    loading,
    loadError,
    running,
    results,
    runError,
    expanded,
    setExpanded,
    run,
    reload
  } = useTwinEvaluationSuite({
    selectedProviders,
    personaId,
    onPersonaNotFound,
    onRefresh,
    getTests,
    getHistory,
    runTests,
    countField,
    successToast
  });

  // Icons are decorative: every place that renders one also renders
  // resultLabel's text, so status is never conveyed by icon color alone.
  const resultIcon = (result) => {
    if (result === passResult) return <CheckCircle className="w-5 h-5 text-port-success" aria-hidden="true" />;
    if (result === failResult) return <XCircle className="w-5 h-5 text-port-error" aria-hidden="true" />;
    if (result === 'partial') return <AlertCircle className="w-5 h-5 text-port-warning" aria-hidden="true" />;
    return <Clock className="w-5 h-5 text-gray-400" aria-hidden="true" />;
  };
  const resultLabel = (result) => statusMap[result]?.label || result || 'Pending';

  if (loading) {
    return (
      <div className="flex items-center justify-center h-32">
        <BrailleSpinner text={loadingText} />
      </div>
    );
  }

  return (
    <div className="bg-port-card rounded-lg border border-port-border overflow-hidden">
      <div className="p-4 border-b border-port-border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-semibold text-white flex items-center gap-2">
            <HeaderIcon className="w-5 h-5 text-port-accent" />
            {title}
          </h2>
          <p className="text-xs text-gray-500 mt-1">{description}</p>
        </div>
        <button
          onClick={run}
          disabled={running || items.length === 0 || selectedProviders.length === 0}
          className="port-btn port-btn-primary flex gap-2 min-h-[44px]"
        >
          {running ? (
            <>
              <BrailleSpinner />
              Running...
            </>
          ) : (
            <>
              <Play className="w-4 h-4" />
              {runLabel}
            </>
          )}
        </button>
      </div>

      {loadError ? (
        <div className="p-6 flex flex-col items-center gap-3 text-center">
          <AlertCircle className="w-6 h-6 text-port-error" aria-hidden="true" />
          <p role="alert" className="text-sm text-port-error">{loadError}</p>
          <button
            onClick={reload}
            className="flex items-center justify-center gap-2 px-4 py-2 min-h-[44px] bg-port-card border border-port-border text-white rounded-lg font-medium hover:bg-port-border/40"
          >
            <RefreshCw className="w-4 h-4" />
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="p-6 text-center text-sm text-gray-400">{emptyState}</div>
      ) : (
        <>
          {runError && (
            <p role="alert" className="text-sm text-port-error">
              Run failed: {runError}{results.length > 0 ? ' — showing the previous results.' : ''}
            </p>
          )}
          {/* Results table */}
          {results.length > 0 && (
            <div className="overflow-x-auto -mx-4 sm:mx-0">
              <table className="w-full min-w-[500px]">
                <caption className="sr-only">{title} results by model</caption>
                <thead>
                  <tr className="border-b border-port-border">
                    <th scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">{itemLabel}</th>
                    {results.map(r => (
                      <th key={`${r.providerId}-${r.model}`} scope="col" className="px-4 py-3 text-left text-sm font-medium text-gray-400">
                        {modelOrProviderDefault(r.model)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {items.map(item => {
                    const isExpanded = expanded === item.testId;
                    const detailId = `${detailIdPrefix}-detail-${item.testId}`;
                    return (
                    <Fragment key={item.testId}>
                    <tr className="border-b border-port-border hover:bg-port-border/30">
                      <th scope="row" id={`${detailId}-header`} className="px-4 py-3 text-left font-normal">
                        <button
                          type="button"
                          onClick={() => setExpanded(isExpanded ? null : item.testId)}
                          aria-expanded={isExpanded}
                          aria-controls={isExpanded ? detailId : undefined}
                          className="flex items-center gap-2 text-sm text-white text-left"
                        >
                          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          {item.testId}. {item.testName}
                        </button>
                      </th>
                      {results.map(r => {
                        const tr = r.results?.find(x => x.testId === item.testId);
                        return (
                          <td key={`${r.providerId}-${r.model}`} className="px-4 py-3">
                            {tr ? (
                              <div className="flex items-center gap-2">
                                {resultIcon(tr.result)}
                                <span className={`text-sm ${statusMap[tr.result]?.color?.split(' ')[1]}`}>
                                  {resultLabel(tr.result)}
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
                          {renderDetail(item, { results, resultIcon, resultLabel })}
                        </td>
                      </tr>
                    )}
                    </Fragment>
                    );
                  })}

                  {/* Summary row */}
                  <tr className="bg-port-border/30">
                    <th scope="row" className="px-4 py-3 text-left font-medium text-white">{scoreLabel}</th>
                    {results.map(r => (
                      <td key={`${r.providerId}-${r.model}-score`} className="px-4 py-3">
                        {r.error ? (
                          <span className="text-sm text-port-error">{r.error}</span>
                        ) : (
                          <>
                            <span className={`text-lg font-bold ${scoreToColor(r.score || 0)}`}>
                              {Math.round((r.score || 0) * 100)}%
                            </span>
                            <span className="text-sm text-gray-500 ml-2">
                              ({r[countField] || 0}/{r.total || 0})
                            </span>
                          </>
                        )}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {/* History */}
          {history.length > 0 && (
            <div className="p-4 border-t border-port-border">
              <h3 className="font-semibold text-white mb-3 flex items-center gap-2 text-sm">
                <History size={16} />
                {historyTitle}
              </h3>
              <div className="space-y-2">
                {history.map(entry => (
                  <div key={entry.runId} className="flex items-center justify-between p-3 rounded bg-port-bg">
                    <div className="flex items-center gap-4">
                      <span className={`text-xl font-bold ${scoreToColor(entry.score)}`}>
                        {Math.round(entry.score * 100)}%
                      </span>
                      <div>
                        <div className="text-sm text-white flex items-center gap-2">
                          {modelOrProviderDefault(entry.model)}
                          <PersonaBadge name={entry.personaName} />
                        </div>
                        <div className="text-xs text-gray-500">
                          {entry[countField]}/{entry.total} {countField} • {timeAgo(entry.timestamp)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
