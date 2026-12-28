import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Download, Save } from '../../icons';
import ListLoadError from '../../ui/ListLoadError';
import toast from '../../ui/Toast';
import { getMusicVideoShotCodeFile, musicVideoShotCodeDownloadUrl, saveMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { indentSelection, lineRange, newlineWithIndent } from '../../../lib/codeIndent.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { buttonCls, inputCls, primaryCls } from '../blender/blenderStyles.js';
import { codeDraft, setCodeDraft, useCodeDraft, useIsCodeDraftSaving } from './codeDrafts.js';

const UNREADABLE = {
  binary: 'This is not a text file, so it is not shown here.',
  large: 'This file is larger than 2 MB, so it is not shown here.',
};

// Notes are read as text: their long lines wrap, while a line of code stays one line.
const PROSE = /\.(md|txt)$/i;
const WRAPPED_CHARS = 80;
const LINE_HEIGHT_PX = 20; // Tailwind leading-5
const rowsOf = (text, prose) => text.split('\n').reduce((rows, line) => rows + (prose ? Math.max(1, Math.ceil(line.length / WRAPPED_CHARS)) : 1), 0);

/**
 * One code file, opened in place: its text to read and change, or a download when it is not text.
 * Typed changes are kept (codeDrafts.js) until they are saved or discarded. A file that changed on
 * this machine while it was being edited says so, and is only replaced by a second, explicit press.
 * `targetLine` (`{ line, seq }` or a 1-based line number) scrolls and places the caret on that line.
 */
export default function CodeFileEditor({ projectId, file, actions = null, targetLine = null }) {
  const { path, revision } = file;
  const jumpId = useId();
  const helpId = useId();
  const [loaded, setLoaded] = useState(null); // the file as last read
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [jumpInput, setJumpInput] = useState('');
  const [activeLine, setActiveLine] = useState(null);
  const [tabEscaped, setTabEscaped] = useState(false);
  const editorRef = useRef(null);
  const gutterRef = useRef(null);
  const tabEscapedRef = useRef(false);
  const lastTargetKeyRef = useRef(null);
  const draft = useCodeDraft(projectId, path);
  const bulkSaving = useIsCodeDraftSaving(projectId, path);
  const isSaving = saving || bulkSaving;

  useEffect(() => {
    let active = true;
    getMusicVideoShotCodeFile(projectId, path, { silent: true }).then(
      (answer) => { if (active) { setLoaded(answer); setError(null); } },
      (err) => { if (active) setError(err); },
    );
    return () => { active = false; };
  }, [projectId, path, revision, attempt]);

  const value = loaded && !loaded.unreadable ? (draft?.text ?? loaded.content) : '';
  const syncGutterScroll = useCallback(() => {
    if (gutterRef.current && editorRef.current) gutterRef.current.scrollTop = editorRef.current.scrollTop;
  }, []);

  const jumpToLine = useCallback((requestedLine, text) => {
    const editor = editorRef.current;
    if (!editor) return;
    const { line, start, end } = lineRange(text, requestedLine);
    setActiveLine(line);
    setJumpInput(String(line));
    editor.focus();
    editor.setSelectionRange(start, end);
    const computedLineHeight = typeof window !== 'undefined' ? Number.parseFloat(window.getComputedStyle(editor).lineHeight) : Number.NaN;
    const lineHeight = Number.isFinite(computedLineHeight) && computedLineHeight > 0 ? computedLineHeight : LINE_HEIGHT_PX;
    const top = Math.max(0, (line - 1) * lineHeight - Math.floor((editor.clientHeight || 0) / 3));
    editor.scrollTop = top;
    syncGutterScroll();
  }, [syncGutterScroll]);

  const targetNum = typeof targetLine === 'number' ? targetLine : targetLine?.line ?? null;
  const targetKey = typeof targetLine === 'number' ? `${path}:${targetLine}` : targetLine?.line ? `${path}:${targetLine.seq ?? targetLine.line}` : null;

  useEffect(() => {
    if (!loaded || loaded.unreadable || !targetNum || !targetKey) return;
    if (lastTargetKeyRef.current === targetKey) return;
    lastTargetKeyRef.current = targetKey;
    jumpToLine(targetNum, value);
  }, [loaded, targetNum, targetKey, jumpToLine, value]);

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

  const dirty = draft !== null;
  const prose = PROSE.test(path);
  const python = path.endsWith('.py');
  const lineCount = value.split('\n').length;
  const changedHere = dirty && draft.baseRevision !== loaded.revision;
  const edit = (text) => setCodeDraft(projectId, path, text === loaded.content ? null : { text, baseRevision: draft?.baseRevision ?? loaded.revision });
  const resetTabEscape = () => {
    if (!tabEscapedRef.current) return;
    tabEscapedRef.current = false;
    setTabEscaped(false);
  };
  const save = async () => {
    setSaving(true);
    try {
      const captured = codeDraft(projectId, path);
      const { file: saved } = await saveMusicVideoShotCodeFile(projectId, { path, content: value, baseRevision: loaded.revision }, { silent: true });
      setLoaded({ ...loaded, ...saved, content: value });
      const current = codeDraft(projectId, path);
      if (!current || (captured && current.text === captured.text)) {
        setCodeDraft(projectId, path, null);
      } else {
        setCodeDraft(projectId, path, { text: current.text, baseRevision: saved?.revision ?? current.baseRevision });
      }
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
      resetTabEscape();
      if (dirty && !changedHere && !isSaving) void save();
      return;
    }
    if (event.key === 'Escape') {
      // Arm a one-shot focus escape hatch without closing an enclosing Drawer.
      event.preventDefault();
      tabEscapedRef.current = true;
      setTabEscaped(true);
      return;
    }
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent?.isComposing) {
      if (tabEscapedRef.current) {
        resetTabEscape();
        return;
      }
      event.preventDefault();
      const next = indentSelection(value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd, {
        outdent: event.shiftKey,
        unit: python ? '    ' : '  ',
      });
      if (next.changed) {
        edit(next.text);
        requestAnimationFrame(() => editorRef.current?.setSelectionRange(next.start, next.end));
      }
      return;
    }
    resetTabEscape();
    if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return;
    event.preventDefault();
    const { text, caret } = newlineWithIndent(value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd, { python });
    edit(text);
    requestAnimationFrame(() => editorRef.current?.setSelectionRange(caret, caret));
  };
  const onJumpSubmit = (event) => {
    event.preventDefault();
    const parsed = Number.parseInt(jumpInput, 10);
    if (!Number.isFinite(parsed) || parsed < 1) return;
    jumpToLine(parsed, value);
  };
  const updateActiveLine = (element) => {
    const pos = element.selectionStart ?? 0;
    setActiveLine(value.slice(0, pos).split('\n').length);
  };

  return (
    <div className="min-w-0 space-y-1.5">
      {changedHere && (
        <p role="alert" className="text-xs text-port-warning">
          This file changed while you were editing it. Discard shows the new version. Save puts yours in its place.
        </p>
      )}
      <div className="flex max-h-[60dvh] min-w-0 overflow-hidden rounded border border-port-border bg-port-bg focus-within:ring-2 focus-within:ring-port-accent">
        <div
          ref={gutterRef}
          aria-hidden="true"
          data-testid="code-line-gutter"
          className="min-w-[2.75rem] shrink-0 select-none overflow-hidden border-r border-port-border bg-port-card/40 px-2 py-2 text-right font-mono text-xs leading-5 text-port-text-muted"
        >
          {Array.from({ length: lineCount }, (_, index) => {
            const num = index + 1;
            return (
              <div key={num} className={activeLine === num ? 'font-semibold text-port-accent' : ''}>
                {num}
              </div>
            );
          })}
        </div>
        <textarea
          ref={editorRef}
          aria-label={path}
          aria-describedby={helpId}
          value={value}
          disabled={isSaving}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap={prose ? 'soft' : 'off'}
          rows={Math.min(28, Math.max(6, rowsOf(value, prose)))}
          onChange={(event) => { resetTabEscape(); edit(event.target.value); updateActiveLine(event.currentTarget); }}
          onKeyDown={onKeyDown}
          onScroll={syncGutterScroll}
          onClick={(event) => updateActiveLine(event.currentTarget)}
          onKeyUp={(event) => updateActiveLine(event.currentTarget)}
          onBlur={resetTabEscape}
          className="max-h-[60dvh] w-full min-w-0 resize-y bg-transparent p-2 font-mono text-xs leading-5 text-port-text focus:outline-hidden disabled:opacity-60"
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span id={helpId} className="min-w-0 basis-full text-[11px] text-port-text-muted sm:flex-1 sm:basis-0">
          {formatCount(lineCount)} lines · {formatBytes(loaded.bytes)} · {tabEscaped ? 'Press Tab now to leave editor' : 'Tab indents · Esc then Tab leaves'}
        </span>
        <form onSubmit={onJumpSubmit} className="inline-flex items-center gap-1">
          <label htmlFor={jumpId} className="sr-only">Go to line</label>
          <input
            id={jumpId}
            type="number"
            min={1}
            max={lineCount}
            inputMode="numeric"
            value={jumpInput}
            onChange={(event) => setJumpInput(event.target.value)}
            placeholder="Line #"
            className={`${inputCls} w-20 px-1.5 py-0.5 font-mono text-xs`}
          />
          <button type="submit" className={buttonCls} disabled={isSaving || !jumpInput.trim()}>Go</button>
        </form>
        {dirty && <button type="button" className={primaryCls} disabled={isSaving} onClick={save}><Save size={14} aria-hidden="true" /> {isSaving ? 'Saving…' : 'Save'}</button>}
        {dirty && <button type="button" className={buttonCls} disabled={isSaving} onClick={() => setCodeDraft(projectId, path, null)}>Discard</button>}
        {download}{actions}
      </div>
    </div>
  );
}
