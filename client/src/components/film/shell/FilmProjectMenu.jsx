// The Film header's Project popover: rename, status, release link, Mood Board and universe links, the version switcher, and deleting an archived film.
import { useState } from 'react';
import RecordThreadsStrip from '../../threads/RecordThreadsStrip.jsx';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import toast from '../../ui/Toast';
import FilmReleaseLink from '../FilmReleaseLink.jsx';
import FilmLinks from '../links/FilmLinks.jsx';
import FilmSpend from '../spend/FilmSpend.jsx';
import useMounted from '../../../hooks/useMounted';
import { useNavigate } from '../../../lib/router/index.js';
import { STATUS_LABELS } from '../../writers-room/labels.js';
import { deleteWritersRoomWork } from '../../../services/apiWritersRoom';
import { plural } from '../../../lib/formatters';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

export default function FilmProjectMenu({ work, draft, renaming, setRenaming, busy, slotsBusy, revision, stillJobs, clipJobs, onSwitchVersion }) {
  const navigate = useNavigate();
  const mounted = useMounted();
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const renameRef = useSwapFocus(renaming);
  const deleteFilm = async () => {
    const result = await deleteWritersRoomWork(work.id, { silent: true }).catch((err) => {
      toast.error(`Delete failed: ${err.message}`);
      return null;
    });
    if (result && mounted.current) navigate('/film');
  };
  return (
    <details className="relative">
      <summary className="port-studio-btn cursor-pointer">Project</summary>
      <div className="absolute right-0 z-30 mt-1 w-64 max-w-[calc(100vw-1rem)] space-y-2 rounded border border-port-border bg-port-card p-3 shadow-lg">
        {/* A screenplay is a Writers Room work, so this is the same thread the Writers Room shows. */}
        <RecordThreadsStrip kind="work" id={work.id} label={work.title} className="flex-col items-start" developedFrom />
        {renaming ? <form className="flex flex-wrap items-center gap-1" onSubmit={async event => {
          event.preventDefault();
          if (!draft.title.trim()) return;
          await draft.commitTitle();
          setRenaming(false);
        }}>
          <input ref={renameRef} aria-label="Film title" className="w-full rounded border border-port-border bg-port-bg px-2 text-xs" maxLength={300} value={draft.title} onChange={event => draft.setTitle(event.target.value)} />
          <button type="submit" className="port-studio-btn" disabled={!draft.title.trim()}>Rename</button>
          <button type="button" className="port-studio-btn" onClick={() => { draft.setTitle(work.title); setRenaming(false); }}>Cancel</button>
        </form> : <button ref={renameRef} type="button" aria-label={`Rename ${work.title}`} className="port-studio-btn" disabled={busy} onClick={() => setRenaming(true)}>Rename film</button>}
        <label className="flex flex-col gap-1 text-xs">Project status
          <select className="min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" disabled={busy} value={draft.status || 'drafting'} onChange={event => draft.commitStatus(event.target.value)}>
            {Object.entries(STATUS_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <FilmReleaseLink key={work.id} work={work} busy={busy} draft={draft} />
        <FilmLinks work={work} busy={busy} draft={draft} />
        <FilmSpend workId={work.id} />
        {revision && <label className="flex flex-col gap-1 text-xs">Active version
          <select className="min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11" value={revision.id} disabled={slotsBusy} onChange={event => {
            const target = event.target.value;
            const stranded = stillJobs.strandedBy(target) + clipJobs.strandedBy(target);
            if (stranded) setPendingSwitch({ id: target, stranded });
            else onSwitchVersion(target);
          }}>
            {work.drafts.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>}
        {pendingSwitch && (
          <div role="alertdialog" aria-label="Switch version with renders in flight" className="space-y-1 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs">
            <p>{plural(pendingSwitch.stranded, 'render')} in flight {pendingSwitch.stranded === 1 ? 'was' : 'were'} started for a version this one is not made from, so {pendingSwitch.stranded === 1 ? 'it' : 'they'} will stay in Media History instead of joining the film.</p>
            <div className="flex gap-1">
              <button type="button" className="port-studio-btn" onClick={() => { const { id } = pendingSwitch; setPendingSwitch(null); onSwitchVersion(id); }}>Switch anyway</button>
              <button type="button" className="port-studio-btn" onClick={() => setPendingSwitch(null)}>Cancel</button>
            </div>
          </div>
        )}
        {draft.status === 'archived' && (confirmingDelete ? (
          <ConfirmButtonPair
            prompt="Delete this film?"
            confirmText="Delete"
            ariaLabel={`Confirm delete film ${work.title}`}
            confirmAriaLabel={`Confirm delete film ${work.title}`}
            onConfirm={deleteFilm}
            onCancel={() => setConfirmingDelete(false)}
          />
        ) : (
          <button type="button" className="port-studio-btn text-port-error" disabled={busy} onClick={() => setConfirmingDelete(true)}>Delete film</button>
        ))}
      </div>
    </details>
  );
}
