import { useId, useRef, useState } from 'react';
import { Link, useSearchParams } from '../../../lib/router/index.js';
import { Check, Copy, Link2, Plus, X } from '../../icons';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import ListLoadError from '../../ui/ListLoadError';
import toast from '../../ui/Toast';
import useCopied from '../../../hooks/useCopied.js';
import { SHOT_CODE_LIMITS, isShotCodeRef, normalizeShotCode, resolveShotCode, shotCodeRefCovers, shotCodeUses } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { kebabCase, pluralize } from '../../../lib/textUtils.js';
import AddCode from '../code/AddCode.jsx';
import CodeFileRows, { CodeFolder } from '../code/CodeFileRows.jsx';
import useProjectCode from '../code/useProjectCode.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';
import ShotEditorGroup from '../shot/ShotEditorGroup.jsx';

const SUGGESTIONS = 400;

/** Every folder on the way to the files, each ending in `/`. */
const foldersOf = (files) => [...new Set(files.flatMap(({ path }) => path.split('/').slice(0, -1).map((_, index, names) => `${names.slice(0, index + 1).join('/')}/`)))];

function UnlinkButton({ name, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-label={`Remove ${name} from this shot`} title="Remove from this shot. The file stays in the project."
      className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-[30px] pointer-fine:sm:min-w-[30px]">
      <X size={14} aria-hidden="true" />
    </button>
  );
}

/** Give the shot a file or folder the project already has, by its path. */
function LinkProjectCode({ files, held, onLink }) {
  const inputId = useId(), listId = useId();
  const [text, setText] = useState('');
  const options = [...foldersOf(files), ...files.map((file) => file.path)].filter((path) => !held.some((ref) => shotCodeRefCovers(ref, path)));
  const link = (event) => {
    event.preventDefault();
    const typed = text.trim();
    // A folder may be typed without its closing slash.
    const ref = [typed, `${typed}/`].find((entry) => isShotCodeRef(entry) && files.some((file) => shotCodeRefCovers(entry, file.path)));
    if (!ref) { toast.error(`The project has no code file or folder called ${typed}`); return; }
    setText('');
    onLink(ref);
  };
  return (
    <form onSubmit={link} className="flex min-w-0 items-end gap-1.5">
      <span className="min-w-0 flex-1">
        <label htmlFor={inputId} className={labelCls}>File or folder of this project</label>
        <input id={inputId} list={listId} value={text} onChange={(event) => setText(event.target.value)} placeholder="engine/" spellCheck={false}
          autoCapitalize="off" autoCorrect="off" className={`${inputCls} font-mono`} />
        <datalist id={listId}>{options.slice(0, SUGGESTIONS).map((path) => <option key={path} value={path} />)}</datalist>
      </span>
      <button type="submit" className={buttonCls} disabled={!text.trim()}>Use it</button>
    </form>
  );
}

function CodeText({ id, label, value, mono = false, onCommit, children = null, ...field }) {
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <label htmlFor={id} className={labelCls}>{label}</label>
        {children}
      </div>
      <LimitedTextarea id={id} value={value || ''} rows={2} spellCheck={!mono} flushOnUnmount
        onCommit={(text) => { if (text.trim() !== (value || '')) onCommit(text.trim() || null); }}
        className={`${inputCls} resize-y text-xs ${mono ? 'font-mono' : ''}`} {...field} />
    </div>
  );
}

/** Opens Project settings, Code over the step that is on screen. */
function AllCodeLink() {
  const [searchParams] = useSearchParams();
  const search = new URLSearchParams(searchParams);
  search.set('mvPanel', 'code');
  return <Link to={{ search: `?${search}` }} className="text-port-accent hover:underline">All code of this project</Link>;
}

/**
 * The code that draws this shot: its files (opened and edited in place), how to run them and a note
 * (lib/musicVideo/musicVideoShotCode.js). Files added here go into a folder of this shot's own.
 * PortOS keeps the code and never runs it. The files are listed only while the group is `shown`.
 */
export default function SceneCode({ project, scene, shotName, fieldId, onEditLocal, saveShot, shown = true }) {
  const held = scene.code?.files || [];
  const [started, setStarted] = useState(false);
  const [linking, setLinking] = useState(false);
  const [copied, copy] = useCopied();
  const code = useProjectCode(project?.id, { enabled: shown && (started || held.length > 0) });
  // Uploads finish later: add to the code the shot has then.
  const latest = useRef(scene);
  latest.current = scene;
  if (!project?.id) return null;

  const change = (patch) => {
    onEditLocal(scene.sceneId, { code: normalizeShotCode({ ...latest.current.code, ...patch }) });
    void Promise.resolve(saveShot(scene.sceneId, { code: patch })).catch(() => {});
  };
  const link = (ref) => {
    const now = latest.current.code?.files || [];
    if (!now.includes(ref)) change({ files: [...now, ref] });
  };
  const unlink = (ref) => change({ files: (latest.current.code?.files || []).filter((entry) => entry !== ref) });
  /** The folder for files added here: the first one only this shot names, or a new one called after the shot. */
  const ownFolder = () => {
    const others = project.scenes.filter((other) => other.sceneId !== scene.sceneId);
    const own = held.find((ref) => ref.endsWith('/') && !others.some((other) => other.code?.files?.includes(ref)));
    if (own) return own;
    const name = `shots/${kebabCase(shotName || scene.label).slice(0, 60) || 'shot'}`;
    let folder = `${name}/`;
    for (let n = 2; code.files.some((file) => file.path.startsWith(folder)); n += 1) folder = `${name}-${n}/`;
    return folder;
  };

  const files = code.files || [];
  const found = resolveShotCode(scene.code, files);
  const single = found.filter(({ ref, files: [file] }) => file && !ref.endsWith('/'));
  const missing = code.files ? found.filter((entry) => !entry.files.length) : [];
  const shared = files.length - shotCodeUses(project.scenes, files).size;
  const summary = held.join(', ') || (scene.code ? 'how to run it' : 'none');

  return (
    <ShotEditorGroup title="Code" summary={summary} defaultOpen={scene.code ? null : false} testId="shot-group-code">
      {!scene.code && !started ? (
        <div className="space-y-1.5 text-xs text-port-text-muted">
          <p>Keep the code that draws this shot with it: its files, and how to run them.</p>
          <button type="button" className={buttonCls} onClick={() => setStarted(true)}><Plus size={14} aria-hidden="true" /> Add code</button>
        </div>
      ) : (
        <div className="min-w-0 space-y-2">
          {code.error && !code.files && <ListLoadError what="the code files" error={code.error} onRetry={code.refetch} />}
          {!code.files && !code.error && <p role="status" className="text-xs text-port-text-muted">Loading the code files…</p>}
          {found.filter(({ ref, files: inside }) => ref.endsWith('/') && inside.length).map(({ ref, files: inside }) => (
            <CodeFolder key={ref} code={code} folder={ref} files={inside} headerActions={<UnlinkButton name={ref} onClick={() => unlink(ref)} />} />
          ))}
          {single.length > 0 && (
            <CodeFileRows code={code} files={single.map((entry) => entry.files[0])} label="Files of this shot" asideOf={(file) => <UnlinkButton name={file.path} onClick={() => unlink(file.path)} />} />
          )}
          {missing.map(({ ref }) => (
            <div key={ref} className="flex min-w-0 items-center gap-1 text-xs text-port-warning">
              <span className="min-w-0 flex-1 break-all">Not on this machine: <span className="font-mono">{ref}</span></span>
              <UnlinkButton name={ref} onClick={() => unlink(ref)} />
            </div>
          ))}
          <AddCode code={code} target={ownFolder} onAdded={(_paths, folder) => link(folder)}>
            {files.length > 0 && (
              <button type="button" className={buttonCls} aria-expanded={linking} onClick={() => setLinking(!linking)}><Link2 size={14} aria-hidden="true" /> From the project</button>
            )}
          </AddCode>
          {linking && files.length > 0 && <LinkProjectCode files={files} held={held} onLink={(ref) => { link(ref); setLinking(false); }} />}
          <CodeText id={fieldId('code-run')} label="How to run it, from the code folder" value={scene.code?.run} placeholder="python shots/verse-1/shot.py" mono
            limit={SHOT_CODE_LIMITS.runChars} onCommit={(run) => change({ run })}>
            {scene.code?.run && (
              <button type="button" onClick={() => copy(scene.code.run)} className="flex min-h-[44px] items-center gap-1 text-xs text-port-accent hover:underline pointer-fine:sm:min-h-0">
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}
              </button>
            )}
          </CodeText>
          <CodeText id={fieldId('code-note')} label="Note" value={scene.code?.note} placeholder="What to change, and where" limit={SHOT_CODE_LIMITS.noteChars} onCommit={(note) => change({ note })} />
          {code.files && (
            <p className="text-[11px] text-port-text-muted">
              {shared > 0 && `${pluralize(shared, 'file', undefined, formatCount)} ${shared === 1 ? 'is' : 'are'} shared by all shots. `}
              <AllCodeLink />
            </p>
          )}
        </div>
      )}
    </ShotEditorGroup>
  );
}
