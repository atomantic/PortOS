import { useState, useEffect } from 'react';
import { FileText, Pencil, Save, X } from '../icons';
import toast from '../ui/Toast';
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

export default function GsdDocumentsPanel({ appId, selectedDoc, onSelectDoc }) {
  const [content, setContent] = useState(null);
  // A failed read (not a 404) is kept apart from "not found" so it can never offer Create over a real file.
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;

    setEditing(false);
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
  }, [appId, selectedDoc, attempt]);

  const enterEditMode = () => {
    setEditContent(content || '');
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setEditContent('');
  };

  const handleSave = async () => {
    setSaving(true);
    const result = await saveGsdDocument(appId, selectedDoc, editContent, undefined, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setSaving(false);

    if (!result) return;

    if (result.noChanges) {
      toast('No changes to commit', { icon: '\u2139\uFE0F' });
      setEditing(false);
      return;
    }

    toast.success(`Committed ${result.created ? 'new' : 'updated'} ${selectedDoc} (${result.hash})`);
    setContent(editContent);
    setEditing(false);
  };

  return (
    <div>
      <h4 className="text-sm font-semibold text-gray-400 uppercase tracking-wider mb-3">Documents</h4>
      <div className="flex flex-col sm:flex-row gap-4">
        {/* Document pills */}
        <div className="flex sm:flex-col gap-1.5 flex-wrap sm:w-36 shrink-0">
          {DOCUMENTS.map(doc => (
            <button
              key={doc.key}
              onClick={() => onSelectDoc(doc.key)}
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
          ) : loading ? (
            <BrailleSpinner text="Loading document" />
          ) : loadError ? (
            <ListLoadError what={selectedDoc} error={loadError} onRetry={() => setAttempt(n => n + 1)} />
          ) : editing ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm text-gray-400">Editing {selectedDoc}</span>
                <div className="flex gap-2">
                  <button
                    onClick={cancelEdit}
                    disabled={saving}
                    className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
                  >
                    <X size={14} /> Cancel
                  </button>
                  <button
                    onClick={handleSave}
                    disabled={saving}
                    className="px-3 py-1.5 bg-port-success/20 text-port-success hover:bg-port-success/30 rounded-lg text-xs flex items-center gap-1"
                  >
                    {saving ? <BrailleSpinner size="sm" /> : <Save size={14} />}
                    {saving ? 'Saving...' : 'Save & Commit'}
                  </button>
                </div>
              </div>
              <textarea
                aria-label="Document content"
                value={editContent}
                onChange={e => setEditContent(e.target.value)}
                className="w-full h-[500px] bg-[var(--port-terminal-bg)] text-[var(--port-terminal-text)] border border-port-border rounded-lg p-3 font-mono text-sm resize-y focus:outline-hidden focus:border-port-accent/50"
                spellCheck={false}
              />
            </div>
          ) : (
            <div>
              <div className="flex justify-end mb-2">
                <button
                  onClick={enterEditMode}
                  className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
                >
                  <Pencil size={14} /> {content === null ? 'Create' : 'Edit'}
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
