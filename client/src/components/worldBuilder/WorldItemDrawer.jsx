import { useState } from 'react';
import { VIEW_SLOTS } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';
import Drawer from '../Drawer';
import FilePickerButton from '../ui/FilePickerButton';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import FormField from '../ui/FormField';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { Link, useNavigate } from '../../lib/router/index.js';
import { formatCount, formatDateTime } from '../../lib/formatters';
import { readFileAsBase64, UPLOAD_IMAGE_ACCEPT, validateImageFile } from '../../lib/fileUpload';
import { actionList, actionWords, pictureUrl, worldProjectPath } from '../../lib/worldBuilder.js';
import { editWorldItem, startWorldRun } from '../../services/apiWorldBuilder.js';
import { publishBlenderModelBuild } from '../../services/apiBlenderModels.js';
import useAsyncAction from '../../hooks/useAsyncAction';
import { ItemLinks, ItemStatus, NextStep } from './WorldItemCard';
import { SizeFields } from './WorldItemForm';
import WorldModelChange from './WorldModelChange';

const labels = { front: 'Front', side: 'Side', back: 'Back', sheet: 'Reference sheet', 'three-quarter': 'Three-quarter', right: 'Right', left: 'Left', top: 'Top', bottom: 'Bottom', movement: 'Movement' };

function ModelPictures({ model, locked, refresh, children }) {
  const [choice, setChoice] = useState(null);
  const [publish, saving] = useAsyncAction(async () => {
    await publishBlenderModelBuild(model.id, choice, { silent: true });
    setChoice(null);
    await refresh();
  });
  const [angle, setAngle] = useState('three-quarter');
  const { renders, movement } = model;
  const views = [...Object.keys(renders), ...(movement ? ['movement'] : [])];
  const shown = views.includes(angle) ? angle : views[0];
  return (
    <section className="space-y-3" aria-label="Model">
      {shown ? (
        <div className="grid min-w-0 gap-2 @lg:grid-cols-[minmax(0,1fr)_7rem]">
          {shown === 'movement' ? <div className="relative min-w-0">
            <img src={movement.picture} alt={`Model in motion: ${actionList(movement.actions)}`} className="w-full rounded-xl bg-port-bg" />
            {movement.actions.map((id, row) => <span key={id} aria-hidden="true" style={{ top: `${(row / movement.actions.length) * 100}%` }}
              className="port-media-overlay-strong absolute left-0 m-1 rounded px-1.5 py-0.5 text-xs first-letter:uppercase">{actionWords(id)}</span>)}
          </div>
            : <img src={renders[shown]} alt={`Model from the ${labels[shown] || shown}`} className="max-h-[45vh] w-full rounded-xl bg-port-bg object-contain" />}
          <div className="flex flex-wrap content-start gap-1.5 @lg:flex-col">
            {views.map((id) => <button key={id} type="button" aria-pressed={shown === id} onClick={() => setAngle(id)}
              className={`port-btn ${shown === id ? 'port-btn-tint' : 'port-btn-secondary'} text-xs`}>{labels[id] || id}</button>)}
          </div>
        </div>
      ) : <p>There are no pictures of this build yet. Open the model page to render them.</p>}
      <div className="space-y-2 rounded-lg bg-port-success/10 p-3">
        <h3 className="font-medium">You can use this model in Scene.</h3>
        {model.findings.length ? <>
          <p>The check suggests:</p>
          <ul className="list-disc space-y-1 pl-4">{model.findings.map((f, index) => (
            <li key={`${f.target}-${index}`}>{f.summary} {f.suggestedFix}</li>
          ))}</ul>
        </> : <p>{model.checked ? 'The check found nothing to change.' : 'The build passed. No visual check is available for this build.'}</p>}
      </div>
      {children}
      {model.earlier.length > 0 && <details>
        <summary className="cursor-pointer text-port-accent">Other builds</summary>
        {model.earlier.map((build, index) => (
          <div key={build.id} className="mt-2 flex flex-wrap items-center gap-2">
            {build.date ? formatDateTime(build.date) : `Build ${index + 1}`}
            {choice === build.id ? <InlineConfirmRow tone="warning" question="Use this build everywhere this model is linked?"
              description="Existing scenes keep their copies until you update them. The model’s source stays as it is."
              confirmText="Use build" confirmDisabled={locked || saving} onConfirm={() => publish()} onCancel={() => setChoice(null)} />
              : <button type="button" className="port-btn port-btn-secondary" disabled={locked || saving} onClick={() => setChoice(build.id)}>Use this build</button>}
          </div>
        ))}
      </details>}
    </section>
  );
}

function ItemDetails(props) {
  const { project, subject, busy, act, refresh, draft, setDraft, change } = props;
  const { catalogId, item } = subject;
  const dirty = Object.keys(draft).length > 0;
  const tooLong = isTextOverLimit(draft.description || '', 2000);
  const locked = busy || Boolean(item.path.activeId);
  const save = (patch) => editWorldItem(project.id, catalogId, patch, { silent: true });
  const upload = (view, file) => act(async () => {
    const problem = validateImageFile(file, 24 * 1024 * 1024);
    if (problem) throw new Error(problem);
    return save({ view, dataBase64: await readFileAsBase64(file) });
  });
  const draw = (view) => act(() => startWorldRun(project.id, { kind: 'prepare', target: { type: 'concept', catalogId }, redraw: view }, { silent: true }));
  const showButton = ['prepare', 'stop', 'save'].includes(item.path.action);
  const reason = project.mapSource.reason || project.imageSource?.reason;
  return (
    <div className="@container min-w-0 space-y-5 break-words text-sm">
      <ItemStatus item={item} inDrawer />
      {item.model && <ModelPictures key={item.model.buildId} model={item.model} locked={locked} refresh={refresh}>
        <WorldModelChange {...change} project={project} subject={subject} act={act} locked={locked || dirty} tone={showButton || dirty ? 'secondary' : 'primary'} />
      </ModelPictures>}
      {showButton && <div className="space-y-2">
        {item.path.action === 'prepare' && <p className="text-xs text-port-text-muted">Blender uses AI-written code with your permissions. Only build items you trust.</p>}
        {item.path.activeId && <p className="text-xs text-port-text-muted">{item.path.status}. You can leave this page.</p>}
        <NextStep {...props} tone="primary" edited={dirty} />
        {props.blocked && !locked && item.path.action === 'prepare' && <Link className="block text-port-accent" to={worldProjectPath(project.id, 'settings')}>Check the AI and Blender settings</Link>}
      </div>}
      <form onSubmit={(event) => {
        event.preventDefault();
        if (dirty && !locked && !tooLong) act(async () => { const next = await save(draft); setDraft({}); return next; });
      }}>
        <fieldset className="min-w-0 space-y-3" disabled={locked}>
          <FormField label="What does it look like?" labelClassName={labelCls}>
            <LimitedTextarea autoSize value={draft.description ?? item.description} className={`${inputCls} pointer-coarse:text-base`} rows={2} limit={2000}
              onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </FormField>
          <h3 className="font-medium">Real size in meters{item.estimated && ' (AI estimate)'}</h3>
          {item.model && <p className="text-xs text-port-text-muted">To use a different size, save it here, then ask for it under What should change?</p>}
          <SizeFields value={Object.hasOwn(draft, 'dimensions') ? draft.dimensions : item.dimensions}
            onChange={(dimensions) => setDraft({ ...draft, dimensions })} />
          {dirty && <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={tooLong} className="port-btn port-btn-primary">Save changes</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setDraft({})}>Undo</button>
            <span className="text-xs text-port-text-muted">Updates this item wherever it’s used.</span>
          </div>}
        </fieldset>
      </form>
      <section aria-label="Reference views" className="space-y-2">
        <h3 className="font-medium">Reference views</h3>
        {reason && <p className="text-port-warning">{reason} <Link className="underline" to={worldProjectPath(project.id, 'settings')}>Open settings</Link></p>}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
          {VIEW_SLOTS.map((view) => {
            const key = item.pictures[view];
            const canDraw = view === 'front' ? item.imageKey || item.description : item.pictures.front;
            return (
              <div className="min-w-0 space-y-2" key={view}>
                <p>{labels[view]}</p>
                {key ? <img className="aspect-square w-full rounded-lg bg-port-bg object-contain" alt={`${labels[view]} view`} src={pictureUrl(key)} />
                  : <div className="grid min-h-24 place-items-center rounded-lg bg-port-bg p-2 text-center text-xs text-port-text-muted">{canDraw ? 'Ready to draw' : view === 'front' ? 'Add a picture or description' : 'Start with the front view'}</div>}
                <div className="flex flex-wrap gap-1">
                  <FilePickerButton accept={UPLOAD_IMAGE_ACCEPT} disabled={locked || dirty} className="port-btn port-btn-secondary grow text-xs"
                    ariaLabel={`${key ? 'Replace' : 'Upload'} ${view} view`} onChange={(e) => upload(view, e.target.files[0])}>{key ? 'Replace' : 'Upload'}</FilePickerButton>
                  <button type="button" className="port-btn port-btn-secondary grow text-xs" disabled={!canDraw || locked || dirty || Boolean(reason)}
                    aria-label={`${key ? 'Redraw' : 'Draw'} ${view} view`} onClick={() => draw(view)}>{key ? 'Redraw' : 'Draw'}</button>
                </div>
              </div>
            );
          })}
        </div>
        {[...new Set([item.pictures.sheet, item.imageKey])].filter((key) => key && !VIEW_SLOTS.some((view) => item.pictures[view] === key)).map((key) => (
          <img key={key} className="max-h-72 w-full rounded-lg bg-port-bg object-contain" src={pictureUrl(key)} alt="Reference picture" />
        ))}
      </section>
      <details>
        <summary className="cursor-pointer py-2 text-port-accent">Surface maps ({formatCount(item.maps.length)})</summary>
        <div className="grid grid-cols-2 gap-3 @lg:grid-cols-3">
          {item.maps.map((map) => (
            <figure key={`${map.view}-${map.type}`}>
              <img src={pictureUrl(map.mediaKey)} alt="" loading="lazy" className="aspect-square w-full rounded object-contain" />
              <figcaption>{labels[map.view]} · {map.type === 'normals' ? 'normal' : map.type}{!map.ok && ` · ${map.reasons.join(' ') || 'Unchecked'}`}{map.registration && ` · Alignment: ${map.registration}${map.overridden ? ', used by your choice' : ''}`}</figcaption>
            </figure>
          ))}
        </div>
      </details>
      <ItemLinks subject={subject} />
    </div>
  );
}

export default function WorldItemDrawer(props) {
  const navigate = useNavigate();
  const close = () => navigate(worldProjectPath(props.project.id, 'assets'), { replace: true });
  const item = props.subject?.item;
  return (
    <Drawer open title={item?.name || 'Item unavailable'} size="lg" onClose={close} closeLabel="Close item" closeOnBackdrop={false} closeOnEsc={false}>
      {item ? <ItemDetails {...props} /> : <p>This item is no longer in the world. <button type="button" className="port-btn port-btn-secondary" onClick={close}>Back to assets</button></p>}
    </Drawer>
  );
}
