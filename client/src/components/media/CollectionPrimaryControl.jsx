import { useId, useState } from 'react';
import { cancelMediaCollectionPrimary, getMediaCollectionPrimary, setMediaCollectionPrimary } from '../../services/apiImageVideo.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { formatCount } from '../../lib/formatters';

const PRIMARY_EVENTS = ['media:collection-primary:changed'];

// One-time scopes that are not collections (server: services/mediaCollectionPrimary.js).
export const SHARED_MEDIA_ID = 'shared-media';
const ONE_SHOT_COPY = {
  unsorted: {
    name: 'Unsorted',
    label: 'Primary machine',
    description: 'A one-time operation for the Unsorted gallery on this machine, including items outside the current page or filters. Future items are not affected.',
  },
  [SHARED_MEDIA_ID]: {
    name: 'shared media',
    label: 'Host shared media on',
    description: 'A one-time operation for every image and video more than one machine holds, filed or not. Media only one machine holds is not moved, and future items are not affected. Every machine keeps the history and metadata and streams the file from the primary.',
  },
};

// `open` shows the panel; it also shows itself while a consolidation runs or has failed, so the panel stays mounted and tracks the run either way.
export default function CollectionPrimaryControl({ collectionId, oneShot = false, open = true }) {
  const copy = oneShot ? ONE_SHOT_COPY[collectionId] ?? ONE_SHOT_COPY.unsorted : null;
  const id = useId();
  const { data: status, error, refetch: reload } = useSocketResource(
    () => getMediaCollectionPrimary(collectionId, { silent: true }),
    {
      events: PRIMARY_EVENTS, resourceKey: collectionId,
      matchesEvent: event => event?.id === collectionId,
    }
  );
  const [selection, setSelection] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const chosen = selection ?? status?.instanceId ?? '';
  const [save, saving] = useAsyncAction(async () => {
    await setMediaCollectionPrimary(collectionId, chosen, { silent: true });
    setSelection(null);
    setConfirming(false);
    await reload();
  }, { errorMessage: copy ? `Could not consolidate ${copy.name}` : 'Could not set the primary machine' });
  const [cancel, cancelRequested] = useAsyncAction(async () => {
    await cancelMediaCollectionPrimary(collectionId, status?.run?.runId, { silent: true });
  }, { errorMessage: 'Could not cancel consolidation' });
  const busy = saving || status?.run?.running;
  const destination = status?.machines.find((machine) => machine.instanceId === chosen);
  const run = status?.run;
  const shown = open || Boolean(run?.running) || run?.failed > 0;

  return (
    <section hidden={!shown} className="rounded-lg border border-port-border bg-port-card p-3 space-y-2" aria-label="Collection storage">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="text-sm font-medium">{copy?.label ?? 'Primary machine'}</label>
        <select
          id={id}
          value={chosen}
          onChange={(event) => { setSelection(event.target.value); setConfirming(false); }}
          disabled={!status || busy}
          className="min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm"
        >
          <option value="" disabled>{status ? 'Choose a machine' : 'Loading machines…'}</option>
          {chosen && !destination && <option value={chosen} disabled>Assigned machine unavailable</option>}
          {status?.machines.map((machine) => <option key={machine.instanceId} value={machine.instanceId}>{machine.name}</option>)}
        </select>
        <button
          type="button"
          onClick={copy ? () => setConfirming(true) : save}
          disabled={!destination || busy || error}
          className="rounded border border-port-accent/40 px-2.5 py-1.5 text-sm text-port-accent hover:bg-port-accent/20 disabled:opacity-40"
        >
          {busy ? 'Consolidating…' : copy ? `Consolidate ${copy.name}` : chosen && chosen === status?.instanceId ? 'Consolidate again' : 'Set primary and consolidate'}
        </button>
        {status?.run?.running && (
          <button
            type="button"
            onClick={cancel}
            disabled={cancelRequested || status.run.cancelling}
            className="rounded border border-port-border px-2.5 py-1.5 text-sm hover:bg-port-border disabled:opacity-40"
          >
            {cancelRequested || status.run.cancelling ? 'Canceling…' : 'Cancel consolidation'}
          </button>
        )}
      </div>
      <p className="text-xs text-gray-400">
        {copy
          ? copy.description
          : 'Copy any missing collection media to the selected machine, then move matching copies on other hosts to Trash. Collection items stay available from the primary.'}
      </p>
      {copy && confirming && destination && (
        <div className="space-y-2 rounded border border-port-border p-2">
          <p className="text-xs text-gray-300">
            Consolidate {copy.name} on {destination.name}? Missing files will be copied there. Matching copies elsewhere move to Trash only after the file is verified on the selected machine.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || error} onClick={save}
              className="rounded border border-port-accent/40 px-2.5 py-1.5 text-xs text-port-accent hover:bg-port-accent/20 disabled:opacity-40">
              Confirm consolidation
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(false)}
              className="rounded border border-port-border px-2.5 py-1.5 text-xs hover:bg-port-border disabled:opacity-40">
              Cancel
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-port-warning" role="status">
        Could not load primary machine status.{' '}
        <button type="button" className="rounded border border-port-border px-2 py-1 hover:bg-port-border" onClick={() => reload()}>Retry</button>
      </p>}
      {run && <p className="text-xs text-gray-300" role="status">
        {run.running
          ? `Consolidating ${formatCount(run.total)} media ${run.total === 1 ? 'file' : 'files'}…`
          : `${formatCount(run.completed)} of ${formatCount(run.total)} ${run.total === 1 ? 'file' : 'files'} verified on the primary · ${formatCount(run.released)} ${run.released === 1 ? 'copy' : 'copies'} released`}
        {!run.running && run.pending > 0 && ` · ${formatCount(run.pending)} ${run.pending === 1 ? 'release' : 'releases'} queued at finish`}
        {!run.running && run.kept > 0 && ` · ${formatCount(run.kept)} ${run.kept === 1 ? 'copy' : 'copies'} kept`}
        {!run.running && run.failed > 0 && ` · ${formatCount(run.failed)} ${run.failed === 1 ? 'file needs' : 'files need'} attention`}
      </p>}
      {!run?.running && run?.details.length > 0 && (
        <details className="text-xs text-gray-400">
          <summary>Files that need attention</summary>
          <ul className="mt-1 space-y-1 break-words">
            {run.details.map(({ filename, message }) => <li key={`${filename}:${message}`}>{filename} · {message}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}
