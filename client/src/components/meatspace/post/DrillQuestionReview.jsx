import { Check, X, MinusCircle, AlertTriangle } from '../../icons';
import { powersBreakdownFromPrompt } from '../../../lib/powersBreakdown.js';
import EstimationPrecision from './EstimationPrecision';
import ColorSwatch from './ColorSwatch';

// Sub-second precision — most drill response times are under a few seconds,
// so the shared `formatDurationMs` (client/src/lib/formatters.js), which
// floors to whole seconds and shows "0s" for anything under 1000ms, is too
// coarse for a per-question review. This is a deliberately separate,
// narrower formatter for that reason.
const fmtMs = (ms) => `${(Math.max(0, ms || 0) / 1000).toFixed(1)}s`;

const isUnanswered = (q) => {
  if (Array.isArray(q.answered)) return !q.answered.some(answer => answer?.value != null && String(answer.value).trim() !== '');
  return q.answered === null || q.answered === undefined;
};

function ResultIcon({ correct, unanswered }) {
  if (unanswered) return <MinusCircle size={13} className="text-gray-500 shrink-0" />;
  return correct
    ? <Check size={13} className="text-port-success shrink-0" />
    : <X size={13} className="text-port-error shrink-0" />;
}

const rowTint = (correct, unanswered) => {
  if (unanswered) return 'bg-port-bg/40 text-gray-500';
  return correct === false ? 'bg-port-error/10' : '';
};

function TableShell({ children }) {
  return (
    <div className="overflow-x-auto -mx-1 px-1">
      <table className="w-full text-xs min-w-[420px]">{children}</table>
    </div>
  );
}

// Leads every review with the misses so a mistake is visible before scrolling
// through the full per-question list (issue #2093 acceptance criterion #3).
function MissedSummary({ missed, formatPrompt }) {
  if (!missed.length) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-port-success mb-3">
        <Check size={13} />
        No misses
      </div>
    );
  }
  const shown = missed.slice(0, 8);
  const extra = missed.length - shown.length;
  return (
    <div className="mb-3">
      <div className="flex items-center gap-1.5 text-xs text-port-error font-medium mb-1.5">
        <X size={13} />
        {missed.length} missed
      </div>
      <div className="flex flex-wrap gap-1.5">
        {shown.map((q, i) => (
          <span
            key={i}
            className="text-xs px-1.5 py-0.5 rounded bg-port-error/10 text-port-error border border-port-error/20 font-mono"
          >
            {formatPrompt(q)}
          </span>
        ))}
        {extra > 0 && <span className="text-xs text-gray-500 self-center">+{extra} more</span>}
      </div>
    </div>
  );
}

// =============================================================================
// GENERIC — math, memory, mental-rotation (and any future non-cognitive/LLM
// drill type): prompt / your answer / expected / result / time.
// =============================================================================
function formatGenericValue(type, value) {
  if (value === null || value === undefined || value === '') return '—';
  if (type === 'mental-rotation' && Number.isInteger(value)) return `Option ${value + 1}`;
  return String(value);
}

const formatGenericPrompt = (q) => (q.color
  ? <><ColorSwatch color={q.color} className="mr-1.5 h-3.5 w-6 align-middle" />{q.prompt}</>
  : q.prompt);

// memory-fill-blank carries one indexed response per generated blank. Use the
// response-local answer key in history so partial credit is visible even after
// the original generated question is no longer present.
function expectedForDisplay(q) {
  if (Array.isArray(q.answered) && q.answered.length) {
    return q.answered.map(answer => answer?.expected || '—').join(' / ');
  }
  if (q.expected !== null && q.expected !== undefined && q.expected !== '') return q.expected;
  if (Array.isArray(q.answers) && q.answers.length) {
    return q.answers.map((a) => (a && typeof a === 'object' ? a.word : a)).filter(Boolean).join(' / ');
  }
  return q.expected;
}

function answeredForDisplay(type, q) {
  if (type === 'memory-fill-blank' && Array.isArray(q.answered)) {
    return q.answered.map(answer => answer?.value || '—').join(' / ');
  }
  return formatGenericValue(type, q.answered);
}

function GenericReview({ questions, missed, type, config }) {
  return (
    <div>
      {/* Estimation grades within a band, so the Expected column rarely matches
          the answer beside it exactly. Name the rule, or a ✓ on "600 vs 616"
          reads as a bug. */}
      {type === 'estimation' && (
        <EstimationPrecision tolerancePct={config?.tolerancePct} className="text-xs text-gray-500 mb-2" />
      )}
      <MissedSummary missed={missed} formatPrompt={formatGenericPrompt} />
      <TableShell>
        <thead>
          <tr className="text-gray-500 text-left border-b border-port-border">
            <th scope="col" className="py-1 pr-2 font-medium">Prompt</th>
            <th scope="col" className="py-1 pr-2 font-medium">Your answer</th>
            <th scope="col" className="py-1 pr-2 font-medium">Expected</th>
            <th scope="col" className="py-1 pr-2 font-medium text-center">Result</th>
            <th scope="col" className="py-1 pl-2 font-medium text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {questions.map((q, i) => {
            const unanswered = isUnanswered(q);
            return (
              <tr key={i} className={`border-b border-port-border/30 ${rowTint(q.correct, unanswered)}`}>
                <td className="py-1 pr-2 font-mono text-white">{formatGenericPrompt(q)}</td>
                <td className="py-1 pr-2 font-mono">
                  {unanswered
                    ? <span className="italic text-gray-500">skipped</span>
                    : answeredForDisplay(type, q)}
                </td>
                <td className="py-1 pr-2 font-mono text-port-success">{formatGenericValue(type, expectedForDisplay(q))}</td>
                <td className="py-1 pr-2 text-center">
                  <div className="inline-flex items-center gap-1">
                    <ResultIcon correct={q.correct} unanswered={unanswered} />
                    {type === 'memory-fill-blank' && Array.isArray(q.answered) && (
                      <span className="text-[11px] text-gray-400">
                        {q.answered.filter(answer => answer?.correct).length}/{q.answered.length}
                      </span>
                    )}
                  </div>
                </td>
                <td className="py-1 pl-2 text-right text-gray-400 font-mono">{fmtMs(q.responseMs)}</td>
              </tr>
            );
          })}
        </tbody>
      </TableShell>
    </div>
  );
}

function PowersReview({ questions, missed }) {
  return (
    <div className="space-y-3">
      <GenericReview questions={questions} missed={missed} type="powers" />
      {missed.map((question, index) => {
        const breakdown = powersBreakdownFromPrompt(question.prompt);
        if (!breakdown || breakdown.fallback) return null;
        return (
          <div key={`${question.prompt}-${index}`} className="rounded-lg border border-port-accent/30 bg-port-bg p-3">
            <div className="text-sm font-mono text-white">{question.prompt}</div>
            <div className="mt-1 text-xs font-semibold text-port-accent">{breakdown.label}</div>
            <ol className="mt-2 space-y-1 text-sm font-mono text-gray-300">
              {breakdown.steps.map((step, stepIndex) => <li key={`${step}-${stepIndex}`}>{step}</li>)}
            </ol>
          </div>
        );
      })}
    </div>
  );
}

// =============================================================================
// N-BACK — a letter sequence rendered as chips, colored by signal-detection
// outcome (hit / false alarm / miss / correct rejection). Derived purely from
// `answered`/`correct` — no separate `isTarget` field is stored on the
// question, so this classification IS the answer-key reconstruction.
// =============================================================================
const NBACK_STYLES = {
  hit: 'bg-port-success/20 border-port-success/50 text-port-success',
  falseAlarm: 'bg-port-warning/20 border-port-warning/50 text-port-warning',
  miss: 'bg-port-error/20 border-port-error/50 text-port-error',
  reject: 'bg-port-bg border-port-border/50 text-gray-500',
};
const NBACK_LABELS = { hit: 'Hit', falseAlarm: 'False alarm', miss: 'Miss', reject: 'Correct reject' };

function classifyNBack(q) {
  const pressed = q.answered === 'match';
  if (pressed && q.correct) return 'hit';
  if (pressed && !q.correct) return 'falseAlarm';
  if (!pressed && q.correct) return 'reject';
  return 'miss';
}

function NBackReview({ questions, missed }) {
  const counts = questions.reduce((acc, q) => {
    const cls = classifyNBack(q);
    acc[cls] = (acc[cls] || 0) + 1;
    return acc;
  }, {});

  return (
    <div>
      <MissedSummary missed={missed} formatPrompt={(q) => q.prompt} />
      <div className="flex flex-wrap gap-1 mb-2">
        {questions.map((q, i) => {
          const cls = classifyNBack(q);
          return (
            <span
              key={i}
              title={`${NBACK_LABELS[cls]} · ${fmtMs(q.responseMs)}`}
              className={`w-7 h-7 flex items-center justify-center rounded border font-mono text-xs font-semibold ${NBACK_STYLES[cls]}`}
            >
              {q.prompt}
            </span>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-3 text-xs text-gray-500">
        {['hit', 'falseAlarm', 'miss', 'reject'].filter((k) => counts[k]).map((k) => (
          <span key={k} className="flex items-center gap-1.5">
            <span className={`w-2.5 h-2.5 rounded-sm border ${NBACK_STYLES[k]}`} />
            {NBACK_LABELS[k]} ({counts[k]})
          </span>
        ))}
      </div>
    </div>
  );
}

// =============================================================================
// DIGIT SPAN — shown digits vs recalled digits, per round. `q.expected` is the
// required RECALL order (reversed for backward drills), NOT the shown
// sequence — so the "Shown" column derives the true shown digits from
// `drillData.sequences[q.index]` when available, else by un-reversing
// `expected` for backward drills. A backward drill gets an extra "Expected"
// column so the review teaches both what was shown and the required answer.
// =============================================================================
function DigitSpanReview({ questions, missed, drillData }) {
  // Direction is per-drill (all rounds share it). Fall back to the prompt
  // text ("3-digit (backward)") for history records without drillData.
  const isBackward = drillData?.config?.direction === 'backward'
    || (!drillData?.config?.direction && questions.some((q) => /backward/.test(q.prompt || '')));

  const shownFor = (q) => {
    const seq = drillData?.sequences?.[q.index]?.digits;
    if (Array.isArray(seq)) return seq.join('');
    if (q.expected == null) return null;
    return isBackward ? [...String(q.expected)].reverse().join('') : String(q.expected);
  };

  return (
    <div>
      <MissedSummary missed={missed} formatPrompt={(q) => q.prompt} />
      <TableShell>
        <thead>
          <tr className="text-gray-500 text-left border-b border-port-border">
            <th scope="col" className="py-1 pr-2 font-medium">Round</th>
            <th scope="col" className="py-1 pr-2 font-medium">Shown</th>
            {isBackward && <th scope="col" className="py-1 pr-2 font-medium">Expected</th>}
            <th scope="col" className="py-1 pr-2 font-medium">Recalled</th>
            <th scope="col" className="py-1 pr-2 font-medium text-center">Result</th>
            <th scope="col" className="py-1 pl-2 font-medium text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {questions.map((q, i) => {
            const unanswered = isUnanswered(q);
            return (
              <tr key={i} className={`border-b border-port-border/30 ${rowTint(q.correct, unanswered)}`}>
                <td className="py-1 pr-2 text-gray-400">{q.prompt}</td>
                <td className="py-1 pr-2 font-mono text-white tracking-widest">{shownFor(q) ?? '—'}</td>
                {isBackward && (
                  <td className="py-1 pr-2 font-mono text-port-success tracking-widest">{q.expected ?? '—'}</td>
                )}
                <td className="py-1 pr-2 font-mono tracking-widest">
                  {unanswered ? <span className="italic text-gray-500 tracking-normal">skipped</span> : q.answered}
                </td>
                <td className="py-1 pr-2 text-center"><ResultIcon correct={q.correct} unanswered={unanswered} /></td>
                <td className="py-1 pl-2 text-right text-gray-400 font-mono">{fmtMs(q.responseMs)}</td>
              </tr>
            );
          })}
        </tbody>
      </TableShell>
    </div>
  );
}

// =============================================================================
// STROOP — word vs ink color vs your answer, with a color swatch per name.
// The swatch hex map comes from `drillData.options` (the drill's generated
// STROOP_COLORS mirror) — falls back to plain text if drillData is absent.
// =============================================================================
function StroopReview({ questions, missed, drillData }) {
  const colorHex = {};
  for (const opt of drillData?.options || []) colorHex[opt.name] = opt.hex;

  const Swatch = ({ name }) => (
    name && colorHex[name]
      ? <span className="inline-block w-2.5 h-2.5 rounded-full mr-1 align-middle" style={{ backgroundColor: colorHex[name] }} />
      : null
  );

  return (
    <div>
      <MissedSummary missed={missed} formatPrompt={(q) => q.prompt} />
      <TableShell>
        <thead>
          <tr className="text-gray-500 text-left border-b border-port-border">
            <th scope="col" className="py-1 pr-2 font-medium">Word</th>
            <th scope="col" className="py-1 pr-2 font-medium">Ink color</th>
            <th scope="col" className="py-1 pr-2 font-medium">Your answer</th>
            <th scope="col" className="py-1 pr-2 font-medium text-center">Result</th>
            <th scope="col" className="py-1 pl-2 font-medium text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {questions.map((q, i) => {
            const unanswered = isUnanswered(q);
            return (
              <tr key={i} className={`border-b border-port-border/30 ${rowTint(q.correct, unanswered)}`}>
                <td className="py-1 pr-2 font-mono text-white uppercase">{q.prompt}</td>
                <td className="py-1 pr-2 capitalize"><Swatch name={q.expected} />{q.expected || '—'}</td>
                <td className="py-1 pr-2 capitalize">
                  {unanswered
                    ? <span className="italic text-gray-500 normal-case">skipped</span>
                    : <><Swatch name={q.answered} />{q.answered}</>}
                </td>
                <td className="py-1 pr-2 text-center"><ResultIcon correct={q.correct} unanswered={unanswered} /></td>
                <td className="py-1 pl-2 text-right text-gray-400 font-mono">{fmtMs(q.responseMs)}</td>
              </tr>
            );
          })}
        </tbody>
      </TableShell>
    </div>
  );
}

// =============================================================================
// SCHULTE TABLE / REACTION TIME — pure speed drills: per-trial time with
// outliers flagged (response time > mean + 1.5 SD over the genuinely-timed
// trials — false starts and skips are excluded from the baseline so one
// anomalous trial can't skew the threshold for the rest).
// =============================================================================
function computeOutlierIndices(questions, type) {
  const timed = questions
    .map((q, i) => ({ i, ms: q.responseMs || 0 }))
    .filter(({ i }) => !questions[i].falseStart
      && questions[i].answered != null
      && (type === 'reaction-time' || questions[i].correct));
  const outliers = new Set();
  if (timed.length < 3) return outliers;
  const mean = timed.reduce((s, t) => s + t.ms, 0) / timed.length;
  const variance = timed.reduce((s, t) => s + (t.ms - mean) ** 2, 0) / timed.length;
  const stddev = Math.sqrt(variance);
  if (stddev <= 0) return outliers;
  const threshold = mean + 1.5 * stddev;
  timed.forEach(({ i, ms }) => { if (ms > threshold) outliers.add(i); });
  return outliers;
}

function TimingReview({ questions, missed, type }) {
  const isReaction = type === 'reaction-time';
  const outlierIdx = computeOutlierIndices(questions, type);

  return (
    <div>
      <MissedSummary missed={missed} formatPrompt={(q) => q.prompt} />
      <TableShell>
        <thead>
          <tr className="text-gray-500 text-left border-b border-port-border">
            <th scope="col" className="py-1 pr-2 font-medium">{isReaction ? '#' : 'Attempt'}</th>
            {!isReaction && <th scope="col" className="py-1 pr-2 font-medium">Target</th>}
            {!isReaction && <th scope="col" className="py-1 pr-2 font-medium">Selected</th>}
            <th scope="col" className="py-1 pr-2 font-medium">Status</th>
            <th scope="col" className="py-1 pl-2 font-medium text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {questions.map((q, i) => {
            const isOutlier = outlierIdx.has(i);
            let statusText;
            let statusCls;
            let StatusIcon;
            if (isReaction && q.falseStart) {
              statusText = 'False start'; statusCls = 'text-port-warning'; StatusIcon = AlertTriangle;
            } else if (q.correct) {
              statusText = isReaction ? 'Correct' : 'Found'; statusCls = 'text-port-success'; StatusIcon = Check;
            } else {
              statusText = q.answered == null ? 'No response' : 'Wrong'; statusCls = 'text-port-error'; StatusIcon = X;
            }
            // Not reusing the shared `rowTint` helper here: a false start is
            // "answered: null" like a skip, but should read as a distinct
            // warning (via the Status column) rather than the muted
            // unanswered-row treatment the other reviews use.
            return (
              <tr key={i} className={`border-b border-port-border/30 ${q.correct === false && !q.falseStart ? 'bg-port-error/10' : ''}`}>
                <td className="py-1 pr-2 text-gray-400 font-mono">{i + 1}</td>
                {!isReaction && <td className="py-1 pr-2 text-gray-400 font-mono">{q.expected ?? q.prompt}</td>}
                {!isReaction && <td className="py-1 pr-2 text-gray-400 font-mono">{q.answered ?? '—'}</td>}
                <td className="py-1 pr-2">
                  <span className={`inline-flex items-center gap-1 ${statusCls}`}>
                    <StatusIcon size={12} />
                    {statusText}
                  </span>
                </td>
                <td className="py-1 pl-2 text-right font-mono">
                  <span className={isOutlier ? 'text-port-warning' : 'text-gray-400'}>{fmtMs(q.responseMs)}</span>
                  {isOutlier && <AlertTriangle size={11} className="inline-block ml-1 mb-0.5 text-port-warning" aria-label="Outlier response time" />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </TableShell>
    </div>
  );
}

/**
 * Per-question / per-trial mistake review, shared by PostSessionResults (the
 * just-finished session) and PostHistory (a past session's expanded detail).
 * Dispatches on drill `type` — math/memory/mental-rotation share a generic
 * prompt/answered/expected table; n-back, digit-span, stroop, and the two
 * pure-speed drills (schulte-table/reaction-time) each get a type-appropriate
 * view because their `questions[]` capture different things per trial.
 *
 * `drillData` is the generated drill — used by Stroop (color swatch hex
 * lookup) and digit-span (true shown-digit sequence + direction). Optional,
 * and safely ignored by every other type.
 *
 * `config` is the drill's resolved config — used by estimation to state the
 * tolerance its ✓/✗ column was graded against. Also optional; a history record
 * stores it under `difficulty`, so callers pass whichever they hold.
 */
export default function DrillQuestionReview({ type, questions, drillData, config }) {
  const list = questions || [];
  if (!list.length) return null;

  const missed = list.filter((q) => q.correct === false);

  switch (type) {
    case 'powers':
      return <PowersReview questions={list} missed={missed} />;
    case 'n-back':
      return <NBackReview questions={list} missed={missed} />;
    case 'digit-span':
      return <DigitSpanReview questions={list} missed={missed} drillData={drillData} />;
    case 'stroop':
      return <StroopReview questions={list} missed={missed} drillData={drillData} />;
    case 'schulte-table':
    case 'reaction-time':
      return <TimingReview questions={list} missed={missed} type={type} />;
    default:
      return <GenericReview questions={list} missed={missed} type={type} config={config} />;
  }
}
