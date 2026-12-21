import { useCallback } from 'react';
import { Link } from '../../../lib/router/index.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import { listMoodBoardNames } from '../../../services/apiMoodBoard.js';
import { listUniverseNames } from '../../../services/apiNavNames.js';
import { updateWritersRoomWork } from '../../../services/apiWritersRoom';

const selectClass = 'min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11';
const readBoards = () => listMoodBoardNames({ silent: true });
const readUniverses = () => listUniverseNames({ silent: true });

// One linked-record select. A stored id the list lacks stays selectable as "Missing" (or "Linked" while the list is not ready), so
// opening the popover never silently drops a link that a peer or an import carried in.
function LinkSelect({ id, label, none, noun, field, resource, value, busy, openPath, onChange }) {
  const listed = resource.items.some((item) => item.id === value);
  const ready = resource.state === 'ready';
  return (
    <div className="flex flex-col gap-1 text-xs">
      <label htmlFor={id}>{label}</label>
      <div className="flex items-center gap-1">
        <select id={id} className={selectClass} disabled={busy} value={value || ''} onChange={(event) => onChange(field, event.target.value || null)}>
          <option value="">{none}</option>
          {value && !listed && <option value={value}>{ready ? `Missing ${noun}` : `Linked ${noun}`}</option>}
          {resource.items.map((item) => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
        </select>
        {value && listed && <Link to={openPath(value)} className="shrink-0 text-port-accent hover:underline">Open</Link>}
      </div>
      {resource.state === 'error' && <ListLoadError what={`${noun}s`} error={resource.error} onRetry={resource.retry} />}
    </div>
  );
}

/** Mood Board and universe links of a film (#25023), saved through the work update; `draft.publishMetadata` applies the response. */
export default function FilmLinks({ work, busy, draft }) {
  const boards = useListResource(readBoards);
  const universes = useListResource(readUniverses);
  const save = useCallback(async (field, next) => {
    const startOwner = draft.ownerKeyRef.current;
    const updated = await updateWritersRoomWork(work.id, { [field]: next }, { silent: true }).catch((err) => {
      toast.error(`Link save failed: ${err.message}`);
      return null;
    });
    if (updated) draft.publishMetadata(updated, [field], startOwner);
  }, [work.id, draft]);
  return (
    <>
      <LinkSelect id="film-mood-board" label="Mood Board" none="No mood board" noun="mood board" field="moodBoardId" resource={boards}
        value={work.moodBoardId} busy={busy} openPath={(id) => `/mood-boards/${encodeURIComponent(id)}`} onChange={save} />
      <LinkSelect id="film-universe" label="Universe" none="No universe" noun="universe" field="universeId" resource={universes}
        value={work.universeId} busy={busy} openPath={(id) => `/universes/${encodeURIComponent(id)}`} onChange={save} />
    </>
  );
}
