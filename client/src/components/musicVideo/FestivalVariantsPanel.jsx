import { useEffect, useState } from 'react';
import { Download, ExternalLink, Trophy } from '../icons';
import {
  createMusicVideoFestivalVariant, deleteMusicVideoFestivalVariant, getMusicVideoFestivalVariants, musicVideoRenderEventsUrl,
  publishMusicVideoFestivalVariant, renderMusicVideoFestivalVariant, updateMusicVideoFestivalVariant,
} from '../../services/apiMusicVideo.js';
import useBaselineDraft from '../../hooks/useBaselineDraft.js';
import useCurrentSseRun from '../../hooks/useCurrentSseRun.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatTime } from '../../lib/formatters.js';
import { reviewButtonClass as buttonClass, reviewFieldClass as fieldClass } from './controlClasses.js';
import PublishCard from './publish/PublishCard.jsx';
import CollapsibleListItem from '../ui/CollapsibleListItem.jsx';
import JobProgress from '../ui/JobProgress.jsx';
import RenderPracticeOffer from '../meatspace/post/RenderPracticeOffer.jsx';

const STATE_LABELS = { current: 'Current', stale: 'Out of date', none: 'Not yet' };

const CANCELED_TYPES = ['canceled', 'cancelled'];

// Both settled and in-flight views derive from the CURRENT job's frames only.
function renderStatus(jobId, { frame, closed }) {
  if (!jobId) return 'idle';
  if (frame?.type === 'error') return 'error';
  if (frame?.type === 'complete') return 'complete';
  if (CANCELED_TYPES.includes(frame?.type)) return 'canceled';
  return closed ? 'dropped' : 'rendering';
}

function RenderProgress({ jobId, run }) {
  const status = renderStatus(jobId, run);
  if (status === 'idle') return null;
  if (status === 'error') return <p role="alert" className="text-port-error">Render failed: {run.frame.error}</p>;
  if (status === 'complete') return <p role="status">Render finished</p>;
  if (status === 'canceled') return <p role="status">Render canceled</p>;
  if (status === 'dropped') return <p role="alert" className="text-port-error">Render progress stream closed unexpectedly</p>;
  const { frame } = run;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <JobProgress label="Rendering…" percent={frame?.progress != null ? frame.progress * 100 : null} barLabel="Festival version progress" icon={null} />
      <RenderPracticeOffer />
    </div>
  );
}

function VariantRow({ projectId, variant, destinations, blocker, disclosureReady, busy, run, onRemove }) {
  const { draft, setDraft, save: saveDraft } = useBaselineDraft(variant.lines);
  const [jobId, setJobId] = useState(null);
  const [again, setAgain] = useState(null);
  const renderRun = useCurrentSseRun(jobId ? musicVideoRenderEventsUrl(jobId) : null, { maxFrames: 0 });
  const rendering = renderStatus(jobId, renderRun) === 'rendering';
  const fieldId = (name) => `festival-variant-${variant.id}-${name}`;
  const dirty = ['titleCardLine', 'creditsRole', 'creditsLine'].some((key) => draft[key] !== variant.lines[key]);
  // The server trims the lines and fills blank ones, so the fields show what it saved.
  const save = () => saveDraft(async () => {
    const result = await run(() => updateMusicVideoFestivalVariant(projectId, variant.id, draft, { silent: true }));
    return result?.variants?.find(({ id }) => id === variant.id)?.lines;
  });
  const render = () => run(async () => {
    const { jobId: started } = await renderMusicVideoFestivalVariant(projectId, variant.id, { silent: true });
    setJobId(started);
  }, { keep: true });
  const publish = (destination) => {
    const publication = variant.publications[destination];
    const options = {
      ...(again === destination && publication.state === 'current' ? { again: true } : {}),
      ...(again === destination && publication.pending ? { uploadAgain: true } : {}),
    };
    return run(() => publishMusicVideoFestivalVariant(projectId, variant.id, destination, options, { silent: true })
      .finally(() => setAgain(null)), { refreshOnFailure: true });
  };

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
    <RenderProgress jobId={jobId} run={renderRun} />
    <ul className="space-y-1">
      {destinations.map(({ id, label }) => {
        const publication = variant.publications[id];
        return <li key={id} className="flex flex-wrap items-center gap-2">
          <span>{label}: {STATE_LABELS[publication.state]}</span>
          {publication.url && <>
            <a href={publication.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline break-all">{publication.url} <ExternalLink size={12} aria-hidden="true" /></a>
            <button type="button" className={buttonClass} onClick={() => copyToClipboard(publication.url)}>Copy link</button>
          </>}
          {publication.pending && <p className="w-full text-port-warning">A Studio draft may already exist. Check it and finish or remove it there before starting another upload.</p>}
          <button type="button" className={buttonClass} disabled={busy || variant.renderState !== 'current' || dirty || (id === 'youtube-unlisted' && !disclosureReady)}
            data-voice-guard="exclude"
            onClick={() => ((publication.pending || publication.state === 'current') && again !== id ? setAgain(id) : publish(id))}>
            {publication.pending ? (again === id ? 'Confirm another upload' : 'Upload another draft') : publication.state === 'current' ? (again === id ? `Confirm publish again to ${label}` : 'Publish again') : `Publish to ${label}`}
          </button>
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonClass} disabled={busy || !dirty} onClick={save}>Save lines</button>
      <button type="button" className={buttonClass} disabled={busy || rendering || !!blocker || dirty} onClick={render}>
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
function FestivalVariantsBody({ project }) {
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

  const run = (action, { keep = false, refreshOnFailure = false } = {}) => {
    setBusy(true); setError('');
    return Promise.resolve().then(action)
      .then((result) => { if (!keep && result?.variants) setData(result); return result; })
      .catch(async err => {
        setError(err.message || 'Festival variant action failed.');
        if (refreshOnFailure) {
          // A failed upload may have committed a reservation; read it so the
          // row exposes the deliberate recovery action, not another normal fill.
          const result = await getMusicVideoFestivalVariants(project.id, { silent: true }).catch(() => null);
          if (result) setData(result);
        }
      })
      .finally(() => setBusy(false));
  };
  const add = () => run(async () => {
    const result = await createMusicVideoFestivalVariant(project.id, { festival }, { silent: true });
    setFestival('');
    return result;
  });
  const variants = data?.variants || [];
  const disclosureReady = ['yes', 'no'].includes(project.publishKit?.postOptions?.youtube?.youtubeAiDisclosure);

  return <>
    <p>Make a copy of the film for each festival, with the festival&apos;s name on the opening title card and in the credits. Each renders from the approved edit and never replaces the final. Publishing to YouTube uploads it as Unlisted: only people with the link can watch it. It uses this project’s YouTube AI disclosure setting.</p>
    {!disclosureReady && <p role="status" className="text-port-warning">Choose the release’s truthful YouTube AI disclosure under Posting before automatic Unlisted publishing. The rendered file is still available for manual upload.</p>}
    {error && <p role="alert" className="text-port-error">{error}</p>}
    {data?.blocker && <p role="status" className="text-port-warning">{data.blocker}</p>}
    {!data ? <p>Loading festival variants…</p> : <>
      <div tabIndex={-1} className="space-y-2">
        {variants.map((variant) => <CollapsibleListItem key={variant.id} removing={removing?.id === variant.id}
          onExited={() => { setData(removing.result); setRemoving(null); }}>
          <VariantRow projectId={project.id} variant={variant} destinations={data.destinations} blocker={data.blocker} disclosureReady={disclosureReady} busy={busy || !!removing} run={run}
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
  </>;
}

/** Loads the variants only once the card has been opened, so a folded card makes no request. */
export default function FestivalVariantsPanel({ project, defaultOpen = true }) {
  return <PublishCard projectId={project.id} cardId="festival-variants" label="Festival variants" icon={Trophy} defaultOpen={defaultOpen} lazy>
    <FestivalVariantsBody project={project} />
  </PublishCard>;
}
