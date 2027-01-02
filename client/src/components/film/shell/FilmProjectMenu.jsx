// The Film header's Project popover: rename, status, release link, Mood Board and universe links, then the Version
// (switcher, New version, Chapters), Share (review, exports) and Open actions, and deleting an archived film.
import { useRef, useState } from 'react';
import { X } from '../../icons';
import useClickOutside from '../../../hooks/useClickOutside.js';
import BundleLocationChoice, { bundleDownloadHref } from '../../media/BundleLocationChoice.jsx';
import RecordThreadsStrip from '../../threads/RecordThreadsStrip.jsx';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import toast from '../../ui/Toast';
import FilmReleaseLink from '../FilmReleaseLink.jsx';
import FilmLinks from '../links/FilmLinks.jsx';
import FilmSpend from '../spend/FilmSpend.jsx';
import FilmVersionList from '../versions/FilmVersionList.jsx';
import useMounted from '../../../hooks/useMounted';
import { Link, useNavigate } from '../../../lib/router/index.js';
import { downloadBlob } from '../../../lib/downloadBlob.js';
import { unusedMediaPath } from '../../../lib/unusedMediaPath.js';
import ProjectReviewButton from '../../projectReview/ProjectReviewButton.jsx';
import { STATUS_LABELS } from '../../writers-room/labels.js';
import { deleteWritersRoomWork } from '../../../services/apiWritersRoom';
import { plural } from '../../../lib/formatters';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

// Its children stay mounted while the popover is closed, so an open drawer or a running cut or export survives.
function MenuSection({ title, children }) {
  return (
    <section aria-label={title} className="flex min-w-0 max-w-full flex-col items-start gap-1.5 border-t border-port-border/60 pt-2">
      <h2 className="text-[10px] font-semibold uppercase tracking-wider text-port-text-muted">{title}</h2>
      {children}
    </section>
  );
}

// Escape closes the popover and returns to its button. Drawers opened from inside are portaled and bubble here
// through React, so only keys from within the popover's own DOM count.
function closeOnEscape(event) {
  const menu = event.currentTarget;
  if (event.key !== 'Escape' || event.defaultPrevented || !menu.open || !menu.contains(event.target)) return;
  event.preventDefault();
  menu.open = false;
  menu.querySelector('summary').focus();
}

export default function FilmProjectMenu({ work, draft, renaming, setRenaming, busy, slotsBusy, revision, stillJobs, clipJobs, developmentCount, frameControls, changes, chapters, summaryRef, onSwitchVersion }) {
  const navigate = useNavigate();
  const mounted = useMounted();
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const renameRef = useSwapFocus(renaming);
  const [omitLocations, setOmitLocations] = useState(false);
  const deleteFilm = async () => {
    const result = await deleteWritersRoomWork(work.id, { silent: true }).catch((err) => {
      toast.error(`Delete failed: ${err.message}`);
      return null;
    });
    if (result && mounted.current) navigate('/film');
  };
  const menuRef = useRef(null);
  const close = () => { menuRef.current.open = false; };
  // The header opens the <details> itself, so this listens always and closing a closed menu does nothing. A dialog
  // opened from here is portaled outside, and closing under a half-typed name would hide it without a word.
  useClickOutside(menuRef, true, () => {
    if (document.querySelector('[aria-modal="true"]') || (renaming && draft.title !== work.title)) return;
    close();
  }, { event: 'pointerdown' });
  const switchVersion = (id) => {
    close();
    summaryRef.current.focus();
    onSwitchVersion(id);
  };
  return (
    <details ref={menuRef} className="relative" onKeyDown={closeOnEscape}>
      <summary ref={summaryRef} className="port-studio-btn cursor-pointer">Project</summary>
      <div className="absolute right-0 z-30 mt-1 max-h-[calc(100dvh-7rem)] w-80 max-w-[calc(100vw-1rem)] space-y-2 overflow-y-auto overflow-x-hidden rounded border border-port-border bg-port-card p-3 shadow-lg max-sm:fixed max-sm:inset-x-2 max-sm:top-28 max-sm:max-h-[calc(100dvh-8rem)] max-sm:w-auto">
        {/* On a phone the panel covers its own button. */}
        <div className="sticky -top-3 z-10 -mx-3 -mt-3 flex justify-end bg-port-card p-1 sm:hidden">
          <button type="button" className="port-studio-btn min-h-11 min-w-11 justify-center" aria-label="Close Project menu" title="Close"
            onClick={() => { close(); summaryRef.current.focus(); }}><X size={16} aria-hidden="true" /></button>
        </div>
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
        {frameControls}
        <FilmReleaseLink key={work.id} work={work} busy={busy} draft={draft} />
        <FilmLinks work={work} busy={busy} draft={draft} />
        <FilmSpend workId={work.id} />
        <MenuSection title="Version">
          {revision && <FilmVersionList workId={work.id} drafts={work.drafts} activeId={revision.id} disabled={slotsBusy} onPick={(target) => {
            const stranded = stillJobs.strandedBy(target) + clipJobs.strandedBy(target);
            if (stranded) setPendingSwitch({ id: target, stranded });
            else switchVersion(target);
          }} />}
          {changes}
          {pendingSwitch && (
            <div role="alertdialog" aria-label="Switch version with renders in flight" className="space-y-1 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-xs">
              <p>{plural(pendingSwitch.stranded, 'render')} in flight {pendingSwitch.stranded === 1 ? 'was' : 'were'} started for a version this one is not made from, so {pendingSwitch.stranded === 1 ? 'it' : 'they'} will stay in Media History instead of joining the film.</p>
              <div className="flex gap-1">
                <button type="button" className="port-studio-btn" onClick={() => { const { id } = pendingSwitch; setPendingSwitch(null); switchVersion(id); }}>Switch anyway</button>
                <button type="button" className="port-studio-btn" onClick={() => setPendingSwitch(null)}>Cancel</button>
              </div>
            </div>
          )}
          <button type="button" className="port-studio-btn" disabled={slotsBusy} onClick={() => draft.handleSnapshot()}>New version</button>
          <div className="w-full">{chapters}</div>
        </MenuSection>
        <MenuSection title="Share">
          <ProjectReviewButton kind="film" targetId={work.id} title={work.title} />
          <button type="button" className="port-studio-btn" onClick={() => downloadBlob(draft.body, `${work.title}.fountain`, 'text/plain')}>Export .fountain</button>
          <details className="w-full">
            <summary className="port-studio-btn cursor-pointer">Export bundle</summary>
            <p className="my-2 text-xs text-port-text-muted">Preview, not a full backup. Voice assets are not included; verify bindings after import. External links and pending requests are kept as inactive references.</p>
            {developmentCount > 0 && (
              <p role="status" className="mb-2 text-xs text-port-warning">
                {plural(developmentCount, 'Development file')} {developmentCount === 1 ? 'stays' : 'stay'} on this machine and {developmentCount === 1 ? 'is' : 'are'} not included. Download the originals you need from the Development panel.
              </p>
            )}
            <BundleLocationChoice checked={omitLocations} onChange={setOmitLocations} />
            <a className="port-studio-btn aria-disabled:opacity-50" aria-disabled={slotsBusy}
              href={slotsBusy ? undefined : bundleDownloadHref(`/api/writers-room/works/${encodeURIComponent(work.id)}/film-bundle-stream`, omitLocations)}
              download="portos-film.zip">Download bundle (preview)</a>
          </details>
        </MenuSection>
        <MenuSection title="Open">
          <Link to={`/writers-room/works/${encodeURIComponent(work.id)}`} className="port-studio-btn" title="Edit in Writers Room">Open in Writers Room</Link>
          <Link to={unusedMediaPath('film', work.id)} className="port-studio-btn" title="Takes and files this film does not use, to look through and delete">Unused takes</Link>
        </MenuSection>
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
