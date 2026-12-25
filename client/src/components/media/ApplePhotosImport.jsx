import { useId, useState } from 'react';
import { Images, X } from '../icons';
import { Link } from '../../lib/router/index.js';
import Modal from '../ui/Modal';
import InlineStatus from '../ui/InlineStatus';
import JobProgress from '../ui/JobProgress';
import ListLoadError from '../ui/ListLoadError';
import SearchField from '../ui/SearchField';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import useListResource from '../../hooks/useListResource';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount } from '../../lib/formatters';
import {
  cancelApplePhotosImport, getApplePhotosStatus, importApplePhotosAlbum, listApplePhotosAlbums,
} from '../../services/apiApplePhotos.js';

const PHOTOS_EVENTS = ['media:apple-photos:changed'];
const SEARCH_THRESHOLD = 8;

const readStatus = ({ signal }) => getApplePhotosStatus({ signal, silent: true });
const readAlbums = () => listApplePhotosAlbums({ silent: true }).then(({ albums }) => albums);

function AlbumPicker({ onPick, picking, onClose }) {
  const titleId = useId();
  const { items: albums, state, error, retry } = useListResource(readAlbums);
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = needle ? albums.filter((a) => `${a.folder} ${a.name}`.toLowerCase().includes(needle)) : albums;

  return (
    <Modal open onClose={onClose} ariaLabelledBy={titleId} panelClassName="flex flex-col gap-3 overflow-hidden rounded-xl border border-port-border bg-port-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 id={titleId} className="text-base font-semibold text-port-text">Import a Photos album</h2>
        <button type="button" onClick={onClose} aria-label="Close" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-port-text-muted hover:text-port-text">
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      {state === 'loading' && (
        <div className="space-y-1 text-sm text-port-text-muted">
          <InlineStatus>Reading albums from Photos…</InlineStatus>
          <p>The first time, the Mac asks whether PortOS may control Photos. Allow it there.</p>
        </div>
      )}
      {state === 'error' && <ListLoadError what="your albums" error={error} onRetry={retry} />}
      {state === 'ready' && albums.length === 0 && (
        <p className="text-sm text-port-text-muted">Photos has no albums. Shared and smart albums can’t be imported: copy their photos into a regular album first.</p>
      )}
      {albums.length >= SEARCH_THRESHOLD && (
        <SearchField label="Search albums" value={query} onChange={setQuery} placeholder="Search albums…" results={shown.length} />
      )}
      {albums.length > 0 && (
        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {shown.map((album) => (
            <li key={album.id}>
              <button
                type="button"
                disabled={picking || album.count === 0}
                onClick={() => onPick(album.id)}
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-port-border disabled:opacity-40"
              >
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm text-port-text">{album.name}</span>
                  {album.folder && <span className="block break-words text-xs text-port-text-muted">{album.folder}</span>}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-port-text-muted">{formatCount(album.count)}</span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-3 py-2 text-sm text-port-text-muted">No albums match that search.</li>}
        </ul>
      )}
    </Modal>
  );
}

function resultText({ albumName, imported, existing, failed, canceled, error }) {
  const counts = [
    `${formatCount(imported)} imported`,
    existing > 0 && `${formatCount(existing)} already here`,
    failed > 0 && `${formatCount(failed)} could not be imported`,
  ].filter(Boolean).join(', ');
  if (!albumName) return error || 'Import canceled.';
  return `${albumName}: ${counts}${canceled ? ' before it was canceled' : ''}.${error ? ` ${error}` : ''}`;
}

/** The Collections page's "Import from Photos" button with its album picker and, below the toolbar, the import's progress. */
export default function ApplePhotosImport() {
  const { data, updateData } = useSocketResource(readStatus, { events: PHOTOS_EVENTS });
  const [picking, setPicking] = useState(false);
  // The server remembers its last import until a restart. Only one seen running here is reported when it ends.
  const [watchedId, setWatchedId] = useState(null);
  const run = data?.run;
  if (run?.running && run.runId !== watchedId) setWatchedId(run.runId);

  const [start, starting] = useAsyncAction(async (albumId) => {
    const started = await importApplePhotosAlbum(albumId, { silent: true });
    setWatchedId(started.run.runId);
    updateData((prev) => prev && { ...prev, run: started.run }, { reconcilePending: true });
    setPicking(false);
  }, { errorMessage: 'Could not start the import' });
  const [cancel, canceling] = useAsyncAction(
    () => cancelApplePhotosImport(run.runId, { silent: true }),
    { errorMessage: 'Could not cancel the import' },
  );

  if (!data?.supported) return null;
  const done = run ? run.existing + run.imported + run.failed : 0;
  return (
    <>
      <button
        type="button"
        disabled={Boolean(run?.running)}
        onClick={() => setPicking(true)}
        className="pointer-coarse:min-h-11 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-port-border bg-port-card hover:bg-port-border text-sm disabled:opacity-40"
      >
        <Images size={16} aria-hidden="true" /> Import from Photos
      </button>
      {run?.running && (
        <JobProgress
          className="basis-full text-sm text-port-text-muted"
          label={run.albumName ? `Importing ${run.albumName}` : 'Reading the album from Photos'}
          percent={run.total ? (done / run.total) * 100 : null}
          detail={run.total ? `${formatCount(done)} of ${formatCount(run.total)}` : null}
          barLabel="Photos import"
          onCancel={cancel}
          cancelLabel={canceling || run.cancelling ? 'Canceling…' : 'Cancel'}
          cancelAriaLabel="Cancel the Photos import"
          cancelDisabled={canceling || run.cancelling}
        />
      )}
      {run && !run.running && run.runId === watchedId && (
        <p role="status" className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 text-sm text-port-text-muted">
          <span className={`min-w-0 break-words ${run.error || run.failed ? 'text-port-warning' : ''}`}>{resultText(run)}</span>
          {run.collectionId && (
            <Link to={`/media/collections/${encodeURIComponent(run.collectionId)}`} className="text-port-accent hover:underline">Open collection</Link>
          )}
          <button type="button" onClick={() => setWatchedId(null)} className="pointer-coarse:min-h-11 text-port-text-muted hover:text-port-text">Dismiss</button>
        </p>
      )}
      {picking && <AlbumPicker onPick={start} picking={starting} onClose={() => setPicking(false)} />}
    </>
  );
}
