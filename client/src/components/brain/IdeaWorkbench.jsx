import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useAsyncAction from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import Drawer from '../Drawer';
import { FormField } from '../ui/FormField';
import IdeaFeed from '../ideas/IdeaFeed';
import IdeaDraftHold from '../ideas/IdeaDraftHold';
import { getIdeaWorkbenchProviders, queueIdeaWorkbenchDraft } from '../../services/apiBrain.js';

const DIRECTION_LIMIT = 5000;

const NO_EVENTS = [];
const READ_PROVIDERS = ({ signal }) => getIdeaWorkbenchProviders({ silent: true, signal });
const BUTTON = 'min-h-[44px] rounded border border-port-border px-3 py-1.5 text-sm text-port-text hover:bg-port-border/30 disabled:opacity-50';
const FIELD = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text';
const KINDS = { story: 'Story treatment', visual: 'Visual study brief', research: 'Research brief (no browsing)', plan: 'Build plan' };

export function DevelopIdeaButton({ idea, onQueued }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={BUTTON} onClick={() => setOpen(true)}>Draft in Workbench</button>
    {open && <DevelopIdeaDrawer idea={idea} onClose={() => setOpen(false)} onQueued={onQueued} />}
  </>;
}

function DevelopIdeaDrawer({ idea, onClose, onQueued }) {
  const { data: providers, loading, error, refetch } = useSocketResource(READ_PROVIDERS, { events: NO_EVENTS });
  const [providerId, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [kind, setKind] = useState('story');
  const [direction, setDirection] = useState('');
  const [queue, saving] = useAsyncAction(input => queueIdeaWorkbenchDraft(idea.id, input, { silent: true }));
  const selected = providers?.find(provider => provider.id === providerId);
  const canQueue = selected?.models.includes(model) && !saving && !isTextOverLimit(direction, DIRECTION_LIMIT);

  async function submit(event) {
    event.preventDefault();
    if (!canQueue) return;
    const draft = await queue({ providerId, model, kind, direction });
    if (draft) onQueued(draft.id);
  }

  return <Drawer open onClose={onClose} title="Develop this idea" subtitle={idea.title}>
    <form className="space-y-4" onSubmit={submit}>
      <p className="text-sm text-port-text-muted">Queues one text draft. PortOS tries between 10:00 and 10:15 p.m. in your configured timezone, at most one draft per night. The chosen provider receives this idea’s title, one-liner, notes, and the direction you enter below. It cannot run tools or render media.</p>
      <IdeaDraftHold />
      {loading ? <p className="text-sm text-port-text-muted">Loading eligible providers…</p>
        : error ? <div className="space-y-2">
          <p role="status" className="text-sm text-port-text-muted">Could not load providers.</p>
          <button type="button" className={BUTTON} onClick={refetch}>Retry</button>
        </div>
          : !providers?.length && <p className="text-sm text-port-text-muted">Add an eligible API provider in <Link to="/ai/presets" className="text-port-accent">Providers</Link> to queue a draft.</p>}
      <FormField label="Provider" htmlFor="idea-workbench-provider">
        <select id="idea-workbench-provider" className={FIELD} value={providerId} onChange={event => { setProvider(event.target.value); setModel(''); }}>
          <option value="">Choose a provider</option>
          {(providers || []).map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
        </select>
      </FormField>
      <FormField label="Model" htmlFor="idea-workbench-model">
        <select id="idea-workbench-model" className={FIELD} value={model} onChange={event => setModel(event.target.value)} disabled={!selected}>
          <option value="">Choose a model</option>
          {(selected?.models || []).map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </FormField>
      <FormField label="First draft" htmlFor="idea-workbench-kind">
        <select id="idea-workbench-kind" className={FIELD} value={kind} onChange={event => setKind(event.target.value)}>
          {Object.entries(KINDS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </FormField>
      <FormField label="Direction or pasted reference (optional)" htmlFor="idea-workbench-direction">
        <LimitedTextarea id="idea-workbench-direction" className={FIELD} rows={4} limit={DIRECTION_LIMIT} value={direction} onChange={event => setDirection(event.target.value)} />
      </FormField>
      <button type="submit" className={BUTTON} disabled={!canQueue}>{saving ? 'Queuing…' : 'Queue nightly draft'}</button>
    </form>
  </Drawer>;
}

/** The Brain's own ideas in the Ideas feed, with the drafts that still wait for their night. */
export default function IdeaWorkbench() {
  return <IdeaFeed source="idea" autoLoad empty={(
    <p className="py-10 text-center text-port-text-muted">
      No drafts yet. Choose Draft in Workbench on one of your Brain ideas, and one is written each night within Brain’s daily budget.
    </p>
  )} />;
}
