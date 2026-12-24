import { useState } from 'react';
import { FileText, Save, RefreshCw } from '../icons';
import { saveDigitalTwinImport } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// The documents left after `saved` was written: a second suggestion under the
// same filename now replaces it.
const withoutSaved = (documents, saved) => documents
  .filter((doc) => doc !== saved)
  .map((doc) => (doc.filename === saved.filename ? { ...doc, replaces: true } : doc));

// Keyed by text, not position, so an open preview stays with its document; the
// count tells apart two identical suggestions.
const withKeys = (documents) => {
  const seen = new Map();
  return documents.map((doc) => {
    const text = `${doc.filename}\n${doc.content}`;
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    return { doc, key: `${n}\n${text}` };
  });
};

/** The question before suggested documents are lost. `draft` is the tab's `useDraftExit`, dirty while any is left. */
export function SuggestedDocumentsExit({ draft }) {
  return (
    <UnsavedChangesConfirm
      guard={draft.exit}
      question="Discard the suggested documents that you did not save?"
      cancelText="Keep them"
      label="Discard the suggested documents"
      onDiscard={draft.discard}
    />
  );
}

// `onChange` receives an updater for the parent's document list.
export default function SuggestedDocuments({ source, documents, onChange }) {
  const [saving, setSaving] = useState(false);
  const listRef = useSwapFocus(documents.length);

  const handleSave = async (doc) => {
    setSaving(true);
    const result = await saveDigitalTwinImport(source, doc, { silent: true })
      .catch((e) => ({ error: e.message, code: e.code }));
    if (result.code === 'CONFLICT') {
      // The document appeared after the analysis: ask with "Replace".
      toast.warning(`${doc.filename} already exists. Press Replace to overwrite it.`);
      onChange((current) => current.map((d) => (d === doc ? { ...d, replaces: true } : d)));
    } else if (result.error) {
      toast.error(result.error);
    } else {
      toast.success(`Document "${doc.title || doc.filename}" ${doc.replaces ? 'replaced' : 'saved'}`);
      onChange((current) => withoutSaved(current, doc));
    }
    setSaving(false);
  };

  return (
    <div ref={listRef} role="group" aria-label="Suggested documents" className="space-y-3">
      {withKeys(documents).map(({ doc, key }) => {
        const Icon = doc.replaces ? RefreshCw : Save;
        return (
          <div key={key} className="p-4 bg-port-bg rounded-lg border border-port-border">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <FileText className="w-4 h-4 shrink-0 text-port-text-muted" />
                <span className="font-medium text-port-text break-words">{doc.title}</span>
                <span className="text-xs text-port-text-muted bg-port-card px-2 py-0.5 rounded">
                  {doc.category}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleSave(doc)}
                disabled={saving}
                aria-label={`${doc.replaces ? 'Replace' : 'Save'} ${doc.title || doc.filename}`}
                className="port-btn port-btn-tint flex gap-1"
              >
                <Icon className="w-4 h-4" />
                {doc.replaces ? 'Replace' : 'Save'}
              </button>
            </div>
            <p className="text-xs text-port-text-muted break-words">
              {doc.filename}{doc.replaces && ' already exists. Replace overwrites its whole text.'}
            </p>
            <details className="mt-2">
              <summary className="text-sm text-port-accent cursor-pointer">Preview content</summary>
              <pre className="mt-2 p-3 bg-port-card rounded text-xs text-port-text overflow-x-auto whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                {doc.content}
              </pre>
            </details>
          </div>
        );
      })}
    </div>
  );
}
