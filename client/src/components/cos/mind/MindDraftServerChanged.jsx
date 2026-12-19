// Shown by a Persistent Mind config editor when the saved value changed elsewhere while the user's draft is dirty.
export default function MindDraftServerChanged({ draft }) {
  if (!draft.serverChanged) return null;
  return (
    <p role="status" className="flex flex-wrap items-center gap-2 rounded border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-xs text-port-warning">
      These settings changed elsewhere. Your unsaved edits are kept.
      <button type="button" onClick={draft.discard} className="min-h-9 rounded border border-port-warning/40 px-2 text-xs hover:bg-port-warning/10">Discard my edits and use the latest</button>
    </p>
  );
}
