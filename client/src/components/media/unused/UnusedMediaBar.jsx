import { useState } from 'react';
import { Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import JobProgress from '../../ui/JobProgress.jsx';
import { formatBytes, formatCount, plural } from '../../../lib/formatters';
import { useStickyTopOffset } from '../../../hooks/useStickyTopOffset';

const GROUPS = [
  { id: 'unused', label: 'All unused', of: ({ replaced, unlinked }) => ({ count: replaced.count + unlinked.count, bytes: replaced.bytes + unlinked.bytes }) },
  { id: 'replaced', label: 'Other takes', title: 'Takes of a shot, panel or sheet that now uses another one', of: ({ replaced }) => replaced },
  { id: 'unlinked', label: 'Never placed', title: 'Files that no shot, panel, sheet or collection of yours holds. Each card names the project the file was made for', of: ({ unlinked }) => unlinked },
];

/** Media History's cleanup bar: which unused files to list, for which project, and deleting the picked ones. `cleanup` is `useUnusedMedia()`. */
export default function UnusedMediaBar({ use, project, onChange, cleanup }) {
  const { summary, error, selected, selecting, progress } = cleanup;
  // The confirm belongs to one selection: picking another file asks again.
  const [confirmingFor, setConfirmingFor] = useState(null);
  const stickyBarRef = useStickyTopOffset();
  const bytes = [...selected.values()].reduce((sum, size) => sum + size, 0);
  const projects = summary?.projects ?? [];
  const unread = summary?.unread?.[0];
  const unreadable = summary?.unreadable?.[0];
  const button = 'min-h-[44px] gap-1 whitespace-nowrap px-3 text-xs pointer-fine:sm:min-h-0';
  return <>
    <section aria-label="Unused media" className="flex flex-col gap-2 text-xs sm:flex-row sm:flex-wrap sm:items-center">
      <div role="group" aria-label="Which unused files" className="grid grid-cols-3 gap-1 sm:flex">
        {GROUPS.map((group) => {
          const size = summary && group.of(summary);
          return (
            <button key={group.id} type="button" title={group.title} aria-pressed={use === group.id} disabled={Boolean(progress)}
              onClick={() => onChange({ use: group.id })}
              className={`min-h-[44px] rounded-lg border px-1 py-1 pointer-fine:sm:min-h-0 sm:px-2.5 ${use === group.id
                ? 'border-port-accent bg-port-accent/20 text-port-accent' : 'border-port-border text-port-text-muted hover:text-port-text'}`}>
              <span className="block sm:inline">{group.label}</span>{' '}
              {size && <span className="block text-[10px] tabular-nums sm:inline sm:text-xs">{formatCount(size.count)}{size.bytes > 0 && ` · ${formatBytes(size.bytes)}`}</span>}
            </button>
          );
        })}
      </div>
      <select aria-label="Project" value={project} disabled={Boolean(progress)} onChange={(event) => onChange({ project: event.target.value })}
        className="min-h-[44px] w-full min-w-0 truncate rounded-lg border border-port-border bg-port-bg px-2 py-1 text-port-text pointer-fine:sm:min-h-0 sm:w-auto sm:max-w-[280px]">
        <option value="">Every project</option>
        {project && !projects.some((row) => row.id === project) && <option value={project}>This project</option>}
        {projects.map((row) => <option key={row.id} value={row.id}>{`${row.label}: ${row.title || 'Untitled'} (${formatCount(row.count)})`}</option>)}
      </select>
    </section>
    <div ref={stickyBarRef} role="group" aria-label="Delete unused media" className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-port-border bg-port-card p-2 text-xs">
      {progress ? (
        <JobProgress label="Deleting…" percent={(progress.done / progress.total) * 100} detail={`${formatCount(progress.done)} of ${formatCount(progress.total)}`}
          barLabel="Delete progress" onCancel={cleanup.stopDeleting} cancelLabel="Stop" />
      ) : confirmingFor === selected && selected.size > 0 ? (
        <ConfirmButtonPair prompt={`Move ${plural(selected.size, 'file')} to the Trash?`} confirmText="Delete" confirmIcon={Trash2} responsiveTouchTargets
          onConfirm={() => { setConfirmingFor(null); cleanup.deleteSelected(); }} onCancel={() => setConfirmingFor(null)} />
      ) : <>
        <button type="button" className={`port-btn port-btn-secondary ${button}`} disabled={selecting} title="Leaves out favorites and files rated good" onClick={cleanup.selectAll}>
          {selecting ? 'Selecting…' : 'Select all'}
        </button>
        {selected.size > 0 && <>
          <button type="button" className={`port-btn port-btn-secondary ${button}`} disabled={selecting} onClick={cleanup.clear}>Clear</button>
          <button type="button" className={`port-btn port-btn-danger ${button}`} disabled={selecting || Boolean(unread || unreadable)} onClick={() => setConfirmingFor(selected)}>
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />Delete {formatCount(selected.size)}{bytes > 0 && ` · ${formatBytes(bytes)}`}
          </button>
        </>}
      </>}
      {unread && <p role="status" className="basis-full text-port-warning">A saved version of “{unread}” is still syncing, so nothing can be deleted yet.</p>}
      {unreadable && <p role="status" className="basis-full text-port-warning">A saved file of “{unreadable}” cannot be read, so nothing can be deleted yet.</p>}
      {error && <p role="alert" className="basis-full text-port-error">{error}</p>}
    </div>
  </>;
}
