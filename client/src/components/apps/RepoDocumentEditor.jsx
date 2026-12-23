import { useEffect, useRef } from 'react';
import { Loader2, Save, X } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';

/** The open draft of a `useRepoDocumentEditor`: the text, Save & Commit, and the questions a save or an exit can raise. */
export default function RepoDocumentEditor({ editor }) {
  const { filename, text } = editor.draft;
  const textareaRef = useRef(null);
  useEffect(() => { textareaRef.current?.focus(); }, []);

  return (
    <div className="space-y-3">
      {editor.discardAsked && (
        <InlineConfirmRow
          autoFocus
          aria-label={`Confirm discarding unsaved changes to ${filename}`}
          question={`Discard your unsaved changes to ${filename}?`}
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={editor.confirmDiscard}
          onCancel={editor.keepEditing}
          dismissOnEscape
        />
      )}
      {editor.conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 px-3 py-2 text-sm text-port-warning">
          <span className="min-w-0 flex-1 basis-56">
            {filename} changed after you opened it, so nothing was saved. Your text is still here.
          </span>
          <button type="button" onClick={editor.loadNewer} disabled={editor.saving || editor.opening} className="port-btn port-btn-secondary min-h-[40px] pointer-coarse:min-h-11">Load the newer version</button>
          <button type="button" onClick={editor.saveAnyway} disabled={editor.saving || editor.opening} className="port-btn port-btn-tint min-h-[40px] pointer-coarse:min-h-11">Save mine anyway</button>
        </div>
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
