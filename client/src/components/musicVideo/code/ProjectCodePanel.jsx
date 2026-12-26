import { useId, useState } from 'react';
import { Check, ClipboardCheck, Copy, Trash2 } from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import ListLoadError from '../../ui/ListLoadError';
import toast from '../../ui/Toast';
import useCopied from '../../../hooks/useCopied.js';
import { deleteMusicVideoShotCode } from '../../../services/apiMusicVideo.js';
import { shotCodeRefCovers, shotCodeUses } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatBytes, formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';
import { shotNamer } from '../shot/shotCardHelpers.js';
import AddCode from './AddCode.jsx';
import { CodeFolder } from './CodeFileRows.jsx';
import { setCodeDraft } from './codeDrafts.js';
import PanelLink from './PanelLink.jsx';
import useProjectCode from './useProjectCode.js';

// Below this many files every folder starts open, and there is nothing to search for.
const FEW_FILES = 20;
const NAMED_SHOTS = 3;

/** Files by the folder that holds them, in path order: `[folder, files]`, the top level as ''. */
const byFolder = (files) => [...Map.groupBy(files, ({ path }) => path.slice(0, path.lastIndexOf('/') + 1))].sort(([a], [b]) => (a < b ? -1 : 1));

/** Every code file of the project: which shots use each one, the ones all shots share, and adding, editing and deleting them. */
export default function ProjectCodePanel({ project }) {
  const code = useProjectCode(project.id);
  const filterId = useId();
  const [filter, setFilter] = useState('');
  const [deleting, setDeleting] = useState(null); // a file, or a folder ending in `/`
  const [copied, copy] = useCopied();
  const files = code.files || [];
  const uses = shotCodeUses(project.scenes, files);
  const { shotName, playOrder } = shotNamer(project);
  const shotsUsing = (paths) => {
    const ids = new Set(paths.flatMap((path) => uses.get(path) || []));
    return project.scenes.filter((scene) => ids.has(scene.sceneId)).sort((a, b) => playOrder(a) - playOrder(b)).map(shotName);
  };
  const usedBy = (paths) => {
    const shots = shotsUsing(paths);
    if (!shots.length) return 'all shots';
    return shots.length > NAMED_SHOTS ? pluralize(shots.length, 'shot', undefined, formatCount) : shots.join(', ');
  };
  const wanted = filter.trim().toLowerCase();
  const matching = wanted ? files.filter(({ path }) => path.toLowerCase().includes(wanted) || shotsUsing([path]).some((name) => name.toLowerCase().includes(wanted))) : files;
  const folderOnDisk = `data/music-video/${project.id}/code`;

  const remove = async () => {
    const path = deleting;
    setDeleting(null);
    try {
      const { keptUnlisted } = await deleteMusicVideoShotCode(project.id, path, { silent: true });
      if (keptUnlisted) toast.info(`Hidden files or caches are still in ${folderOnDisk}/${path}`);
      for (const file of files) if (shotCodeRefCovers(path, file.path)) setCodeDraft(project.id, file.path, null);
      await code.refetch();
    } catch (err) {
      toast.error(err?.message || `Could not delete ${path}`);
    }
  };
  const deleteButton = (path) => (
    <button type="button" className={buttonCls} disabled={deleting !== null} onClick={() => { setDeleting(path); void code.refetch(); }}>
      <Trash2 size={14} aria-hidden="true" /> {path.endsWith('/') ? <span className="sr-only">Delete the folder {path}</span> : 'Delete'}
    </button>
  );
  const confirm = (path) => {
    const inside = files.filter((file) => shotCodeRefCovers(path, file.path));
    const shots = shotsUsing(inside.map((file) => file.path));
    return (
      <InlineConfirmRow autoFocus aria-label={`Confirm deleting ${path}`} onConfirm={remove} onCancel={() => setDeleting(null)}
        question={`Delete ${path}${path.endsWith('/') ? ` with ${pluralize(inside.length, 'file', undefined, formatCount)}` : ''}?${shots.length ? ` Used by ${usedBy(inside.map((file) => file.path))}.` : ''}`} />
    );
  };

  return (
    <div className="min-w-0 space-y-3">
      <p className="text-xs text-port-text-muted">
        The code that draws this project&apos;s shots. Open a shot, then Code, to say which files are its own; the others are shared by all shots.
        PortOS keeps these files with the project and never runs them.
      </p>
      <AddCode code={code} target={() => ''} keepFolderName>
        {files.length > 0 && <PanelLink param="review" value="code" className={buttonCls}><ClipboardCheck size={14} aria-hidden="true" /> Review all code</PanelLink>}
      </AddCode>
      {code.error && !code.files && <ListLoadError what="the code files" error={code.error} onRetry={code.refetch} />}
      {!code.files && !code.error && <p role="status" className="text-xs text-port-text-muted">Loading the code files…</p>}
      {code.files && files.length === 0 && <p className="text-xs text-port-text-muted">No code yet.</p>}
      {files.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-port-text-muted">
          <span>{pluralize(files.length, 'file', undefined, formatCount)} · {formatBytes(files.reduce((sum, file) => sum + file.bytes, 0))}, on this machine in</span>
          <button type="button" onClick={() => copy(folderOnDisk)} title="Copy the folder, relative to the PortOS folder"
            className="inline-flex min-h-[44px] min-w-0 items-center gap-1 break-all text-left font-mono text-port-accent hover:underline pointer-fine:sm:min-h-0">
            {folderOnDisk} {copied ? <Check size={12} aria-label="Copied" /> : <Copy size={12} aria-hidden="true" />}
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
      {byFolder(matching).map(([folder, inside]) => (
        <div key={`${folder}${wanted ? ' found' : ''}`} className="min-w-0 space-y-1.5">
          <CodeFolder code={code} folder={folder} files={inside} startOpen={!!wanted || files.length <= FEW_FILES} note={usedBy(inside.map((file) => file.path))}
            noteOf={(file) => usedBy([file.path])} actionsOf={(file) => (deleting === file.path ? confirm(file.path) : deleteButton(file.path))}
            headerActions={folder && !wanted ? <span className="shrink-0 pr-1">{deleteButton(folder)}</span> : null} />
          {folder && deleting === folder && confirm(folder)}
        </div>
      ))}
    </div>
  );
}
