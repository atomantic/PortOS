import { useEffect, useState } from 'react';
import { Download, ExternalLink, Trophy } from '../icons';
import {
  createMusicVideoFestivalVariant, deleteMusicVideoFestivalVariant, getMusicVideoFestivalVariants, musicVideoRenderEventsUrl,
  publishMusicVideoFestivalVariant, renderMusicVideoFestivalVariant, updateMusicVideoFestivalVariant,
} from '../../services/apiMusicVideo.js';
import { useSseProgress } from '../../hooks/useSseProgress.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatCount, formatTime } from '../../utils/formatters.js';
import { reviewButtonClass as buttonClass, reviewFieldClass as fieldClass } from './controlClasses.js';
import PublishCard from './publish/PublishCard.jsx';
import CollapsibleListItem from '../ui/CollapsibleListItem.jsx';

const STATE_LABELS = { current: 'Current', stale: 'Out of date', none: 'Not yet' };

function RenderProgress({ jobId }) {
  const { latest } = useSseProgress(jobId ? musicVideoRenderEventsUrl(jobId) : null, { enabled: !!jobId, maxFrames: 0 });
  if (!jobId) return null;
  if (latest?.type === 'error') return <p role="alert" className="text-port-error">Render failed: {latest.error}</p>;
  if (latest?.type === 'complete') return <p role="status">Render finished</p>;
  return <p role="status">Rendering {latest?.progress != null ? `${Math.round(latest.progress * 100)}%` : '…'}</p>;
}

function VariantRow({ projectId, variant, destinations, blocker, busy, run, onRemove }) {
  const [draft, setDraft] = useState(variant.lines);
  const [jobId, setJobId] = useState(null);
  const [again, setAgain] = useState(null);
  useEffect(() => { setDraft(variant.lines); }, [variant.lines.titleCardLine, variant.lines.creditsRole, variant.lines.creditsLine]);
  const fieldId = (name) => `festival-variant-${variant.id}-${name}`;
  const dirty = ['titleCardLine', 'creditsRole', 'creditsLine'].some((key) => draft[key] !== variant.lines[key]);
  const save = () => run(() => updateMusicVideoFestivalVariant(projectId, variant.id, draft, { silent: true }));
  const render = () => run(async () => {
    const { jobId: started } = await renderMusicVideoFestivalVariant(projectId, variant.id, { silent: true });
    setJobId(started);
  }, { keep: true });
  const publish = (destination) => run(() => publishMusicVideoFestivalVariant(projectId, variant.id, destination,
    again === destination ? { again: true } : {}, { silent: true }).finally(() => setAgain(null)));

  return <fieldset className="min-w-0 space-y-2 rounded border border-port-border p-3">
    <legend className="px-1 text-sm font-medium">{variant.festival}</legend>
    <div className="grid gap-2 sm:grid-cols-3">
      <div className="min-w-0"><label htmlFor={fieldId('title')}>Title card line</label>
        <input id={fieldId('title')} className={fieldClass} maxLength={120} value={draft.titleCardLine} onChange={(e) => setDraft({ ...draft, titleCardLine: e.target.value })} /></div>
      <div className="min-w-0"><label htmlFor={fieldId('role')}>Credits role</label>
        <input id={fieldId('role')} className={fieldClass} maxLength={80} value={draft.creditsRole} onChange={(e) => setDraft({ ...draft, creditsRole: e.target.value })} /></div>
      <div className="min-w-0"><label htmlFor={fieldId('credit')}>Credits line</label>
        <input id={fieldId('credit')} className={fieldClass} maxLength={80} value={draft.creditsLine} onChange={(e) => setDraft({ ...draft, creditsLine: e.target.value })} /></div>
    </div>
    <p className="text-port-text-muted">The title card line replaces the card&apos;s extra line. Blank fields use the festival name.</p>
    <p>Render: {STATE_LABELS[variant.renderState]}{variant.render?.renderedAt ? ` (${formatTime(variant.render.renderedAt)})` : ''}</p>
    <RenderProgress jobId={jobId} />
    <ul className="space-y-1">
      {destinations.map(({ id, label }) => {
        const publication = variant.publications[id];
        return <li key={id} className="flex flex-wrap items-center gap-2">
          <span>{label}: {STATE_LABELS[publication.state]}</span>
          {publication.url && <>
            <a href={publication.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline break-all">{publication.url} <ExternalLink size={12} aria-hidden="true" /></a>
            <button type="button" className={buttonClass} onClick={() => copyToClipboard(publication.url)}>Copy link</button>
          </>}
          <button type="button" className={buttonClass} disabled={busy || variant.renderState !== 'current' || dirty}
            data-voice-guard="exclude"
            onClick={() => (publication.state === 'current' && again !== id ? setAgain(id) : publish(id))}>
            {publication.state === 'current' ? (again === id ? `Confirm publish again to ${label}` : 'Publish again') : `Publish to ${label}`}
          </button>
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonClass} disabled={busy || !dirty} onClick={save}>Save lines</button>
      <button type="button" className={buttonClass} disabled={busy || !!blocker || dirty} onClick={render}>
        {variant.renderState === 'none' ? 'Render variant' : 'Render again'}
      </button>
      {variant.download && <a href={variant.download} download className={`${buttonClass} inline-flex items-center gap-1`}><Download size={14} aria-hidden="true" /> Download file</a>}
      <button type="button" className={buttonClass} disabled={busy} onClick={onRemove}>Remove {variant.festival}</button>
    </div>
  </fieldset>;
}

/**
 * Festival variants: the same approved edit with the festival named on the
 * title card and in the credits, rendered beside the master final and
 * published (YouTube Unlisted first) for the festival's submission form.
 */
export default function FestivalVariantsPanel({ project }) {
  const [data, setData] = useState(null);
  const [festival, setFestival] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(null);
  // A settled variant render or another tab's edit arrives as a new project row.
  const revision = `${project.renderHistoryId}|${project.status}|${JSON.stringify(project.festivalVariants ?? null)}|${JSON.stringify(project.titleCard ?? null)}|${JSON.stringify(project.creditsOutro ?? null)}`;
  useEffect(() => {
    let active = true;
    getMusicVideoFestivalVariants(project.id, { silent: true })
      .then((result) => { if (active) { setData(result); setError(''); } })
      .catch((err) => { if (active) setError(err.message || 'Could not load festival variants.'); });
    return () => { active = false; };
  }, [project.id, revision]);

  const run = (action, { keep = false } = {}) => {
    setBusy(true); setError('');
    return Promise.resolve().then(action)
      .then((result) => { if (!keep && result?.variants) setData(result); })
      .catch((err) => setError(err.message || 'Festival variant action failed.'))
      .finally(() => setBusy(false));
  };
  const add = () => run(async () => {
    const result = await createMusicVideoFestivalVariant(project.id, { festival }, { silent: true });
    setFestival('');
    return result;
  });
  const variants = data?.variants || [];
  const published = variants.filter((variant) => Object.values(variant.publications).some((entry) => entry.state === 'current')).length;

  return <PublishCard projectId={project.id} cardId="festival-variants" label="Festival variants" icon={Trophy}
    summary={variants.length ? `${formatCount(published, { fallback: '0' })} of ${formatCount(variants.length)} published` : ''}>
    <p>Make a copy of the film for each festival, with the festival&apos;s name on the opening title card and in the credits. Each renders from the approved edit and never replaces the final. Publishing to YouTube uploads it as Unlisted: only people with the link can watch it.</p>
    {error && <p role="alert" className="text-port-error">{error}</p>}
    {data?.blocker && <p role="status" className="text-port-warning">{data.blocker}</p>}
    {!data ? <p>Loading festival variants…</p> : <>
      <div tabIndex={-1} className="space-y-2">
        {variants.map((variant) => <CollapsibleListItem key={variant.id} removing={removing?.id === variant.id}
          onExited={() => { setData(removing.result); setRemoving(null); }}>
          <VariantRow projectId={project.id} variant={variant} destinations={data.destinations} blocker={data.blocker} busy={busy || !!removing} run={run}
            onRemove={() => run(async () => {
              // The row collapses once the server confirms; the list without it applies when the collapse ends.
              const result = await deleteMusicVideoFestivalVariant(project.id, variant.id, { silent: true });
              setRemoving({ id: variant.id, result });
            }, { keep: true })} />
        </CollapsibleListItem>)}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1"><label htmlFor={`festival-variant-new-${project.id}`}>Festival name</label>
          <input id={`festival-variant-new-${project.id}`} className={fieldClass} maxLength={80} value={festival} placeholder="e.g. the festival's official name and year"
            onChange={(e) => setFestival(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && festival.trim() && !busy && !e.repeat) add(); }} /></div>
        <button type="button" className={buttonClass} disabled={busy || !festival.trim()} onClick={add}>Add festival</button>
      </div>
    </>}
  </PublishCard>;
}
