import { useState, useEffect, useRef } from 'react';
import { FileText, Loader2, Pencil } from '../icons';
import RepoDocumentEditor from '../apps/RepoDocumentEditor';
import useRepoDocumentEditor from '../apps/useRepoDocumentEditor';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import MarkdownOutput from '../cos/MarkdownOutput';
import { getGsdDocument, saveGsdDocument } from '../../services/apiGSD.js';

const DOCUMENTS = [
  { key: 'PROJECT.md', label: 'Project' },
  { key: 'ROADMAP.md', label: 'Roadmap' },
  { key: 'STATE.md', label: 'State' },
  { key: 'CONCERNS.md', label: 'Concerns' },
  { key: 'RETROSPECTIVE.md', label: 'Retrospective' },
  { key: 'MILESTONES.md', label: 'Milestones' },
];

/** `reloadKey` changes when the tab was refreshed, which reads the shown document again. */
export default function GsdDocumentsPanel({ appId, selectedDoc, onSelectDoc, reloadKey }) {
  const [content, setContent] = useState(null);
  // A failed read (not a 404) is kept apart from "not found" so it can never offer Create over a real file.
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const editor = useRepoDocumentEditor({
    read: (filename) => getGsdDocument(appId, filename, { silent: true }),
    save: (filename, data) => saveGsdDocument(appId, filename, data, { silent: true }),
    onContent: (_filename, text) => setContent(text),
  });
  const closeEditorRef = useRef(editor.close);
  closeEditorRef.current = editor.close;

  useEffect(() => { closeEditorRef.current(); }, [appId, selectedDoc]);

  useEffect(() => {
    let cancelled = false;

    setContent(null);
    setLoadError(null);

    if (!selectedDoc) {
      setLoading(false);
      return () => { cancelled = true; };
    }

    setLoading(true);
    getGsdDocument(appId, selectedDoc, { silent: true })
      .then(data => {
        if (!cancelled) setContent(data?.content ?? null);
      })
      .catch(err => {
        if (cancelled) return;
        setContent(null);
        if (err?.status !== 404) setLoadError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [appId, selectedDoc, attempt, reloadKey]);

  return (
    <div>
      <h4 className="text-sm font-semibold text-gray-400 uppercase tracking-wider mb-3">Documents</h4>
      <div className="flex flex-col sm:flex-row gap-4">
        {/* Document pills */}
        <div className="flex sm:flex-col gap-1.5 flex-wrap sm:w-36 shrink-0">
          {DOCUMENTS.map(doc => (
            <button
              key={doc.key}
              onClick={() => editor.leave(() => { editor.close(); onSelectDoc(doc.key); })}
              className={`px-3 py-1.5 rounded-lg text-xs text-left transition-colors flex items-center gap-1.5 ${
                selectedDoc === doc.key
                  ? 'bg-port-accent/20 text-port-accent border border-port-accent/30'
                  : 'bg-port-card border border-port-border text-gray-400 hover:text-white hover:bg-port-border/50'
              }`}
            >
              <FileText size={12} />
              {doc.label}
            </button>
          ))}
        </div>

        {/* Content area */}
        <div className="flex-1 bg-port-card border border-port-border rounded-lg p-4 min-h-[250px] overflow-auto">
          {!selectedDoc ? (
            <p className="text-gray-500 text-sm">Select a document to view</p>
          ) : editor.draft ? (
            <RepoDocumentEditor editor={editor} />
          ) : loading ? (
            <BrailleSpinner text="Loading document" />
          ) : loadError ? (
            <ListLoadError what={selectedDoc} error={loadError} onRetry={() => setAttempt(n => n + 1)} />
          ) : (
            <div>
              <div className="flex justify-end mb-2">
                <button
                  ref={editor.editButtonRef}
                  onClick={() => (content === null ? editor.create(selectedDoc) : editor.open(selectedDoc))}
                  aria-busy={editor.opening}
                  className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
                >
                  {editor.opening ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Pencil size={14} aria-hidden="true" />} {content === null ? 'Create' : 'Edit'}
                </button>
              </div>
              {content ? <MarkdownOutput content={content} /> : (
                <p className="text-gray-500 text-sm">{content === null ? 'Document not found' : 'Document is empty'}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
