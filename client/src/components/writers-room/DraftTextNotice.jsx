/**
 * The notice above a draft editor whose saved text is not the one it shows: the latest text has not reached this
 * machine yet, or the saved text changed while the editor holds unsaved text. Shared by Writers Room and Film.
 * What the writer typed stays in the editor until they choose.
 */

import { useState } from 'react';
import { getWritersRoomWork } from '../../services/apiWritersRoom';
import { copyToClipboard } from '../../lib/clipboard.js';
import Drawer from '../Drawer';
import HunkDiff from '../ui/HunkDiff';
import toast from '../ui/Toast';

export default function DraftTextNotice(props) {
  return props.sync.elsewhere || props.work.activeDraftTextPending ? <Notice {...props} /> : null;
}

function Notice({ work, draft, sync, busy }) {
  const [saved, setSaved] = useState(null); // the saved work under comparison

  const compare = async () => {
    const fresh = await getWritersRoomWork(work.id, { silent: true }).catch((err) => {
      toast.error(`Could not load the saved text: ${err.message}`);
      return null;
    });
    if (fresh && draft.mountedRef.current) setSaved(fresh);
  };
  const discardMine = async () => {
    await sync.reload();
    setSaved(null);
  };
  const keepMine = async () => {
    if (await draft.keepMine(saved)) sync.keepEditing();
    setSaved(null);
  };

  return (
    <div role="alert" className="mx-3 my-2 shrink-0 space-y-2 rounded border border-port-warning/40 bg-port-warning/10 px-3 py-2 text-sm text-port-text">
      {sync.elsewhere ? (
        <>
          <p>The saved text changed elsewhere. Your unsaved text is still in the editor.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={compare}>Compare</button>
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={sync.reload}>Reload (discard mine)</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={sync.keepEditing}>Keep editing</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(draft.bodyRef.current, 'Copied your text')}>Copy my text</button>
          </div>
        </>
      ) : (
        <>
          <p>
            The latest text of this draft is not on this machine yet. It comes when your other machine is on.
            {' '}{draft.savedBody ? 'Until then you see the older text.' : 'There is no text of it here.'} What you type stays in the editor.
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <button type="button" className="port-btn port-btn-secondary" disabled={busy || !draft.body} onClick={draft.saveOverPendingText}>Save my text anyway</button>
            <p className="min-w-0 flex-1 basis-64 text-xs text-port-text-muted">
              Your text becomes the current one on every machine. The other machine keeps its text in Sharing → Conflicts.
              Use this too if you edited the draft’s .md file by hand.
            </p>
          </div>
        </>
      )}
      <Drawer
        open={!!saved}
        onClose={() => setSaved(null)}
        closeLabel="Close comparison"
        size="xl"
        title="Compare the two texts"
        bodyClassName="!p-0"
        footer={saved && (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={discardMine}>Use the saved text</button>
            <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={keepMine}>
              {saved.activeDraftTextPending ? 'Save my text anyway' : 'Keep both: save mine as a new version'}
            </button>
          </div>
        )}
      >
        {saved && <HunkDiff oldText={saved.activeDraftBody} newText={draft.body} oldLabel="Saved text" newLabel="Your text" emptyLabel="Both texts are the same." />}
      </Drawer>
    </div>
  );
}
