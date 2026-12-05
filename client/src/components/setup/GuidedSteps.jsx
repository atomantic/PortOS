import { useId, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from '../icons';

const tones = { ready: 'text-port-success', todo: 'text-port-accent-text', blocked: 'text-port-text-muted' };
const labels = { ready: 'Ready', todo: 'Action needed', blocked: 'Waiting' };

function StepRow({ step, index, renderAction }) {
  const StatusIcon = step.status === 'ready' ? CheckCircle2 : step.status === 'blocked' ? AlertTriangle : null;
  return <li value={index + 1} className="flex min-w-0 flex-col gap-2 rounded-lg border border-port-border bg-port-bg/60 p-3 sm:flex-row sm:items-center sm:justify-between">
    <div className="flex min-w-0 items-start gap-2.5">
      {StatusIcon
        ? <StatusIcon size={16} className={`mt-0.5 shrink-0 ${tones[step.status]}`} aria-hidden="true" />
        : <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-port-accent/60 text-xs text-port-accent-text" aria-hidden="true">{index + 1}</span>}
      <div className="min-w-0">
        <p className="text-sm font-semibold text-port-text">
          {step.title}
          <span className={`ml-2 text-xs font-normal ${tones[step.status]}`}>{step.statusLabel || labels[step.status] || 'Step'}</span>
        </p>
        {step.detail && <div className="mt-0.5 break-words text-xs text-port-text-muted">{step.detail}</div>}
      </div>
    </div>
    {renderAction?.(step)}
  </li>;
}

// Only presentation: callers own readiness, action dispatch, confirmation, and persistence.
export default function GuidedSteps({ steps, renderAction, label = 'Setup steps', focusNext = false }) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const nextIndex = focusNext ? steps.findIndex(step => step.status !== 'ready') : -1;
  if (nextIndex < 0) return <ol aria-label={label} className="space-y-2">
    {steps.map((step, index) => <StepRow key={step.id} {...{ step, index, renderAction }} />)}
  </ol>;
  const otherSteps = steps.map((step, index) => ({ step, index })).filter(({ index }) => index !== nextIndex);
  return <section aria-labelledby={id} className="space-y-2">
    <h3 id={id} className="text-xs font-medium text-port-text-muted">{label} · {steps.filter(step => step.status === 'ready').length} of {steps.length} ready</h3>
    <ol start={nextIndex + 1}><StepRow step={steps[nextIndex]} index={nextIndex} renderAction={renderAction} /></ol>
    {otherSteps.length > 0 && <div className="rounded-lg border border-port-border p-2">
      <button type="button" className="min-h-11 px-1 text-sm text-port-text" aria-expanded={expanded}
        aria-controls={`${id}-other`} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Hide other setup steps' : 'Show all setup steps'}
      </button>
      <ol id={`${id}-other`} hidden={!expanded} className="mt-2 space-y-2">
        {otherSteps.map(({ step, index }) => <StepRow key={step.id} {...{ step, index, renderAction }} />)}
      </ol>
    </div>}
  </section>;
}
