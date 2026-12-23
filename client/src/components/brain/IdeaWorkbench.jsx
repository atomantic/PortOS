import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { copyToClipboard } from '../../lib/clipboard';
import { Link } from '../../lib/router/index.js';
import useUrlParams from '../../hooks/useUrlParams';
import useAsyncAction from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatDateTime } from '../../lib/formatters';
import Drawer from '../Drawer';
import { FormField } from '../ui/FormField';
import DevelopAsMenu from '../threads/DevelopAsMenu';
import DevelopedAsLinks from '../threads/DevelopedAsLinks';
import {
  getIdeaWorkbenchProviders, queueIdeaWorkbenchDraft, getIdeaWorkbenchDrafts, getIdeaWorkbenchDraft,
  decideIdeaWorkbenchDraft,
} from '../../services/apiBrain.js';

const DIRECTION_LIMIT = 5000;
const FEEDBACK_LIMIT = 3000;

const EVENTS = ['creative-sketch:changed'];
const NO_EVENTS = [];
const READ_PROVIDERS = ({ signal }) => getIdeaWorkbenchProviders({ silent: true, signal });
const READ_LIST = ({ signal }) => getIdeaWorkbenchDrafts({ silent: true, signal });
const BUTTON = 'min-h-[44px] rounded border border-port-border px-3 py-1.5 text-sm text-port-text hover:bg-port-border/30 disabled:opacity-50';
const FIELD = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-port-text';
const KINDS = { story: 'Story treatment', visual: 'Visual study brief', research: 'Research brief (no browsing)', plan: 'Build plan' };
const STATUSES = {
  queued: 'Queued for a nightly slot', running: 'Drafting', ready: 'Ready for feedback', failed: 'Draft did not finish',
  kept: 'Kept', parked: 'Parked', superseded: 'A revision was requested',
};
const draftUrl = id => `/brain/ideas?view=workbench&draft=${encodeURIComponent(id)}`;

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

function DraftDetail({ id, linkTo, refreshList }) {
  const { data: draft, loading, error, refetch, updateData } = useSocketResource(
    ({ signal }) => getIdeaWorkbenchDraft(id, { silent: true, signal }),
    { events: EVENTS, resourceKey: id },
  );
  const [feedback, setFeedback] = useState('');
  const [decide, saving] = useAsyncAction(input => decideIdeaWorkbenchDraft(id, input, { silent: true }));
  if (loading) return <p>Loading draft…</p>;
  if (error || !draft) return <div><p role="alert">Could not open this draft.</p><button type="button" className={BUTTON} onClick={refetch}>Retry</button></div>;

  const revisable = draft.revisable !== false;
  const decideAndApply = async action => {
    const result = await decide(action === 'revise' ? { action, feedback } : { action });
    if (!result) return;
    if (result.id !== id) linkTo(result.id);
    else updateData(() => result);
    void refreshList();
  };

  return <article className="min-w-0 space-y-3 rounded border border-port-border bg-port-card p-4">
    <header>
      <h3 className="break-words font-semibold">{draft.title} · v{draft.version}</h3>
      <p className="text-sm text-port-text-muted">{STATUSES[draft.status]} · {draft.request.model}</p>
    </header>
    {draft.status === 'failed' && <p role="alert">{draft.failure_reason ?? 'A response wasn’t saved.'}{draft.revisable !== false && ' Check the idea and the selected provider and model, then request a new version or park it.'}</p>}
    {draft.output && <div className="whitespace-pre-wrap break-words">{draft.output}</div>}
    {draft.idea_id && <DevelopedAsLinks kind="brain.idea" id={draft.idea_id} />}
    {draft.parent_id && <Link className="text-port-accent" to={draftUrl(draft.parent_id)}>Previous version</Link>}
    <details>
      <summary className="cursor-pointer text-sm text-port-accent">Source and exact prompt</summary>
      <div className="mt-2 whitespace-pre-wrap break-words text-sm">{draft.sent_prompt || JSON.stringify(draft.request.idea, null, 2)}</div>
      {draft.sent_prompt && <button type="button" className={BUTTON} onClick={() => copyToClipboard(draft.sent_prompt)}>Copy sent prompt</button>}
    </details>
    {revisable && ['ready', 'failed'].includes(draft.status) && <FormField label="Revision feedback" htmlFor="idea-workbench-revision">
      <LimitedTextarea id="idea-workbench-revision" className={FIELD} rows={3} limit={FEEDBACK_LIMIT} value={feedback} onChange={event => setFeedback(event.target.value)} />
    </FormField>}
    <div className="flex flex-wrap gap-2">
      {draft.status === 'ready' && <button type="button" className={BUTTON} disabled={saving} onClick={() => decideAndApply('keep')}>Keep draft</button>}
      {revisable && ['ready', 'failed'].includes(draft.status) && <button type="button" className={BUTTON} disabled={saving || !feedback.trim() || isTextOverLimit(feedback, FEEDBACK_LIMIT)} onClick={() => decideAndApply('revise')}>Queue revision</button>}
      {['queued', 'ready', 'failed'].includes(draft.status) && <button type="button" className={BUTTON} disabled={saving} onClick={() => decideAndApply('park')}>Park</button>}
      {['ready', 'kept'].includes(draft.status) && draft.output && <DevelopAsMenu source={{ kind: 'brain.workbench-draft', id: draft.id }} label="Develop this draft as…" />}
    </div>
  </article>;
}

export default function IdeaWorkbench() {
  const [search, update] = useUrlParams();
  const id = search.get('draft');
  const { data, loading, error, refetch } = useSocketResource(READ_LIST, { events: EVENTS });
  const linkTo = draft => update({ draft });
  return <section className="space-y-3">
    <h2 className="font-semibold">Idea Workbench</h2>
    <p className="text-sm text-port-text-muted">From Brain ideas, choose Draft in Workbench to queue a draft. Nightly drafting respects Brain autonomy and its daily budget.</p>
    {id && <DraftDetail key={id} id={id} linkTo={linkTo} refreshList={refetch} />}
    {loading ? <p>Loading recent drafts…</p> : error ? <div><p role="alert">Could not load drafts.</p><button type="button" className={BUTTON} onClick={refetch}>Retry</button></div> :
      data?.length ? <ul className="divide-y divide-port-border rounded border border-port-border">
        {data.map(row => <li key={row.id}><Link to={draftUrl(row.id)} className="block min-h-[44px] break-words p-3 hover:bg-port-border/20">
          <span className="font-medium">{row.title} · v{row.version}</span>
          <span className="block text-xs text-port-text-muted">{STATUSES[row.status]} · {formatDateTime(row.updated_at)}</span>
        </Link></li>)}
      </ul> : <p>No drafts yet.</p>}
  </section>;
}
