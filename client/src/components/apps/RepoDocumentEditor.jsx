import { useEffect, useRef } from 'react';
import { Loader2, Save, X } from '../icons';
import ChangedSinceOpened from '../ui/ChangedSinceOpened';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';

/** The open draft of a `useRepoDocumentEditor`: the text, Save & Commit, and the questions a save or an exit can raise. */
export default function RepoDocumentEditor({ editor }) {
  const { filename, text } = editor.draft;
  const textareaRef = useRef(null);
  useEffect(() => { textareaRef.current?.focus(); }, []);

  return (
    <div className="space-y-3">
      <UnsavedChangesConfirm
        guard={editor.exit}
        variant="box"
        tone="error"
        className=""
        question={`Discard your unsaved changes to ${filename}?`}
        label={`Confirm discarding unsaved changes to ${filename}`}
        onDiscard={editor.confirmDiscard}
        dismissOnEscape
      />
      {editor.conflict && (
        <ChangedSinceOpened
          name={filename}
          onLoadNewer={editor.loadNewer}
          onSaveMine={editor.saveAnyway}
          disabled={editor.saving || editor.opening}
          className="rounded border px-3"
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 break-words text-sm text-port-text-muted">Editing {filename}</span>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={editor.cancel}
            disabled={editor.saving}
            className="port-btn port-btn-secondary min-h-8 gap-1 text-xs pointer-coarse:min-h-11"
          >
            <X size={14} aria-hidden="true" /> Cancel
          </button>
          <button
            type="button"
            onClick={editor.save}
            disabled={editor.saving || editor.opening}
            className="port-btn port-btn-primary min-h-8 gap-1 text-xs pointer-coarse:min-h-11"
          >
            {editor.saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            {editor.saving ? 'Saving...' : 'Save & Commit'}
          </button>
        </div>
      </div>
      <textarea
        ref={textareaRef}
        aria-label="Document content"
        value={text}
        onChange={(event) => editor.setText(event.target.value)}
        disabled={editor.saving || editor.opening}
        className="w-full h-[500px] bg-[var(--port-terminal-bg)] text-[var(--port-terminal-text)] border border-port-border rounded-lg p-3 font-mono text-sm resize-y focus:outline-hidden focus:border-port-accent/50"
        spellCheck={false}
      />
    </div>
  );
}
