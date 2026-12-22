import { useMemo, useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
import DevArtifactsPanel from '../musicVideo/DevArtifactsPanel.jsx';
import DevArtifactDrawer from '../musicVideo/DevArtifactDrawer.jsx';
import Pill from '../ui/Pill.jsx';
import LoadFailedState from '../ui/LoadFailedState';
import { filmDevelopmentAdapter } from './filmDevelopmentAdapter.js';
import { stableFilmShotIds } from '../../lib/filmScript.js';

const toggle = 'border border-port-border rounded px-2 min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 text-xs aria-pressed:bg-port-accent/20 aria-pressed:text-port-accent disabled:opacity-40';

/** Shots with a stable, unique ID: positional `auto-N` IDs and duplicates move or collide when the script changes. */
export function linkableShots(plan) {
  const stable = stableFilmShotIds(plan?.scenes || []);
  return (plan?.scenes || []).filter((scene) => stable.has(scene.sceneId));
}

const draftLabel = (drafts, draftId) => drafts.find((d) => d.id === draftId)?.label || null;

/** The draft and shot links of one file, with anything no longer in the work flagged. */
export function FilmDevelopmentLinks({ artifact, drafts, shotIds }) {
  const links = artifact.links || {};
  if (!links.draftId && !links.shotIds?.length) return null;
  const label = links.draftId ? draftLabel(drafts, links.draftId) : null;
  return (
    <div className="flex flex-wrap gap-1 pt-1" aria-label="Linked to">
      {links.draftId && (label
        ? <Pill size="xs">{label}</Pill>
        : <Pill size="xs" tone="warning" title="This draft revision is no longer in the work">Missing revision</Pill>)}
      {(links.shotIds || []).map((id) => (shotIds.has(id)
        ? <Pill key={id} size="xs" tone="accent">Shot {id}</Pill>
        : <Pill key={id} size="xs" tone="warning" title="No shot with this ID in the open draft">Shot {id} · not in script</Pill>))}
    </div>
  );
}

/** Edit a file's draft revision and shot links; links to shots that left the script stay listed until unchecked. */
function LinksEditor({ artifact, drafts, shots, busy, onSave }) {
  const [draftId, setDraftId] = useState(artifact.links?.draftId || '');
  const [selected, setSelected] = useState(() => new Set(artifact.links?.shotIds || []));
  const known = new Set(shots.map((s) => s.sceneId));
  const stale = [...selected].filter((id) => !known.has(id));
  const idPrefix = `film-dev-links-${artifact.id}`;
  const flip = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <fieldset className="space-y-1.5 rounded border border-port-border p-2">
      <legend className="px-1 text-xs text-port-text-muted">Links</legend>
      <label htmlFor={`${idPrefix}-draft`} className="block text-xs text-port-text-muted">Draft revision</label>
      <select id={`${idPrefix}-draft`} value={draftId} onChange={(e) => setDraftId(e.target.value)} disabled={busy}
        className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        <option value="">Any revision</option>
        {draftId && !drafts.some((d) => d.id === draftId) && <option value={draftId}>Missing revision</option>}
        {drafts.map((d) => <option key={d.id} value={d.id}>{d.label || d.id}</option>)}
      </select>
      <p className="text-xs text-port-text-muted">Shots</p>
      {shots.length === 0 && stale.length === 0 && (
        <p className="text-xs text-port-text-muted">Name shots with a note such as <code>[[SHOT door 3s]]</code> to link them.</p>
      )}
      <ul className="max-h-48 overflow-auto space-y-0.5">
        {shots.map((s) => (
          <li key={s.sceneId} className="flex items-center gap-2 text-xs">
            <input id={`${idPrefix}-${s.sceneId}`} type="checkbox" checked={selected.has(s.sceneId)} onChange={() => flip(s.sceneId)} disabled={busy} />
            <label htmlFor={`${idPrefix}-${s.sceneId}`} className="min-h-[44px] pointer-fine:sm:min-h-0 flex items-center min-w-0 truncate">
              {s.sceneId}{s.direction ? ` · ${s.direction}` : ''}
            </label>
          </li>
        ))}
        {stale.map((id) => (
          <li key={id} className="flex items-center gap-2 text-xs text-port-warning">
            <input id={`${idPrefix}-${id}`} type="checkbox" checked onChange={() => flip(id)} disabled={busy} />
            <label htmlFor={`${idPrefix}-${id}`} className="min-h-[44px] pointer-fine:sm:min-h-0 flex items-center">{id} · not in script</label>
          </li>
        ))}
      </ul>
      <button type="button" disabled={busy} onClick={() => onSave({ draftId: draftId || null, shotIds: [...selected] })}
        className="border border-port-border rounded px-2 min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 text-xs">
        Save links
      </button>
    </fieldset>
  );
}

/**
 * The Film workspace's Development panel: the work's working materials
 * (maps, plans, diagrams, references, comparison clips, interactive viewers),
 * filterable to the shot at the playhead, each opening in the shared review
 * drawer. The open file and viewed version live in the URL (`?dev=<id>&v=N`).
 * Nothing here changes the screenplay, takes or playback.
 */
export default function FilmDevelopmentPanel({ workId, title, development, plan, shotId = null, drafts = [], activeDraftId = null, onStudy }) {
  const adapter = useMemo(() => filmDevelopmentAdapter(workId), [workId]);
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState('all');
  const [linkShot, setLinkShot] = useState(true);
  const [linkDraft, setLinkDraft] = useState(false);
  const shots = useMemo(() => linkableShots(plan), [plan]);
  const shotIds = useMemo(() => new Set(shots.map((s) => s.sceneId)), [shots]);
  const currentShot = shotId && shotIds.has(shotId) ? shotId : null;
  const { artifacts, busy } = development;
  const forShot = currentShot ? artifacts.filter((a) => a.links?.shotIds?.includes(currentShot)) : [];
  const shown = scope === 'shot' && currentShot ? forShot : artifacts;

  const openId = params.get('dev');
  const openVersion = Number(params.get('v')) || null;
  const openArtifact = openId ? artifacts.find((a) => a.id === openId) || null : null;
  const setOpen = (id, version = null) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (id) next.set('dev', id); else next.delete('dev');
    if (version) next.set('v', String(version)); else next.delete('v');
    // A comparison belongs to the open file and survives only version switches within it.
    if (!id || id !== prev.get('dev')) next.delete('vs');
    return next;
  }, { replace: true });
  const compareVersion = Number(params.get('vs')) || null;
  const setCompare = (vs, version) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (vs) next.set('vs', String(vs)); else next.delete('vs');
    if (version) next.set('v', String(version));
    return next;
  }, { replace: true });

  if (development.error && !development.library) {
    return <LoadFailedState title="Could not load the Development library" hint={development.error.message} onRetry={development.refetch} />;
  }
  if (!development.library) return <p role="status" className="p-3 text-xs text-port-text-muted">Loading development files…</p>;

  const upload = (file, fields) => development.upload(file, {
    ...fields,
    ...(linkShot && currentShot ? { shotIds: [currentShot] } : {}),
    ...(linkDraft && activeDraftId ? { draftId: activeDraftId } : {}),
  });

  const toolbar = (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      {onStudy && <button type="button" className="port-btn port-btn-tint" onClick={onStudy}>Scene Study</button>}
      <div role="group" aria-label="Show files" className="flex flex-wrap gap-1.5">
        <button type="button" className={toggle} aria-pressed={scope === 'all' || !currentShot} onClick={() => setScope('all')}>All · {artifacts.length}</button>
        <button type="button" className={toggle} aria-pressed={scope === 'shot' && !!currentShot} disabled={!currentShot} onClick={() => setScope('shot')}
          title={currentShot ? undefined : 'Select a named shot to filter its materials'}>
          {currentShot ? `Shot ${currentShot} · ${forShot.length}` : 'This shot'}
        </button>
      </div>
      <span className="text-port-text-muted">On import:</span>
      <label className="flex items-center gap-1 min-h-[44px] pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={linkShot && !!currentShot} disabled={!currentShot} onChange={(e) => setLinkShot(e.target.checked)} />
        {currentShot ? `link to shot ${currentShot}` : 'link to shot'}
      </label>
      <label className="flex items-center gap-1 min-h-[44px] pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={linkDraft && !!activeDraftId} disabled={!activeDraftId} onChange={(e) => setLinkDraft(e.target.checked)} />
        link to this revision
      </label>
    </div>
  );

  return (
    <div className="h-full overflow-y-auto p-2 min-w-0">
      <DevArtifactsPanel
        project={{ id: workId, devArtifacts: artifacts }}
        adapter={adapter}
        artifacts={shown}
        busy={busy}
        onOpen={(id) => setOpen(id)}
        onUpload={upload}
        title="Development"
        emptyText={scope === 'shot' && currentShot ? `No files linked to shot ${currentShot}` : 'Maps, plans, references, comparisons and viewers'}
        toolbar={toolbar}
        renderCardExtra={(artifact) => <FilmDevelopmentLinks artifact={artifact} drafts={drafts} shotIds={shotIds} />}
        gridClassName="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2"
      />
      <DevArtifactDrawer
        open={!!openId}
        onClose={() => setOpen(null)}
        project={{ id: workId, name: title }}
        artifact={openArtifact}
        version={openVersion}
        onVersionChange={(v) => setOpen(openId, v)}
        compareVersion={compareVersion}
        onCompareChange={setCompare}
        ops={{
          ...development,
          // The restored copy becomes the current version: show it, not the old one.
          restore: (id, version) => development.restore(id, version).then((res) => { if (res) setOpen(id); return res; }),
        }}
        busy={busy}
        adapter={adapter}
      >
        {openArtifact && (
          <LinksEditor key={`${openArtifact.id}:${openArtifact.updatedAt}`} artifact={openArtifact} drafts={drafts} shots={shots} busy={busy}
            onSave={(links) => development.update(openArtifact.id, links)} />
        )}
      </DevArtifactDrawer>
    </div>
  );
}
