import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { safeReadStorage, safeWriteStorage } from '../../lib/safeStorage.js';
import { getDailyLog } from '../../services/apiBrain.js';

const STORAGE_KEY = 'portos.setup.quick-start-goal';
const BUTTON = 'inline-flex min-h-11 items-center rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';
const GOALS = {
  ideas: { label: 'Capture ideas', description: 'Start with a note in Brain. No provider required.' },
  media: { label: 'Create media', description: 'Get a model answering, then choose an image or video renderer.' },
  operate: { label: 'Run this instance', description: 'Try a model before setting up Mind or scheduled work.' },
  explore: { label: 'Explore without AI', description: 'Try the built-in tools without connecting a provider.' },
};
const knownGoal = value => Object.hasOwn(GOALS, value) ? value : '';

function VerifyJournal() {
  const [state, setState] = useState('idle');
  const [message, setMessage] = useState('');
  async function verify() {
    setState('checking');
    setMessage('');
    try {
      const { entry } = await getDailyLog('today', { silent: true });
      const found = Boolean(entry?.content?.trim());
      setState(found ? 'verified' : 'idle');
      setMessage(found ? 'Read back an entry from today’s Daily Log.' : 'No entry found for today. Save a line in Daily Log, then check again.');
    } catch (error) {
      setState('idle');
      setMessage(error.message || 'Could not check Daily Log.');
    }
  }
  return <>
    <p className="text-sm text-gray-400">Write one line in today’s Daily Log and save it. Come back here to check it was saved.</p>
    <div className="flex flex-wrap gap-2">
      <Link className={BUTTON} to="/brain/daily-log">Open Daily Log</Link>
      <button type="button" className={BUTTON} disabled={state === 'checking'} onClick={verify}>
        {state === 'checking' ? 'Checking…' : 'Check today’s entry'}
      </button>
    </div>
    {message && <p className={state === 'verified' ? 'text-sm text-port-success' : 'text-sm'} role="status">{message}</p>}
  </>;
}

function VerifyModel({ provider }) {
  return <>
    <p className="text-sm text-gray-400">
      {provider?.state === 'configured' ? 'A provider looks ready. That is a readiness check, not a model reply.'
        : provider?.state === 'check_unavailable' || !provider ? 'PortOS could not verify provider readiness.'
          : 'Connect a provider you already use, or choose a local model that fits this machine.'}
    </p>
    {provider?.decision === 'not_interested' && <p className="text-sm">Your previous provider skip is unchanged.</p>}
    <div className="flex flex-wrap gap-2">
      <Link className={BUTTON} to="/ai/presets">Open provider presets</Link>
      <Link className={BUTTON} to="/local-llm/playground?quickstart=1">Try a local model</Link>
    </div>
    <p className="text-xs text-gray-400">The Playground sends the sample only when you run it. A reply verifies only that selected model, not tool calls or a Mind wake.</p>
  </>;
}

export default function QuickStart({ recipes = [], onOpenSetup }) {
  const [goal, setGoal] = useState(() => knownGoal(safeReadStorage(STORAGE_KEY)));
  const heading = useId();
  const needsModel = goal === 'media' || goal === 'operate';
  const provider = recipes.find(recipe => recipe.id === 'provider');
  const destination = goal === 'operate' ? '/cos/mind?view=context'
    : goal === 'media' ? '/media/image?settings=1' : '/brain/inbox';
  function choose(next) {
    setGoal(next);
    safeWriteStorage(STORAGE_KEY, next);
  }
  return <section aria-labelledby={heading} className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
    <h2 id={heading} className="text-lg font-semibold">Quick Start</h2>
    <p className="text-sm text-gray-400">What do you want to do first? Picking a goal won’t start any work.</p>
    <div className="grid gap-2 sm:grid-cols-2">
      {Object.entries(GOALS).map(([id, option]) => <button key={id} type="button" aria-pressed={goal === id}
        onClick={() => choose(id)} className={`${BUTTON} flex-col items-start text-left ${goal === id ? 'border-port-accent' : ''}`}>
        <span className="font-semibold">{option.label}</span>
        <span className="text-xs text-gray-400">{option.description}</span>
      </button>)}
    </div>
    {goal && <div key={goal} className="space-y-2 border-t border-port-border pt-3">
      <h3 className="font-semibold">Try one thing</h3>
      {needsModel ? <VerifyModel provider={provider} /> : <VerifyJournal />}
      <h3 className="font-semibold">When you’re ready</h3>
      {goal === 'operate' && <p className="text-sm text-gray-400">Rehearse a wake before enabling schedules or granting write access.</p>}
      {goal === 'media' && <p className="text-sm text-gray-400">Rendering uses a separate provider. Choose it explicitly when you’re ready to render.</p>}
      <Link className={BUTTON} to={destination}>
        {goal === 'operate' ? 'Open Mind setup' : goal === 'media' ? 'Open Media Gen setup' : 'Open Brain inbox'}
      </Link>
    </div>}
    {onOpenSetup && <Link className="text-sm text-port-accent underline" to="/capabilities" onClick={onOpenSetup}>Open full Setup</Link>}
  </section>;
}
