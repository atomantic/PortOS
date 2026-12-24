import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Loader2, Sparkles, Square } from '../icons';
import CollapsibleSection from '../ui/CollapsibleSection';
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import RoleProblem from './RoleProblem';
import WorldAgentPicker from './WorldAgentPicker';
import useProviderCatalog from '../../hooks/useProviderCatalog';
import useAsyncAction from '../../hooks/useAsyncAction';
import { detailTabPath, libraryForType } from '../../lib/creativeLibraries';
import { runRoleProblem } from '../../lib/worldBuilder.js';
import { cancelWorldRun, composeWorldRun, saveWorldProposal, startWorldRun } from '../../services/apiWorldBuilder.js';

const BRIEF_LIMIT = 2000;
const SHOWN_RUNS = 3;
const sizeText = (d) => (d ? [['heightM', 'tall'], ['widthM', 'wide'], ['depthM', 'deep']].filter(([k]) => d[k]).map(([k, w]) => `${d[k]} m ${w}`).join(', ') : '');

function Proposal({ project, run, proposal, index, busy, onSave }) {
  const library = libraryForType(proposal.type);
  const size = sizeText(proposal.dimensions);
  return (
    <li className="rounded border border-port-border p-2 space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-port-text">{proposal.name} <span className="text-xs text-port-text-muted">· {library?.singular || proposal.type}{size ? ` · ${size}` : ''}</span></p>
        {proposal.catalogId
          ? <Link to={detailTabPath(library, proposal.catalogId, '3d')} className="text-xs text-port-accent hover:underline">Saved · open its 3D tab</Link>
          : <button type="button" className="port-btn port-btn-primary text-xs" disabled={busy} onClick={() => onSave(run, index)}>Save to catalog</button>}
      </div>
      <p className="text-xs text-port-text-muted whitespace-pre-wrap break-words">{proposal.description}</p>
      {!proposal.catalogId && project.style?.universeId && <p className="text-[11px] text-port-text-muted">Saved into the world's universe.</p>}
    </li>
  );
}

/**
 * The concept agent (#25619): from a brief and the world's saved style copy it
 * proposes new people, objects and places. Saving one creates its catalog item
 * and adds it to this world; its views and maps are made on its 3D tab.
 */
export default function WorldConceptDesign({ project, brief, setBrief, onSaved }) {
  const [conceptType, setConceptType] = useState('');
  const [override, setOverride] = useState(null);
  const [preview, setPreview] = useState(null);
  const agent = override?.providerId ? { providerId: override.providerId, model: override.model || null, effort: override.effort || null } : null;
  const body = () => ({ kind: 'concept', brief: brief.trim(), ...(conceptType ? { conceptType } : {}), ...(agent ? { agent } : {}) });
  const roleBlocker = runRoleProblem(project, 'concept', useProviderCatalog(true), agent?.providerId);
  const ready = brief.trim() && !isTextOverLimit(brief, BRIEF_LIMIT) && !roleBlocker;
  // The latest runs, plus any older one with a proposal still to save.
  const conceptRuns = (project.runs || []).filter((run) => run.kind === 'concept');
  const runs = conceptRuns.filter((run, i) => i >= conceptRuns.length - SHOWN_RUNS || run.proposals?.some((p) => !p.catalogId)).reverse();

  const designing = conceptRuns.some((run) => run.status === 'running');
  const unsavedCount = conceptRuns.reduce((n, run) => n + (run.proposals?.filter((p) => !p.catalogId).length || 0), 0);
  // Folded on a world that already has concepts, so they are not a screen of form away; open when something here is unfinished.
  const [open, setOpen] = useState(() => Boolean(!project.conceptItems?.length || brief.trim() || designing || unsavedCount));

  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not complete that' });
  const [compose, composing] = useAsyncAction(async () => setPreview(await composeWorldRun(project.id, body(), { silent: true })),
    { errorMessage: 'Could not build the prompt' });
  const save = (run, index) => act(() => saveWorldProposal(project.id, run.id, index, { silent: true }));
  const edit = (apply) => (value) => { apply(value); setPreview(null); };

  return (
    <CollapsibleSection icon={Sparkles} label="Design new concepts" size="lg" id="world-design" open={open} onOpenChange={setOpen}
      summary={designing ? 'Designing' : unsavedCount ? `${unsavedCount} to save` : ''}
      className="rounded border border-port-border" buttonClassName="min-h-11 px-3 font-semibold" bodyClassName="space-y-2 px-3 pb-3">
      <p className="text-xs text-port-text-muted">
        {project.style?.styleSnapshot ? 'The concept agent follows the brief and the style saved on the Overview tab.' : 'No style saved yet; save one on the Overview tab to have the concept agent follow it.'}
      </p>
      <FormField label="Brief" labelClassName="block text-xs text-port-text-muted mb-1">
        <LimitedTextarea value={brief} limit={BRIEF_LIMIT} rows={2} onChange={(event) => edit(setBrief)(event.target.value)}
          className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
      </FormField>
      <div className="flex flex-wrap items-end gap-3">
        <FormField label="Kind" labelClassName="block text-xs text-port-text-muted mb-1">
          <select value={conceptType} onChange={(event) => edit(setConceptType)(event.target.value)}
            className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text">
            <option value="">Any kind</option>
            {['character', 'object', 'place'].map((t) => <option key={t} value={t}>{libraryForType(t).label}</option>)}
          </select>
        </FormField>
        <div className="min-w-[min(100%,16rem)]">
          <WorldAgentPicker label="Agent for this run" value={override} emptyLabel="Concept role's agent" capability="authoringOneShot" disabled={busy}
            onChange={edit(setOverride)} />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={!ready || composing || busy} onClick={() => compose()}>Preview prompt</button>
        <button type="button" className="port-btn port-btn-primary" disabled={!ready || busy}
          onClick={() => act(() => startWorldRun(project.id, body(), { silent: true }))}>Design</button>
      </div>
      <RoleProblem projectId={project.id} reason={roleBlocker} />
      {preview && <pre className="whitespace-pre-wrap break-words rounded bg-port-bg p-2 text-xs text-port-text">{preview.prompt}</pre>}
      {runs.map((run) => (
        <div key={run.id} className="space-y-1 border-t border-port-border pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-port-text-muted">Brief: {run.brief}</p>
            {run.status === 'running' && (
              <span className="inline-flex items-center gap-2 text-xs text-port-accent">
                <span role="status" className="inline-flex items-center gap-1"><Loader2 size={12} className="animate-spin" aria-hidden="true" /> Designing</span>
                <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy}
                  onClick={() => act(() => cancelWorldRun(project.id, run.id, { silent: true }))}><Square size={12} aria-hidden="true" /> Stop</button>
              </span>
            )}
          </div>
          {run.status === 'failed' && <p role="status" className="text-xs text-port-error">{run.error}</p>}
          {run.status === 'canceled' && <p className="text-xs text-port-text-muted">Stopped.</p>}
          {Array.isArray(run.proposals) && (
            <ul className="space-y-1" aria-label="Proposed concepts">
              {run.proposals.map((proposal, index) => (
                <Proposal key={`${run.id}-${index}`} project={project} run={run} proposal={proposal} index={index} busy={busy} onSave={save} />
              ))}
            </ul>
          )}
        </div>
      ))}
    </CollapsibleSection>
  );
}
