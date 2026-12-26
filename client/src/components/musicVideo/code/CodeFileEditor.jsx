import { useEffect, useRef, useState } from 'react';
import { Download, Save } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import toast from '../../ui/Toast';
import { getMusicVideoShotCodeFile, musicVideoShotCodeDownloadUrl, saveMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { newlineWithIndent } from '../../../lib/codeIndent.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { buttonCls, primaryCls } from '../blender/blenderStyles.js';
import { setCodeDraft, useCodeDraft } from './codeDrafts.js';

const UNREADABLE = {
  binary: 'This is not a text file, so it is not shown here.',
  large: 'This file is larger than 2 MB, so it is not shown here.',
};

// Notes are read as text: their long lines wrap, while a line of code stays one line.
const PROSE = /\.(md|txt)$/i;
const WRAPPED_CHARS = 80;
const rowsOf = (text, prose) => text.split('\n').reduce((rows, line) => rows + (prose ? Math.max(1, Math.ceil(line.length / WRAPPED_CHARS)) : 1), 0);

/**
 * One code file, opened in place: its text to read and change, or a download when it is not text.
 * Typed changes are kept (codeDrafts.js) until they are saved or discarded. A file that changed on
 * this machine while it was being edited says so, and is only replaced by a second, explicit press.
 */
export default function CodeFileEditor({ projectId, file, actions = null }) {
  const { path, revision } = file;
  const [loaded, setLoaded] = useState(null); // the file as last read
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef(null);
  const draft = useCodeDraft(projectId, path);

  useEffect(() => {
    let active = true;
    getMusicVideoShotCodeFile(projectId, path, { silent: true }).then(
      (answer) => { if (active) { setLoaded(answer); setError(null); } },
      (err) => { if (active) setError(err); },
    );
    return () => { active = false; };
  }, [projectId, path, revision, attempt]);

  if (error && !loaded) return <ListLoadError what={path} error={error} onRetry={() => setAttempt((count) => count + 1)} />;
  if (!loaded) return <p role="status" className="text-xs text-port-text-muted">Loading…</p>;

  const download = (
    <a href={musicVideoShotCodeDownloadUrl(projectId, path)} download className={buttonCls}>
      <Download size={14} aria-hidden="true" /> Download
    </a>
  );
  if (loaded.unreadable) {
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-port-text-muted">
        <span className="min-w-0 basis-full sm:flex-1 sm:basis-0">{UNREADABLE[loaded.unreadable]}</span>
        {download}{actions}
      </div>
    );
  }

  const value = draft?.text ?? loaded.content;
  const dirty = draft !== null;
  const prose = PROSE.test(path);
  const changedHere = dirty && draft.baseRevision !== loaded.revision;
  const edit = (text) => setCodeDraft(projectId, path, text === loaded.content ? null : { text, baseRevision: draft?.baseRevision ?? loaded.revision });
  const save = async () => {
    setSaving(true);
    try {
      const { file: saved } = await saveMusicVideoShotCodeFile(projectId, { path, content: value, baseRevision: loaded.revision }, { silent: true });
      setLoaded({ ...loaded, ...saved, content: value });
      setCodeDraft(projectId, path, null);
    } catch (err) {
      toast.error(err?.message || `Could not save ${path}`);
      // Read what is there now, so the notice below shows and the next press knows what it replaces.
      if (err?.code === 'MUSIC_VIDEO_CODE_CHANGED') setAttempt((count) => count + 1);
    } finally {
      setSaving(false);
    }
  };
  const onKeyDown = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (dirty && !changedHere && !saving) void save();
      return;
    }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const { text, caret } = newlineWithIndent(value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd, { python: path.endsWith('.py') });
    edit(text);
    requestAnimationFrame(() => editorRef.current?.setSelectionRange(caret, caret));
  };

  return (
    <div className="min-w-0 space-y-1.5">
      {changedHere && (
        <p role="alert" className="text-xs text-port-warning">
          This file changed while you were editing it. Discard shows the new version. Save puts yours in its place.
        </p>
      )}
      <textarea ref={editorRef} aria-label={path} value={value} disabled={saving} spellCheck={false} autoCapitalize="off" autoCorrect="off" wrap={prose ? 'soft' : 'off'}
        rows={Math.min(28, Math.max(6, rowsOf(value, prose)))} onChange={(event) => edit(event.target.value)} onKeyDown={onKeyDown}
        className="max-h-[60dvh] w-full min-w-0 resize-y rounded border border-port-border bg-port-bg p-2 font-mono text-xs leading-5 focus:outline-none focus:ring-2 focus:ring-port-accent disabled:opacity-60" />
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="min-w-0 basis-full text-[11px] text-port-text-muted sm:flex-1 sm:basis-0">{formatCount(value.split('\n').length)} lines · {formatBytes(loaded.bytes)}</span>
        {dirty && <button type="button" className={primaryCls} disabled={saving} onClick={save}><Save size={14} aria-hidden="true" /> {saving ? 'Saving…' : 'Save'}</button>}
        {dirty && <button type="button" className={buttonCls} disabled={saving} onClick={() => setCodeDraft(projectId, path, null)}>Discard</button>}
        {download}{actions}
      </div>
    </div>
  );
}
