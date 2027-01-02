import { useState } from 'react';
import { Box, Check, Images } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import MediaImage from '../MediaImage';
import FormField from '../ui/FormField';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import useSwapFocus from '../../hooks/useSwapFocus';
import { useSocketResource } from '../../hooks/useSocketResource';
import { Link } from '../../lib/router/index.js';
import { ingredientPath } from '../../lib/ingredientPath.js';
import { actionList, pictureUrl, runRoleProblem, worldItemPath } from '../../lib/worldBuilder.js';
import { listBlenderModelSummaries } from '../../services/apiBlenderModels.js';
import { cancelWorldRun, removeWorldConcept, setWorldConceptModel, startWorldRun, updateWorldConcept } from '../../services/apiWorldBuilder.js';

const events = ['blender-model:changed'];
const steps = { picture: 'Picture', views: 'Views', depth: 'Depth', size: 'Size', model: 'Model' };

function ModelPicker({ disabled, subject, project, act }) {
  const { data, error, refetch } = useSocketResource(({ signal }) => listBlenderModelSummaries({ silent: true, signal }), { events });
  const available = data?.models.filter((model) => model.status === 'published' && model.id !== subject.blenderModelId);
  if (error) return <ListLoadError what="saved models" error={error} onRetry={refetch} />;
  return (
    <FormField label="Choose an existing model" labelClassName={labelCls}>
      <select className={inputCls} value="" disabled={disabled || !available?.length} onChange={(e) => {
        const id = e.target.value;
        if (id) act(() => setWorldConceptModel(project.id, subject.catalogId, id, { silent: true }));
      }}>
        <option value="">{!data ? 'Loading…' : available.length ? 'Select a model' : 'No other models ready'}</option>
        {available?.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
      </select>
    </FormField>
  );
}

export function ItemLinks({ subject }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-port-accent">
      <Link className="hover:underline" to={ingredientPath(subject.item)}>Open item page</Link>
      {subject.blenderModelId && <Link className="hover:underline" to={`/3d/blender/${encodeURIComponent(subject.blenderModelId)}`}>Open model page</Link>}
    </div>
  );
}

function More({ project, subject, busy, act, blocked }) {
  const [confirm, setConfirm] = useState(false);
  const removeButton = useSwapFocus(confirm);
  const { item, catalogId, approved } = subject;
  const locked = busy || Boolean(item.path.activeId);
  const rigProblem = runRoleProblem(project, 'rig');
  const moves = subject.rigActions?.length > 0;
  const start = (kind, options) => act(() => startWorldRun(project.id, { kind, target: { type: 'concept', catalogId }, ...options }, { silent: true }));
  return (
    <div className="mt-3 space-y-3 border-t border-port-border pt-3 text-sm">
      {item.model && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="port-btn port-btn-secondary" disabled={locked || blocked || (!item.imageKey && !item.description)}
            onClick={() => start('prepare', { rebuild: true })}>Make a new model</button>
          {subject.type !== 'place' && <>
            <button type="button" className="port-btn port-btn-secondary" disabled={locked || !project.tool.ready || Boolean(rigProblem)}
              onClick={() => start('rig')}>{moves ? 'Redo its movement' : 'Make it move'}</button>
            {rigProblem && <p className="text-port-warning">{rigProblem}</p>}
          </>}
          {moves && <p>It can {actionList(subject.rigActions)}.</p>}
        </div>
      )}
      <ModelPicker project={project} subject={subject} disabled={locked} act={act} />
      <label className="flex min-h-11 items-center gap-2">
        <input type="checkbox" checked={!approved} disabled={busy} className="accent-port-accent"
          onChange={() => act(() => updateWorldConcept(project.id, catalogId, { approved: !approved }, { silent: true }))} />
        Leave out of Make all models
      </label>
      <ItemLinks subject={subject} />
      {confirm ? <InlineConfirmRow question="Remove from this world?" description="The item and its pictures stay in your library."
        confirmText="Remove" confirmDisabled={locked} onConfirm={() => act(() => removeWorldConcept(project.id, catalogId, { silent: true }))} onCancel={() => setConfirm(false)} />
        : <button ref={removeButton} type="button" className="port-btn port-btn-danger" disabled={locked} onClick={() => setConfirm(true)}>Remove from this world</button>}
    </div>
  );
}

export function ItemStatus({ item, inDrawer }) {
  return (
    <>
      <p role="status" className="break-words text-sm text-port-text">{item.path.status}</p>
      {item.estimated && <p className="text-xs text-port-text-muted">AI estimated the size{item.dimensions?.heightM ? ` at ${item.dimensions.heightM} m tall` : ''}. {inDrawer ? 'You can change it below.' : 'Open the item to correct it.'}</p>}
      {item.path.next.kind !== 'done' && <ol className="flex gap-1" aria-label="Model progress">
        {Object.entries(steps).map(([key, label]) => {
          const done = item.path.steps[key];
          return (
            <li key={key} className={`flex min-w-0 flex-1 flex-col items-center gap-1 text-xs ${done ? 'text-port-success' : 'text-port-text-muted'}`}>
              <span className={`grid h-4 w-4 place-items-center rounded-full border ${done ? 'border-port-success' : 'border-port-border'}`}>{done && <Check size={11} aria-hidden="true" />}</span>
              <span>{label}<span className="sr-only">{done ? ' complete' : ' pending'}</span></span>
            </li>
          );
        })}
      </ol>}
    </>
  );
}

export function NextStep({ project, subject, act, busy, blocked, edited, tone }) {
  const { catalogId, item: { path } } = subject;
  const ref = useSwapFocus(path.action);
  const stop = path.action === 'stop';
  const cls = `port-btn port-btn-${stop ? 'secondary' : tone} grow`;
  if (path.action === 'edit' || path.action === 'show') return <Link ref={ref} to={worldItemPath(project.id, catalogId)} className={cls}>{path.label}</Link>;
  return (
    <button ref={ref} type="button" className={cls} disabled={busy || (!stop && (edited || (path.action !== 'save' && blocked)))}
      onClick={() => act(() => stop ? cancelWorldRun(project.id, path.activeId, { silent: true })
        : startWorldRun(project.id, { kind: 'prepare', target: { type: 'concept', catalogId } }, { silent: true }))}>
      {path.label}
    </button>
  );
}

function ImagePane({ src, label, icon: Icon, thumbnail = false }) {
  const image = { src, alt: label, className: 'aspect-square w-full object-contain', loading: 'lazy' };
  return (
    <div className="grid aspect-square min-w-0 place-items-center bg-port-bg text-port-text-muted">
      {src ? (thumbnail ? <MediaImage thumbnail {...image} /> : <img {...image} alt={label} />)
        : <span className="flex flex-col items-center gap-2 text-xs"><Icon size={28} aria-hidden="true" />{label}</span>}
    </div>
  );
}

export default function WorldItemCard(props) {
  const { subject, project, act, busy } = props;
  const { item, catalogId } = subject;
  const [open, setOpen] = useState(false);
  if (!item) return (
    <div className="space-y-3 rounded-xl border border-port-border p-4 text-sm">
      <p>This item was deleted from the library.</p>
      <button type="button" className="port-btn port-btn-secondary" disabled={busy}
        onClick={() => act(() => removeWorldConcept(project.id, catalogId, { silent: true }))}>Remove from world</button>
    </div>
  );
  return (
    <article aria-label={item.name} className="relative flex min-w-0 flex-col self-start rounded-xl border border-port-border bg-port-card hover:border-port-accent/60">
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-t-xl bg-port-border">
        {!item.imageKey && item.model?.renders.front ? <ImagePane src={item.model.renders.front} label="3D model from the front" />
          : <ImagePane thumbnail src={pictureUrl(item.imageKey)} label="Picture" icon={Images} />}
        <ImagePane src={item.model?.renders['three-quarter']} label="3D model" icon={Box} />
      </div>
      <div className="space-y-3 p-3">
        <h3 className="break-words text-lg font-semibold leading-tight">
          <Link to={worldItemPath(project.id, catalogId)} className="after:absolute after:inset-0 after:rounded-xl hover:text-port-accent">{item.name}</Link>
        </h3>
        {!subject.approved && <p className="text-xs text-port-text-muted">Left out of Make all models</p>}
        {props.edited && <p className="text-xs text-port-warning">Not saved: your changes to this item. Open it to save or undo them.</p>}
        <ItemStatus item={item} />
        <div className="relative flex flex-wrap gap-2">
          <NextStep {...props} />
          <button type="button" className="port-btn port-btn-secondary" aria-expanded={open} onClick={() => setOpen(!open)}>More</button>
        </div>
        {open && <div className="relative"><More {...props} /></div>}
      </div>
    </article>
  );
}
