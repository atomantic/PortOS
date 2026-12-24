import { useCallback, useEffect, useRef, useState } from 'react';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import toast from '../ui/Toast';

// A textarea holds LF only. The draft does too, and a save writes the file's own line endings back;
// otherwise the first typed character would rewrite every line of a CRLF file.
const toDraftText = (content) => content.replaceAll('\r\n', '\n');
const toFileText = ({ text, base }) => (base.crlf ? text.replaceAll('\n', '\r\n') : text);

/**
 * Edits one markdown file of an app's repo and commits it, for the Documents tab.
 *
 * `read(filename)` resolves `{ content, revision }` and `save(filename, { content, baseRevision })` the
 * commit result. An edit starts from a fresh read and its save names that revision, so the server refuses
 * it (409 `DOCUMENT_CHANGED`) when the file changed since. The typed text then stays and `conflict` is set.
 *
 * `onContent(filename, content)` reports what the file holds now, after a read or a save. `onSaved(filename, open)`
 * runs after a save; `open` is false when the editor was closed while the commit ran.
 *
 * The `?doc=` parameter selects the document in that tab, so changing it is an exit like any other.
 */
export default function useRepoDocumentEditor({ read, save, onContent, onSaved }) {
  // `base` is the file the edit started from, `{ text, crlf, revision }`; the revision is null for a file that does not exist yet.
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(null); // 'opening' | 'saving'
  const [conflict, setConflict] = useState(false);
  // The action that would drop typed text, held until the user confirms it.
  const [pendingDiscard, setPendingDiscard] = useState(null);
  // Changes whenever the open draft does, so a slow read or save never touches the next one.
  const session = useRef(0);
  const editButtonRef = useRef(null);
  const wasEditing = useRef(false);

  const editing = draft !== null;
  const dirty = editing && draft.text !== draft.base.text;
  // Stays armed while a save runs: a refused save still has text to lose, and a good one lets the parked exit go.
  const guard = useUnsavedChangesGuard(dirty, { searchParam: 'doc' });
  const { reset: resetGuard } = guard;
  const keepEditing = useCallback(() => {
    setPendingDiscard(null);
    resetGuard();
  }, [resetGuard]);

  useEffect(() => () => { session.current += 1; }, []);

  // Leaving the editor returns focus to Edit, which renders again only after the editor closes.
  useEffect(() => {
    if (wasEditing.current && !editing) editButtonRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const show = (next) => {
    session.current += 1;
    setDraft(next);
    setBusy(null);
    setConflict(false);
    setPendingDiscard(null);
  };
  const close = () => show(null);
  const create = (filename) => show({ filename, text: '', base: { text: '', crlf: false, revision: null } });

  /** Opens the file as it is now, replacing the draft only once it has been read. */
  const open = async (filename) => {
    const id = session.current += 1;
    setBusy('opening');
    const file = await read(filename).catch((err) => {
      if (id === session.current) toast.error(`Could not open ${filename}: ${err?.message || 'the read failed'}`);
      return null;
    });
    if (id !== session.current) return;
    setBusy(null);
    if (!file) return;
    const text = toDraftText(file.content);
    show({ filename, text, base: { text, crlf: file.content.includes('\r\n'), revision: file.revision } });
    onContent(filename, file.content);
  };

  const commit = async (baseRevision) => {
    const id = session.current;
    const { filename } = draft;
    const content = toFileText(draft);
    setBusy('saving');
    setConflict(false);
    let result;
    try {
      result = await save(filename, { content, baseRevision });
    } catch (err) {
      const stillOpen = id === session.current;
      if (stillOpen && err?.code === 'DOCUMENT_CHANGED') {
        setConflict(true);
        setBusy(null);
        return;
      }
      toast.error(err?.message || 'Failed to save document');
      if (!stillOpen) return;
      // A refused commit or a lost reply can come after the file was written. That text is this
      // draft's own, so the next save starts from it instead of reporting it as someone else's.
      const current = await read(filename).catch(() => null);
      if (id !== session.current) return;
      if (current?.content === content) setDraft((prev) => ({ ...prev, base: { ...prev.base, revision: current.revision } }));
      setBusy(null);
      return;
    }
    if (result.noChanges) toast('No changes to commit', { icon: 'ℹ️' });
    else toast.success(`Committed ${result.created ? 'new' : 'updated'} ${filename} (${result.hash})`);
    // The commit can take seconds (hooks), long enough to open another document,
    // whose editor and content this result must not touch.
    const stillOpen = id === session.current;
    if (stillOpen) {
      close();
      onContent(filename, content);
    }
    onSaved?.(filename, stillOpen);
  };

  /** Replaces whatever the file holds now with the typed text. */
  const saveAnyway = async () => {
    const id = session.current;
    setBusy('saving');
    let current = null;
    try {
      current = await read(draft.filename);
    } catch (err) {
      if (err?.status !== 404) {
        toast.error(err?.message || 'Failed to save document');
        if (id === session.current) setBusy(null);
        return;
      }
    }
    if (id === session.current) await commit(current?.revision ?? null);
  };

  /** Runs `action` at once, or after the user agrees to drop the typed text. */
  const leave = (action) => {
    if (dirty) setPendingDiscard(() => action);
    else action();
  };

  return {
    draft,
    setText: (text) => setDraft((prev) => ({ ...prev, text })),
    opening: busy === 'opening',
    saving: busy === 'saving',
    conflict,
    editButtonRef,
    open,
    create,
    close,
    leave,
    cancel: () => leave(close),
    save: () => commit(draft.base.revision),
    saveAnyway,
    loadNewer: () => leave(() => open(draft.filename)),
    // An exit that would drop typed text, held for an answer: a navigation or an action in the page.
    exit: { blocked: pendingDiscard !== null || guard.blocked, reset: keepEditing },
    confirmDiscard: () => {
      if (guard.blocked) {
        close();
        guard.proceed();
      } else {
        setPendingDiscard(null);
        pendingDiscard();
      }
    },
  };
}
