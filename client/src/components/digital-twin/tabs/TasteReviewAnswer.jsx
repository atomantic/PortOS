import { useEffect, useId, useState } from 'react';
import BrailleSpinner from '../../BrailleSpinner';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import TasteContextSources from './TasteContextSources';

// The server's limit (`tasteAnswerInputSchema`).
const ANSWER_LIMIT = 10000;

export default function TasteReviewAnswer({ response: r, onSave, onChanged }) {
  const questionId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  // The editor focuses itself; this returns the keyboard to Edit when it closes.
  const editRef = useSwapFocus(editing);

  const changed = editing && !saving && draft.trim() !== r.answer.trim();
  useEffect(() => {
    if (!changed) return undefined;
    onChanged(r.questionId, true);
    return () => onChanged(r.questionId, false);
  }, [changed, onChanged, r.questionId]);

  const startEditing = () => {
    setDraft(r.answer);
    setError(null);
    setEditing(true);
  };

  const save = async (event) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || saving || isTextOverLimit(text, ANSWER_LIMIT)) return;
    if (text === r.answer) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(r.questionId, text);
      setEditing(false);
    } catch (err) {
      setError(err?.message || 'Failed to save the answer');
    }
    setSaving(false);
  };

  return (
    <div className={`bg-port-card rounded-lg border ${r.isPersonalized ? 'border-port-accent-2/30' : 'border-port-border'} p-4`}>
      <div className="flex items-start gap-2 mb-2">
        {r.isPersonalized ? (
          <span className="text-xs px-2 py-0.5 bg-port-accent-2/20 text-port-accent-2 rounded">personalized</span>
        ) : r.isFollowUp ? (
          <span className="text-xs px-2 py-0.5 bg-port-accent/20 text-port-accent rounded">follow-up</span>
        ) : null}
        <p id={questionId} className="text-sm text-port-text-muted">{r.questionText}</p>
      </div>
      {editing ? (
        <form onSubmit={save}>
          <LimitedTextarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-labelledby={questionId}
            limit={ANSWER_LIMIT}
            rows={4}
            readOnly={saving}
            autoFocus
            className="w-full bg-port-bg border border-port-border rounded-lg p-3 text-port-text"
          />
          {error && <p role="alert" className="mt-1 text-sm text-port-error">{error}</p>}
          <div className="mt-2 flex gap-2">
            <button type="submit" disabled={saving || !draft.trim() || isTextOverLimit(draft.trim(), ANSWER_LIMIT)} className="port-btn port-btn-primary min-h-11">
              {saving ? <BrailleSpinner /> : null}
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={saving} className="port-btn port-btn-secondary min-h-11">
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-port-text whitespace-pre-wrap">{r.answer}</p>
          <button
            ref={editRef}
            type="button"
            onClick={startEditing}
            aria-describedby={questionId}
            className="port-btn port-btn-secondary mt-2 min-h-11"
          >
            Edit
          </button>
        </>
      )}
      <TasteContextSources sources={r.identityContextUsed} />
    </div>
  );
}
