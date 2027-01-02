import { useState } from 'react';
import { Brain, Check, Clock, Copy, Gauge, MessageSquare, TriangleAlert, Undo2 } from '../icons';
import { Link } from '../../lib/router/index.js';
import BrailleSpinner from '../BrailleSpinner';
import { copyToClipboard } from '../../lib/clipboard';
import { plural } from '../../lib/formatters';
import { localLlmTargetKey } from '../../lib/localLlmTargetKey';
import PlaygroundOutput from './PlaygroundOutput';
import { votableModels } from '../../lib/votableModels';

function formatMs(ms) {
  if (ms == null) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatRate(value, unit) {
  if (!Number.isFinite(value)) return 'n/a';
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

// Decode tok/s is the honest speed: a reasoning model with a short visible answer
// reports ~0 chars/s. Fall back to chars/s when no token count exists, and mark
// frame-count estimates as such.
function formatSpeed(timings) {
  if (Number.isFinite(timings?.tokensPerSecond)) {
    return formatRate(timings.tokensPerSecond, timings.tokensEstimated === true ? 'tok/s (est.)' : 'tok/s');
  }
  return formatRate(timings?.charsPerSecond, 'chars/s');
}

// Ollama auto-evicts an idle model after `keep_alive` (5m default). `/api/ps`
// returns the absolute eviction time as `expires_at`; render it as a short
// "frees in 5m" countdown so the badge says when the slot frees itself. Reuses
// the shared future-relative formatter, returning null (badge hidden) once the
// slot has expired or no eviction time is reported.
function Metric({ icon: Icon, label, value }) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-gray-400">
      <Icon size={13} className="text-gray-500" />
      <span>{label}</span>
      <span className="text-gray-200">{value}</span>
    </div>
  );
}

function ResultPanel({ result, backendLabel, answerLabel, picked = false }) {
  const ok = !result?.error;
  // A failed run that still streamed tokens before it stopped (e.g. a timeout) —
  // show the partial output alongside the error rather than hiding it.
  const hasPartial = Boolean(result?.error && result?.text);
  const borderClass = picked ? 'border-port-accent' : ok ? 'border-port-border' : 'border-port-error/40';
  return (
    <section aria-label={answerLabel || undefined} className={`border rounded-lg bg-port-bg p-3 space-y-3 ${borderClass}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {answerLabel && <div className="text-xs font-medium text-port-accent">{answerLabel}</div>}
          <div className="text-sm text-port-text truncate">{result.modelId}</div>
          <div className="text-xs text-port-text-muted">{backendLabel}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {picked && (
            <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded bg-port-accent/15 text-port-accent">
              <Check size={12} aria-hidden="true" />
              Picked
            </span>
          )}
          <span className={`text-xs px-2 py-1 rounded ${ok ? 'bg-port-success/15 text-port-success' : hasPartial ? 'bg-port-warning/15 text-port-warning' : 'bg-port-error/15 text-port-error'}`}>
            {ok ? 'Done' : hasPartial ? 'Partial' : 'Failed'}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <Metric icon={Clock} label="TTFT" value={formatMs(result.timings?.ttftMs)} />
        <Metric icon={Gauge} label="Total" value={formatMs(result.timings?.totalMs)} />
        <Metric icon={MessageSquare} label="Speed" value={formatSpeed(result.timings)} />
      </div>

      {result.reasoning && (
        <details className="rounded-lg border border-port-border bg-port-card/40 p-2">
          <summary className="flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer">
            <Brain size={12} className="text-gray-600" />
            Thinking
          </summary>
          <div className="mt-1 max-h-48 overflow-auto text-xs text-gray-400 whitespace-pre-wrap break-words">
            {result.reasoning}
          </div>
        </details>
      )}
      {result.error && (
        <p role="alert" className="text-sm text-port-error whitespace-pre-wrap">{result.error}</p>
      )}
      {result.text && (
        <div className="space-y-1">
          {hasPartial && <div className="text-xs text-port-warning">Partial output before the run stopped</div>}
          <div className="max-h-[28rem] overflow-auto">
            <PlaygroundOutput text={result.text} />
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        {result.runId && (
          <Link to={`/cos/runs?run=${encodeURIComponent(result.runId)}`} className="text-xs text-port-accent hover:underline">
            Run {result.runId.slice(0, 8)}
          </Link>
        )}
        {result.text && (
          <button
            onClick={() => copyToClipboard(result.text, 'Copied output')}
            className="text-xs text-gray-400 hover:text-white flex items-center gap-1"
          >
            <Copy size={12} />
            Copy
          </button>
        )}
      </div>
    </section>
  );
}

// Live panel shown while a chat run streams tokens. Replaced by a final
// ResultPanel (with timings) once the run settles. Reasoning (a reasoning
// model's chain-of-thought) streams on its own channel and renders in a
// distinct "Thinking" block above the answer, so the answer text stays clean.
function StreamingPanel({ stream, backendLabel }) {
  const hasReasoning = Boolean(stream.reasoning);
  const hasText = Boolean(stream.text);
  return (
    <section className="border border-port-accent/40 rounded-lg bg-port-bg p-3 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm text-white truncate">{stream.modelId}</div>
          <div className="text-xs text-gray-500">{backendLabel}</div>
        </div>
        <span className="flex items-center gap-2 text-xs px-2 py-1 rounded bg-port-accent/15 text-port-accent">
          <BrailleSpinner />
          {!hasText && hasReasoning ? 'Thinking' : 'Streaming'}
        </span>
      </div>
      {hasReasoning && (
        <div className="rounded-lg border border-port-border bg-port-card/40 p-2 space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-gray-500">
            <Brain size={12} className="text-gray-600" />
            Thinking
          </div>
          <div className="max-h-48 overflow-auto text-xs text-gray-400 whitespace-pre-wrap break-words">
            {stream.reasoning}
          </div>
        </div>
      )}
      {hasText
        ? <div className="max-h-[28rem] overflow-auto"><PlaygroundOutput text={stream.text} /></div>
        : !hasReasoning && <div className="text-sm text-gray-500">Waiting for the first token…</div>}
    </section>
  );
}

// One answer before the vote: nothing here may identify the model, so no name, backend, timing, token
// count, run link or error text, and a failed run's partial output stays hidden (its length hints at speed).
function BlindAnswer({ label, result }) {
  // Rendered only once opened: reasoning often names the model.
  const [thinkingOpen, setThinkingOpen] = useState(false);
  return (
    <section aria-label={label} className="border border-port-border rounded-lg bg-port-bg p-3 space-y-3">
      <h3 className="text-sm font-medium text-port-text">{label}</h3>
      {result.error ? <p className="text-sm text-port-error">This answer failed</p> : (
        <>
          {result.reasoning && (
            <details onToggle={(event) => setThinkingOpen(event.currentTarget.open)} className="rounded-lg border border-port-border bg-port-card/40 p-2">
              <summary className="flex items-center gap-1.5 text-xs text-port-warning cursor-pointer">
                <TriangleAlert size={12} />
                Show thinking (it may name the model)
              </summary>
              {thinkingOpen && <div className="mt-1 max-h-48 overflow-auto text-xs text-port-text-muted whitespace-pre-wrap break-words">{result.reasoning}</div>}
            </details>
          )}
          {result.text ? (
            <>
              <div className="max-h-[28rem] overflow-auto"><PlaygroundOutput text={result.text} /></div>
              <button type="button" onClick={() => copyToClipboard(result.text, 'Copied output')} className="text-xs text-port-text-muted hover:text-port-text flex items-center gap-1 pointer-coarse:min-h-11">
                <Copy size={12} />
                Copy
              </button>
            </>
          ) : <p className="text-sm text-port-text-muted">The answer was empty.</p>}
        </>
      )}
    </section>
  );
}

const answerName = (index) => `Answer ${String.fromCharCode(65 + index)}`;

// A blind run in its shuffled order: masked with one vote on offer, then revealed in place.
function BlindComparison({ run, backendLabel, voting, undoingVote, onVote, onReveal, onUndoVote }) {
  const { revealed, notice, voteId, outcome, winner, undone } = run.blind;
  const voteable = votableModels(run.results);
  const canVote = voteable.length >= 2;
  const isPicked = (result) => Boolean(
    revealed
    && !undone
    && outcome === 'winner'
    && winner
    && winner.backend === result.backend
    && winner.modelId === result.modelId,
  );
  return (
    <div className="space-y-3">
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {run.results.map((result, index) => (revealed ? (
          <ResultPanel key={answerName(index)} answerLabel={answerName(index)} result={result} backendLabel={backendLabel(result.backend)} picked={isPicked(result)} />
        ) : (
          <BlindAnswer key={answerName(index)} label={answerName(index)} result={result} />
        )))}
      </section>
      {revealed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-port-card border border-port-border rounded-lg px-3 py-2">
          <p className="text-sm text-port-text-muted">{notice}</p>
          {voteId && !undone && onUndoVote && (
            <button
              type="button"
              disabled={undoingVote}
              onClick={onUndoVote}
              className="port-btn port-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg pointer-coarse:min-h-11"
            >
              <Undo2 size={13} aria-hidden="true" />
              Undo vote
            </button>
          )}
        </div>
      ) : (
        <div role="group" aria-label="Vote on this comparison" className="flex flex-wrap items-center gap-2 bg-port-card border border-port-border rounded-lg p-3">
          {canVote ? (
            <>
              <span className="text-sm text-port-text">Which answer is best?</span>
              {run.results.map((result, index) => !result.error && (
                <button key={answerName(index)} type="button" disabled={voting} onClick={() => onVote('winner', result, answerName(index))} className="port-btn port-btn-tint px-3 py-1.5 text-sm rounded-lg pointer-coarse:min-h-11">
                  Pick {answerName(index)}
                </button>
              ))}
              <button type="button" disabled={voting} onClick={() => onVote('tie')} className="port-btn port-btn-secondary px-3 py-1.5 text-sm rounded-lg pointer-coarse:min-h-11">Tie</button>
              <button type="button" disabled={voting} onClick={() => onVote('none')} className="port-btn port-btn-secondary px-3 py-1.5 text-sm rounded-lg pointer-coarse:min-h-11">None are good</button>
            </>
          ) : <span className="text-sm text-port-warning">No vote: fewer than two answers succeeded.</span>}
          <button type="button" disabled={voting} onClick={onReveal} className="text-sm text-port-accent hover:underline pointer-coarse:min-h-11">Reveal without voting</button>
        </div>
      )}
    </div>
  );
}

function CompareLoadingPanel({ run, backendLabel }) {
  const targets = run.targets || [];
  const count = targets.length;
  const modeLabel = run.mode === 'parallel' ? 'Parallel' : 'Round robin';
  return (
    <section className="border border-port-accent/40 rounded-lg bg-port-bg p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-port-text">
            {run.blind
              ? `Running blind comparison across ${plural(count, 'model')}`
              : `Comparing ${plural(count, 'model')}`}
          </div>
          <div className="text-xs text-port-text-muted">
            {modeLabel} · Results appear once all models finish.
          </div>
        </div>
        <span className="flex items-center gap-2 text-xs px-2 py-1 rounded bg-port-accent/15 text-port-accent shrink-0">
          <BrailleSpinner />
          Running
        </span>
      </div>
      {!run.blind && targets.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {targets.map((target) => (
            <li
              key={localLlmTargetKey(target)}
              className="text-xs px-2.5 py-1 rounded-md border border-port-border bg-port-card text-port-text-muted truncate max-w-full"
            >
              <span className="text-port-text">{target.modelId}</span>
              {backendLabel && <span className="text-port-text-subtle"> · {backendLabel(target.backend)}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CompareErrorPanel({ error, onRetry }) {
  return (
    <section
      role="alert"
      className="border border-port-error/40 rounded-lg bg-port-error/5 p-4 flex flex-wrap items-start justify-between gap-3"
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <TriangleAlert size={16} className="text-port-error shrink-0 mt-0.5" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-port-error">Comparison failed</div>
          <p className="text-sm text-port-text-muted whitespace-pre-wrap break-words">{error}</p>
        </div>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="port-btn port-btn-secondary shrink-0 px-3 py-1.5 text-sm rounded-lg pointer-coarse:min-h-11"
        >
          Retry comparison
        </button>
      )}
    </section>
  );
}

export default function PlaygroundResults({
  activeMode,
  streamingChat,
  chatResults,
  compareResult,
  compareRun = null,
  compareError = '',
  onRetryCompare,
  backendLabel,
  voting,
  undoingVote,
  onVote,
  onReveal,
  onUndoVote,
}) {
  if (activeMode === 'chat') {
    return (
      <section className="space-y-3">
        {streamingChat && <StreamingPanel stream={streamingChat} backendLabel={backendLabel(streamingChat.backend)} />}
        {chatResults.length === 0 && !streamingChat ? (
          <EmptyResult>Pick a model, enter a prompt, and run a chat test.</EmptyResult>
        ) : chatResults.map((result, idx) => (
          <ResultPanel key={`${result.runId || idx}-${result.modelId}`} result={result} backendLabel={backendLabel(result.backend)} />
        ))}
      </section>
    );
  }

  if (compareRun) {
    return <CompareLoadingPanel run={compareRun} backendLabel={backendLabel} />;
  }

  if (compareResult?.blind) {
    // Keyed per run so a thinking block opened on the last run does not stay open.
    return <BlindComparison key={compareResult.blind.key} run={compareResult} backendLabel={backendLabel} voting={voting} undoingVote={undoingVote} onVote={onVote} onReveal={onReveal} onUndoVote={onUndoVote} />;
  }

  if (compareResult) {
    return (
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {compareResult.results.map((result, idx) => (
          <ResultPanel key={`${result.runId || idx}-${result.modelId}`} result={result} backendLabel={backendLabel(result.backend)} />
        ))}
      </section>
    );
  }

  if (compareError) {
    return <CompareErrorPanel error={compareError} onRetry={onRetryCompare} />;
  }

  return <EmptyResult>Select one or more models and run the same prompt through them.</EmptyResult>;
}

function EmptyResult({ children }) {
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-5 text-sm text-gray-500 flex items-center gap-2">
      <TriangleAlert size={16} className="text-gray-600" />
      {children}
    </div>
  );
}
