import { useId, useState } from 'react';
import { FilePlus, FolderPlus, Upload } from '../../icons';
import FilePickerButton from '../../ui/FilePickerButton';
import JobProgress from '../../ui/JobProgress.jsx';
import toast from '../../ui/Toast';
import { saveMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { isShotCodePath } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { buttonCls, inputCls, labelCls } from '../blender/blenderStyles.js';

/**
 * Adds code to the project: files or a whole folder from this computer, or a new empty file.
 * `target()` names the folder they go to ('' or ending in `/`), read once for each press. `keepFolderName`
 * keeps the name of a picked folder. `onAdded(paths, folder)` follows once they are stored.
 */
export default function AddCode({ code, target, keepFolderName = false, onAdded = null, children = null }) {
  const nameId = useId();
  const [name, setName] = useState(null); // the typed name while a new file is being named
  const [creating, setCreating] = useState(false);
  const busy = !code.files || !!code.adding || creating;

  const pick = async (event) => {
    const folder = target();
    const added = await code.add(event.target.files, (file) => {
      const inFolder = file.webkitRelativePath || file.name;
      return folder + (keepFolderName || !file.webkitRelativePath ? inFolder : inFolder.slice(inFolder.indexOf('/') + 1));
    });
    if (added.length) onAdded?.(added, folder);
  };
  const create = async (event) => {
    event.preventDefault();
    const folder = target(), path = folder + name.trim();
    if (!isShotCodePath(path)) { toast.error('Use a file name like shot.py, without spaces at the ends or a leading dot'); return; }
    setCreating(true);
    try {
      await saveMusicVideoShotCodeFile(code.projectId, { path, content: '', baseRevision: null }, { silent: true });
      setName(null);
      await code.refetch();
      code.setOpenPath(path);
      onAdded?.([path], folder);
    } catch (err) {
      toast.error(err?.message || `Could not create ${path}`);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <FilePickerButton multiple onChange={pick} disabled={busy} className={buttonCls}><Upload size={14} aria-hidden="true" /> Add files</FilePickerButton>
        <FilePickerButton directory onChange={pick} disabled={busy} className={buttonCls}><FolderPlus size={14} aria-hidden="true" /> Add folder</FilePickerButton>
        <button type="button" className={buttonCls} disabled={busy} aria-expanded={name !== null} onClick={() => setName(name === null ? '' : null)}>
          <FilePlus size={14} aria-hidden="true" /> New file
        </button>
        {children}
        {code.adding && <JobProgress label="Adding" detail={`${formatCount(code.adding.done + 1)} of ${formatCount(code.adding.total)}`} className="text-xs text-port-text-muted" />}
      </div>
      {name !== null && (
        <form onSubmit={create} className="flex min-w-0 items-end gap-1.5">
          <span className="min-w-0 flex-1">
            <label htmlFor={nameId} className={labelCls}>Name of the new file</label>
            <input id={nameId} value={name} onChange={(event) => setName(event.target.value)} placeholder="shot.py" spellCheck={false} autoCapitalize="off" autoCorrect="off" className={`${inputCls} font-mono`} />
          </span>
          <button type="submit" className={buttonCls} disabled={busy || !name.trim()}>{creating ? 'Creating…' : 'Create'}</button>
        </form>
      )}
    </div>
  );
}
