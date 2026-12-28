import { useId, useRef } from 'react';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import Modal from '../ui/Modal';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import usePinDraft from './usePinDraft';

/** Edits a pin's prompt at a readable width. Leaving saves; a failed, over-limit or refused empty text keeps it open. */
export default function MoodBoardPinPrompt({ prompt, analyzed, leaveGuard, onSave, onDraftChange, onClose }) {
  const titleId = useId();
  const fieldRef = useRef(null);
  const { draft, setDraft, dirty, saving, leave } = usePinDraft({ text: prompt, onSave, onClose, onDraftChange });
  const label = analyzed ? 'Analyzed prompt' : 'Item prompt';
  const limit = analyzed ? 8000 : 16000;
  const emptyAnalysis = analyzed && !draft.trim();
  const refused = isTextOverLimit(draft, limit) || emptyAnalysis;
  const done = () => { if (!refused) leave(); };
  return (
    <Modal open size="lg" onClose={done} ariaLabelledBy={titleId} initialFocusRef={fieldRef} panelClassName="bg-port-card border border-port-border rounded-xl p-4 space-y-3">
      <h2 id={titleId} className="text-sm font-semibold text-port-text">{label}</h2>
      <LimitedTextarea
        autoSize
        ref={fieldRef}
        aria-label={label}
        value={draft}
        limit={limit}
        rows={4}
        readOnly={saving}
        onChange={(event) => setDraft(event.target.value)}
        className="block w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm leading-6 text-port-text outline-hidden focus:border-port-accent"
      />
      {emptyAnalysis ? <p role="status" className="text-xs text-port-text-muted">This prompt cannot be empty. To delete it, use “Prompt from media” in the pin’s menu.</p> : null}
      {/* The page's own question sits behind this dialog. */}
      {leaveGuard.blocked && !saving ? (
        <UnsavedChangesConfirm guard={leaveGuard} question="Discard your changes to this prompt?" onDiscard={leaveGuard.proceed} />
      ) : (
        <div className="flex justify-end gap-2">
          {dirty ? (
            <button type="button" onClick={onClose} disabled={saving} className="port-btn port-btn-secondary min-h-[40px]">Discard changes</button>
          ) : null}
          <button type="button" onClick={done} disabled={saving || refused} className="port-btn port-btn-primary min-h-[40px]">
            {saving ? 'Saving…' : 'Done'}
          </button>
        </div>
      )}
    </Modal>
  );
}
