import { useId, useMemo, useState } from 'react';
import { Check, ClipboardCheck, Copy, Trash2 } from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import ListLoadError from '../../ui/ListLoadError';
import useCopied from '../../../hooks/useCopied.js';
import { shotCodeOriginalPath, shotCodeRefCovers, shotCodeUses, shotCodeVersionFolder, shotCodeVersions } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';
import { shotNamer } from '../shot/shotCardHelpers.js';
import AddCode from './AddCode.jsx';
import { CodeFolder } from './CodeFileRows.jsx';
import PanelLink from './PanelLink.jsx';
import useProjectCode from './useProjectCode.js';

// Below this many files every folder starts open, and there is nothing to search for.
const FEW_FILES = 20;
const NAMED_SHOTS = 3;
const EMPTY_FILES = [];
const EMPTY_NAMES = [];

/** Files by the folder that holds them, in path order: `[folder, files]`, the top level as ''. All that a version keeps is one folder. */
const byFolder = (files) => [...Map.groupBy(files, ({ path }) => (shotCodeOriginalPath(path) ? shotCodeVersionFolder(path.split('/')[1]) : path.slice(0, path.lastIndexOf('/') + 1)))]
  .sort(([a], [b]) => (a < b ? -1 : 1));

/** Every code file of the project: which shots use each one, the ones all shots share, and adding, editing and deleting them. */
export default function ProjectCodePanel({ project }) {
  const code = useProjectCode(project.id);
  const filterId = useId();
  const [filter, setFilter] = useState('');
  const [deleting, setDeleting] = useState(null); // a file, or a folder ending in `/`
  const [copied, copy] = useCopied();
  const files = code.files || EMPTY_FILES;
  const uses = useMemo(() => shotCodeUses(project.scenes, files), [project.scenes, files]);
  const { shotName, sceneOrder, sceneNames } = useMemo(() => {
    const namer = shotNamer(project);
    const ordered = [...(project.scenes || [])].sort((a, b) => namer.playOrder(a) - namer.playOrder(b));
    return {
      shotName: namer.shotName,
      sceneOrder: new Map(ordered.map((scene, index) => [scene.sceneId, index])),
      sceneNames: new Map(ordered.map((scene) => [scene.sceneId, namer.shotName(scene)])),
    };
  }, [project]);
  const shotNamesByPath = useMemo(() => {
    const byPath = new Map();
    for (const [path, ids] of uses) {
      const unique = ids.length > 1 ? [...new Set(ids)] : ids;
      const sorted = unique.filter((id) => sceneOrder.has(id)).sort((a, b) => sceneOrder.get(a) - sceneOrder.get(b));
      byPath.set(path, sorted.map((id) => sceneNames.get(id)));
    }
    return byPath;
  }, [uses, sceneOrder, sceneNames]);
  const shotsUsing = (paths) => {
    if (paths.length === 1) return shotNamesByPath.get(paths[0]) || EMPTY_NAMES;
    const ids = new Set();
    for (const path of paths) {
      const list = uses.get(path);
      if (list) for (const id of list) ids.add(id);
    }
    if (!ids.size) return EMPTY_NAMES;
    return [...ids].filter((id) => sceneOrder.has(id)).sort((a, b) => sceneOrder.get(a) - sceneOrder.get(b)).map((id) => sceneNames.get(id));
  };
  const usedBy = (paths) => {
    const shots = shotsUsing(paths);
    if (!shots.length) return paths.every(shotCodeOriginalPath) ? 'no shot' : 'all shots';
    return shots.length > NAMED_SHOTS ? pluralize(shots.length, 'shot', undefined, formatCount) : shots.join(', ');
  };
  const searchIndex = useMemo(() => files.map((file) => ({
    file,
    pathLower: file.path.toLowerCase(),
    shotsLower: (shotNamesByPath.get(file.path) || EMPTY_NAMES).map((name) => name.toLowerCase()),
  })), [files, shotNamesByPath]);
  const wanted = filter.trim().toLowerCase();
  const matching = useMemo(() => (wanted
    ? searchIndex.filter(({ pathLower, shotsLower }) => pathLower.includes(wanted) || shotsLower.some((name) => name.includes(wanted))).map(({ file }) => file)
    : files), [wanted, searchIndex, files]);
  const grouped = useMemo(() => byFolder(matching), [matching]);
  const folderOnDisk = `data/music-video/${project.id}/code`;
  // The versions the shots have, by the folder of their files. Such a folder is deleted in its shot, with the clip it drew.
  const versions = useMemo(
    () => new Map((project.scenes || []).flatMap((scene) => shotCodeVersions(scene.code).map(({ id, number }) => [shotCodeVersionFolder(id), `Version ${number} of ${shotName(scene)}`]))),
    [project.scenes, shotName],
  );

  const deleteButton = (path) => (
    <button type="button" className={buttonCls} disabled={deleting !== null} onClick={() => { setDeleting(path); void code.refetch(); }}>
      <Trash2 size={14} aria-hidden="true" /> {path.endsWith('/') ? <span className="sr-only">Delete the folder {path}</span> : 'Delete'}
    </button>
  );
  const confirm = (path) => {
    const inside = files.filter((file) => shotCodeRefCovers(path, file.path));
    const shots = shotsUsing(inside.map((file) => file.path));
    return (
      <InlineConfirmRow autoFocus aria-label={`Confirm deleting ${path}`} onConfirm={() => { setDeleting(null); void code.remove(path); }} onCancel={() => setDeleting(null)}
        question={`Delete ${path}${path.endsWith('/') ? ` with ${pluralize(inside.length, 'file', undefined, formatCount)}` : ''}?${shots.length ? ` Used by ${usedBy(inside.map((file) => file.path))}.` : ''}`} />
    );
  };

  return (
    <div className="min-w-0 space-y-3">
      <p className="text-xs text-port-text-muted">
        The code that draws this project&apos;s shots. Open a shot, then Code, to say which files are its own; the others are shared by all shots.
        PortOS runs them only when you press Render on a shot.
      </p>
      <AddCode code={code} target={() => ''} keepFolderName>
        {files.length > 0 && <PanelLink param="review" value="code" className={buttonCls}><ClipboardCheck size={14} aria-hidden="true" /> Review all code</PanelLink>}
      </AddCode>
      {code.error && !code.files && <ListLoadError what="the code files" error={code.error} onRetry={code.refetch} />}
      {!code.files && !code.error && <p role="status" className="text-xs text-port-text-muted">Loading the code files…</p>}
      {code.files && files.length === 0 && <p className="text-xs text-port-text-muted">No code yet.</p>}
      {files.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-port-text-muted">
          <span>{pluralize(files.length, 'file', undefined, formatCount)} · {formatBytes(files.reduce((sum, file) => sum + file.bytes, 0))} · Stored in this project&apos;s local code folder</span>
          <button type="button" onClick={() => copy(folderOnDisk)} title="Copy local code folder path"
            className="inline-flex min-h-[44px] min-w-0 items-center gap-1 text-left text-port-accent hover:underline pointer-fine:sm:min-h-0">
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {copied ? 'Copied folder path' : 'Copy folder path'}
          </button>
        </div>
      )}
      {files.length > FEW_FILES && (
        <div>
          <label htmlFor={filterId} className={labelCls}>Find a file or a shot</label>
          <input id={filterId} type="search" value={filter} onChange={(event) => setFilter(event.target.value)} className={inputCls} />
        </div>
      )}
      {wanted && matching.length === 0 && <p role="status" className="text-xs text-port-text-muted">No file or shot matches.</p>}
      {grouped.map(([folder, inside]) => (
        <div key={`${folder}${wanted ? ' found' : ''}`} className="min-w-0 space-y-1.5">
          <CodeFolder code={code} folder={folder} title={versions.get(folder)} files={inside} startOpen={!!wanted || files.length <= FEW_FILES} note={usedBy(inside.map((file) => file.path))}
            noteOf={(file) => usedBy([file.path])} actionsOf={(file) => (deleting === file.path ? confirm(file.path) : deleteButton(file.path))}
            headerActions={folder && !wanted && !versions.has(folder) ? <span className="shrink-0 pr-1">{deleteButton(folder)}</span> : null} />
          {folder && deleting === folder && confirm(folder)}
        </div>
      ))}
    </div>
  );
}
