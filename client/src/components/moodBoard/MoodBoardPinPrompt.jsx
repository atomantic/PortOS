import { useId, useRef, useState } from 'react';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import Modal from '../ui/Modal';

/** Edits a pin's prompt at a readable width. Leaving saves; a failed or over-limit save keeps it open. */
export default function MoodBoardPinPrompt({ prompt, label, limit, onSave, onClose }) {
  const titleId = useId();
  const fieldRef = useRef(null);
  const [draft, setDraft] = useState(prompt);
  const [saving, setSaving] = useState(false);
  const leave = async () => {
    if (saving || isTextOverLimit(draft, limit)) return;
    const next = draft.trim();
    if (next !== prompt) {
      setSaving(true);
      const saved = await onSave(next);
      setSaving(false);
      if (!saved) return;
    }
    onClose();
  };
  return (
    <Modal open size="lg" onClose={leave} ariaLabelledBy={titleId} initialFocusRef={fieldRef} panelClassName="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
      <h2 id={titleId} className="text-sm font-semibold text-port-text">{label}</h2>
      <LimitedTextarea
        autoSize
        ref={fieldRef}
        aria-label={label}
        value={draft}
        limit={limit}
        rows={4}
        onChange={(event) => setDraft(event.target.value)}
        className="block w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm leading-6 text-port-text outline-none focus:border-port-accent"
      />
      <div className="flex justify-end gap-2">
        {draft.trim() !== prompt ? (
          <button type="button" onClick={onClose} disabled={saving} className="port-btn port-btn-secondary min-h-[40px]">Discard changes</button>
        ) : null}
        <button type="button" onClick={leave} disabled={saving} className="port-btn port-btn-primary min-h-[40px]">
          {saving ? 'Saving…' : 'Done'}
        </button>
      </div>
    </Modal>
  );
}
