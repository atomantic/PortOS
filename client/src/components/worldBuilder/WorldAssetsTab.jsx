import { useState } from 'react';
import { Box, Drama, Mountain } from '../icons';
import { Link, useParams } from '../../lib/router/index.js';
import { formatCount, plural } from '../../lib/formatters';
import { modeLabel } from '../../lib/imageGenModes';
import { agentText, runRoleProblem, worldProjectPath } from '../../lib/worldBuilder.js';
import useAsyncAction from '../../hooks/useAsyncAction';
import { buildAllWorldConcepts } from '../../services/apiWorldBuilder.js';
import WorldConceptDesign from './WorldConceptDesign';
import WorldItemCard from './WorldItemCard';
import WorldItemDrawer from './WorldItemDrawer';
import { AddCard } from './WorldItemForm';

const shelves = [
  { type: 'character', title: 'Cast', icon: Drama, hint: 'A person, animal or creature' },
  { type: 'object', title: 'Objects', icon: Box, hint: 'A prop, tool or piece of furniture' },
  { type: 'place', title: 'Places', icon: Mountain, hint: 'A room, landscape or building' },
];

export default function WorldAssetsTab({ project, adding, setAdding, itemDrafts, setItemDrafts, brief, setBrief, changeProps, onSaved, refresh }) {
  const { catalogId } = useParams();
  const items = project.conceptItems || [];
  const linked = new Set(items.flatMap((c) => [c.catalogId, c.item?.id]));
  const [summary, setSummary] = useState(null);
  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()));
  const roleReason = runRoleProblem(project, 'prepare');
  const warning = (project.roles.modeler && project.agents.modeler.error) || (project.roles.reviewer && project.agents.reviewer.error);
  const blocked = !project.tool.ready || Boolean(roleReason);
  const imageReason = project.imageSource?.reason || project.mapSource.reason;
  const props = (subject) => ({
    project, subject, busy, act, edited: Boolean(itemDrafts[subject?.catalogId]), blocked: blocked || Boolean((imageReason && subject?.item?.path.needsImages) || (project.mapSource.reason && !subject?.item?.path.steps.depth)),
  });
  const eligible = items.filter((c) => c.approved && ['prepare', 'save'].includes(c.item?.path.action));
  const all = () => act(async () => {
    const { buildAll, ...next } = await buildAllWorldConcepts(project.id, { kind: 'prepare' }, { silent: true });
    const requested = new Set(eligible.map((c) => c.catalogId));
    setSummary({ ...buildAll, skipped: buildAll.skipped.filter((s) => requested.has(s.catalogId)) });
    return next;
  });
  // An empty draft is no edit, so its item leaves the list.
  const setItemDraft = (id) => (draft) => setItemDrafts(({ [id]: _, ...rest }) => (Object.keys(draft).length ? { ...rest, [id]: draft } : rest));
  return (
    <div className="@container min-w-0 space-y-6">
      {items.length === 0 ? (
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">What’s in your world?</h2>
          <p className="max-w-prose text-sm text-port-text-muted">Add your first item below. A name and a description or picture are enough to make a 3D model.</p>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm">{plural(items.length, 'item')} · {plural(items.filter((c) => c.item?.model).length, 'model')} ready</p>
            {eligible.length > 1 && <button type="button" className="port-btn port-btn-primary" onClick={all}
              disabled={busy || blocked || eligible.some((c) => itemDrafts[c.catalogId]) || eligible.every((c) => props(c).blocked)}>Make all models ({formatCount(eligible.length)})</button>}
          </div>
          {items.length === 1 && eligible[0]?.item.path.action === 'prepare' && <p className="text-sm text-port-text-muted">Choose Make the model. You can leave this page while it works.</p>}
          <details className="text-xs text-port-text-muted">
            <summary className="cursor-pointer py-1">Blender uses AI-written code with your permissions. Only build items you trust.</summary>
            <p className="max-w-prose py-1">The code can access files and the network. Up to two items at a time can use paid AI services. Work continues if you leave.</p>
            <p className="break-words">Pictures: {modeLabel(project.imageSource?.id || project.depthProvider)}. Modeling: {agentText(project.agents.modeler) || 'Choose an AI'}. Checking: {agentText(project.agents.reviewer) || 'Choose an AI'}.</p>
          </details>
          {(warning || imageReason) && <p className="text-sm text-port-warning">{warning || imageReason}{' '}
            <Link className="underline" to={worldProjectPath(project.id, 'settings')}>Open settings</Link></p>}
          {summary && <p role="status" className="break-words text-sm">Started {formatCount(summary.started)}. {summary.skipped.map((s) => `${s.name}: ${s.reason}.`).join(' ')}</p>}
        </div>
      )}
      <div className={items.length ? 'space-y-6' : 'grid gap-5 @4xl:grid-cols-3'}>
        {shelves.map(({ type, title, icon: Icon, hint }) => {
          const shelf = items.filter((c) => c.type === type);
          return (
            <section key={type} aria-label={title} className="min-w-0 space-y-2">
              <h2 className="flex items-center gap-2 font-semibold"><Icon size={18} aria-hidden="true" className="text-port-accent" />{title}
                {shelf.length > 0 && <span className="text-sm font-normal text-port-text-muted">{formatCount(shelf.length)}</span>}
              </h2>
              <div className={items.length ? 'grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4' : 'min-w-0'}>
                {shelf.map((subject) => <WorldItemCard key={subject.catalogId} {...props(subject)} tone={eligible.length === 1 && eligible[0] === subject ? 'primary' : 'tint'} />)}
                <AddCard key={type} type={type} hint={hint} project={project} draft={adding[type]} linked={linked}
                  setDraft={(draft) => setAdding((prev) => ({ ...prev, [type]: draft }))} onSaved={onSaved} />
              </div>
            </section>
          );
        })}
      </div>
      <WorldConceptDesign project={project} brief={brief} setBrief={setBrief} onSaved={onSaved} />
      {catalogId && <WorldItemDrawer refresh={refresh} key={catalogId} {...props(items.find((c) => c.catalogId === catalogId))}
        draft={itemDrafts[catalogId] || {}} setDraft={setItemDraft(catalogId)} change={changeProps(catalogId)} />}
    </div>
  );
}
