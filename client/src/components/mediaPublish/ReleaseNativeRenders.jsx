import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { nativeRenderLabel, releaseNativeRenders, nativeOrientation, nativeRenderCurrent } from '../../../../server/lib/musicVideo/releaseVariants.js';
import { attachReleaseNativeRender, createReleaseNativeEdit, listReleaseNativeRenders } from '../../services/apiImageVideo.js';
import { formatDurationSec, formatDateTime } from '../../lib/formatters.js';
import PublishCard from '../musicVideo/publish/PublishCard.jsx';
import { Film } from '../icons';
import ReleasePortraitDesign from './ReleasePortraitDesign.jsx';

export default function ReleaseNativeRenders({ project, replaceProject, timeZone }) {
  const [candidates, setCandidates] = useState(null);
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const renders = releaseNativeRenders(project);
  const binding = { headers: { 'x-portos-release-render': project.renderHistoryId } };
  const selected = candidates?.find(render => render.renderHistoryId === selectedId);
  const load = async () => {
    setBusy(true);
    setError(null);
    try { setCandidates(await listReleaseNativeRenders(project.id)); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  const create = async (orientation) => {
    setBusy(true);
    setError(null);
    try { replaceProject((await createReleaseNativeEdit(project.id, orientation, binding)).project); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  const attach = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      replaceProject(await attachReleaseNativeRender(project.id, selected, binding));
      setCandidates(null);
      setSelectedId('');
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return (
    <PublishCard projectId={project.id} cardId="native-renders" label="Native Film renders" icon={Film} summary={`${renders.length} linked`} defaultOpen>
      <p className="text-xs text-port-text-muted">Keep every format in this Film release. Attach a separately rendered native edit, then choose its exact video for each destination. No crop, padding or upload runs when you attach it.</p>
      <div className="grid gap-3 @sm:grid-cols-2">
        {renders.map(render => (
          <div key={render.renderHistoryId} className="space-y-1 rounded border border-port-border p-2">
            {nativeRenderCurrent(project, render) && <video controls playsInline preload="metadata" aria-label={nativeRenderLabel(render)} className="max-h-56 w-full rounded object-contain bg-port-bg" src={`/data/videos/${encodeURIComponent(render.source.filename)}`} />}
            <p className="font-medium">{nativeRenderLabel(render)} · {nativeRenderCurrent(project, render) ? "Current" : "Earlier render"}</p>
            <p className="text-xs break-all text-port-text-muted">{formatDurationSec(render.durationSec)} · {render.source.filename}</p>
            {render.kind !== 'designed-portrait' && <Link className="text-xs text-port-accent" to={`/media/timeline/${encodeURIComponent(render.source.timelineId)}`}>Open source timeline</Link>}
          </div>
        ))}
      </div>
      <ReleasePortraitDesign key={`${project.id}:${project.renderHistoryId}`} project={project} replaceProject={replaceProject} />
      <details className="space-y-1">
        <summary className="cursor-pointer">Advanced · manual independent timeline edit</summary>
        <p className="text-xs text-port-text-muted">Prepare a full current Film cut with a portrait or landscape canvas. Adjust shot framing, then render it in the editor. Keep the saved Film’s shot order, timing and soundtrack.</p>
        <div className="flex flex-wrap gap-2">
          {[['vertical', 'portrait'], ['horizontal', 'landscape']].map(([orientation, label]) => {
            const ready = renders.find(render => nativeOrientation(render) === orientation && nativeRenderCurrent(project, render));
            if (ready) return <span key={orientation} className="text-xs text-port-success">{label === 'portrait' ? 'Portrait' : 'Landscape'} ready</span>;
            const draft = project.nativeDrafts?.find(item => item.orientation === orientation);
            return draft
              ? <Link key={orientation} className="port-btn port-btn-secondary" to={`/media/timeline/${encodeURIComponent(draft.timelineId)}`}>Open {label} edit draft</Link>
              : <button key={orientation} type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => create(orientation)}>Create {label} edit</button>;
          })}
        </div>
      </details>
      {project.filmVersion?.canPublish && <button type="button" disabled={busy} className="port-btn port-btn-secondary" onClick={load}>{busy ? 'Checking…' : 'Find another native render'}</button>}
      {candidates && (
        <div className="space-y-2">
          {candidates.length ? <>
            <label className="block text-xs">Finished native render
              <select className="w-full rounded border border-port-border bg-port-bg p-2" disabled={busy} value={selectedId} onChange={event => setSelectedId(event.target.value)}>
                <option value="">Choose render</option>
                {candidates.map(render => <option key={render.renderHistoryId} value={render.renderHistoryId}>{render.name} · {nativeRenderLabel(render)} · {formatDateTime(render.source.renderedAt, undefined, { timeZone })}</option>)}
              </select>
            </label>
            {selected && <div className="space-y-1">
              <video controls playsInline preload="metadata" aria-label="Candidate native render" className="max-h-56 w-full object-contain" src={`/data/videos/${encodeURIComponent(selected.source.filename)}`} />
              <p className="text-xs break-all">{formatDurationSec(selected.durationSec)} · {selected.source.filename}</p>
              <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={attach}>Attach this exact render</button>
            </div>}
          </> : <p>No current matching full-film renders. Design a portrait or prepare an independent edit first.</p>}
        </div>
      )}
      {error && <p role="alert" className="text-port-warning">{error}</p>}
    </PublishCard>
  );
}
