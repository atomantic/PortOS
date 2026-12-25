import { Link } from '../../lib/router/index.js';
import { ArrowRight, Gauge, Scale, Sigma } from '../icons';
import Pill from '../ui/Pill';
import { classifierControlsLink } from './decisionClassifierLinks.js';
import { LOCAL_MODEL_ENGINES } from '../../../../server/lib/ui/copyGlossary.js';

const PATHS = {
  jev: {
    Icon: Scale,
    size: 'About 9 GB',
    purpose: 'Best starting point for built-in decisions on a machine that can run it.',
    steps: [
      [`Install ${LOCAL_MODEL_ENGINES.jev.name}`, 'Download the local scorer.'],
      ['Try a sample', 'See which answer it picks, or why it abstains.'],
      ['Roll it out', 'Start in Shadow to compare without changing answers. Use Prefer once the results look right.'],
    ],
    handoff: [`Open ${LOCAL_MODEL_ENGINES.jev.name} integrations`, 'integrations'],
  },
  'laya-mlx': {
    Icon: Gauge,
    size: 'About 650 MB',
    purpose: 'A small Apple Silicon model for quick manual tests and side-by-side comparison.',
    steps: [
      [`Install ${LOCAL_MODEL_ENGINES['laya-mlx'].name}`, 'Download the lightweight local scorer.'],
      ['Try a sample', 'Test a short question and a few fixed answers.'],
      ['Compare first', `Built-in decisions still use the ${LOCAL_MODEL_ENGINES.jev.name} or the chat model. The ${LOCAL_MODEL_ENGINES['laya-mlx'].name} is measured alongside them.`],
    ],
  },
  'embedding-head': {
    Icon: Sigma,
    size: 'Uses local embeddings',
    purpose: 'Train for one recurring decision using labeled examples on this machine.',
    steps: [
      ['Set up local embeddings', 'Use an embeddings model running on this machine.'],
      ['Train a candidate', 'Choose a decision with enough examples.'],
      ['Review and adopt', 'Use it only if it beats the baselines. It answers just that decision.'],
    ],
  },
};
const ACTION_STYLE = 'inline-flex min-h-11 w-fit max-w-full items-center gap-1.5 rounded-md border border-port-accent/50 px-3 py-1.5 text-sm font-medium text-port-accent hover:bg-port-accent/10';

function DecisionDiagram() {
  return (
    <figure className="min-w-0 max-w-72 rounded-lg border border-port-border bg-port-bg px-3 py-2 text-port-accent">
      <svg viewBox="0 0 288 48" aria-hidden="true" focusable="false" className="block w-full">
        <g fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="20" y="6" width="37" height="36" rx="5" />
          <path d="M28 17h21m-21 7h16m-16 7h12M65 24h51m-5-5 5 5-5 5" />
          <rect x="125" y="9" width="38" height="30" rx="5" />
          <path d="M132 4v5m12-5v5m12-5v5m-24 30v5m12-5v5m12-5v5M135 20h18m-18 7h18M172 24h51m-5-5 5 5-5 5" />
          <circle cx="244" cy="16" r="7" /><path d="m241 16 2 2 4-4" />
          <circle cx="244" cy="34" r="7" /><path d="M241 34h6" />
        </g>
      </svg>
      <figcaption className="grid grid-cols-3 gap-1 text-center text-xs text-port-text-muted">
        <span>Text + choices</span><span>Local scorer</span><span>Pick or pass</span>
      </figcaption>
    </figure>
  );
}

export default function DecisionClassifierGuide({ engine, action, machine, onRetry }) {
  const guide = PATHS[engine?.id];
  const installed = engine?.status?.setupState === 'ready';
  const embedding = engine?.id === 'embedding-head';
  const destination = action && (action.path === '/models/embeddings' ? action.path : classifierControlsLink(action.path));
  return (
    <section aria-label="Classifier setup guide" className="@container min-w-0 space-y-4 rounded-xl border border-port-accent/30 bg-port-card p-4 sm:p-5">
      <div className="grid items-center gap-3 @xl:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-semibold text-white">Set up local decisions</h2>
          <p className="text-sm text-port-text-muted">A classifier picks from fixed answers, or passes when it’s unsure.</p>
          {machine && <p className="text-xs text-port-text-muted">{machine}</p>}
        </div>
        <DecisionDiagram />
      </div>
      {guide ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <guide.Icon size={16} className="text-port-accent" aria-hidden="true" />
            <h3 className="font-medium text-white">Start with {engine.name}</h3>
            <Pill size="xs" tone="accent">Recommended here</Pill>
            <span className="text-xs text-port-text-muted">{guide.size}</span>
            <p className="w-full text-sm text-port-text-muted">{guide.purpose}</p>
          </div>
          <ol className="grid gap-2 @xl:grid-cols-3">
            {guide.steps.map(([title, detail], index) => {
              const actionHere = destination && (embedding
                ? index === (action.path === '/models/embeddings' ? 0 : installed ? 2 : 1)
                : index === (installed ? 1 : 0));
              return (
                <li key={title} className="flex min-w-0 gap-2 rounded-md border border-port-border bg-port-bg p-3">
                  <span aria-hidden="true" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-port-accent/15 text-xs font-semibold text-port-accent">{index + 1}</span>
                  <div className="min-w-0 space-y-1">
                    <h4 className="text-sm font-medium text-white">{title}</h4>
                    <p className="text-xs text-port-text-muted">{detail}</p>
                    {actionHere && (
                      <Link to={destination} className={ACTION_STYLE}>
                        {installed ? embedding ? 'View trained heads' : `Try ${engine.name}` : action.label}<ArrowRight size={14} aria-hidden="true" />
                      </Link>
                    )}
                    {index === 2 && installed && guide.handoff && (
                      <Link to={classifierControlsLink(`${engine.managePath}/${guide.handoff[1]}`)} className="inline-flex min-h-11 items-center text-sm text-port-accent underline">
                        {guide.handoff[0]}
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      ) : onRetry ? <div role="status" className="rounded-md border border-port-border bg-port-bg p-3 text-sm text-port-text-muted">
        <p>Could not verify the recommended engine’s setup. Check again before installing.</p>
        <button type="button" onClick={onRetry} className={ACTION_STYLE}>Retry engine status</button>
      </div> : <p className="rounded-md border border-port-border bg-port-bg p-3 text-sm text-port-text-muted">
        Keep using your chat model. No local classifier is recommended for this machine right now.
      </p>}
    </section>
  );
}
