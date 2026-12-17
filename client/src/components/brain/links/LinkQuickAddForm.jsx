import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { useRef, useState } from 'react';
import { createBrainLink } from '../../../services/apiBrain.js';
import { ChevronDown, ChevronUp, Send } from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import toast from '../../ui/Toast';
import { normalizeUrl } from './useBrainLinksState';

const NOTE_LIMIT = 2000;

export default function LinkQuickAddForm({ onCreated }) {
  const [inputUrl, setInputUrl] = useState('');
  const [inputTitle, setInputTitle] = useState('');
  const [inputNote, setInputNote] = useState('');
  const [inputTags, setInputTags] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [sending, setSending] = useState(false);
  const inputRef = useRef(null);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!inputUrl.trim() || sending || isTextOverLimit(inputNote, NOTE_LIMIT)) return;

    const url = normalizeUrl(inputUrl);
    if (!url) {
      toast.error('Please enter a valid URL');
      return;
    }

    const payload = { url };
    const title = inputTitle.trim();
    if (title) payload.title = title;
    const note = inputNote.trim();
    if (note) payload.note = note;
    const tags = inputTags.split(',').map((t) => t.trim()).filter(Boolean);
    if (tags.length) payload.tags = tags;

    setSending(true);
    const result = await createBrainLink(payload, { silent: true }).catch((err) => {
      if (err.message?.includes('already exists')) {
        toast.error('This URL is already saved');
      } else {
        toast.error(err.message || 'Failed to save link');
      }
      return null;
    });
    setSending(false);

    if (result) {
      toast.success(result.isRepo ? 'Repo added - cloning in background' : 'Link saved');
      setInputUrl('');
      setInputTitle('');
      setInputNote('');
      setInputTags('');
      setShowDetails(false);
      onCreated(result);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="mb-6">
      <div className="flex gap-2">
        <input
          ref={inputRef}
          type="text"
          value={inputUrl}
          onChange={(e) => setInputUrl(e.target.value)}
          placeholder="Paste a URL (GitHub / GitLab repos auto-clone)..."
          aria-label="Link URL to save"
          className="flex-1 px-4 py-3 bg-port-card border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
          disabled={sending}
        />
        <button
          type="submit"
          disabled={sending || !inputUrl.trim() || isTextOverLimit(inputNote, NOTE_LIMIT)}
          className="px-4 py-3 bg-port-accent hover:bg-port-accent/80 text-white rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 min-h-[48px]"
          aria-label={sending ? 'Saving...' : 'Save link'}
          title={sending ? 'Saving...' : 'Save link'}
        >
          {sending ? <BrailleSpinner /> : <Send className="w-5 h-5" />}
        </button>
      </div>
      <button
        aria-expanded={Boolean(showDetails)}
        type="button"
        onClick={() => setShowDetails((v) => !v)}
        className="mt-2 flex items-center gap-1 text-xs text-gray-400 hover:text-white transition-colors"
      >
        {showDetails ? <ChevronUp aria-hidden="true" size={12} /> : <ChevronDown aria-hidden="true" size={12} />}
        {showDetails ? 'Hide link details' : 'Add title, note & tags (optional)'}
      </button>

      {showDetails && (
        <div className="mt-2 space-y-2">
          <div>
            <label htmlFor="link-title" className="sr-only">Title</label>
            <input
              id="link-title"
              type="text"
              value={inputTitle}
              onChange={(e) => setInputTitle(e.target.value)}
              placeholder="Title (defaults to repo name or URL)"
              className="w-full px-3 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
              disabled={sending}
            />
          </div>
          <div>
            <label htmlFor="link-note" className="block text-xs text-gray-400 mb-1">
              Why are you saving this? <span className="text-gray-600">(optional)</span>
            </label>
            <LimitedTextarea
              id="link-note"
              rows={2}
              limit={NOTE_LIMIT}
              value={inputNote}
              onChange={(e) => setInputNote(e.target.value)}
              placeholder="e.g. Read later, share with the team, or turn into a future task"
              className="w-full px-3 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm placeholder-gray-500 focus:outline-hidden focus:border-port-accent resize-y"
              disabled={sending}
            />
          </div>
          <div>
            <label htmlFor="link-tags" className="sr-only">Tags</label>
            <input
              id="link-tags"
              type="text"
              value={inputTags}
              onChange={(e) => setInputTags(e.target.value)}
              placeholder="Tags (comma-separated)"
              className="w-full px-3 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
              disabled={sending}
            />
          </div>
        </div>
      )}

      <p className="mt-2 text-xs text-gray-500">
        Paste any URL. GitHub and GitLab repos will be automatically cloned for local reference.
      </p>
    </form>
  );
}
