import { useId, useState } from 'react';
import useLatestRequest from '../../hooks/useLatestRequest.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { formatCount, formatTimecode } from '../../lib/formatters.js';
import { Link } from '../../lib/router/index.js';
import { createMusicVideoFilmCopy, previewMusicVideoFilmCopy } from '../../services/apiMusicVideo.js';
import { Film } from '../icons';

const secondary = 'port-btn port-btn-secondary min-h-[44px] gap-1 pointer-fine:sm:min-h-0';
const time = (seconds) => Number.isFinite(seconds) ? formatTimecode(seconds) : '—';

function FilmCopyReport({ preview }) {
  const facts = [
    ['Shots', formatCount(preview.shotCount)], ['Selected clips', formatCount(preview.clipCount)],
    ['Selected stills', formatCount(preview.stillCount)], ['Linked takes', formatCount(preview.takeCount)],
    ['Music starts', time(preview.songStartSec)], ['Running time', time(preview.durationSec)],
    ...(preview.creditsSec > 0 ? [['Credits included', time(preview.creditsSec)]] : []),
  ];
  return <>
    <h3 className="font-medium">{preview.title}</h3>
    <p>Film creates an editable timeline linked to the same media. Your music video stays unchanged.</p>
    <dl className="grid grid-cols-1 gap-2 @min-[15rem]:grid-cols-2 @lg:grid-cols-4">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-port-text-muted">{label}</dt>
          <dd className="font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
    {preview.approvedCount > 0 && <p className="text-xs text-port-text-muted">
      Film keeps a record of {formatCount(preview.approvedCount)} source {preview.approvedCount === 1 ? 'approval' : 'approvals'}. Review starts fresh in Film.
    </p>}
    {preview.blockers.length > 0 && <div role="alert" className="text-port-error">
      <p className="font-medium">Resolve before creating the Film</p>
      <ul className="list-disc pl-5">{preview.blockers.slice(0, 3).map((reason) => <li key={reason}>{reason}</li>)}</ul>
      {preview.blockers.length > 3 && <details>
        <summary className="cursor-pointer py-2">{formatCount(preview.blockers.length - 3)} more to resolve</summary>
        <ul className="list-disc pl-5">{preview.blockers.slice(3).map((reason) => <li key={reason}>{reason}</li>)}</ul>
      </details>}
    </div>}
    {preview.warnings.length > 0 && <div>
      <p className="font-medium text-port-warning">What changes in Film</p>
      <ul className="list-disc pl-5">{preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
    </div>}
  </>;
}

/** Keep the director's preview fixed until they refresh it. The server checks that revision again before creating a Film. */
export default function FilmCopyAction({ project, disabled }) {
  const panelId = useId();
  const begin = useLatestRequest();
  const [state, setState] = useState(null);
  const preview = state?.preview;
  const stale = preview && state.updatedAt !== project.updatedAt;
  const busy = state?.loading || state?.creating;
  const actionRef = useSwapFocus(state?.filmId || state?.error);
  const readPreview = async () => {
    const current = begin();
    setState({ loading: true });
    try {
      const report = await previewMusicVideoFilmCopy(project.id, { silent: true });
      if (!report?.revision || !Array.isArray(report.blockers) || !Array.isArray(report.warnings)) throw new Error('Incomplete Film preview. Refresh it to continue.');
      if (current()) setState(report.filmId ? report : { preview: report, updatedAt: project.updatedAt });
    } catch (err) {
      if (current()) setState({ error: err.message });
    }
  };
  const create = async () => {
    const current = begin();
    setState({ ...state, creating: true });
    try {
      const result = await createMusicVideoFilmCopy(project.id, preview.revision, { silent: true });
      if (!result?.filmId) throw new Error('Could not confirm the Film copy. Refresh the preview to check.');
      if (current()) setState(result);
    } catch (err) {
      if (current()) setState({ error: err.message });
    }
  };
  return <>
    <button type="button" className={secondary} aria-expanded={!!state} aria-controls={state ? panelId : undefined}
      disabled={busy || (!state && disabled)} onClick={state ? () => setState(null) : readPreview}>
      <Film size={15} aria-hidden="true" /> {state ? 'Close Film preview' : 'Create Film…'}
    </button>
    {disabled && !state?.filmId && <p role="status" className="text-xs text-port-text-muted">Wait for project changes to finish before copying to Film.</p>}
    {state && <section id={panelId} aria-label="Film copy preview" className="@container min-w-0 basis-full space-y-3 rounded-lg border border-port-border bg-port-bg p-3 text-sm [overflow-wrap:anywhere]">
      {state.loading && <p role="status">Checking Film compatibility…</p>}
      {state.error && <p role="alert" className="text-port-error">{state.error}</p>}
      {state.filmId && <>
        <p role="status">{state.created ? 'Film created' : 'This edit already has a Film copy'} · {state.title}</p>
        <Link ref={actionRef} to={`/film/${encodeURIComponent(state.filmId)}`} className="inline-flex min-h-[44px] items-center text-port-accent underline pointer-fine:sm:min-h-0">Open Film</Link>
      </>}
      {preview && <FilmCopyReport preview={preview} />}
      {stale && !busy && <p role="alert" className="text-port-warning">This edit changed. Refresh the preview before copying.</p>}
      {!state.loading && !state.filmId && <div className="flex flex-wrap items-center gap-2">
        {preview && <button type="button" ref={actionRef} className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0"
          disabled={disabled || busy || stale || preview.blockers.length > 0} onClick={create}>
          {state.creating ? 'Creating Film…' : 'Create Film copy'}
        </button>}
        <button type="button" ref={state.error ? actionRef : undefined} className={secondary} disabled={disabled || busy} onClick={readPreview}>Refresh preview</button>
      </div>}
    </section>}
  </>;
}
