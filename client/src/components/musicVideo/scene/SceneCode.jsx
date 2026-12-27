import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { ClipboardCheck, Link2, Plus, Trash2, X } from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import ListLoadError from '../../ui/ListLoadError';
import toast from '../../ui/Toast';
import { getMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { FIRST_SHOT_CODE_VERSION, SHOT_CODE_LIMITS, indexShotCodeFiles, normalizeShotCode, resolveShotCode, sharedShotCodeFiles, shotCodeFiles, shotCodeOriginalPath, shotCodeUses,
  shotCodeVersionFolder, shotCodeVersions } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { kebabCase, pluralize } from '../../../lib/textUtils.js';
import AddCode from '../code/AddCode.jsx';
import CodeFileRows, { CodeFolder } from '../code/CodeFileRows.jsx';
import { codeDraft, requestCodeLocation, saveCodeDrafts, setCodeDraft, useUnsavedCode } from '../code/codeDrafts.js';
import PanelLink from '../code/PanelLink.jsx';
import PickProjectCode from '../code/PickProjectCode.jsx';
import ShotCodeRender from '../code/ShotCodeRender.jsx';
import ShotCodeVersions from '../code/ShotCodeVersions.jsx';
import useProjectCode from '../code/useProjectCode.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';
import ShotEditorGroup from '../shot/ShotEditorGroup.jsx';

function UnlinkButton({ name, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-label={`Remove ${name} from this shot`} title="Remove from this shot. The file stays in the project."
      className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center text-port-text-muted hover:text-port-text pointer-fine:sm:min-h-[30px] pointer-fine:sm:min-w-[30px]">
      <X size={14} aria-hidden="true" />
    </button>
  );
}

function CodeText({ id, label, value, mono = false, onCommit, ...field }) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className={labelCls}>{label}</label>
      <LimitedTextarea id={id} value={value || ''} rows={2} spellCheck={!mono} flushOnUnmount
        onCommit={(text) => { if (text.trim() !== (value || '')) onCommit(text.trim() || null); }}
        className={`${inputCls} resize-y text-xs ${mono ? 'font-mono' : ''}`} {...field} />
    </div>
  );
}

/** The folder that holds all of these files: '' or ending in `/`. */
function commonFolder(paths) {
  const [first = '', ...others] = paths.map((path) => path.slice(0, path.lastIndexOf('/') + 1));
  let folder = first;
  while (!others.every((other) => other.startsWith(folder))) folder = folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1);
  return folder;
}

function SceneCodeRender({ versionFilePaths, ...props }) {
  const [, setSearchParams] = useSearchParams();
  const openDirtyFile = (filePath) => {
    if (versionFilePaths.has(filePath)) {
      props.code.setOpenPath(filePath);
      return;
    }
    requestCodeLocation(props.code.projectId, filePath);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('mvPanel', 'code');
      return next;
    });
  };
  return <ShotCodeRender {...props} onOpenFile={openDirtyFile} />;
}

const EMPTY_FILES = [];

/**
 * The code that draws this shot (lib/musicVideo/musicVideoShotCode.js): its versions, the files of the one in use
 * (opened and edited in place), the command that PortOS runs to draw the shot, and a note.
 * Files added to Version 1 go into a folder of this shot's own, those added to a fork into the fork.
 * `actions` is useProduceStageWiring's `shotCode`. The files are listed only while the group is `shown`.
 */
export default function SceneCode({ project, scene, shotName, fieldId, onEditLocal, saveShot, actions = null, onOpenPreview = null, shown = true }) {
  const held = scene.code?.files || EMPTY_FILES;
  const [started, setStarted] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pending, setPending] = useState(null); // the action on a version that is on its way
  const [pendingSwitch, setPendingSwitch] = useState(null); // { targetId, paths } when outgoing version has unsaved drafts
  const [removing, setRemoving] = useState(null); // the path of a fork's file the question is about
  const code = useProjectCode(project?.id, { enabled: shown && (started || !!scene.code) });
  const unsaved = useUnsavedCode(project?.id);
  // Uploads finish later: add to the code the shot has then.
  const latest = useRef(scene);
  latest.current = scene;

  const files = code.files || EMPTY_FILES;
  const versions = useMemo(() => shotCodeVersions(scene.code), [scene.code]);
  const version = useMemo(() => versions.find((entry) => entry.inUse), [versions]);
  const name = `Version ${version?.number}`;
  const fork = version && version.id !== FIRST_SHOT_CODE_VERSION ? shotCodeVersionFolder(version.id) : null; // the folder of its own files
  const fileIndex = useMemo(() => indexShotCodeFiles(files), [files]);
  const found = useMemo(() => resolveShotCode(scene.code, fileIndex), [scene.code, fileIndex]);
  const uses = useMemo(() => shotCodeUses(project?.scenes, fileIndex), [project?.scenes, fileIndex]);
  const shared = useMemo(() => sharedShotCodeFiles(files, uses), [files, uses]);
  const versionFiles = useMemo(() => (version ? shotCodeFiles(version, fileIndex) : EMPTY_FILES), [version, fileIndex]);
  const versionFilePaths = useMemo(() => new Set(versionFiles.map((file) => file.path)), [versionFiles]);
  const read = useMemo(() => (version ? new Set([...versionFiles, ...shared].map((file) => file.path)) : null), [version, versionFiles, shared]);
  const projectFiles = useMemo(() => files.filter((file) => !shotCodeOriginalPath(file.path)), [files]);
  const forkHeld = useMemo(() => (fork ? versionFiles.map((file) => shotCodeOriginalPath(file.path)).filter(Boolean) : held), [fork, versionFiles, held]);

  if (!project?.id) return null;

  const change = (patch) => {
    onEditLocal(scene.sceneId, { code: normalizeShotCode({ ...latest.current.code, ...patch }) });
    void Promise.resolve(saveShot(scene.sceneId, { code: patch })).catch(() => {});
  };
  const link = (ref, extra = null) => {
    const now = latest.current.code?.files || [];
    const filesPatch = now.includes(ref) ? null : { files: [...now, ref] };
    const patch = { ...filesPatch, ...extra };
    if (Object.keys(patch).length) change(patch);
  };
  const unlink = (ref) => change({ files: (latest.current.code?.files || []).filter((entry) => entry !== ref) });
  /** The folder for files added here. In Version 1 that is the first one only this shot names, or a new one called after the shot. */
  const ownFolder = () => {
    if (fork) return fork + commonFolder(versionFiles.map((file) => shotCodeOriginalPath(file.path) || ''));
    const others = project.scenes.filter((other) => other.sceneId !== scene.sceneId);
    const own = held.find((ref) => ref.endsWith('/') && !others.some((other) => other.code?.files?.includes(ref)));
    if (own) return own;
    const base = `shots/${kebabCase(shotName || scene.label).slice(0, 60) || 'shot'}`;
    let folder = `${base}/`;
    for (let n = 2; code.files.some((file) => file.path.startsWith(folder)); n += 1) folder = `${base}-${n}/`;
    return folder;
  };

  const perform = async (label, action, failure) => {
    setPending(label);
    try {
      await action();
      // What it made or removed is listed before the page looks for it.
      await code.refetch();
    } catch (err) {
      if (!err?.toasted) toast.error(err?.message || failure);
    } finally {
      setPending(null);
    }
  };
  const forkVersion = () => perform('fork', async () => {
    const { scene: saved } = await actions.fork(scene.sceneId);
    const folder = shotCodeVersionFolder(saved.code.version.id);
    for (const { path, revision } of versionFiles) {
      const copy = folder + (shotCodeOriginalPath(path) || path), draft = codeDraft(project.id, path);
      // Unsaved edits go to the new version: they are what it is for.
      if (draft) {
        const { revision: copied } = await getMusicVideoShotCodeFile(project.id, copy, { silent: true });
        setCodeDraft(project.id, copy, { ...draft, baseRevision: draft.baseRevision === revision ? copied : draft.baseRevision });
        setCodeDraft(project.id, path, null);
      }
      if (code.openPath === path) code.setOpenPath(copy);
    }
  }, 'Could not fork the code');
  const finishSwitch = (id) => perform(`use:${id}`, async () => {
    await actions.switchTo(scene.sceneId, id);
    if (code.openPath && versionFilePaths.has(code.openPath)) code.setOpenPath(null);
  }, 'Could not switch the version');
  const switchTo = (id) => {
    const outgoingUnsaved = id !== version?.id ? unsaved.filter((path) => versionFilePaths.has(path)) : [];
    if (outgoingUnsaved.length > 0) {
      setPendingSwitch({ targetId: id, paths: outgoingUnsaved });
      return;
    }
    setPendingSwitch(null);
    void finishSwitch(id);
  };
  const saveAndSwitch = () => {
    if (!pendingSwitch) return;
    const { targetId, paths } = pendingSwitch;
    void perform(`use:${targetId}`, async () => {
      let remaining = [];
      try {
        ({ remaining } = await saveCodeDrafts(project.id, paths));
      } catch (err) {
        if (err?.failedPath) code.setOpenPath(err.failedPath);
        throw err;
      }
      if (remaining.length > 0) {
        setPendingSwitch({ targetId, paths: remaining });
        code.setOpenPath(remaining[0]);
        toast.error('Newer unsaved edits remain. Save or discard them before switching.');
        return;
      }
      setPendingSwitch(null);
      await actions.switchTo(scene.sceneId, targetId);
      if (code.openPath && versionFilePaths.has(code.openPath)) code.setOpenPath(null);
    }, 'Could not save and switch the version');
  };
  const discardAndSwitch = () => {
    if (!pendingSwitch) return;
    const { targetId, paths } = pendingSwitch;
    for (const path of paths) setCodeDraft(project.id, path, null);
    setPendingSwitch(null);
    void finishSwitch(targetId);
  };
  const deleteVersion = (id) => perform(`delete:${id}`, async () => {
    await actions.remove(scene.sceneId, id);
    // The other half of a shot that was cut in two may still have it.
    if (project.scenes.some((other) => other.sceneId !== scene.sceneId && shotCodeVersions(other.code).some((entry) => entry.id === id))) return;
    for (const path of unsaved) if (path.startsWith(shotCodeVersionFolder(id))) setCodeDraft(project.id, path, null);
  }, 'Could not delete the version');
  const pick = (ref) => {
    setPicking(false);
    if (!fork) { link(ref); return; }
    void perform('copy', async () => {
      const { copied } = await actions.copy(scene.sceneId, version.id, ref);
      if (copied.length === 1) code.setOpenPath(copied[0]);
      toast.success(copied.length ? `Copied ${pluralize(copied.length, 'file', undefined, formatCount)} into ${name}` : `${name} has its own copy already`);
    }, 'Could not copy it');
  };
  const handleAdded = (addedPaths, folder, meta) => {
    const starterRun = meta?.starter && addedPaths[0] && !latest.current.code?.run
      ? { run: `python ${shotCodeOriginalPath(addedPaths[0]) || addedPaths[0]} {out} {start} {end}` }
      : null;
    link(fork || folder, starterRun);
  };
  /** Deletes a file of the fork. Where it stood in for one of the project's, the version names that one from now on. */
  const removeOwn = async (path) => {
    const original = shotCodeOriginalPath(path), last = shotCodeFiles({ files: [fork] }, fileIndex).length === 1;
    setRemoving(null);
    if (!await code.remove(path)) return;
    const kept = (latest.current.code?.files || []).filter((ref) => !last || ref !== fork);
    change({ files: files.some((file) => file.path === original) ? [...kept, original] : kept });
  };
  const ownFileActions = ({ path }) => {
    const replaces = files.some((file) => file.path === shotCodeOriginalPath(path));
    const fileName = path.split('/').at(-1);
    return removing === path ? (
      <InlineConfirmRow autoFocus onConfirm={() => removeOwn(path)} onCancel={() => setRemoving(null)}
        question={replaces ? `Delete ${name}'s copy of ${fileName}?` : `Delete ${fileName}?`}
        description={replaces ? 'The copy is gone for good, and this version uses the project\'s file again.' : 'The file is gone for good.'} />
    ) : (
      <button type="button" className={buttonCls} onClick={() => setRemoving(path)}><Trash2 size={14} aria-hidden="true" /> {replaces ? 'Use the project\'s file' : 'Delete'}</button>
    );
  };

  const single = found.filter(({ ref, files: [file] }) => file && !ref.endsWith('/'));
  const missing = code.files && !code.truncated && !pending ? found.filter((entry) => !entry.files.length) : [];
  const summary = versions.length > 1 ? name : held.join(', ') || (scene.code ? 'how to run it' : 'none');

  return (
    <ShotEditorGroup title="Code" summary={summary} defaultOpen={scene.code ? null : false} testId="shot-group-code">
      {!scene.code && !started ? (
        <div className="space-y-1.5 text-xs text-port-text-muted">
          <p>Keep the code that draws this shot with it, and render the shot from here.</p>
          <button type="button" className={buttonCls} onClick={() => setStarted(true)}><Plus size={14} aria-hidden="true" /> Add code</button>
        </div>
      ) : (
        <div className="min-w-0 space-y-2">
          {actions && version && (
            <ShotCodeVersions scene={scene} versions={versions} jobs={code.jobs} changed={code.changed[scene.sceneId]} pending={pending}
              onFork={forkVersion} onUse={switchTo} onDelete={deleteVersion} onOpenPreview={onOpenPreview} />
          )}
          {pendingSwitch && version && (
            <InlineConfirmRow
              autoFocus
              tone="warning"
              confirmText="Save and switch"
              confirmDisabled={!!pending}
              cancelText="Cancel"
              cancelDisabled={!!pending}
              onConfirm={saveAndSwitch}
              onCancel={() => setPendingSwitch(null)}
              alternateAction={(
                <button
                  type="button"
                  disabled={!!pending}
                  onClick={discardAndSwitch}
                  className="min-w-0 min-h-9 pointer-coarse:min-h-11 rounded border border-port-border px-2 py-1 text-xs text-port-text hover:bg-port-card disabled:opacity-50"
                >
                  Discard and switch
                </button>
              )}
              question={`${name} has unsaved changes in ${pendingSwitch.paths.length === 1 ? pendingSwitch.paths[0].split('/').at(-1) : `${formatCount(pendingSwitch.paths.length)} files`}.`}
              description="Save or discard them before switching versions so no hidden drafts remain."
            />
          )}
          {code.error && !code.files && <ListLoadError what="the code files" error={code.error} onRetry={code.refetch} />}
          {!code.files && !code.error && <p role="status" className="text-xs text-port-text-muted">Loading the code files…</p>}
          {found.filter(({ ref, files: inside }) => ref.endsWith('/') && inside.length).map(({ ref, files: inside }) => (ref === fork
            ? <CodeFolder key={ref} code={code} folder={ref} title={`Files of ${name}`} files={inside} actionsOf={ownFileActions} />
            : <CodeFolder key={ref} code={code} folder={ref} files={inside} headerActions={<UnlinkButton name={ref} onClick={() => unlink(ref)} />} />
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
          <AddCode code={code} target={ownFolder} starter onAdded={handleAdded}>
            {files.length > 0 && (
              <button type="button" className={buttonCls} disabled={!!pending} aria-expanded={picking} onClick={() => setPicking(!picking)}><Link2 size={14} aria-hidden="true" /> From the project</button>
            )}
          </AddCode>
          {picking && files.length > 0 && (
            <PickProjectCode files={projectFiles} onPick={pick} action={fork ? 'Copy it' : 'Use it'}
              held={forkHeld} />
          )}
          <CodeText id={fieldId('code-run')} label="How to run it" value={scene.code?.run} placeholder="python shots/verse-1/shot.py {out}" mono
            limit={SHOT_CODE_LIMITS.runChars} onCommit={(run) => change({ run })} aria-describedby={fieldId('code-run-help')} />
          <p id={fieldId('code-run-help')} className="text-[11px] text-port-text-muted">
            PortOS runs this from a copy of the project&apos;s code folder. <code>{'{out}'}</code> is the movie that goes onto this shot. <code>{'{start}'}</code> and <code>{'{end}'}</code> are the shot&apos;s seconds in the song.
          </p>
          {actions && version && (
            <SceneCodeRender code={code} scene={scene} version={version} versionFilePaths={versionFilePaths} incomplete={missing.length > 0}
              unsaved={unsaved.filter((path) => read.has(path))} onRender={(run) => actions.render(project.id, scene.sceneId, run)} />
          )}
          <CodeText id={fieldId('code-note')} label="Note" value={scene.code?.note} placeholder="What to change, and where" limit={SHOT_CODE_LIMITS.noteChars} onCommit={(note) => change({ note })} />
          {found.some((entry) => entry.files.length) && (
            <PanelLink param="review" value={scene.sceneId} className={buttonCls}><ClipboardCheck size={14} aria-hidden="true" /> Review this code</PanelLink>
          )}
          {code.files && (
            <p className="text-[11px] text-port-text-muted">
              {shared.length > 0 && `${pluralize(shared.length, 'file', undefined, formatCount)} ${shared.length === 1 ? 'is' : 'are'} shared by all shots. `}
              <PanelLink param="mvPanel" value="code" className="text-port-accent hover:underline">All code of this project</PanelLink>
            </p>
          )}
        </div>
      )}
    </ShotEditorGroup>
  );
}
