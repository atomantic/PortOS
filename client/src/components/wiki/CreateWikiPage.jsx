import { useId, useRef, useState } from 'react';
import { createNote } from '../../services/apiNotes.js';
import useMounted from '../../hooks/useMounted.js';
import Modal from '../ui/Modal.jsx';
import { FormField } from '../ui/FormField.jsx';
import { wikiSlug } from '../../../../server/lib/notes/wikilinkResolver.js';

const PAGE_TYPES = {
  raw: 'raw',
  wiki: 'page',
  'wiki/sources': 'source',
  'wiki/entities': 'entity',
  'wiki/concepts': 'concept',
  'wiki/comparisons': 'comparison',
  'wiki/synthesis': 'synthesis',
  'wiki/queries': 'query',
};
const RESERVED_FILENAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export default function CreateWikiPage({ vaultId, folders, defaultFolder, onClose, onCreated }) {
  const id = useId();
  const titleInput = useRef(null);
  const mountedRef = useMounted();
  const pending = useRef(false);
  const [folder, setFolder] = useState(defaultFolder);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const trimmedTitle = title.trim();
  const slug = wikiSlug(trimmedTitle);
  // Leave space for .md within common filesystems' 255-byte component limit.
  const validSlug = slug && new TextEncoder().encode(slug).length <= 251 && !RESERVED_FILENAME.test(slug);
  const path = validSlug ? `${folder}/${slug}.md` : '';
  const titleLabel = folder === 'raw' ? 'Add raw source' : 'New page';

  const close = () => { if (!pending.current) onClose(); };
  const submit = async event => {
    event.preventDefault();
    if (!path || pending.current) return;
    pending.current = true;
    setCreating(true);
    setError('');
    const content = `---\ntype: ${PAGE_TYPES[folder]}\n---\n\n# ${trimmedTitle}\n`;
    try {
      const note = await createNote(vaultId, path, content, { silent: true });
      if (!note || note.path !== path) throw new Error('The new page could not be opened.');
      if (mountedRef.current) onCreated(note, folder);
    } catch (err) {
      if (mountedRef.current) setError(err.message || 'Could not create the page.');
    } finally {
      pending.current = false;
      if (mountedRef.current) setCreating(false);
    }
  };

  return (
    <Modal open onClose={close} ariaLabelledBy={`${id}-heading`} initialFocusRef={titleInput} panelClassName="bg-port-card border border-port-border rounded-xl shadow-2xl">
      <form onSubmit={submit} className="space-y-4 p-4">
        <h2 id={`${id}-heading`} className="text-lg font-semibold text-white">{titleLabel}</h2>
        <FormField
          label="Title"
          className="space-y-1"
          labelClassName="block text-sm text-gray-300"
          error={trimmedTitle && !validSlug ? 'Choose a shorter title with letters or numbers and a valid filename.' : null}
          errorClassName="text-xs text-port-error"
        >
          <input
            ref={titleInput} id={`${id}-title`} required maxLength={250}
            value={title} onChange={e => { setTitle(e.target.value); setError(''); }} disabled={creating}
            className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-white"
          />
        </FormField>
        <div className="space-y-1">
          <label htmlFor={`${id}-folder`} className="block text-sm text-gray-300">Folder</label>
          <select
            id={`${id}-folder`} value={folder} onChange={e => { setFolder(e.target.value); setError(''); }} disabled={creating}
            className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-white"
          >
            {folders.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </select>
          {path && <p className="break-all text-xs text-gray-400">{path}</p>}
        </div>
        {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={close} disabled={creating} className="min-h-[44px] rounded border border-port-border px-3 text-sm text-gray-300 hover:text-white">
            Cancel
          </button>
          <button type="submit" disabled={!path || creating} className="port-btn port-btn-primary min-h-[44px] hover:brightness-110">
            {creating ? 'Creating…' : 'Create page'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
