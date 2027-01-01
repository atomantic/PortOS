import { useEffect, useRef } from 'react';
import ProgressBar from '../../ui/ProgressBar.jsx';
import ConfirmButtonPair from '../../../components/ui/ConfirmButtonPair';
import useConfirmDelete from '../../../hooks/useConfirmDelete';
import { Link } from '../../../lib/router/index.js';
import { BarChart3, RefreshCw, SlidersHorizontal, Trash2 } from '../../icons';
import { TestCell } from '../ModelTestCell.jsx';
import CapabilityBadges from '../../models/CapabilityBadges.jsx';
import { reasoningHiddenTitle } from '../ModelThroughputReport';
import { formatContextTokens, formatRuntime, throughputLabel } from '../../../lib/formatters';
import { localModelAssessmentPath } from '../../../lib/localModelAssessmentKey';
import { questionTakesFocus } from '../../../lib/keyboardControl.js';
import { entryKey } from './assessmentDetails';
import { StalePill, VerdictPill } from './AssessmentBadges';

const AXIS_LABEL = { capability: 'Capability', speed: 'Speed', fidelity: 'Context stability', memory: 'Memory headroom' };

// Bars read at a glance: strong, middling and weak scores carry their own tone
// so a row's shape is visible before any number is read.
const axisTone = (pct) => (pct >= 70 ? 'success' : pct >= 35 ? 'accent' : 'warning');

const ICON_BUTTON = 'min-h-8 min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center rounded text-gray-400 hover:bg-port-border/60 transition-colors disabled:opacity-50';

// `null` is NOT MEASURED and must render as such — never as 0, and never as a
// dash the reader could mistake for "measured, none".
const NotMeasured = ({ children = 'not measured', title }) =>
  <span className="text-gray-500 italic font-normal" title={title}>{children}</span>;

const Measured = ({ value, suffix = '', digits = 0 }) =>
  (typeof value === 'number' && Number.isFinite(value)
    ? <>{value.toFixed(digits)}{suffix}</>
    : <NotMeasured />);

// One headline number: the value leads, the label sits small beneath it.
function Stat({ label, children, sub }) {
  return (
    <div className="min-w-0">
      <div className="text-sm sm:text-base font-semibold text-white tabular-nums break-words">{children}</div>
      {sub && <div className="text-[10px] text-gray-400">{sub}</div>}
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
    </div>
  );
}

/**
 * What this model has PROVED, beside what it is fast at.
 *
 * Only tests that apply are shown. An unclaimed capability is left out entirely
 * rather than rendered as a grey "n/a" on every row — the matrix in the suite
 * panel above is where the full grid lives; here it would be columns of nothing
 * on the models that matter most.
 *
 * The chips themselves are the matrix's own `TestCell`, so the two surfaces on
 * one page cannot drift into rendering the same verdict differently. Each chip
 * carries its test's name, so an unrun test is one compact "▷ name" button.
 */
function CapabilityStrip({ capability, backend, modelId, tests, onOpen }) {
  if (!capability) return null;
  const runnable = (capability.tests || []).filter((t) => t.state === 'applicable' || t.state === 'unknown');
  if (!runnable.length) return null;
  const labelFor = (testId) => tests?.find((t) => t.id === testId)?.label || testId;

  return (
    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
      <span className="text-[10px] uppercase tracking-wide text-gray-500 mr-1">Tests</span>
      {runnable.map((slot) => (
        <TestCell
          key={slot.testId}
          slot={slot}
          label={labelFor(slot.testId)}
          testName={labelFor(slot.testId)}
          modelName={modelId}
          onOpen={() => onOpen(backend, modelId, slot.testId)}
        />
      ))}
    </div>
  );
}

export default function RankedAssessmentRow({ entry, rank, runtimeLabel, runtimeUnreachable, onRemeasure, onDelete, onSweepTunings, sweepVariants, busy, capability, capabilityTests, onOpenCapabilityTest, selected, search, evidenceFocus }) {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const evidenceLink = useRef(null);
  useEffect(() => {
    if (selected || evidenceFocus?.current.closed !== entryKey(entry)) return;
    evidenceFocus.current.closed = null;
    evidenceLink.current?.focus();
  });
  const perf = entry.performance || {};
  const score = Number.isFinite(entry.score) ? Math.round(entry.score * 100) : null;
  // The score renormalizes over MEASURED axes, so a model with partial
  // evidence can outrank a fully-measured one. Say so beside the score rather
  // than presenting the rank as though it rested on the same footing.
  const partial = Number.isFinite(entry.coverage) && entry.coverage < 1;
  const throughput = throughputLabel(perf);

  return (
    <div className={`bg-port-card border rounded-lg p-3 space-y-3 ${selected ? 'border-port-accent ring-1 ring-port-accent/40' : 'border-port-border'}`}>
      <div className="flex items-start gap-3">
        {Number.isFinite(rank) && (
          <span className="shrink-0 w-7 h-7 rounded-full bg-port-accent/15 text-port-accent text-sm font-bold inline-flex items-center justify-center tabular-nums" role="img" aria-label={`Rank ${rank}`}>
            {rank}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-white font-mono break-all">{entry.modelId}</h3>
          <div className="flex items-center gap-1.5 flex-wrap mt-1">
            <span className="text-[11px] text-gray-400">{runtimeLabel}</span>
            {runtimeUnreachable && (
              <span className="px-1.5 py-0.5 text-[10px] rounded border border-port-warning/40 text-port-warning">
                Runtime not running
              </span>
            )}
            <VerdictPill verdict={entry.verdict} />
            <StalePill staleness={entry.staleness} />
            {/* Which launch configuration this reading describes. Shown even for
                an untuned run: "backend defaults" is a real answer, and leaving
                it blank would read as "unknown configuration". */}
            <span className="px-1.5 py-0.5 text-[10px] rounded border border-port-border text-gray-400">
              {entry.tuningLabel || 'backend defaults'}
            </span>
            {/* What the model CLAIMS, from the same badge component the install
                catalog renders — the claim is what decides which tests below
                apply, so the two must never disagree. */}
            {capability && <CapabilityBadges capabilities={capability.capabilities} />}
          </div>
          {/* No `tuningApplied === false` caveat here on purpose: a reading whose
              configuration never reached the daemon is never RANKED. The server
              pulls it out of `scorable` and into `excluded`, which renders the
              reason below — see `getAssessmentReport`. */}
          {entry.staleness?.stale && (
            <p className="text-[11px] text-port-warning mt-1">
              {entry.staleness.description} Measure again to refresh it.
            </p>
          )}
        </div>
        {score !== null && (
          <div
            className="shrink-0 text-right"
            title={partial ? `Ranked on ${Math.round(entry.coverage * 100)}% of this intent's criteria; the rest went unmeasured.` : 'Overall score for this intent'}
          >
            <div className="text-xl font-bold text-white tabular-nums leading-none">{score}</div>
            <div className={`text-[10px] mt-0.5 ${partial ? 'text-port-warning' : 'text-gray-500'}`}>
              {partial ? `${Math.round(entry.coverage * 100)}% measured` : 'score'}
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-2">
        {/* Tokens/s where the runtime reported token counts — the figure people
            compare local models on — with chars/s underneath as the universal
            one. A runtime that reports no usage shows chars/s alone rather than
            a tokens/s figure divided out of it. */}
        <Stat
          label="Throughput"
          sub={Number.isFinite(perf.meanTokensPerSecond) && (
            <span title={perf.reasoningHidden === true ? reasoningHiddenTitle(perf.meanTokensPerSecond) : undefined}>
              {perf.reasoningHidden === true
                ? 'chars/s n/a (reasoning)'
                : <Measured value={perf.meanCharsPerSecond} suffix=" chars/s" />}
            </span>
          )}
        >
          {throughput || (perf.reasoningHidden === true
            ? <NotMeasured title={reasoningHiddenTitle(perf.meanTokensPerSecond)}>n/a (reasoning)</NotMeasured>
            : <NotMeasured />)}
        </Stat>
        <Stat label="First token">
          {Number.isFinite(perf.meanTtftMs) ? formatRuntime(Math.round(perf.meanTtftMs)) || '0ms' : <NotMeasured />}
        </Stat>
        <Stat label="Max context">
          {Number.isFinite(perf.maxWorkingContextTokens)
            ? `${formatContextTokens(perf.maxWorkingContextTokens)} tokens`
            : <NotMeasured />}
        </Stat>
        <Stat label="Memory used"><Measured value={entry.residentGb} suffix=" GB" digits={1} /></Stat>
      </div>

      {/* Per-axis bars, so the ranking is explainable rather than a bare score.
          An unmeasured axis renders as text, never as an empty bar the reader
          would read as "scored zero". */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-2">
        {Object.entries(AXIS_LABEL).map(([axis, label]) => {
          const value = entry.scores?.[axis];
          const pct = Number.isFinite(value) ? Math.round(value * 100) : null;
          return (
            <div key={axis} className="min-w-0 space-y-1">
              <div className="flex items-baseline justify-between gap-2 text-[11px]">
                <span className="text-gray-400 truncate" title={label}>{label}</span>
                {pct !== null
                  ? <span className="text-white font-semibold tabular-nums">{pct}</span>
                  : <NotMeasured>n/a</NotMeasured>}
              </div>
              {pct !== null && (
                <ProgressBar
                  percent={pct}
                  label={`${label} score`}
                  role="meter"
                  valueText={String(pct)}
                  tone={axisTone(pct)}
                  track="border"
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-port-border pt-2">
        <CapabilityStrip
          capability={capability}
          backend={entry.backend}
          modelId={entry.modelId}
          tests={capabilityTests}
          onOpen={onOpenCapabilityTest}
        />
        <div className="flex flex-wrap items-center gap-1 ml-auto">
          <Link
            ref={evidenceLink}
            to={{ pathname: localModelAssessmentPath(entry), search }}
            onClick={() => { if (evidenceFocus && questionTakesFocus()) evidenceFocus.current.opened = entryKey(entry); }}
            aria-label={`View evidence for ${entry.modelId}`}
            aria-current={selected ? 'page' : undefined}
            className={`${ICON_BUTTON} ${selected ? 'text-port-accent' : 'hover:text-port-accent'}`}
            title="View evidence"
          >
            <BarChart3 size={15} />
          </Link>
          <button
            onClick={() => onRemeasure(entry)}
            disabled={busy}
            title="Measure again (and adjust tuning)"
            aria-label={`Measure ${entry.modelId} again`}
            className={`${ICON_BUTTON} hover:text-white`}
          >
            <RefreshCw size={15} />
          </button>
          {/* Only offered where the runtime declares a knob worth varying —
              a one-entry grid is the baseline alone, which `compareTunings`
              cannot rank against anything. */}
          {sweepVariants > 1 && (
            <button
              onClick={() => onSweepTunings(entry)}
              disabled={busy}
              title={`Measure this model under ${sweepVariants} launch configurations and rank them`}
              aria-label={`Sweep tunings for ${entry.modelId}`}
              className={`${ICON_BUTTON} hover:text-white`}
            >
              <SlidersHorizontal size={15} />
            </button>
          )}
          {isConfirming(entry) ? (
            <ConfirmButtonPair
              prompt="Discard measurement?"
              confirmText="Discard"
              onConfirm={() => confirmDelete(() => onDelete(entry))}
              onCancel={cancelDelete}
              busy={busy}
              className="flex-wrap"
            />
          ) : (
            <button
              onClick={() => requestDelete(entry)}
              disabled={busy}
              title="Discard this measurement"
              aria-label={`Discard the measurement for ${entry.modelId}`}
              className={`${ICON_BUTTON} hover:text-port-error`}
            >
              <Trash2 size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
